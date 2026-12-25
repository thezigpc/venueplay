// Box 0.55.0: the box installs the Venuebox Roku app on a Roku TV that staff put in developer
// mode (docs/NATIVE-CLIENTS.md "Installing the Roku app from the box").
//
// What staff do by hand, once per TV: switch on developer mode with the remote and choose its
// password there. Accepting Roku's developer terms is theirs to do; the box never does it.
// What the box does: keeps that password for the TV, fetches the app's latest release from
// GitHub, checks its checksum, uploads it to the Roku's developer installer and starts it
// with a one-time setup code, so the app pairs with this box without anyone typing a code.
//
// The developer password is never logged, never in a message and never returned. Roku's
// developer terms allow sideloading for testing; the admin says so next to the button.

import { createHash, randomBytes } from "node:crypto";
import { request, type IncomingHttpHeaders } from "node:http";
import type { JsonStore, Logger } from "@bargames/common";

const USER = "rokudev";
const md5 = (s: string) => createHash("md5").update(s).digest("hex");

export type InstallFailure = "offline" | "not-developer" | "password" | "refused" | "ecp-blocked" | "error";
export type InstallResult = { ok: true; unchanged: boolean } | { ok: false; reason: InstallFailure; message: string };
export type LaunchResult = { ok: true } | { ok: false; reason: InstallFailure; message: string };

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

/** One request on its own connection: Rokus close theirs, and a reused one can fail for no reason. */
function call(options: { host: string; port: number; path: string; method?: string; headers?: Record<string, string | number> }, body: Buffer | undefined, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request({ ...options, agent: false, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c)).on("error", reject);
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject).end(body);
  });
}

/** The Authorization header for a Digest challenge (RFC 7616, MD5, as Roku asks). */
export function digest(challenge: string, o: { method: string; uri: string; password: string; user?: string; cnonce?: string }): string {
  const get = (k: string) => new RegExp(`\\b${k}="?([^",]+)"?`, "i").exec(challenge)?.[1];
  const user = o.user ?? USER;
  const cnonce = o.cnonce ?? randomBytes(8).toString("hex");
  const realm = get("realm") ?? "";
  const nonce = get("nonce") ?? "";
  const qop = /\bqop="?[^"]*\bauth\b/i.test(challenge) ? "auth" : undefined;
  const nc = "00000001";
  const ha1 = md5(`${user}:${realm}:${o.password}`);
  const ha2 = md5(`${o.method}:${o.uri}`);
  const response = md5(qop ? `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}` : `${ha1}:${nonce}:${ha2}`);
  const opaque = get("opaque");
  return `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${o.uri}", response="${response}"${qop ? `, qop=${qop}, nc=${nc}, cnonce="${cnonce}"` : ""}${opaque ? `, opaque="${opaque}"` : ""}`;
}

/** Is the Roku's developer installer on (developer mode)? It answers 401 with a Digest challenge. */
export async function installerOn(host: string, port = 80): Promise<boolean | undefined> {
  try {
    const r = await call({ host, port, path: "/plugin_install" }, undefined, 5000);
    return r.status === 401 && /^digest/i.test(String(r.headers["www-authenticate"] ?? ""));
  } catch (err) {
    return (err as { code?: string }).code === "ECONNREFUSED" ? false : undefined;
  }
}

/**
 * Puts the app's zip on the Roku. It replaces any other sideloaded app there (a Roku has
 * one slot). It doesn't start it. The password is never in a message.
 */
