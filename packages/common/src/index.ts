// Small Node helpers shared by core, gateway and broker. Not part of the game SDK.

import { createHmac, randomBytes, timingSafeEqual, X509Certificate } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

// ---------------------------------------------------------------- JSON store

/**
 * One JSON document on disk, cached in memory. Writes are atomic (tmp + rename)
 * and serialized, so a crash never leaves a half-written file.
 */
export class JsonStore<T> {
  private data: T;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    readonly file: string,
    defaults: T,
    /** File mode, e.g. 0o600 for documents holding credentials. */
    private readonly mode?: number,
  ) {
    mkdirSync(path.dirname(file), { recursive: true });
    try {
      const loaded = JSON.parse(readFileSync(file, "utf8")) as T;
      this.data = isPlainObject(defaults) && isPlainObject(loaded) ? ({ ...defaults, ...loaded } as T) : loaded;
    } catch {
      this.data = structuredClone(defaults);
    }
    // A file written before its mode was set (e.g. 644 from an older box) is fixed now, not
    // only at the next write. Errors are ignored (Windows development has no modes).
    if (this.mode !== undefined && existsSync(file)) {
      try {
        chmodSync(file, this.mode);
      } catch {
        /* not ours to change, or no modes here */
      }
    }
  }

  get(): T {
    return this.data;
  }

  set(next: T): Promise<void> {
    this.data = next;
    const snapshot = JSON.stringify(next, null, 2);
    this.chain = this.chain.then(() => {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, snapshot, this.mode === undefined ? undefined : { mode: this.mode });
      renameSync(tmp, this.file);
    });
    return this.chain;
  }

  /** Mutate a copy and save it. */
  async update(fn: (draft: T) => T | void): Promise<T> {
    const draft = structuredClone(this.data);
    const result = fn(draft);
    const next = (result === undefined ? draft : result) as T;
    await this.set(next);
    return next;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// ---------------------------------------------------------------- tokens

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString("base64url");
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Short signed tokens between core and the gateway (they share the gateway token):
 * "<kind>.<expiry ms>.<nonce>.<hmac>". Used for staff sign-in links and the staff cookie.
 */
export function signToken(secret: string, kind: string, expiresAt: number, nonce = ""): string {
  const body = `${kind}.${expiresAt}.${nonce}`;
  return `${body}.${createHmac("sha256", `${secret}:${kind}`).update(body).digest("base64url")}`;
}

/** The token's expiry and nonce when it's ours, of this kind, and not expired. */
export function verifyToken(secret: string, kind: string, token: string | undefined, now = Date.now()): { expiresAt: number; nonce: string } | undefined {
  if (!token) return undefined;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== kind) return undefined;
  const [, exp, nonce, sig] = parts;
  const want = createHmac("sha256", `${secret}:${kind}`).update(`${kind}.${exp}.${nonce}`).digest("base64url");
  const expiresAt = Number(exp);
  if (!safeEqual(sig, want) || !(expiresAt > now)) return undefined;
  return { expiresAt, nonce };
}

/**
 * Box 0.31.0: the box's own screens (plugged-in screens, the virtual test TV) carry this
 * cookie. The broker sets it in its own Chromium for the venue's sites; the gateway checks
 * it, strips it, and tells apps x-bargames-screen (bg.screen(req)).
 */
export const SCREEN_COOKIE = "bg_screen";

/** Who a box screen is: what its cookie carries. */
export interface ScreenIdentity {
  id: string;
  name: string;
  touch: boolean;
  /** Box 0.38.0: the app view staff put on this screen (manifest "views"): only that app hears it. */
  view?: { app: string; id: string };
}

/**
 * The key screen cookies are signed with. Core and the broker share the broker token; the
 * gateway never gets that token, only this key (in its config from core).
 */
export function screenKey(brokerToken: string): string {
  return createHmac("sha256", brokerToken).update("bargames:screen-cookie").digest("base64url");
}

