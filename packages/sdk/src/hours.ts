// SDK 0.24.0: the venue's business hours (Venue settings in the box admin) and one helper,
// venueOpen(), so every app agrees on when the venue is open. Pure and browser-safe.
//
// Times are wall-clock "HH:MM" in the venue's time zone (ctx.venue.timezone). A close time
// at or before the open time is past midnight (18:00-02:00), so open == close means open
// around the clock. null: closed that day.

export type Weekday = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";
export const WEEKDAYS: readonly Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export interface DayHours {
  /** "HH:MM", 24-hour */
  open: string;
  /** "HH:MM", 24-hour; at or before `open` = the next day. */
  close: string;
}

/** One row per weekday; null = closed that day. */
export type VenueHours = Record<Weekday, DayHours | null>;

/**
 * One date that runs differently (a holiday, a late night, an early close). `date`: the
 * local date the business day starts on ("2026-12-31" for New Year's Eve into the 1st).
 * hours null: closed that day.
 */
export interface SpecialHours {
  date: string;
  hours: DayHours | null;
  /** "New Year's Eve" (staff only; at most 60 characters) */
  note?: string;
}

/** Widen the hours for one app: on `before` minutes early, still on `after` minutes past closing. */
export interface HoursMargin {
  before?: number;
  after?: number;
}

/** Margins are capped at 12 hours. */
export const MAX_HOURS_MARGIN_MIN = 720;
/** Special dates kept: today onward, at most this many. */
export const MAX_SPECIAL_HOURS = 60;

export interface VenueOpenState {
  /** false: the venue hasn't set hours or a time zone (or the box is older): open is false then. */
  known: boolean;
  /**
   * Why `known` is false: "not-set" (no hours), "no-timezone", "unsupported" (an older box,
   * or not on a box: ctx.venue.hoursSupported isn't true).
   */
  why?: "not-set" | "no-timezone" | "unsupported";
  open: boolean;
  /** While closed: when it opens next (ISO). Absent when it never opens in the next week. */
  opensAt?: string;
  /** While open: when it closes (ISO). Absent when it never closes in the next week. */
  closesAt?: string;
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Why `x` isn't a VenueHours, or undefined when it is. */
export function hoursError(x: unknown): string | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return "hours: one entry per weekday (sun…sat)";
  for (const k of Object.keys(x)) if (!(WEEKDAYS as readonly string[]).includes(k)) return `hours: "${k}" isn't a weekday (sun, mon, tue, wed, thu, fri, sat)`;
  for (const d of WEEKDAYS) {
    const v = (x as Record<string, unknown>)[d];
    if (v === null || v === undefined) continue;
    if (typeof v !== "object") return `hours.${d}: { open: "HH:MM", close: "HH:MM" } or null (closed)`;
    const { open, close } = v as Record<string, unknown>;
    if (typeof open !== "string" || !HHMM.test(open)) return `hours.${d}.open: a time like 16:00`;
    if (typeof close !== "string" || !HHMM.test(close)) return `hours.${d}.close: a time like 02:00`;
  }
  return undefined;
}

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** Why `x` isn't a SpecialHours list, or undefined when it is. */
export function specialHoursError(x: unknown): string | undefined {
  if (!Array.isArray(x)) return "specialHours: a list of { date, hours }";
  if (x.length > MAX_SPECIAL_HOURS) return `specialHours: at most ${MAX_SPECIAL_HOURS} dates`;
  const seen = new Set<string>();
  for (const e of x) {
    if (!e || typeof e !== "object") return "specialHours: { date, hours, note? }";
    const { date, hours, note } = e as Record<string, unknown>;
    if (typeof date !== "string" || !DATE.test(date)) return "specialHours.date: YYYY-MM-DD";
    if (seen.has(date)) return `specialHours: ${date} is listed twice`;
    seen.add(date);
    if (hours !== null) {
      const err = hoursError({ sun: hours });
      if (err) return `specialHours ${date}: { open: "HH:MM", close: "HH:MM" } or null (closed)`;
    }
    if (note !== undefined && (typeof note !== "string" || note.length > 60)) return "specialHours.note: at most 60 characters";
  }
  return undefined;
}

