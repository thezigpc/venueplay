// HTTPS on the box (docs/HTTPS.md): the certificate the gateway serves on port 443.
//
// Two sources: one the venue uploads (a paid certificate), or Let's Encrypt, which the box
// gets and renews itself with a DNS-01 challenge through the Cloudflare API it already
// uses. Kept in data/core/tls.json (0600). Absent = HTTPS off.
//
// Never log, return or put in an error message: the private key, the ACME account key or
// the Cloudflare token. The admin never gets the key back after saving.
//
// Cloudflare ownership rule, the one extra case: TXT records named
// _acme-challenge.<one of the box's own hostnames> that this run created (their ids are
// kept; only those are deleted, in a finally).

import { certNames, JsonStore, tlsCovers, type Logger } from "@bargames/common";
import acme from "acme-client";
import { createHash, createPrivateKey, X509Certificate, type KeyObject } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { rmSync } from "node:fs";
import { CloudflareApi, CloudflareError } from "./cloudflare/api.js";
import type { CloudflareSettings } from "./cloudflare/service.js";

export const LE_PRODUCTION = "https://acme-v02.api.letsencrypt.org/directory";
const DAY = 86_400_000;
/** Let's Encrypt renews below this many days left. */
export const RENEW_DAYS = 30;
/** Staff hear about it at this many days left. */
export const WARN_DAYS = 14;
/** After a failed attempt, the next automatic one waits this long. */
export const RETRY_MS = 6 * 3_600_000;
export const CHECK_MS = 12 * 3_600_000;

export interface TlsFile {
  source?: "uploaded" | "letsencrypt";
  /** PEM chain, leaf first. */
  cert?: string;
  /** PEM private key. Never leaves core except to the gateway. */
  key?: string;
  names?: string[];
  notAfter?: string;
  savedAt?: string;
  le?: { email?: string; agreedAt: string; accountKey: string };
  lastError?: string;
  lastTry?: string;
}

export interface TlsView {
  on: boolean;
  source?: "uploaded" | "letsencrypt";
  names?: string[];
  notAfter?: string;
  daysLeft?: number;
  wanted: string[];
  uncovered: string[];
  lastError?: string;
  lastTry?: string;
  /** A Let's Encrypt run is going on now. */
  working: boolean;
  letsEncrypt: { available: boolean; reason?: string; email?: string };
  lan: { addresses: string[] };
}

export interface GatewayTls {
  cert: string;
  key: string;
  id: string;
}

/** A refusal staff can act on (the admin shows the message as is). */
export class TlsError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// ---------------------------------------------------------------- checks

const PEM_CERT = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

/** The certificate's DNS names (subject alternative names), lower case. */
export const dnsNames = (cert: X509Certificate): string[] => certNames(cert.toString());

/** Exact name, or a one-level wildcard (*.example.com covers a.example.com, not a.b.example.com). */
export const covers = tlsCovers;

export const uncoveredOf = (names: string[] | undefined, wanted: string[]): string[] => wanted.filter((w) => !covers(names ?? [], w));

const fmtDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/**
 * Checks an uploaded certificate and key; answers the chain leaf first, the key as PKCS#8
 * PEM, the names and the expiry. Throws TlsError with a plain message otherwise.
 */