/** A screen cookie's value: a "screen" token whose nonce is the screen, as base64url JSON. */
export function signScreen(key: string, screen: ScreenIdentity, expiresAt: number): string {
  const nonce = Buffer.from(JSON.stringify({ id: screen.id, name: screen.name, touch: screen.touch, ...(screen.view ? { view: screen.view } : {}) })).toString("base64url");
  return signToken(key, "screen", expiresAt, nonce);
}

/** The screen behind a cookie, when it's signed with this key and not expired. */
export function verifyScreen(key: string | undefined, token: string | undefined, now = Date.now()): ScreenIdentity | undefined {
  if (!key) return undefined;
  const t = verifyToken(key, "screen", token, now);
  if (!t) return undefined;
  try {
    const v = JSON.parse(Buffer.from(t.nonce, "base64url").toString("utf8")) as Partial<ScreenIdentity>;
    if (typeof v.id !== "string" || !v.id) return undefined;
    const view = v.view && typeof v.view.app === "string" && typeof v.view.id === "string" ? { app: v.view.app, id: v.view.id } : undefined;
    return { id: v.id, name: typeof v.name === "string" && v.name ? v.name : v.id, touch: v.touch === true, ...(view ? { view } : {}) };
  } catch {
    return undefined;
  }
}

/** The venue-wide staff cookie (gateway-signed "staff" token): staff signed in to the box admin. */
export const STAFF_COOKIE = "bg_staff";
/** The box admin's session cookie (core). The gateway never passes it to a game. */
export const ADMIN_COOKIE = "bg_admin";
/** Staff cookies last as long as a box admin login. */
export const STAFF_TTL_MS = 12 * 3600e3;
/** One-time staff sign-in links (box admin → a game's admin) last this long. */
export const STAFF_LINK_TTL_MS = 2 * 60_000;

/**
 * Box 0.33.0: members. A member's browser carries this cookie after they open their member
 * link (a "member-link" token from core, good once, for MEMBER_LINK_TTL_MS). The cookie is
 * a "member" token whose nonce is the member's id; the gateway checks it, strips it and
 * tells apps x-bargames-member. A removed or blocked member stops being one at core, which
 * apps ask (bg.member), so the cookie needs no revocation list.
 */
export const MEMBER_COOKIE = "bg_member";
export const MEMBER_LINK_TTL_MS = 10 * 60_000;
export const MEMBER_TTL_MS = 180 * 24 * 3600_000;
const MEMBER_ID = /^[a-f0-9]{16}$/;

/** The member id inside a member link token (its nonce: the id, then a random part). */
export function memberOfLink(secret: string, token: string | undefined, now = Date.now()): { memberId: string; nonce: string; expiresAt: number } | undefined {
  const t = verifyToken(secret, "member-link", token, now);
  const memberId = t?.nonce.slice(0, 16);
  return t && memberId && MEMBER_ID.test(memberId) && t.nonce.length > 16 ? { memberId, nonce: t.nonce, expiresAt: t.expiresAt } : undefined;
}

export function signMember(secret: string, memberId: string, expiresAt: number): string {
  return signToken(secret, "member", expiresAt, memberId);
}

/** The member id behind a member cookie, when it's ours and not expired. */
export function verifyMember(secret: string, token: string | undefined, now = Date.now()): string | undefined {
  const t = verifyToken(secret, "member", token, now);
  return t && MEMBER_ID.test(t.nonce) ? t.nonce : undefined;
}

/** "Bearer xyz" → "xyz" */
export function bearer(header: string | string[] | undefined): string {
  const h = Array.isArray(header) ? header[0] : header;
  return h?.startsWith("Bearer ") ? h.slice(7) : "";
}

/** Loads a secret from env, else from <dataDir>/<name>, creating it once. */
export function persistentSecret(dataDir: string, name: string, envValue?: string): string {
  if (envValue) return envValue;
  const file = path.join(dataDir, name);
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    mkdirSync(dataDir, { recursive: true });
    const secret = randomToken(32);
    writeFileSync(file, secret, { mode: 0o600 });
    return secret;
  }
}

// ---------------------------------------------------------------- logging

