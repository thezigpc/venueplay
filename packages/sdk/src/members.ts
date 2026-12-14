// SDK 0.22.0 (box 0.33.0): venue members. The people who checked in at this venue: a phone
// number or an email, what they like to be called, visits, points, and links to the venue's
// POS. Members are optional everywhere: a game that never asks works as before, and a patron
// with no member record can play everything.
//
// Members belong to the box, not to an app. This file is the one implementation of the
// rules (what a valid number, name, handle or link is; how visits and points count): the
// box's core keeps a MemberBook on disk, and the mock box keeps one in memory, so an app
// sees the same behaviour in development as at the venue. Pure and browser-safe; no I/O.
//
// Who may do what:
//   "members": { "manage": true }  (apps; the venue approves it) → bg.members.*: everything.
//   "members": { "read": true }    (apps and games) → bg.member(req): the member behind a
//                                   request, as a MemberPublic (a display name, never a
//                                   number, an email or a first name they didn't choose to show).
//   integration permission "members" (POS connectors: Clover, Square…) → the member's
//                                   name and contact, and its own link on the member.
//
// Phone numbers and emails are personal data: never log one, never put one in an event.

/** Consent to be contacted. "pending": asked, not yet confirmed. */
export type ContactConsent = "none" | "pending" | "yes";
/** @deprecated the 0.21 name. */
export type SmsConsent = ContactConsent;

export interface MemberConsent {
  sms: { status: ContactConsent; at: string | null };
  email: { status: ContactConsent; at: string | null };
}

/**
 * A member's record at another system (a POS customer), kept by the connector that made it.
 * One per connector: the key in Member.links is the connector's module id ("clover").
 */
export interface MemberLink {
  /** The other system's id for this person (a Clover customer id). */
  externalId: string;
  /** ISO time the connector linked them. */
  linkedAt: string;
  /** Free text from the connector for staff ("Tab open", "Customer #1042"); never a secret. */
  note?: string;
}

/** One change to a member's points. */
export interface PointsEntry {
  at: string;
  /** Positive: earned. Negative: spent or taken back. */
  delta: number;
  note?: string;
  /** Who did it: a module id, or "staff". */
  by: string;
}

/** A member's PIN as stored: never the PIN itself. See hashPin(). */
export interface PinRecord {
  salt: string;
  hash: string;
  iterations: number;
}

export interface Member {
  /** 16 hex characters. Opaque: safe in logs and events. */
  id: string;
  /** E.164, e.g. "+18285550142". A member has a phone, an email, or both. */
  phone?: string;
  /** Lower case. */
  email?: string;
  /** "" when the patron skipped it. */
  firstName: string;
  /** What they like to be called ("Big Mike"). Not unique. Games show it (see displayName). */
  nickname?: string;
  /** A gamer handle, unique at the venue (any case). */
  handle?: string;
  firstSeen: string;
  lastSeen: string;
  visitCount: number;
  consent: MemberConsent;
  /** Month and day only: enough for a birthday reward, no date of birth. */
  birthday?: { month: number; day: number };
  /** Staff saw ID. When, never what it said. */
  ageChecked?: { at: string };
  /** Reward points: never below zero. */
  points: number;
  /** The last 50 changes to `points`, newest last. */
  pointsLog?: PointsEntry[];
  /** For staff only ("Tips well", "Ask before karaoke"). */
  note?: string;
  /** For staff: "regular", "vip", "league". Lower case, at most 12. */
  tags?: string[];
  /** For boards and patron apps: a color (#rrggbb) and a short icon (an emoji). */
  avatar?: { color?: string; icon?: string };
  /** Blocked members can't check in and aren't members to apps. The record stays. */
  blocked?: { at: string; reason?: string };
  /** "en", "es", "pt-BR". */
  language?: string;
  /** Anything else the member told the venue (favourite drink…). Small text values. */
  profile?: Record<string, string>;
  /** POS and other connectors' records for this member, by connector id. */
  links?: Record<string, MemberLink>;
  /** An optional PIN the member chose, hashed. Never sent to any app: see memberView(). */
  pin?: PinRecord;
}

/** A member as apps and connectors with full access see it: everything but the PIN. */
export type MemberView = Omit<Member, "pin"> & { hasPin: boolean };