export async function installZip(o: { host: string; port?: number; password: string; zip: Buffer; timeoutMs?: number }): Promise<InstallResult> {
  const uri = "/plugin_install";
  const port = o.port ?? 80;
  const form = new FormData();
  form.set("mysubmit", "Replace");
  form.set("dev_autolaunch", "0");
  form.set("archive", new Blob([new Uint8Array(o.zip)], { type: "application/zip" }), "venuebox-roku.zip");
  const packed = new Response(form);
  const type = packed.headers.get("content-type") ?? "multipart/form-data";
  const body = Buffer.from(await packed.arrayBuffer());
  let res: Answer;
  try {
    // Ask for the challenge without the zip: the Roku may hang up on a big body it won't take.
    const first = await call({ host: o.host, port, path: uri }, undefined, 8000);
    const challenge = String(first.headers["www-authenticate"] ?? "");
    if (first.status !== 401 || !/^digest/i.test(challenge)) return { ok: false, reason: "not-developer", message: "This TV isn't in developer mode." };
    const authorization = digest(challenge, { method: "POST", uri, password: o.password });
    res = await call({ host: o.host, port, path: uri, method: "POST", headers: { authorization, "content-type": type, "content-length": body.length } }, body, o.timeoutMs ?? 60_000);
  } catch (err) {
    if ((err as { code?: string }).code === "ECONNREFUSED") return { ok: false, reason: "not-developer", message: "The TV's installer isn't on: switch on developer mode on the TV." };
    return { ok: false, reason: "offline", message: "The TV didn't answer." };
  }
  if (res.status === 401) return { ok: false, reason: "password", message: "The TV refused the developer password. Save the one you chose on the TV again." };
  const failure = /(Install Failure[^<'"\\]*|Compilation Failed[^<'"\\]*)/i.exec(res.body)?.[1]?.trim();
  if (failure || res.status !== 200) return { ok: false, reason: "refused", message: (failure ?? `The TV answered ${res.status}.`).slice(0, 200) };
  if (/Identical to previous version/i.test(res.body)) return { ok: true, unchanged: true };
  if (/Install Success|Application Received/i.test(res.body)) return { ok: true, unchanged: false };
  return { ok: false, reason: "refused", message: "The TV didn't confirm the install." };
}

/**
 * Starts the installed app and tells it which box it belongs to (`box`: "192.168.1.20:7210")
 * and a one-time `setup` code. An app that's already paired ignores both.
 */
export async function launchDev(o: { host: string; port?: number; box?: string; setup?: string }): Promise<LaunchResult> {
  const q = new URLSearchParams({ ...(o.box ? { box: o.box } : {}), ...(o.setup ? { setup: o.setup } : {}) });
  try {
    const res = await call({ host: o.host, port: o.port ?? 8060, path: `/launch/dev${q.size ? `?${q}` : ""}`, method: "POST" }, undefined, 8000);
    if (res.status === 200) return { ok: true };
    return res.status === 403
      ? { ok: false, reason: "ecp-blocked", message: "The TV doesn't allow control over the network: on the TV, Settings > System > Advanced system settings > Control by mobile apps > Network access > Permissive." }
      : { ok: false, reason: "error", message: `The TV answered ${res.status} when asked to start the app.` };
  } catch {
    return { ok: false, reason: "offline", message: "The TV didn't answer." };
  }
}

/**
 * Box 0.55.1: which of the box's addresses a TV should use. A box on two networks (wired and
 * Wi-Fi) has to name the one on the TV's own network: through a router the TV's requests come
 * from the router's address, so its setup code doesn't match and its connection may not hold.
 * `nets`: the box's IPv4 addresses with their masks. Falls back to the first.
 */
export function addressOnNetworkOf(host: string, nets: { address: string; netmask: string }[]): string | undefined {
  const n = (ip: string) => {
    const p = ip.split(".").map(Number);
    return p.length === 4 && p.every((x) => Number.isInteger(x) && x >= 0 && x <= 255) ? ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0 : undefined;
  };
  const h = n(host);
  if (h !== undefined) {
    for (const net of nets) {
      const a = n(net.address);
      const m = n(net.netmask);
      if (a !== undefined && m !== undefined && m !== 0 && (a & m) >>> 0 === (h & m) >>> 0) return net.address;
    }
  }
  return nets[0]?.address;
}

// ---------------------------------------------------------------- the app's releases

export interface RokuRelease {
  version: string;
  file: string;
  size: number;
  sha256: string;
  minBoxVersion?: string;
}

const MAX_ZIP = 16 * 1024 * 1024;

/** The release description as the app's repo publishes it (venuebox-roku.json), or why it isn't one. */
export function checkRelease(v: unknown): RokuRelease | string {
  const o = (v ?? {}) as Record<string, unknown>;
  if (typeof o.version !== "string" || !/^\d+\.\d+\.\d+$/.test(o.version)) return "no version";
  if (typeof o.file !== "string" || !/^venuebox-roku-[0-9.]+\.zip$/.test(o.file)) return "an unexpected file name";
  if (typeof o.size !== "number" || !(o.size > 0) || o.size > MAX_ZIP) return "an unexpected size";
  if (typeof o.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(o.sha256)) return "no checksum";
  return { version: o.version, file: o.file, size: o.size, sha256: o.sha256.toLowerCase(), ...(typeof o.minBoxVersion === "string" && /^\d+\.\d+\.\d+$/.test(o.minBoxVersion) ? { minBoxVersion: o.minBoxVersion } : {}) };
}

/** "0.54.0" vs "0.9.12": negative when a is older. */
export function compareVersions(a: string, b: string): number {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

/** Reads the app's latest GitHub release: the description (cached 10 minutes) and the zip, checksum checked. */
export class RokuReleases {
  private latestAt = 0;
  private cached?: RokuRelease;
  private zip?: { version: string; data: Buffer };

  constructor(private readonly o: { repo: string; fetch?: typeof fetch }) {}

  private base(): string {
    return `https://github.com/${this.o.repo}/releases/latest/download/`;
  }

  async latest(force = false): Promise<RokuRelease> {
    if (!force && this.cached && Date.now() - this.latestAt < 10 * 60_000) return this.cached;
    const r = await (this.o.fetch ?? fetch)(this.base() + "venuebox-roku.json", { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
    if (!r.ok) throw new Error(`the app's release list answered ${r.status}`);
    const rel = checkRelease(await r.json().catch(() => undefined));
    if (typeof rel === "string") throw new Error(`the app's release description has ${rel}`);
    this.cached = rel;
    this.latestAt = Date.now();
    return rel;
  }

  async download(rel: RokuRelease): Promise<Buffer> {
    if (this.zip?.version === rel.version) return this.zip.data;
    const r = await (this.o.fetch ?? fetch)(this.base() + rel.file, { signal: AbortSignal.timeout(60_000) });
    if (!r.ok) throw new Error(`the app's download answered ${r.status}`);
    const data = Buffer.from(await r.arrayBuffer());
    if (data.length !== rel.size || data.length > MAX_ZIP) throw new Error("the download isn't the size the release says");
    if (createHash("sha256").update(data).digest("hex") !== rel.sha256) throw new Error("the download doesn't match the release's checksum");
    this.zip = { version: rel.version, data };
    return data;
  }
}

// ---------------------------------------------------------------- per TV

export interface RokuDevFile {
  /** By display id. */
  tvs: Record<string, { password?: string; installed?: { version: string; at: string } }>;
}

export interface RokuTv {
  id: string;
  name: string;
  host: string;
}

export interface RokuAppStatus {
  /** Developer mode is on (undefined: the TV didn't answer). */
  developer?: boolean;
  hasPassword: boolean;
  installed?: { version: string; at: string };
  latest?: string;
  /** Why the latest version isn't known. */
  latestError?: string;
  /** What's on the TV right now, when it isn't its home screen. */
  showing?: string;
}

export type DeployResult = { ok: true; version: string; unchanged: boolean; started: boolean; message?: string } | { ok: false; reason: InstallFailure | "no-password" | "in-use" | "release" | "box-too-old"; message: string };

/** The remote keys that open a Roku's developer settings. */
export const DEVELOPER_KEYS = ["Home", "Home", "Home", "Up", "Up", "Right", "Left", "Right", "Left", "Right"] as const;
const DEVELOPER_KEY_GAP_MS = 350;

export interface RokuAppDeps {
  store: JsonStore<RokuDevFile>;
  releases: RokuReleases;
  boxVersion: string;
  /** "192.168.1.20:7210": where the app on the TV at `host` finds this box. */
  boxAddress: (host: string) => string | undefined;
  /** A one-time setup code that pairs the app coming from this TV's address under this name. */
  setupCode: (host: string, name: string) => string;
  /** What ECP says: developer mode, and what's on screen. Undefined: no answer. */
  info: (tv: RokuTv) => Promise<{ developer: boolean; showing?: { id: string; name: string; home: boolean } } | undefined>;
  /** Box 0.56.1: presses one remote key on the TV (ECP). For the developer-settings key sequence. */
  key?: (tv: RokuTv, key: string) => Promise<void>;
  /** Milliseconds between the keys of that sequence (tests use 0). */
  keyGapMs?: number;
  log: Logger;
  install?: typeof installZip;
  launch?: typeof launchDev;
  installerOn?: typeof installerOn;
}

export class RokuAppService {
  constructor(private readonly d: RokuAppDeps) {}

  async status(tv: RokuTv): Promise<RokuAppStatus> {
    const saved = this.d.store.get().tvs[tv.id];
    const [info, latest] = await Promise.all([this.d.info(tv).catch(() => undefined), this.d.releases.latest().then((r) => ({ version: r.version }), (err: Error) => ({ error: err.message.slice(0, 160) }))]);
    const developer = info?.developer ?? (await (this.d.installerOn ?? installerOn)(tv.host));
    return {
      ...(developer === undefined ? {} : { developer }),
      hasPassword: Boolean(saved?.password),
      ...(saved?.installed ? { installed: saved.installed } : {}),
      ...("version" in latest ? { latest: latest.version } : { latestError: latest.error }),
      ...(info?.showing && !info.showing.home ? { showing: info.showing.name } : {}),
    };
  }

  /**
   * Box 0.56.0: the TVs the box installed the app on (password still saved) whose version isn't
   * the newest release. For the TVs page's "Update all".
   */
  async updates(): Promise<{ latest?: string; latestError?: string; tvs: { id: string; installed: string }[] }> {
    const latest = await this.d.releases.latest().then((r) => ({ version: r.version }), (err: Error) => ({ error: err.message.slice(0, 160) }));
    if (!("version" in latest)) return { latestError: latest.error, tvs: [] };
    const tvs = Object.entries(this.d.store.get().tvs)
      .filter(([, t]) => t.password && t.installed && t.installed.version !== latest.version)
      .map(([id, t]) => ({ id, installed: t.installed!.version }));
    return { latest: latest.version, tvs };
  }

  /** Keeps the developer password staff chose on the TV. Never logged or returned. */
  async setPassword(tv: RokuTv, password: string): Promise<void> {
    await this.d.store.update((s) => void (s.tvs[tv.id] = { ...s.tvs[tv.id], password }));
    this.d.log.info("roku", "developer password saved for a TV", { tv: tv.name });
  }

  async forget(tvId: string): Promise<void> {
    await this.d.store.update((s) => void delete s.tvs[tvId]);
  }

  /**
   * Box 0.56.1: presses the remote keys that open the TV's developer settings (the sequence is
   * hard to time by hand). It only opens that screen: accepting Roku's terms and choosing the
   * password stay with the person at the TV. `force`: also when the TV shows something else.
   */
  async openDeveloper(tv: RokuTv, o: { force?: boolean } = {}): Promise<{ ok: true } | { ok: false; reason: "offline" | "in-use" | "keys" | "unsupported"; message: string }> {
    const key = this.d.key;
    if (!key) return { ok: false, reason: "unsupported", message: "This box can't press this TV's keys." };
    const info = await this.d.info(tv).catch(() => undefined);
    if (!info) return { ok: false, reason: "offline", message: `${tv.name} isn't answering.` };
    if (info.showing && !info.showing.home && !o.force) return { ok: false, reason: "in-use", message: `${tv.name} is showing ${info.showing.name}. This takes the screen.` };
    const gap = this.d.keyGapMs ?? DEVELOPER_KEY_GAP_MS;
    const wait = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());
    try {
      // From inside a channel the first Home only leaves it; give the home screen time to draw.
      if (info.showing && !info.showing.home) {
        await key(tv, "Home");
        await wait(gap * 8);
      }
      for (const k of DEVELOPER_KEYS) {
        await key(tv, k);
        await wait(gap);
      }
    } catch (err) {
      this.d.log.warn("roku", "developer settings keys failed", { tv: tv.name });
      return { ok: false, reason: "keys", message: `${tv.name} didn't take the keys: ${(err as Error).message.slice(0, 160)}` };
    }
    this.d.log.info("roku", "developer settings keys sent", { tv: tv.name });
    return { ok: true };
  }

  /** Installs (or updates) the app and starts it. `force`: also when the TV shows something else. */
  async deploy(tv: RokuTv, o: { force?: boolean } = {}): Promise<DeployResult> {
    const password = this.d.store.get().tvs[tv.id]?.password;
    if (!password) return { ok: false, reason: "no-password", message: "Save the TV's developer password first." };
    const info = await this.d.info(tv).catch(() => undefined);
    if (!info) return { ok: false, reason: "offline", message: `${tv.name} isn't answering.` };
    if (!info.developer) return { ok: false, reason: "not-developer", message: `${tv.name} isn't in developer mode. Switch it on with the TV's remote first.` };
    if (info.showing && !info.showing.home && info.showing.id !== "dev" && !o.force) return { ok: false, reason: "in-use", message: `${tv.name} is showing ${info.showing.name}. Installing takes the screen.` };
    let rel: RokuRelease;
    let zip: Buffer;
    try {
      rel = await this.d.releases.latest(true);
      if (rel.minBoxVersion && /^\d+\.\d+\.\d+$/.test(this.d.boxVersion) && compareVersions(this.d.boxVersion, rel.minBoxVersion) < 0) return { ok: false, reason: "box-too-old", message: `Version ${rel.version} of the app needs box ${rel.minBoxVersion} or newer. Update the box first.` };
      zip = await this.d.releases.download(rel);
    } catch (err) {
      return { ok: false, reason: "release", message: `The box couldn't fetch the app: ${(err as Error).message.slice(0, 160)}.` };
    }
    const r = await (this.d.install ?? installZip)({ host: tv.host, password, zip });
    if (!r.ok) {
      this.d.log.warn("roku", "app install failed", { tv: tv.name, reason: r.reason });
      return r;
    }
    await this.d.store.update((s) => void (s.tvs[tv.id] = { ...s.tvs[tv.id], installed: { version: rel.version, at: new Date().toISOString() } }));
    const box = this.d.boxAddress(tv.host);
    const started = await (this.d.launch ?? launchDev)({ host: tv.host, ...(box ? { box, setup: this.d.setupCode(tv.host, tv.name) } : {}) });
    this.d.log.info("roku", "app installed", { tv: tv.name, version: rel.version, unchanged: r.unchanged, started: started.ok });
    return { ok: true, version: rel.version, unchanged: r.unchanged, started: started.ok, ...(started.ok ? {} : { message: `Installed, but the box couldn't start it: ${started.message}` }) };
  }
}