type Level = "debug" | "info" | "warn" | "error";
const ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** JSON-lines logger (docker logs friendly). */
export function createLogger(service: string, level: Level = (process.env.LOG_LEVEL as Level) || "info") {
  const min = ORDER[level] ?? 20;
  const write = (lvl: Level, area: string, msg: string, extra?: Record<string, unknown>) => {
    if (ORDER[lvl] < min) return;
    const line = JSON.stringify({ t: new Date().toISOString(), lvl, svc: service, area, msg, ...extra });
    (lvl === "error" || lvl === "warn" ? process.stderr : process.stdout).write(line + "\n");
  };
  return {
    debug: (area: string, msg: string, extra?: Record<string, unknown>) => write("debug", area, msg, extra),
    info: (area: string, msg: string, extra?: Record<string, unknown>) => write("info", area, msg, extra),
    warn: (area: string, msg: string, extra?: Record<string, unknown>) => write("warn", area, msg, extra),
    error: (area: string, msg: string, extra?: Record<string, unknown>) => write("error", area, msg, extra),
  };
}
export type Logger = ReturnType<typeof createLogger>;

/** An error as a log field: message and stack only (never the request or anything attached to it). */
export function errorText(err: unknown): string {
  return err instanceof Error ? (err.stack ?? `${err.name}: ${err.message}`) : String(err);
}

/**
 * Box 0.15.1: a stray rejected promise is logged and the service keeps running; an
 * uncaught exception is logged and the process exits 1, so Docker restarts it clean.
 */
export function installCrashHandlers(log: Logger, exit: (code: number) => void = (c) => process.exit(c)): void {
  process.on("unhandledRejection", (reason) => log.error("process", "unhandled promise rejection (kept running)", { err: errorText(reason) }));
  process.on("uncaughtException", (err) => {
    log.error("process", "uncaught exception: exiting so Docker restarts the service", { err: errorText(err) });
    exit(1);
  });
}

// ---------------------------------------------------------------- env

export function envNum(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
}

// ---------------------------------------------------------------- core → gateway contract

import type { VenueContext, VenueInfo } from "@bargames/sdk";

export type RouteKind = "game" | "admin" | "hub";

export interface GatewayRoute {
  host: string;
  kind: RouteKind;
  gameId?: string;
  /** Upstream base URL (hub routes are rendered by the gateway and have none). */
  target?: string;
  enabled: boolean;
  /** Inject the venue theme stylesheet into HTML (level 0 games). */
  injectTheme: boolean;
  /**
   * Path routing (SDK 0.10.0): served under this prefix on `host` ("/bingo"). The gateway strips
   * it before proxying and puts it back on the game's redirects.
   */
  path?: string;
  /** Old address: answer every request with a redirect to this URL plus the request's path. */
  redirectTo?: string;
  /**
   * Box 0.33.0: only for people at the venue (its network, its public address, a whitelisted
   * one), even in open mode or with the PIN. Staff and guest hosts still get in.
   */
  onSite?: boolean;
  /** Box 0.35.0: closed outside the venue's business hours (GatewayConfig.venue.hours). Staff and guest hosts still get in. */
  openHoursOnly?: boolean;
  /** Box 0.35.0: minutes this app opens early / stays on late (with openHoursOnly). */
  hoursMargin?: { before?: number; after?: number };
}

export interface WhitelistEntry {
  cidr: string;
  label?: string;
  /** ISO time; expired entries are ignored. */
  expiresAt?: string;
}

export interface GatewayAccess {
  pinEnabled: boolean;
  pin: string;
  whitelist: WhitelistEntry[];
  /** Detect the venue's public IPv4 and IPv6 /64 automatically. */
  autoVenueIp: boolean;
  /** Extra venue ranges entered by hand. */
  venueCidrs: string[];
  /** Allow the admin host from anywhere (it still needs the admin login). */
  adminRemote: boolean;
  /** Open mode: anyone on the internet may play (the PIN still applies if on; the admin doesn't open). */
  open?: boolean;
}