/** What an app with only "read" learns about the member behind a request. */
export interface MemberPublic {
  memberId: string;
  /** The nickname, else the handle, else the first name, else "Member". */
  displayName: string;
  handle?: string;
  avatar?: { color?: string; icon?: string };
  /** Checked in since the venue's day began (4 AM local). */
  checkedInRecently: boolean;
  /** SDK 0.24.0: the last check-in (ISO). Absent: never checked in (or an older box). */
  lastVisitAt?: string;
}

/**
 * SDK 0.34.0: what an app with "lookup" learns when staff type a member's phone or email.
 * Enough to put something on the right person's record, and nothing to copy a list from.
 */
export interface MemberLookup {
  memberId: string;
  /** The nickname, else the handle, else the first name, else "Member". */
  displayName: string;
  /** Only when the lookup was by phone: that number with all but the last digits hidden. */
  maskedPhone?: string;
  /** Checked in since the venue's day began (4 AM local). */
  checkedInRecently: boolean;
}

/** Lookups one app may make: 30 a minute, and 20 that find nobody in 10 minutes. */
export const LOOKUP_PER_MINUTE = 30;
export const LOOKUP_MISSES = 20;
export const LOOKUP_MISS_WINDOW_MS = 10 * 60_000;

/**
 * SDK 0.34.0: keeps a lookup from being used to walk the member list. Staff typing numbers
 * never get near these limits; a loop of guesses does. In memory, per app.
 */
export class LookupLimiter {
  private seen = new Map<string, { all: number[]; miss: number[] }>();

  private of(who: string, now: number): { all: number[]; miss: number[] } {
    const e = this.seen.get(who) ?? { all: [], miss: [] };
    e.all = e.all.filter((t) => t > now - 60_000);
    e.miss = e.miss.filter((t) => t > now - LOOKUP_MISS_WINDOW_MS);
    this.seen.set(who, e);
    return e;
  }

  /** Counts one lookup by `who`; throws MemberError 429 when it's one too many. */
  ask(who: string, now = Date.now()): void {
    const e = this.of(who, now);
    if (e.all.length >= LOOKUP_PER_MINUTE || e.miss.length >= LOOKUP_MISSES) throw new MemberError(429, "Too many member lookups. Try again in a few minutes.");
    e.all.push(now);
  }

  /** A lookup that found nobody. */
  missed(who: string, now = Date.now()): void {
    this.of(who, now).miss.push(now);
  }
}

export interface MemberQuery {
  /** The number's last digits ("0142"). */
  digits?: string;
  /** Part of the first name, nickname, handle or email, any case. */
  name?: string;
  tag?: string;
}

/** undefined: leave it. null (where allowed): clear it. */
export interface MemberPatch {
  /** Changing a phone or email to one another member has: 409. A member keeps at least one. */
  phone?: string | null;
  email?: string | null;
  firstName?: string;
  /** "" clears it. */
  nickname?: string;
  handle?: string | null;
  consent?: Partial<MemberConsent>;
  birthday?: { month: number; day: number } | null;
  ageChecked?: boolean;
  note?: string;
  tags?: string[];
  avatar?: { color?: string; icon?: string } | null;
  blocked?: boolean | { reason?: string };
  language?: string | null;
  /** Merged into the profile; a null value removes that key. */
  profile?: Record<string, string | null>;
}

/** What changed, for whoever keeps the book (core tells connectors; the mock box prints it). */
export type MemberChange =
  | { type: "created"; member: Member }
  | { type: "updated"; member: Member }
  | { type: "visit"; member: Member; visit: number }
  | { type: "points"; member: Member; entry: PointsEntry }
  | { type: "removed"; memberId: string };