export function checkUpload(certText: unknown, keyText: unknown, now = Date.now()): { cert: string; key: string; names: string[]; notAfter: string } {
  if (typeof certText !== "string" || !certText.trim()) throw new TlsError(400, "Paste the certificate (or choose its file).");
  if (typeof keyText !== "string" || !keyText.trim()) throw new TlsError(400, "Paste the private key (or choose its file).");
  if (certText.length > 100_000 || keyText.length > 50_000) throw new TlsError(400, "That's too big to be a certificate.");
  const blocks = certText.match(PEM_CERT) ?? [];
  if (!blocks.length) throw new TlsError(400, "That isn't a certificate in PEM format (it starts with -----BEGIN CERTIFICATE-----).");
  let certs: X509Certificate[];
  try {
    certs = blocks.map((b) => new X509Certificate(b));
  } catch {
    throw new TlsError(400, "The certificate couldn't be read. Paste it again, including the BEGIN and END lines.");
  }
  if (/ENCRYPTED/.test(keyText)) throw new TlsError(400, "Remove the key's passphrase first.");
  let key: KeyObject;
  try {
    key = createPrivateKey(keyText);
  } catch (e) {
    if (/passphrase/i.test(String((e as Error).message))) throw new TlsError(400, "Remove the key's passphrase first.");
    throw new TlsError(400, "That isn't a private key in PEM format (it starts with -----BEGIN PRIVATE KEY----- or similar).");
  }
  const type = key.asymmetricKeyType;
  if (type !== "rsa" && type !== "ec") throw new TlsError(400, "Use an RSA or EC key.");
  // The leaf is the one whose public key goes with the private key; the rest follow issuer by issuer.
  const leaf = certs.find((c) => {
    try {
      return c.checkPrivateKey(key);
    } catch {
      return false;
    }
  });
  if (!leaf) throw new TlsError(400, "The key doesn't match the certificate.");
  const chain = [leaf];
  const rest = certs.filter((c) => c !== leaf);
  for (let cur = leaf; rest.length; ) {
    const i = rest.findIndex((c) => cur.checkIssued(c));
    if (i < 0) break;
    cur = rest.splice(i, 1)[0];
    chain.push(cur);
  }
  if (rest.length) throw new TlsError(400, "The chain has certificates that don't belong to this one. Paste the certificate with its own chain only.");
  const notAfter = Date.parse(leaf.validTo);
  if (!Number.isFinite(notAfter)) throw new TlsError(400, "The certificate's expiry couldn't be read.");
  if (notAfter <= now) throw new TlsError(400, `This certificate expired on ${fmtDate(notAfter)}.`);
  const names = dnsNames(leaf);
  if (!names.length) throw new TlsError(400, "This certificate names no host names (no DNS names in it).");
  return {
    cert: chain.map((c) => c.toString().trim()).join("\n") + "\n",
    key: key.export({ type: "pkcs8", format: "pem" }).toString(),
    names,
    notAfter: new Date(notAfter).toISOString(),
  };
}

// ---------------------------------------------------------------- decisions

export const daysLeftOf = (f: TlsFile, now: number): number | undefined => (f.notAfter ? Math.floor((Date.parse(f.notAfter) - now) / DAY) : undefined);

/** Whether Let's Encrypt should run now on its own (startup and every 12 hours). */
export function renewDue(f: TlsFile, wanted: string[], now: number, available: boolean): { due: boolean; why?: string } {
  if (!available || f.source !== "letsencrypt" || !f.cert || !f.le) return { due: false };
  if (f.lastError && f.lastTry && now - Date.parse(f.lastTry) < RETRY_MS) return { due: false, why: "waiting after a failure" };
  const left = daysLeftOf(f, now) ?? 0;
  if (left < RENEW_DAYS) return { due: true, why: `${left} days left` };
  const missing = uncoveredOf(f.names, wanted);
  if (missing.length) return { due: true, why: `new names: ${missing.join(", ")}` };
  return { due: false };
}

/** The box's needs-attention items about HTTPS (source "_box"). */
export function attentionOf(f: TlsFile, now: number): { level: "warn" | "error"; message: string }[] {
  if (!f.cert) return [];
  const out: { level: "warn" | "error"; message: string }[] = [];
  const left = daysLeftOf(f, now);
  const at = f.notAfter ? Date.parse(f.notAfter) : 0;
  if (left !== undefined && at <= now) out.push({ level: "error", message: `The box's HTTPS certificate expired on ${fmtDate(at)}. Renew it or upload a new one on the Internet page.` });
  else if (left !== undefined && left <= WARN_DAYS)
    out.push({ level: "warn", message: `The box's HTTPS certificate expires in ${left} day${left === 1 ? "" : "s"}. ${f.source === "letsencrypt" ? "Renewing it hasn't worked yet: see" : "Upload a new one on"} the Internet page.` });
  if (f.lastError && f.source === "letsencrypt") out.push({ level: "warn", message: `Renewing the box's HTTPS certificate failed: ${f.lastError}` });
  return out;
}

/** A failure in plain words for staff. Never carries a key or a token (none of these do). */
export function plainError(err: unknown): string {
  const e = err as Error & { status?: number; type?: string };
  const msg = String(e?.message ?? err);
  if (e instanceof CloudflareError) {
    if (e.status === 403 || /DNS › Edit/.test(msg)) return "The Cloudflare token can't change DNS records. Give it Zone › DNS › Edit for your domain (Cloudflare › My Profile › API Tokens), then try again.";
    if (e.status === 401) return "The Cloudflare token is invalid or was revoked. Add a new one in the Cloudflare section of this page.";
    return `Cloudflare: ${msg}`.slice(0, 300);
  }
  if (/rateLimited|rate limit|too many (certificates|new orders|failed)/i.test(`${e?.type ?? ""} ${msg}`)) return "Let's Encrypt's limit for new certificates was reached. The box tries again in a few hours; the limits reset within a week.";
  if (/not inside|outside the zone/i.test(msg)) return msg.slice(0, 300);
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|getaddrinfo/i.test(msg)) return "Couldn't reach Let's Encrypt. Check the box's internet connection.";
  return `Let's Encrypt: ${msg}`.slice(0, 300);
}