export interface HubGame {
  id: string;
  displayName: string;
  tagline?: string;
  iconUrl?: string;
  url: string;
  enabled: boolean;
  /** "app": a menu or other app, listed apart from the games ("display" from 0.5.0 cores means the same). */
  kind?: "game" | "app" | "display";
  /** Its open venue/patron rooms (games list "Join" links). Undefined: unknown or not level 2+. */
  rooms?: HubRoom[];
  /** Box 0.33.0: listed only for visitors at the venue (see GatewayRoute.onSite). */
  onSite?: boolean;
  /** Box 0.35.0: listed only during business hours (see GatewayRoute.openHoursOnly). */
  openHoursOnly?: boolean;
  hoursMargin?: { before?: number; after?: number };
}

/** A room on the games list. joinUrl is set only when the game gave a joinPath. */
export interface HubRoom {
  code: string;
  players: number;
  title?: string;
  joinUrl?: string;
}

export interface GatewayConfig {
  boxVersion: string;
  /** Cloudflare zone; the PIN cookie is shared across its subdomains. */
  domain: string;
  venue: VenueInfo;
  routes: GatewayRoute[];
  access: GatewayAccess;
  /** Per-game venue context, keyed by game id; "_hub" for the landing page. */
  contexts: Record<string, VenueContext>;
  hub: { games: HubGame[] };
  /** No admin password yet: the landing page sends LAN visitors to first-run setup. */
  setupRequired: boolean;
  /** The admin UI's public URL (for redirects to setup). */
  adminUrl: string;
  /**
   * Box 0.15.1: staff cookies and sign-in links issued before this (ms) are refused. Set
   * when the admin password changes or staff "sign out everywhere". Absent or 0: never.
   */
  staffNotBefore?: number;
  /**
   * Box 0.19.0: guest staff links still good (core drops revoked, expired and signed-out
   * ones, so a revoke reaches the gateway at its next refresh).
   */
  guests?: GatewayGuest[];
  /** Box 0.31.0: checks the box screens' cookies (screenKey of the broker token). */
  screenKey?: string;
  /**
   * Box HTTPS (docs/HTTPS.md): the certificate for the direct HTTPS listener. `id` changes
   * with it, so the gateway reloads only then. Holds a private key: never log this config.
   */
  tls?: { cert: string; key: string; id: string };
}

/** A guest link the gateway honours: its cookie gives that one app's controls. */
export interface GatewayGuest {
  id: string;
  gameId: string;
  role: "host" | "cohost";
  label: string;
  /** ms */
  expiresAt: number;
  /** Where the link lands (the app's guests.path), relative to the app. */
  landing: string;
}

/** Box 0.19.0: guest cookies are per app: `${GUEST_COOKIE_PREFIX}<gameId>`. */
export const GUEST_COOKIE_PREFIX = "bg_guest_";

/**
 * Set by the gateway (value: the gateway token) on requests it forwards to core, so
 * core can trust the gateway's access decision (e.g. "local" for first-run setup).
 * Games can reach core directly, so the access header alone proves nothing.
 */
export const GATEWAY_PROOF_HEADER = "x-bargames-gateway";

// ---------------------------------------------------------------- box HTTPS (docs/HTTPS.md)

/** Exact name, or a one-level wildcard (*.example.com covers a.example.com, not a.b.example.com). */
export function tlsCovers(names: string[], host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return names.some((n) => {
    const name = n.toLowerCase();
    if (name === h) return true;
    if (!name.startsWith("*.")) return false;
    const dot = h.indexOf(".");
    return dot > 0 && h.slice(dot + 1) === name.slice(2);
  });
}

/** A certificate's DNS names (subject alternative names), lower case, from a PEM leaf or chain. */
export function certNames(certPem: string): string[] {
  const out: string[] = [];
  for (const part of (new X509Certificate(certPem).subjectAltName ?? "").split(/,\s*/)) {
    const m = /^DNS:(.+)$/.exec(part.trim());
    if (m) out.push(m[1].replace(/^"|"$/g, "").toLowerCase());
  }
  return [...new Set(out)];
}