export class MemberError extends Error {
  constructor(
    /** HTTP-style: 400 bad input, 403 blocked, 404 no such member, 409 taken or not enough points. */
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const ID = /^[a-f0-9]{16}$/;
const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL = /^[^\s@<>"]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;
const HANDLE = /^[A-Za-z0-9][A-Za-z0-9_]{2,19}$/;
const PROFILE_KEY = /^[a-z][a-zA-Z0-9]{0,23}$/;
const CONNECTOR = /^[a-z][a-z0-9-]{1,31}$/;
const TAG = /^[a-z0-9][a-z0-9-]{0,23}$/;
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Z]{2})?$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const PIN = /^\d{4,8}$/;
const MAX_PROFILE_KEYS = 12;
const MAX_TAGS = 12;
const MAX_POINTS_LOG = 50;
const MAX_POINTS = 10_000_000;
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const PIN_ITERATIONS = 120_000;

export const isMemberId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
export const isE164 = (v: unknown): v is string => typeof v === "string" && E164.test(v);
/** 3-20 letters, digits and _, starting with a letter or digit. */
export const isHandle = (v: unknown): v is string => typeof v === "string" && HANDLE.test(v);
/** 4-8 digits. */
export const isPin = (v: unknown): v is string => typeof v === "string" && PIN.test(v);

/** An email as stored (trimmed, lower case), or undefined when it isn't one. */
export function cleanEmail(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const e = v.trim().toLowerCase();
  return e.length <= 254 && EMAIL.test(e) ? e : undefined;
}

const oneLine = (v: unknown, max: number): string => (typeof v === "string" ? v.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

/** A first name as stored: one line, at most 40 characters; "" when there's none. */
export const cleanFirstName = (v: unknown): string => oneLine(v, 40);

/** "(•••) •••-0142": how a number is shown until staff ask to see it. */
export function maskPhone(phone: string): string {
  return `(•••) •••-${phone.slice(-4)}`;
}

/** "s•••@example.com". */
export function maskEmail(email: string): string {
  const at = email.indexOf("@");
  return at < 1 ? "•••" : `${email[0]}•••${email.slice(at)}`;
}

/** What games show for a member: the nickname, else the handle, else the first name. */
export function displayName(m: Pick<Member, "nickname" | "handle" | "firstName">): string {
  return m.nickname || m.handle || m.firstName || "Member";
}

/** The member without the PIN, for apps and connectors with full access. */
export function memberView(m: Member): MemberView {
  const { pin, ...rest } = m;
  return { ...rest, hasPin: Boolean(pin) };
}

// ---------------------------------------------------------------- PIN (hashed; async)

const b64 = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
const unb64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function derive(pin: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await globalThis.crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await globalThis.crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations }, key, 256));
}

/** What to store for a PIN (4-8 digits): a salted PBKDF2 hash. A PIN is short, so the box also limits guesses. */
export async function hashPin(pin: string): Promise<PinRecord> {
  if (!isPin(pin)) throw new MemberError(400, "pin: 4-8 digits");
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return { salt: b64(salt), hash: b64(await derive(pin, salt, PIN_ITERATIONS)), iterations: PIN_ITERATIONS };
}

/** True when `pin` is the one behind `record`. Compares in constant time. */
export async function checkPin(record: PinRecord | undefined, pin: unknown): Promise<boolean> {
  if (!record || !isPin(pin)) return false;
  try {
    const want = unb64(record.hash);
    const got = await derive(pin, unb64(record.salt), record.iterations);
    if (want.length !== got.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= want[i] ^ got[i];
    return diff === 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- cleaning

function cleanOneConsent(raw: unknown): { status: ContactConsent; at: string | null } {
  const c = raw as { status?: unknown; at?: unknown } | null | undefined;
  const status = c?.status === "pending" || c?.status === "yes" ? c.status : "none";
  return { status, at: status !== "none" && typeof c?.at === "string" && !Number.isNaN(Date.parse(c.at)) ? c.at : null };
}

function cleanConsent(raw: unknown): MemberConsent {
  const c = raw as { sms?: unknown; email?: unknown } | null | undefined;
  return { sms: cleanOneConsent(c?.sms), email: cleanOneConsent(c?.email) };
}

const isoOr = (v: unknown, fallback: string): string => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : fallback);

function cleanProfile(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_PROFILE_KEYS) break;
    if (!PROFILE_KEY.test(k)) continue;
    const text = oneLine(v, 120);
    if (text) out[k] = text;
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanLink(raw: unknown): MemberLink | undefined {
  const l = raw as Partial<MemberLink> | null | undefined;
  if (!l || typeof l.externalId !== "string" || !l.externalId.trim() || l.externalId.length > 128) return undefined;
  const note = oneLine(l.note, 80);
  return { externalId: l.externalId.trim(), linkedAt: isoOr(l.linkedAt, new Date().toISOString()), ...(note ? { note } : {}) };
}

function cleanLinks(raw: unknown): Record<string, MemberLink> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, MemberLink> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const link = CONNECTOR.test(k) ? cleanLink(v) : undefined;
    if (link) out[k] = link;
  }
  return Object.keys(out).length ? out : undefined;
}

function cleanBirthday(raw: unknown): { month: number; day: number } | undefined {
  const b = raw as { month?: unknown; day?: unknown } | null | undefined;
  const month = Number(b?.month);
  const day = Number(b?.day);
  return Number.isInteger(month) && month >= 1 && month <= 12 && Number.isInteger(day) && day >= 1 && day <= DAYS[month - 1] ? { month, day } : undefined;
}