/** A clean, date-sorted SpecialHours list, or undefined when `x` isn't one. */
export function cleanSpecialHours(x: unknown): SpecialHours[] | undefined {
  if (specialHoursError(x)) return undefined;
  return (x as SpecialHours[])
    .map((e) => ({ date: e.date, hours: e.hours ? { open: e.hours.open, close: e.hours.close } : null, ...(e.note?.trim() ? { note: e.note.trim() } : {}) }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/** Why `x` isn't a HoursMargin, or undefined when it is. */
export function hoursMarginError(x: unknown): string | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return "hoursMargin: { before?, after? } in minutes";
  for (const [k, v] of Object.entries(x)) {
    if (k !== "before" && k !== "after") return `hoursMargin: "${k}"? before or after`;
    if (v !== undefined && (!Number.isInteger(v) || (v as number) < 0 || (v as number) > MAX_HOURS_MARGIN_MIN)) return `hoursMargin.${k}: 0 to ${MAX_HOURS_MARGIN_MIN} minutes`;
  }
  return undefined;
}

/** The local date (YYYY-MM-DD) the business day running at `at` started on, in `tz` (before 4 AM: yesterday). */
export function businessDate(tz: string, at: Date | number = Date.now()): string | undefined {
  const t = typeof at === "number" ? at : at.getTime();
  if (!validZone(tz)) return undefined;
  const p = parts(t, tz);
  const day = p.hour < 4 ? addDays({ y: p.year, m: p.month, d: p.day }, -1) : { y: p.year, m: p.month, d: p.day };
  return ymd(day);
}

/** A clean VenueHours (missing days closed), or undefined when `x` isn't one. */
export function cleanHours(x: unknown): VenueHours | undefined {
  if (hoursError(x)) return undefined;
  const src = x as Record<string, DayHours | null | undefined>;
  const out = {} as VenueHours;
  for (const d of WEEKDAYS) {
    const v = src[d];
    out[d] = v ? { open: v.open, close: v.close } : null;
  }
  return out;
}

/**
 * Is the venue open at `at` (default now)? `venue`: ctx.venue (needs hours and timezone;
 * specialHours replace a date's usual hours). `margin`: widen each opening for one app.
 * Edges: open at the open minute, closed at the close minute.
 */
export function venueOpen(
  venue: { hours?: VenueHours | null; specialHours?: SpecialHours[] | null; timezone?: string | null; hoursSupported?: boolean } | null | undefined,
  at: Date | number = Date.now(),
  margin: HoursMargin = {},
): VenueOpenState {
  const hours = cleanHours(venue?.hours);
  const special = new Map((cleanSpecialHours(venue?.specialHours ?? []) ?? []).map((e) => [e.date, e.hours]));
  const before = Math.min(Math.max(Number(margin.before) || 0, 0), MAX_HOURS_MARGIN_MIN) * 60_000;
  const after = Math.min(Math.max(Number(margin.after) || 0, 0), MAX_HOURS_MARGIN_MIN) * 60_000;
  const tz = venue?.timezone;
  const t = typeof at === "number" ? at : at.getTime();
  if (!hours) return { known: false, open: false, why: venue?.hoursSupported ? "not-set" : "unsupported" };
  if (!tz || !Number.isFinite(t) || !validZone(tz)) return { known: false, open: false, why: "no-timezone" };
  const today = localDate(t, tz);
  const spans: [number, number][] = [];
  // Yesterday's late hours may still run; look a week ahead for the next edge.
  for (let i = -1; i <= 8; i++) {
    const day = addDays(today, i);
    const key = ymd(day);
    const h = special.has(key) ? special.get(key) : hours[WEEKDAYS[new Date(Date.UTC(day.y, day.m - 1, day.d)).getUTCDay()]];
    if (!h) continue;
    const [oh, om] = h.open.split(":").map(Number);
    const [ch, cm] = h.close.split(":").map(Number);
    const start = zoned(day, oh, om, tz);
    const end = zoned(ch * 60 + cm <= oh * 60 + om ? addDays(day, 1) : day, ch, cm, tz);
    if (end > start) spans.push([start - before, end + after]);
  }
  // Join spans that touch (a 24-hour day after a late close…).
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const s of spans) {
    const last = merged[merged.length - 1];
    if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
    else merged.push([s[0], s[1]]);
  }
  const horizon = zoned(addDays(today, 8), 0, 0, tz);
  const now = merged.find(([s, e]) => s <= t && t < e);
  if (now) return { known: true, open: true, ...(now[1] < horizon ? { closesAt: new Date(now[1]).toISOString() } : {}) };
  const next = merged.find(([s]) => s > t);
  return { known: true, open: false, ...(next ? { opensAt: new Date(next[0]).toISOString() } : {}) };
}

interface YMD { y: number; m: number; d: number }

const zones = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string): Intl.DateTimeFormat {
  let f = zones.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    zones.set(tz, f);
  }
  return f;
}

function validZone(tz: string): boolean {
  try {
    fmt(tz);
    return true;
  } catch {
    return false;
  }
}

function parts(t: number, tz: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const p of fmt(tz).formatToParts(new Date(t))) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

function localDate(t: number, tz: string): YMD {
  const p = parts(t, tz);
  return { y: p.year, m: p.month, d: p.day };
}

function ymd(day: YMD): string {
  return `${String(day.y).padStart(4, "0")}-${String(day.m).padStart(2, "0")}-${String(day.d).padStart(2, "0")}`;
}

function addDays(day: YMD, n: number): YMD {
  const u = new Date(Date.UTC(day.y, day.m - 1, day.d + n));
  return { y: u.getUTCFullYear(), m: u.getUTCMonth() + 1, d: u.getUTCDate() };
}

/** The instant the venue's clocks show day h:m (near a DST change it may be an hour off). */
function zoned(day: YMD, h: number, m: number, tz: string): number {
  const wall = Date.UTC(day.y, day.m - 1, day.d, h, m);
  const offset = (t: number) => {
    const p = parts(t, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
  };
  let t = wall - offset(wall);
  t = wall - offset(t);
  return t;
}