// ---------------------------------------------------------------- Let's Encrypt

/** Where challenge TXT records go: create answers the record's id; remove deletes by id. */
export interface ChallengeDns {
  create(name: string, value: string): Promise<string>;
  remove(id: string): Promise<void>;
}

/** acme-client's auto mode, as a function (tests fake it at this boundary). */
export type AcmeAuto = (client: { directoryUrl: string; accountKey: string }, opts: acme.ClientAutoOptions) => Promise<string>;

export const realAuto: AcmeAuto = (c, opts) =>
  // Backoff: its own DNS check retries 7 times, 4 s doubling to 20 s, about 1.5 minutes in all.
  new acme.Client({ directoryUrl: c.directoryUrl, accountKey: c.accountKey, backoffAttempts: 7, backoffMin: 4000, backoffMax: 20_000 }).auto(opts);

/**
 * Cloudflare TXT records for the challenges, only `_acme-challenge.<one of names>`. Only
 * ids this object created can be removed.
 */
export function cloudflareChallenges(api: Pick<CloudflareApi, "createTxt" | "deleteRecord">, zoneId: string, names: string[]): ChallengeDns & { created: Set<string> } {
  const allowed = new Set(names.map((n) => `_acme-challenge.${n.toLowerCase()}`));
  const created = new Set<string>();
  return {
    created,
    async create(name, value) {
      if (!allowed.has(name.toLowerCase())) throw new Error(`${name} isn't one of this box's challenge names`);
      const r = await api.createTxt(zoneId, name, value);
      created.add(r.id);
      return r.id;
    },
    async remove(id) {
      if (!created.has(id)) return;
      await api.deleteRecord(zoneId, id);
      created.delete(id);
    },
  };
}

/**
 * One certificate for every name: a new EC P-256 key, DNS-01 only. Every TXT record made
 * is removed when the challenge ends and, failing that, in the finally here.
 */
export async function issueCertificate(o: { names: string[]; email?: string; accountKey: string; directoryUrl: string; dns: ChallengeDns; auto?: AcmeAuto }): Promise<{ cert: string; key: string }> {
  const keyPem = await acme.crypto.createPrivateEcdsaKey("P-256");
  const [, csr] = await acme.crypto.createCsr({ commonName: o.names[0], altNames: o.names }, keyPem);
  const ids = new Map<string, string>();
  const idKey = (authz: { identifier: { value: string } }, keyAuthorization: string) => `${authz.identifier.value}|${keyAuthorization}`;
  try {
    const cert = await (o.auto ?? realAuto)(
      { directoryUrl: o.directoryUrl, accountKey: o.accountKey },
      {
        csr,
        email: o.email,
        termsOfServiceAgreed: true,
        challengePriority: ["dns-01"],
        challengeCreateFn: async (authz, challenge, keyAuthorization) => {
          if (challenge.type !== "dns-01") throw new Error(`unexpected challenge ${challenge.type}`);
          const id = await o.dns.create(`_acme-challenge.${authz.identifier.value}`, keyAuthorization);
          ids.set(idKey(authz, keyAuthorization), id);
        },
        challengeRemoveFn: async (authz, _challenge, keyAuthorization) => {
          const k = idKey(authz, keyAuthorization);
          const id = ids.get(k);
          if (!id) return;
          await o.dns.remove(id);
          ids.delete(k);
        },
      },
    );
    return { cert, key: keyPem.toString() };
  } finally {
    for (const id of ids.values()) await o.dns.remove(id).catch(() => undefined);
  }
}

// ---------------------------------------------------------------- the service

export interface TlsDeps {
  /** data/core/tls.json */
  file: string;
  /** Every hostname the box serves (the same list the tunnel's DNS records come from). */
  wanted: () => string[];
  cloudflare: () => CloudflareSettings;
  log: Logger;
  /** env ACME_DIRECTORY; default Let's Encrypt production. */
  directoryUrl?: string;
  fetch?: typeof fetch;
  /** Tests: replaces acme-client's auto mode. */
  auto?: AcmeAuto;
  /** Tests: replaces the whole issuance (no keys, no ACME). */
  issue?: (names: string[], email: string | undefined, accountKey: string) => Promise<{ cert: string; key: string }>;
  now?: () => number;
  /** Something staff see changed (attention items). */
  onChange?: () => void;
}