function cleanTags(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tags = [...new Set(raw.map((t) => (typeof t === "string" ? t.trim().toLowerCase().replace(/\s+/g, "-") : "")).filter((t) => TAG.test(t)))].slice(0, MAX_TAGS);
  return tags.length ? tags : undefined;
}

function cleanAvatar(raw: unknown): { color?: string; icon?: string } | undefined {
  const a = raw as { color?: unknown; icon?: unknown } | null | undefined;
  if (!a || typeof a !== "object") return undefined;
  const color = typeof a.color === "string" && HEX_COLOR.test(a.color) ? a.color.toLowerCase() : undefined;
  // An emoji can be several code points; 16 UTF-16 units holds any one of them.
  const icon = oneLine(a.icon, 16);
  return color || icon ? { ...(color ? { color } : {}), ...(icon ? { icon } : {}) } : undefined;
}

function cleanPointsLog(raw: unknown): PointsEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: PointsEntry[] = [];
  for (const e of raw as Partial<PointsEntry>[]) {
    if (!e || !Number.isInteger(e.delta) || e.delta === 0 || typeof e.at !== "string" || Number.isNaN(Date.parse(e.at))) continue;
    const note = oneLine(e.note, 80);
    out.push({ at: e.at, delta: e.delta as number, ...(note ? { note } : {}), by: oneLine(e.by, 32) || "staff" });
  }
  return out.length ? out.slice(-MAX_POINTS_LOG) : undefined;
}

function cleanPinRecord(raw: unknown): PinRecord | undefined {
  const p = raw as Partial<PinRecord> | null | undefined;
  return p && typeof p.salt === "string" && typeof p.hash === "string" && Number.isInteger(p.iterations) && (p.iterations as number) >= 1000 ? { salt: p.salt, hash: p.hash, iterations: p.iterations as number } : undefined;
}