export class TlsService {
  private readonly store: JsonStore<TlsFile>;
  private working?: Promise<void>;
  /** Bumped by "HTTPS off": a run that started before it doesn't write its result. */
  private generation = 0;
  private timer?: NodeJS.Timeout;

  constructor(private readonly d: TlsDeps) {
    this.store = new JsonStore<TlsFile>(d.file, {}, 0o600);
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }
  private get f(): TlsFile {
    return this.store.get();
  }
  get on(): boolean {
    return Boolean(this.f.cert && this.f.key);
  }
  get busy(): boolean {
    return Boolean(this.working);
  }

  /** Whether Let's Encrypt can be used: Cloudflare set up, every wanted name inside its domain. */
  availability(wanted = this.d.wanted()): { available: boolean; reason?: string } {
    const cf = this.d.cloudflare();
    if (!cf.apiToken || !cf.zoneId || !cf.zoneName) return { available: false, reason: "Connect Cloudflare on this page first." };
    const zone = cf.zoneName.toLowerCase();
    const outside = wanted.filter((w) => w !== zone && !w.endsWith(`.${zone}`));
    if (outside.length) return { available: false, reason: `${outside.join(", ")} ${outside.length === 1 ? "isn't" : "aren't"} inside ${zone}, so Let's Encrypt can't check ${outside.length === 1 ? "it" : "them"} through Cloudflare.` };
    if (!wanted.length) return { available: false, reason: "The box has no host names yet." };
    return { available: true };
  }

  view(lanAddresses: string[] = []): TlsView {
    const f = this.f;
    const wanted = this.d.wanted();
    const on = this.on;
    return {
      on,
      ...(on ? { source: f.source, names: f.names, notAfter: f.notAfter, daysLeft: daysLeftOf(f, this.now()) } : {}),
      wanted,
      uncovered: on ? uncoveredOf(f.names, wanted) : [],
      ...(f.lastError ? { lastError: f.lastError } : {}),
      ...(f.lastTry ? { lastTry: f.lastTry } : {}),
      working: this.busy,
      letsEncrypt: { ...this.availability(wanted), ...(f.le?.email ? { email: f.le.email } : {}) },
      lan: { addresses: lanAddresses },
    };
  }

  /** For the gateway's config: the certificate and key, and an id that changes with them. */
  gatewayTls(): GatewayTls | undefined {
    const f = this.f;
    if (!f.cert || !f.key) return undefined;
    return { cert: f.cert, key: f.key, id: createHash("sha256").update(`${f.cert}|${f.savedAt ?? ""}`).digest("base64url").slice(0, 16) };
  }

  attention(): { level: "warn" | "error"; message: string }[] {
    return attentionOf(this.f, this.now());
  }

  async upload(cert: unknown, key: unknown): Promise<void> {
    const c = checkUpload(cert, key, this.now());
    this.generation++;
    await this.store.update((f) => ({
      source: "uploaded",
      cert: c.cert,
      key: c.key,
      names: c.names,
      notAfter: c.notAfter,
      savedAt: new Date(this.now()).toISOString(),
      ...(f.le ? { le: f.le } : {}),
    }));
    this.d.log.info("tls", "certificate uploaded", { names: c.names, daysLeft: daysLeftOf(this.f, this.now()) });
    this.d.onChange?.();
  }

  /** HTTPS off: the file goes. */
  async off(): Promise<void> {
    this.generation++;
    await this.store.set({});
    rmSync(this.d.file, { force: true });
    this.d.log.info("tls", "HTTPS turned off");
    this.d.onChange?.();
  }

  /** Staff asked for Let's Encrypt (first time, or "Renew now"). Runs in the background. */
  async letsEncrypt(o: { email?: unknown; agree?: unknown; renew?: boolean }): Promise<void> {
    if (this.working) throw new TlsError(409, "Already working on it.");
    let email: string | undefined;
    if (o.renew) {
      if (!this.f.le || this.f.source !== "letsencrypt") throw new TlsError(400, "Renew is for a Let's Encrypt certificate. Get one first.");
      email = this.f.le.email;
    } else {
      if (o.agree !== true) throw new TlsError(400, "Agree to Let's Encrypt's terms first.");
      if (o.email !== undefined && o.email !== null && o.email !== "") {
        if (typeof o.email !== "string" || o.email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(o.email.trim())) throw new TlsError(400, "That email address doesn't look right.");
        email = o.email.trim();
      }
    }
    const avail = this.availability();
    if (!avail.available) throw new TlsError(400, avail.reason ?? "Let's Encrypt isn't available.");
    if (!o.renew) {
      const accountKey = this.f.le?.accountKey ?? (await acme.crypto.createPrivateEcdsaKey("P-256")).toString();
      await this.store.update((f) => void (f.le = { ...(email ? { email } : {}), agreedAt: new Date(this.now()).toISOString(), accountKey }));
    }
    this.run("staff");
  }

  /** Startup and every 12 hours: renew when due. */
  start(intervalMs = CHECK_MS): void {
    const tick = () => void this.renewIfDue();
    setTimeout(tick, 30_000).unref?.();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref?.();
  }
  stop(): void {
    clearInterval(this.timer);
  }

  /** Runs Let's Encrypt when renewDue says so. Answers whether it started. */
  renewIfDue(): boolean {
    if (this.working) return false;
    const r = renewDue(this.f, this.d.wanted(), this.now(), this.availability().available);
    if (!r.due) return false;
    this.d.log.info("tls", "renewing", { why: r.why });
    this.run("renewal");
    return true;
  }

  /** The background run; `wait()` resolves when it's done (tests). */
  private run(by: string): void {
    const gen = this.generation;
    this.working = this.issueNow(by, gen).finally(() => {
      this.working = undefined;
      this.d.onChange?.();
    });
  }
  wait(): Promise<void> {
    return this.working ?? Promise.resolve();
  }

  private async issueNow(by: string, gen: number): Promise<void> {
    const names = this.d.wanted();
    const le = this.f.le;
    if (!le) return;
    await this.store.update((f) => {
      f.lastTry = new Date(this.now()).toISOString();
      delete f.lastError;
    });
    this.d.log.info("tls", "asking Let's Encrypt for a certificate", { by, names });
    try {
      const { cert, key } = this.d.issue ? await this.d.issue(names, le.email, le.accountKey) : await this.issueReal(names, le.email, le.accountKey);
      const leaf = new X509Certificate((cert.match(PEM_CERT) ?? [cert])[0]);
      const notAfter = new Date(Date.parse(leaf.validTo)).toISOString();
      if (gen !== this.generation) return;
      await this.store.update((f) => ({
        source: "letsencrypt",
        cert,
        key,
        names: dnsNames(leaf),
        notAfter,
        savedAt: new Date(this.now()).toISOString(),
        le: f.le ?? le,
        lastTry: f.lastTry,
      }));
      this.d.log.info("tls", "certificate from Let's Encrypt", { names: dnsNames(leaf), daysLeft: daysLeftOf(this.f, this.now()) });
    } catch (err) {
      const message = plainError(err);
      if (gen !== this.generation) return;
      await this.store.update((f) => void (f.lastError = message));
      this.d.log.warn("tls", "Let's Encrypt failed", { names, err: message, daysLeft: daysLeftOf(this.f, this.now()) });
    }
  }

  private async issueReal(names: string[], email: string | undefined, accountKey: string): Promise<{ cert: string; key: string }> {
    const cf = this.d.cloudflare();
    if (!cf.apiToken || !cf.zoneId) throw new Error("Connect Cloudflare on this page first.");
    const dns = cloudflareChallenges(new CloudflareApi(cf.apiToken, this.d.fetch), cf.zoneId, names);
    return issueCertificate({ names, email, accountKey, directoryUrl: this.d.directoryUrl || LE_PRODUCTION, dns, auto: this.d.auto });
  }

  /**
   * Split-DNS check: where each wanted name points from here. Never throws; a failed lookup
   * is no addresses.
   */
  async check(lanAddresses: string[], resolve4: (name: string) => Promise<string[]> = defaultResolve4): Promise<{ name: string; addresses: string[]; pointsHere: boolean }[]> {
    return Promise.all(
      this.d.wanted().map(async (name) => {
        const addresses = await Promise.race([resolve4(name), new Promise<string[]>((r) => setTimeout(() => r([]), 2000).unref?.())]).catch(() => [] as string[]);
        return { name, addresses, pointsHere: addresses.some((a) => lanAddresses.includes(a)) };
      }),
    );
  }
}

const defaultResolve4 = (name: string): Promise<string[]> => new Resolver({ timeout: 2000, tries: 1 }).resolve4(name);