function newId(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A stored record, checked. undefined when it can't be a member (no id; neither a number nor an email). */
export function memberFromStored(raw: unknown, now = Date.now()): Member | undefined {
  const m = raw as Partial<Member> | null | undefined;
  if (!m || !isMemberId(m.id)) return undefined;
  const phone = isE164(m.phone) ? m.phone : undefined;
  const email = cleanEmail(m.email);
  if (!phone && !email) return undefined;
  const firstSeen = isoOr(m.firstSeen, new Date(now).toISOString());
  const nickname = oneLine(m.nickname, 24);
  const birthday = cleanBirthday(m.birthday);
  const note = oneLine(m.note, 200);
  const tags = cleanTags(m.tags);
  const avatar = cleanAvatar(m.avatar);
  const profile = cleanProfile(m.profile);
  const links = cleanLinks(m.links);
  const pointsLog = cleanPointsLog(m.pointsLog);
  const pin = cleanPinRecord(m.pin);
  const reason = oneLine(m.blocked?.reason, 120);
  return {
    id: m.id,
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    firstName: cleanFirstName(m.firstName),
    ...(nickname ? { nickname } : {}),
    ...(isHandle(m.handle) ? { handle: m.handle } : {}),
    firstSeen,
    lastSeen: isoOr(m.lastSeen, firstSeen),
    visitCount: Number.isInteger(m.visitCount) && (m.visitCount as number) >= 0 ? (m.visitCount as number) : 0,
    consent: cleanConsent(m.consent),
    ...(birthday ? { birthday } : {}),
    ...(m.ageChecked && typeof m.ageChecked.at === "string" && !Number.isNaN(Date.parse(m.ageChecked.at)) ? { ageChecked: { at: m.ageChecked.at } } : {}),
    points: Number.isInteger(m.points) && (m.points as number) >= 0 ? Math.min(m.points as number, MAX_POINTS) : 0,
    ...(pointsLog ? { pointsLog } : {}),
    ...(note ? { note } : {}),
    ...(tags ? { tags } : {}),
    ...(avatar ? { avatar } : {}),
    ...(m.blocked ? { blocked: { at: isoOr(m.blocked.at, new Date(now).toISOString()), ...(reason ? { reason } : {}) } } : {}),
    ...(typeof m.language === "string" && LANGUAGE.test(m.language) ? { language: m.language } : {}),
    ...(profile ? { profile } : {}),
    ...(links ? { links } : {}),
    ...(pin ? { pin } : {}),
  };
}

// ---------------------------------------------------------------- the book

/**
 * Every member of one venue, in memory. Whoever owns it saves `toJSON()` after each change
 * (`onChange` says when) and loads it back with `new MemberBook(stored)`.
 */
/** SDK 0.23.0: how many members one getMany may ask for. */
export const MAX_MANY = 500;
/** SDK 0.23.0: how far back a replayed check-in may be dated. */
export const MAX_VISIT_AGE_MS = 7 * 24 * 60 * 60_000;

/**
 * SDK 0.23.0: the time of a replayed check-in (`recordVisit`'s `at`: an ISO time or
 * milliseconds). Undefined: now. Throws 400 for one in the future or older than a week.
 */
export function visitTime(at: unknown, now = Date.now()): number | undefined {
  if (at === undefined || at === null || at === "") return undefined;
  const t = typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : NaN;
  if (!Number.isFinite(t)) throw new MemberError(400, "at: an ISO time or milliseconds");
  if (t > now + 60_000) throw new MemberError(400, "at: a check-in can't be in the future");
  if (t < now - MAX_VISIT_AGE_MS) throw new MemberError(400, "at: a check-in can be replayed for a week, no longer");
  return Math.min(t, now);
}

export class MemberBook {
  private byId = new Map<string, Member>();
  private byPhone = new Map<string, Member>();
  private byEmail = new Map<string, Member>();
  private byHandle = new Map<string, Member>();

  constructor(
    stored?: unknown,
    private readonly onChange: (change: MemberChange) => void = () => undefined,
  ) {
    const list = stored && typeof stored === "object" ? (stored as { members?: unknown }).members : undefined;
    for (const raw of Array.isArray(list) ? list : []) {
      const m = memberFromStored(raw);
      if (!m || this.byId.has(m.id)) continue;
      // A number, email or handle two records claim stays with the first.
      if (m.phone && this.byPhone.has(m.phone)) delete m.phone;
      if (m.email && this.byEmail.has(m.email)) delete m.email;
      if (!m.phone && !m.email) continue;
      if (m.handle && this.byHandle.has(m.handle.toLowerCase())) delete m.handle;
      this.index(m);
    }
  }

  private index(m: Member): void {
    this.byId.set(m.id, m);
    if (m.phone) this.byPhone.set(m.phone, m);
    if (m.email) this.byEmail.set(m.email, m);
    if (m.handle) this.byHandle.set(m.handle.toLowerCase(), m);
  }

  private need(id: string): Member {
    const m = this.byId.get(id);
    if (!m) throw new MemberError(404, "no such member");
    return m;
  }

  toJSON(): { members: Member[] } {
    return { members: [...this.byId.values()] };
  }

  count(): number {
    return this.byId.size;
  }

  get(id: string): Member | undefined {
    return this.byId.get(id);
  }

  findByPhone(phone: string): Member | undefined {
    return this.byPhone.get(phone);
  }

  findByEmail(email: string): Member | undefined {
    const e = cleanEmail(email);
    return e ? this.byEmail.get(e) : undefined;
  }

  findByHandle(handle: string): Member | undefined {
    return this.byHandle.get(handle.toLowerCase());
  }

  /** By whichever is given; a phone wins when both are and they're different people. */
  find(by: { phone?: string; email?: string }): Member | undefined {
    return (by.phone ? this.findByPhone(by.phone) : undefined) ?? (by.email ? this.findByEmail(by.email) : undefined);
  }

  /** Everyone, most recently seen first. */
  list(): Member[] {
    return [...this.byId.values()].sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
  }

  /**
   * A new member with no visits yet: a phone, an email, or both. The same number or email
   * again answers the member it already is (and fills in the other one if it was missing).
   */
  create(input: { phone?: string; email?: string; firstName?: string; nickname?: string }, at = Date.now()): Member {
    const phone = input?.phone === undefined || input.phone === "" ? undefined : input.phone;
    const email = input?.email === undefined || input.email === "" ? undefined : cleanEmail(input.email);
    if (phone !== undefined && !isE164(phone)) throw new MemberError(400, 'phone: an E.164 number like "+18285550142"');
    if (input?.email && !email) throw new MemberError(400, "email: not an email address");
    if (!phone && !email) throw new MemberError(400, "a member needs a phone number or an email");
    const existing = this.find({ phone, email });
    if (existing) {
      let changed = false;
      if (phone && !existing.phone && !this.byPhone.has(phone)) {
        existing.phone = phone;
        this.byPhone.set(phone, existing);
        changed = true;
      }
      if (email && !existing.email && !this.byEmail.has(email)) {
        existing.email = email;
        this.byEmail.set(email, existing);
        changed = true;
      }
      if (changed) this.onChange({ type: "updated", member: existing });
      return existing;
    }
    const when = new Date(at).toISOString();
    let id = newId();
    while (this.byId.has(id)) id = newId();
    const nickname = oneLine(input.nickname, 24);
    const member: Member = {
      id,
      ...(phone ? { phone } : {}),
      ...(email ? { email } : {}),
      firstName: cleanFirstName(input.firstName),
      ...(nickname ? { nickname } : {}),
      firstSeen: when,
      lastSeen: when,
      visitCount: 0,
      consent: cleanConsent(undefined),
      points: 0,
    };
    this.index(member);
    this.onChange({ type: "created", member });
    return member;
  }

  update(id: string, patch: MemberPatch, at = Date.now()): Member {
    const m = this.need(id);
    const p = (patch ?? {}) as MemberPatch;
    // Check everything that can fail before changing anything.
    const phone = p.phone === undefined ? m.phone : p.phone === null || p.phone === "" ? undefined : p.phone;
    const email = p.email === undefined ? m.email : p.email === null || p.email === "" ? undefined : cleanEmail(p.email);
    if (phone !== undefined && !isE164(phone)) throw new MemberError(400, 'phone: an E.164 number like "+18285550142"');
    if (p.email && !email) throw new MemberError(400, "email: not an email address");
    if (!phone && !email) throw new MemberError(400, "a member needs a phone number or an email");
    if (phone && this.byPhone.get(phone) && this.byPhone.get(phone) !== m) throw new MemberError(409, "Another member has that number.");
    if (email && this.byEmail.get(email) && this.byEmail.get(email) !== m) throw new MemberError(409, "Another member has that email.");
    if (p.handle !== undefined && p.handle !== null) {
      if (!isHandle(p.handle)) throw new MemberError(400, "handle: 3-20 letters, digits and _");
      const taken = this.byHandle.get(p.handle.toLowerCase());
      if (taken && taken !== m) throw new MemberError(409, "That handle is taken.");
    }
    if (p.birthday !== undefined && p.birthday !== null && !cleanBirthday(p.birthday)) throw new MemberError(400, "birthday: { month: 1-12, day }");
    if (p.language !== undefined && p.language !== null && !(typeof p.language === "string" && LANGUAGE.test(p.language))) throw new MemberError(400, 'language: like "en" or "pt-BR"');

    if (phone !== m.phone) {
      if (m.phone) this.byPhone.delete(m.phone);
      if (phone) {
        m.phone = phone;
        this.byPhone.set(phone, m);
      } else delete m.phone;
    }
    if (email !== m.email) {
      if (m.email) this.byEmail.delete(m.email);
      if (email) {
        m.email = email;
        this.byEmail.set(email, m);
      } else delete m.email;
    }
    if (p.firstName !== undefined) m.firstName = cleanFirstName(p.firstName);
    if (p.nickname !== undefined) {
      const nick = oneLine(p.nickname, 24);
      if (nick) m.nickname = nick;
      else delete m.nickname;
    }
    if (p.handle !== undefined) {
      if (m.handle) this.byHandle.delete(m.handle.toLowerCase());
      if (p.handle === null) delete m.handle;
      else {
        m.handle = p.handle;
        this.byHandle.set(p.handle.toLowerCase(), m);
      }
    }
    if (p.consent !== undefined && p.consent !== null) {
      if (p.consent.sms !== undefined) m.consent.sms = cleanOneConsent(p.consent.sms);
      if (p.consent.email !== undefined) m.consent.email = cleanOneConsent(p.consent.email);
    }
    if (p.birthday !== undefined) {
      if (p.birthday === null) delete m.birthday;
      else m.birthday = cleanBirthday(p.birthday)!;
    }
    if (p.ageChecked !== undefined) {
      if (p.ageChecked) m.ageChecked ??= { at: new Date(at).toISOString() };
      else delete m.ageChecked;
    }
    if (p.note !== undefined) {
      const note = oneLine(p.note, 200);
      if (note) m.note = note;
      else delete m.note;
    }
    if (p.tags !== undefined) {
      const tags = cleanTags(p.tags);
      if (tags) m.tags = tags;
      else delete m.tags;
    }
    if (p.avatar !== undefined) {
      const avatar = p.avatar === null ? undefined : cleanAvatar(p.avatar);
      if (avatar) m.avatar = avatar;
      else delete m.avatar;
    }
    if (p.blocked !== undefined) {
      if (!p.blocked) delete m.blocked;
      else {
        const reason = oneLine(typeof p.blocked === "object" ? p.blocked.reason : "", 120);
        m.blocked = { at: m.blocked?.at ?? new Date(at).toISOString(), ...(reason ? { reason } : {}) };
      }
    }
    if (p.language !== undefined) {
      if (p.language === null) delete m.language;
      else m.language = p.language;
    }
    if (p.profile !== undefined && p.profile !== null && typeof p.profile === "object") {
      const merged: Record<string, unknown> = { ...(m.profile ?? {}) };
      for (const [k, v] of Object.entries(p.profile)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      const profile = cleanProfile(merged);
      if (profile) m.profile = profile;
      else delete m.profile;
    }
    this.onChange({ type: "updated", member: m });
    return m;
  }

  /** The members with these ids, in the order asked; unknown ids are left out. */
  getMany(ids: unknown): Member[] {
    if (!Array.isArray(ids) || ids.length > MAX_MANY) throw new MemberError(400, `ids: a list of at most ${MAX_MANY} member ids`);
    const out: Member[] = [];
    const had = new Set<string>();
    for (const id of ids) {
      const m = typeof id === "string" && !had.has(id) ? this.byId.get(id) : undefined;
      if (m) out.push(m), had.add(m.id);
    }
    return out;
  }

  /** One more visit: bumps visitCount and lastSeen. A blocked member can't check in (403). */
  recordVisit(id: string, at = Date.now()): Member {
    const m = this.need(id);
    if (m.blocked) throw new MemberError(403, "This member is blocked.");
    m.visitCount += 1;
    // A check-in replayed later (SDK 0.23.0) never moves lastSeen back.
    const when = new Date(at).toISOString();
    if (when > m.lastSeen) m.lastSeen = when;
    this.onChange({ type: "visit", member: m, visit: m.visitCount });
    return m;
  }

  /** Adds (or with a negative delta, takes) points. The balance never goes below zero (409). */
  award(id: string, input: { points: number; note?: string }, by: string, at = Date.now()): Member {
    const m = this.need(id);
    const delta = input?.points;
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 100_000) throw new MemberError(400, "points: a whole number, not 0, at most 100000 either way");
    if (m.points + delta < 0) throw new MemberError(409, `Not enough points (${m.points}).`);
    m.points = Math.min(MAX_POINTS, m.points + delta);
    const note = oneLine(input.note, 80);
    const entry: PointsEntry = { at: new Date(at).toISOString(), delta, ...(note ? { note } : {}), by: oneLine(by, 32) || "staff" };
    m.pointsLog = [...(m.pointsLog ?? []), entry].slice(-MAX_POINTS_LOG);
    this.onChange({ type: "points", member: m, entry });
    return m;
  }

  /** Stores a PIN's hash (from hashPin), or removes the PIN with null. */
  setPin(id: string, record: PinRecord | null): Member {
    const m = this.need(id);
    if (record === null) delete m.pin;
    else {
      const clean = cleanPinRecord(record);
      if (!clean) throw new MemberError(400, "pin: a record from hashPin()");
      m.pin = clean;
    }
    this.onChange({ type: "updated", member: m });
    return m;
  }

  /** Most recently seen first. An empty query lists everyone. */
  search(query: MemberQuery = {}, limit = 50): { total: number; members: Member[] } {
    const digits = typeof query.digits === "string" ? query.digits.replace(/\D/g, "") : "";
    const name = typeof query.name === "string" ? query.name.trim().toLowerCase() : "";
    const tag = typeof query.tag === "string" ? query.tag.trim().toLowerCase() : "";
    const hits = this.list().filter(
      (m) =>
        (!digits || Boolean(m.phone?.endsWith(digits))) &&
        (!name || [m.firstName, m.nickname ?? "", m.handle ?? "", m.email ?? ""].some((v) => v.toLowerCase().includes(name))) &&
        (!tag || Boolean(m.tags?.includes(tag))),
    );
    return { total: hits.length, members: hits.slice(0, Math.max(1, Math.min(500, Math.floor(limit) || 50))) };
  }

  remove(id: string): boolean {
    const m = this.byId.get(id);
    if (!m) return false;
    this.byId.delete(id);
    if (m.phone) this.byPhone.delete(m.phone);
    if (m.email) this.byEmail.delete(m.email);
    if (m.handle) this.byHandle.delete(m.handle.toLowerCase());
    this.onChange({ type: "removed", memberId: id });
    return true;
  }

  /**
   * Records from somewhere else (an app that kept its own members before the box did). A
   * number or email the book already has keeps the book's record, with the earlier
   * firstSeen, the later lastSeen and the larger visitCount. Ids are kept when they're free.
   */
  import(records: unknown[]): { added: number; merged: number; skipped: number } {
    const out = { added: 0, merged: 0, skipped: 0 };
    for (const raw of Array.isArray(records) ? records : []) {
      const r = raw as Partial<Member> | null;
      const m = memberFromStored(r && !isMemberId(r.id) ? { ...r, id: newId() } : r);
      if (!m) {
        out.skipped++;
        continue;
      }
      const mine = this.find({ phone: m.phone, email: m.email });
      if (mine) {
        if (m.firstSeen < mine.firstSeen) mine.firstSeen = m.firstSeen;
        if (m.lastSeen > mine.lastSeen) mine.lastSeen = m.lastSeen;
        mine.visitCount = Math.max(mine.visitCount, m.visitCount);
        if (!mine.firstName) mine.firstName = m.firstName;
        if (mine.consent.sms.status === "none") mine.consent.sms = m.consent.sms;
        if (mine.consent.email.status === "none") mine.consent.email = m.consent.email;
        out.merged++;
        this.onChange({ type: "updated", member: mine });
        continue;
      }
      if (this.byId.has(m.id)) m.id = newId();
      if (m.handle && this.byHandle.has(m.handle.toLowerCase())) delete m.handle;
      // Links, points and PINs are this box's to make.
      delete m.links;
      delete m.pin;
      delete m.pointsLog;
      m.points = 0;
      this.index(m);
      out.added++;
      this.onChange({ type: "created", member: m });
    }
    return out;
  }

  /** A connector's own link on a member (its customer id over there). null removes it. */
  setLink(id: string, connector: string, link: { externalId: string; note?: string } | null, at = Date.now()): Member {
    const m = this.need(id);
    if (!CONNECTOR.test(connector)) throw new MemberError(400, "connector: a module id");
    const links = { ...(m.links ?? {}) };
    if (link === null) delete links[connector];
    else {
      const clean = cleanLink({ ...link, linkedAt: new Date(at).toISOString() });
      if (!clean) throw new MemberError(400, "link: { externalId, note? }");
      links[connector] = clean;
    }
    if (Object.keys(links).length) m.links = links;
    else delete m.links;
    this.onChange({ type: "updated", member: m });
    return m;
  }

  /** The member a connector linked to this id of its own, if any. */
  findByLink(connector: string, externalId: string): Member | undefined {
    for (const m of this.byId.values()) if (m.links?.[connector]?.externalId === externalId) return m;
    return undefined;
  }

  /**
   * SDK 0.34.0: one member by a phone or an email, for an app with "lookup". Undefined for
   * nobody and for a blocked member. `since`: when the venue's day began.
   */
  lookup(by: { phone?: string; email?: string }, since: Date): MemberLookup | undefined {
    const byPhone = by.phone ? this.findByPhone(by.phone) : undefined;
    const m = byPhone ?? (by.email ? this.findByEmail(by.email) : undefined);
    if (!m || m.blocked) return undefined;
    return {
      memberId: m.id,
      displayName: displayName(m),
      ...(byPhone && m.phone ? { maskedPhone: maskPhone(m.phone) } : {}),
      checkedInRecently: m.visitCount > 0 && Date.parse(m.lastSeen) >= since.getTime(),
    };
  }

  /** What a "read" app may know; undefined for a blocked member. `since`: when the venue's day began. */
  publicView(m: Member, since: Date): MemberPublic | undefined {
    if (m.blocked) return undefined;
    return {
      memberId: m.id,
      displayName: displayName(m),
      ...(m.handle ? { handle: m.handle } : {}),
      ...(m.avatar ? { avatar: m.avatar } : {}),
      checkedInRecently: m.visitCount > 0 && Date.parse(m.lastSeen) >= since.getTime(),
      ...(m.visitCount > 0 ? { lastVisitAt: m.lastSeen } : {}),
    };
  }
}
