// SDK 0.35.0: native scenes. A TV page described as JSON (pictures, text, boxes on a
// 1920x1080 layout) that a TV app with no browser draws itself: the Venuebox Roku app.
// Pure and browser-safe: types, the check both the box and `bargames check` run, and helpers
// for the common layouts. Contract: docs/NATIVE-CLIENTS.md "Native scenes".

export const SCENE_WIDTH = 1920;
export const SCENE_HEIGHT = 1080;
/** The document as sent, in bytes of UTF-8. */
export const SCENE_MAX_BYTES = 256 * 1024;
/** SDK 0.36.0: 200 (a 0.4.x Roku app reads the first 60). */
export const SCENE_MAX_SLIDES = 200;
export const SCENE_MAX_ITEMS = 80;
export const SCENE_MAX_URL = 2000;
export const SCENE_MAX_TEXT = 500;
/** SDK 0.36.0: a grid's cells, a slide's grids, a column's texts, a cell's characters. */
export const SCENE_MAX_CELLS = 100;
export const SCENE_MAX_GRIDS = 4;
/** All of a slide's grids together. */
export const SCENE_MAX_SLIDE_CELLS = 200;
export const SCENE_MAX_COLUMN = 12;
export const SCENE_MAX_CELL_TEXT = 20;
/** SDK 0.36.0: the smallest box a scene may give captions and announcements. */
export const SCENE_CAPTIONS_MIN = { w: 600, h: 80 };
/** SDK 0.36.0: `offline.maxAge`, in seconds. */
export const SCENE_OFFLINE_AGE = { min: 60, max: 7 * 86400 };
/** SDK 0.36.0: how far ahead a clock's daylight-saving change is sent. */
export const SCENE_SHIFT_AHEAD_MS = 8 * 86400_000;
/** Pictures: no larger than this, and about 1 MB at most (PNG or JPEG). */
export const SCENE_PICTURE_MAX = { width: 1920, height: 1080, bytes: 1024 * 1024 };
/** The box's QR picture, on the address the scene was fetched from: ?d=<text>&s=<pixels>. */
export const SCENE_QR_PATH = "/__bargames/qr.png";
/** The box's idle screen as a scene, on the box's own address. */
export const SCENE_IDLE_PATH = "/__bargames/idle-scene.json";

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SceneImage extends Box {
  type: "image";
  /** Absolute http(s), relative to the document, or "/…" on the document's host. PNG or JPEG. */
  url: string;
  /** contain (default), cover, or fill (stretch). */
  fit?: "contain" | "cover" | "fill";
  /** SDK 0.36.0: rounded corners, with fit cover or fill (Roku OS 16+; square elsewhere). */
  radius?: number;
  /** SDK 0.36.0: while this picture can't be shown, its slide is skipped. */
  required?: boolean;
}

interface TextLook {
  x: number;
  y: number;
  /** Pixels on the 1080p layout (default 40). */
  size?: number;
  bold?: boolean;
  color?: string;
  /** A width makes `align` and wrapping work. */
  w?: number;
  h?: number;
  align?: "left" | "center" | "right";
  /** Lines the text may take (default 1); what doesn't fit ends in "...". */
  lines?: number;
}

export interface SceneText extends TextLook {
  type: "text";
  text: string;
}

export interface SceneRect extends Box {
  type: "rect";
  color: string;
  /** SDK 0.36.0: rounded corners, at most half the shorter side (a circle). Square on older TVs. */
  radius?: number;
  /** SDK 0.36.0: a vertical blend from `color` (top) to this (bottom). Plain `color` on older TVs. */
  colorTo?: string;
  /** SDK 0.36.0: an outline, drawn inside the rect's edge. */
  border?: { color: string; width: number };
}

/**
 * SDK 0.36.0: the venue's time, counted on by the TV from the fetch. Server side, give `zone`
 * (ctx.venue.timezone) and let `sceneForWire` (or bg.sendScene) work out `time` and `shift`.
 */
export interface SceneClock extends TextLook {
  type: "clock";
  /** Seconds since local midnight when the document was sent. */
  time?: number;
  /** Server side only: an IANA zone name. Never sent. */
  zone?: string;
  /** "h:mm a" (default, 9:05 PM), "h:mm" (9:05) or "H:mm" (21:05). */
  format?: "h:mm a" | "h:mm" | "H:mm";
  /** A daylight-saving change: `in` seconds after the fetch, add `by` seconds. */
  shift?: { in: number; by: number };
}

/** SDK 0.36.0: one text of a column. */
export interface SceneColumnText {
  text: string;
  size?: number;
  bold?: boolean;
  color?: string;
  align?: "left" | "center" | "right";
  lines?: number;
}

/** SDK 0.36.0: texts stacked from the top, each as tall as the lines it really takes on the TV. */
export interface SceneColumn {
  type: "column";
  x: number;
  y: number;
  w: number;
  /** Pixels between texts (default 0). */
  gap?: number;
  /** With a height, texts that don't fit are left out. */
  h?: number;
  items: SceneColumnText[];
}

export type SceneCell = null | string | { text?: string; color?: string; fill?: string; bold?: boolean };

/** SDK 0.36.0: rows x cols of one-line labels (a bingo board, a card), each with its own colours. */
export interface SceneGrid extends Box {
  type: "grid";
  rows: number;
  cols: number;
  gap?: number;
  size?: number;
  bold?: boolean;
  /** Text colour of every cell that doesn't say otherwise. */
  color?: string;
  /** Fill of every cell that doesn't say otherwise (none: no fill). */
  fill?: string;
  radius?: number;
  align?: "left" | "center" | "right";
  /** Row by row. null = an empty cell with no fill. */
  cells: SceneCell[];
}

/**
 * A clock the TV counts down itself, from when it fetched the document (TV clocks are wrong,
 * so never an end time on the wire). Server side, give `endsAt` and let `sceneForWire` (or
 * bg.sendScene) work out `seconds` for each request.
 */
export interface SceneCountdown extends TextLook {
  type: "countdown";
  /** Seconds left when the document was sent. */
  seconds?: number;
  /** Server side only: when it ends (ms since 1970). Never sent. */
  endsAt?: number;
  /** "m:ss" (default) or "s". */
  format?: "m:ss" | "s";
  /** Shown at zero (default "0:00" / "0"). */
  done?: string;
}

/** A bar that moves evenly from `value` to `to` over `seconds`, from the fetch. Without `to` it stays. */
export interface SceneProgress extends Box {
  type: "progress";
  color: string;
  /** The bar's background. */
  track?: string;
  /** 0..1 */
  value: number;
  to?: number;
  seconds?: number;
}

export type SceneItem = SceneImage | SceneText | SceneRect | SceneCountdown | SceneProgress | SceneClock | SceneColumn | SceneGrid;

export interface SceneSlide {
  /** SDK 0.36.0: 1-40 of A-Z a-z 0-9 _ -, unique. Keeps the TV's place and timers across changes. */
  id?: string;
  /** 3-3600 (default 12). */
  seconds?: number;
  background?: string;
  /** SDK 0.36.0: for the change to this slide; overrides the document's. */
  transition?: "fade" | "none";
  /** SDK 0.36.0: false hides the overlay while this slide shows. */
  overlay?: boolean;
  /** SDK 0.36.0: minutes (1-1440). Not in the rotation: shown every N minutes, after the slide on screen ends. Needs `id`. */
  every?: number;
  /** SDK 0.36.0: shown once (per id, per TV) right after the slide on screen. Needs `id`. */
  next?: boolean;
  items: SceneItem[];
}

export interface SceneDocument {
  v: 1;
  /** Seconds between fetches, 5-3600 (default 15). The box also says when to fetch now. */
  refresh?: number;
  transition?: "fade" | "none";
  background?: string;
  /** Items above every slide. */
  overlay?: SceneItem[];
  /** SDK 0.36.0: "fade" = a changed document fades in over the old one. */
  change?: "fade" | "none";
  /** SDK 0.36.0: where the TV app draws captions and announcements, instead of its own bar. */
  captions?: { x: number; y: number; w: number; h: number };
  /** SDK 0.36.0: the TV keeps the pictures and shows the scene for up to maxAge seconds with no answer. */
  offline?: { maxAge: number };
  slides: SceneSlide[];
}

export interface SceneCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

const COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const SLIDE_ID = /^[A-Za-z0-9_-]{1,40}$/;
// Pictographs, flags, skin tones, joiners and the "show as emoji" selector: nothing a TV font has.
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2300}-\u{23FF}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}\u{20E3}\u{E0020}-\u{E007F}]/u;
const EMOJI_ALL = new RegExp(EMOJI.source, "gu");

/** SDK 0.36.0: a text as a TV can draw it: emoji taken out, spaces tidied. */
export function sceneText(s: string, max = SCENE_MAX_TEXT): string {
  const t = String(s ?? "").replace(EMOJI_ALL, "").replace(/[ \t]{2,}/g, " ").trim();
  return t.length > max ? t.slice(0, Math.max(0, max - 3)) + "..." : t;
}

const zoneFmt = new Map<string, Intl.DateTimeFormat>();
/** The zone's wall clock at `t`, as if it were UTC (ms). undefined: not a zone this runtime knows. */
function wallClock(t: number, zone: string): number | undefined {
  try {
    let f = zoneFmt.get(zone);
    if (!f) {
      f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
      zoneFmt.set(zone, f);
    }
    const p: Record<string, number> = {};
    for (const part of f.formatToParts(new Date(t))) if (part.type !== "literal") p[part.type] = Number(part.value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second);
  } catch {
    return undefined;
  }
}

/** SDK 0.36.0: a zone's clock now, and its next daylight-saving change if one comes within 8 days. */
export function sceneClockNow(zone: string, now = Date.now()): { time: number; offset: number; shift?: { at: number; by: number } } | undefined {
  const sec = Math.floor(now / 1000) * 1000;
  const wall = wallClock(sec, zone);
  if (wall === undefined) return undefined;
  const offset = (t: number) => (wallClock(t, zone) as number) - t;
  const off = offset(sec);
  const time = (((wall / 1000) % 86400) + 86400) % 86400;
  let hi = sec + SCENE_SHIFT_AHEAD_MS;
  // Daylight saving never changes twice in 8 days, so the two ends tell whether one is coming.
  if (offset(hi) === off) return { time, offset: off / 1000 };
  let lo = sec;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (offset(mid) === off) lo = mid;
    else hi = mid;
  }
  return { time, offset: off / 1000, shift: { at: hi, by: (offset(hi) - off) / 1000 } };
}
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/**
 * Checks a scene document as a TV will read it: an error is something the TV refuses or the
 * contract forbids; a warning is something it will skip or clamp. `raw` is the body as sent,
 * when you have it (the size limit is on that).
 */
export function checkScene(doc: unknown, raw?: string): SceneCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  const done = () => ({ ok: errors.length === 0, errors, warnings });
  if (!isObj(doc)) return { ok: false, errors: ["the scene must be a JSON object"], warnings };
  if (doc.v !== 1) errors.push('"v": must be 1');
  const bytes = utf8Length(raw ?? JSON.stringify(doc));
  if (bytes > SCENE_MAX_BYTES) errors.push(`the document is ${Math.ceil(bytes / 1024)} KB: at most ${SCENE_MAX_BYTES / 1024} KB`);
  if (doc.refresh !== undefined && (!num(doc.refresh) || doc.refresh < 5 || doc.refresh > 3600)) warnings.push('"refresh": 5-3600 seconds; the TV uses the nearest');
  if (doc.transition !== undefined && doc.transition !== "fade" && doc.transition !== "none") warnings.push('"transition": "fade" or "none"');
  if (doc.background !== undefined && !(typeof doc.background === "string" && COLOR.test(doc.background))) warnings.push('"background": a colour like "#101528"');

  if (doc.change !== undefined && doc.change !== "fade" && doc.change !== "none") warnings.push('"change": "fade" or "none"');
  if (doc.captions !== undefined) {
    const c = doc.captions;
    if (!isObj(c) || ![c.x, c.y, c.w, c.h].every(num) || (c.w as number) < SCENE_CAPTIONS_MIN.w || (c.h as number) < SCENE_CAPTIONS_MIN.h) warnings.push(`"captions": a box with x, y, w and h, at least ${SCENE_CAPTIONS_MIN.w} x ${SCENE_CAPTIONS_MIN.h}; the TV uses its own bar`);
  }
  if (doc.offline !== undefined) {
    const o = doc.offline;
    if (!isObj(o) || !num(o.maxAge) || o.maxAge < SCENE_OFFLINE_AGE.min || o.maxAge > SCENE_OFFLINE_AGE.max) warnings.push(`"offline": { "maxAge": ${SCENE_OFFLINE_AGE.min}-${SCENE_OFFLINE_AGE.max} seconds }; ignored`);
  }

  const noEmoji = (v: unknown, at: string) => {
    if (typeof v === "string" && EMOJI.test(v)) warnings.push(`${at}: emoji aren't drawn on a TV (sceneText takes them out)`);
  };
  const items = (list: unknown, where: string) => {
    if (!Array.isArray(list)) return void errors.push(`${where}: a list of items`);
    if (list.length > SCENE_MAX_ITEMS) errors.push(`${where}: ${list.length} items, at most ${SCENE_MAX_ITEMS}`);
    const grids = list.filter((it) => isObj(it) && it.type === "grid").length;
    if (grids > SCENE_MAX_GRIDS) errors.push(`${where}: ${grids} grids, at most ${SCENE_MAX_GRIDS}`);
    const cells = list.reduce((n: number, it) => n + (isObj(it) && it.type === "grid" && Number.isInteger(it.rows) && Number.isInteger(it.cols) ? (it.rows as number) * (it.cols as number) : 0), 0);
    if (cells > SCENE_MAX_SLIDE_CELLS) errors.push(`${where}: ${cells} grid cells, at most ${SCENE_MAX_SLIDE_CELLS}`);
    list.forEach((it, i) => {
      const at = `${where}[${i}]`;
      if (!isObj(it) || typeof it.type !== "string") return void warnings.push(`${at}: not an item; skipped`);
      const color = (k: string, need: boolean) => {
        if (it[k] === undefined ? need : !(typeof it[k] === "string" && COLOR.test(it[k] as string))) warnings.push(`${at}.${k}: a colour like "#f2b33d"`);
      };
      const box = () => {
        if (![it.x, it.y, it.w, it.h].every(num) || (it.w as number) <= 0 || (it.h as number) <= 0) warnings.push(`${at}: needs x, y, w and h; skipped`);
      };
      const radius = () => {
        if (it.radius === undefined) return;
        if (!num(it.radius) || it.radius < 0) warnings.push(`${at}.radius: pixels, 0 or more`);
        else if (num(it.w) && num(it.h) && it.radius > Math.min(it.w, it.h) / 2 + 0.5) warnings.push(`${at}.radius: at most half the shorter side; the TV uses that`);
      };
      const look = () => {
        if (!num(it.x) || !num(it.y)) warnings.push(`${at}: needs x and y; skipped`);
        if (it.size !== undefined && (!num(it.size) || it.size < 8 || it.size > 400)) warnings.push(`${at}.size: 8-400 pixels`);
        if (it.lines !== undefined && (!Number.isInteger(it.lines) || (it.lines as number) < 1 || (it.lines as number) > 20)) warnings.push(`${at}.lines: 1-20`);
        if ((it.align !== undefined || ((it.lines as number) ?? 1) > 1) && !num(it.w)) warnings.push(`${at}: "align" and wrapping need "w"`);
        color("color", false);
      };
      if (it.type === "image") {
        box();
        if (typeof it.url !== "string" || !it.url) errors.push(`${at}.url: required`);
        else if (it.url.length > SCENE_MAX_URL) errors.push(`${at}.url: at most ${SCENE_MAX_URL} characters`);
        else if (/^[a-z][a-z0-9+.-]*:/i.test(it.url) && !/^https?:\/\//i.test(it.url)) errors.push(`${at}.url: http(s) or a relative link`);
        else if (/\.svg(\?|#|$)/i.test(it.url)) warnings.push(`${at}.url: SVG isn't drawn; use PNG or JPEG`);
        if (it.fit !== undefined && !["contain", "cover", "fill"].includes(it.fit as string)) warnings.push(`${at}.fit: contain, cover or fill`);
        radius();
        if (it.required !== undefined && typeof it.required !== "boolean") warnings.push(`${at}.required: true or false`);
      } else if (it.type === "text") {
        look();
        if (typeof it.text !== "string") errors.push(`${at}.text: required`);
        else if (it.text.length > SCENE_MAX_TEXT) errors.push(`${at}.text: at most ${SCENE_MAX_TEXT} characters`);
        noEmoji(it.text, `${at}.text`);
      } else if (it.type === "rect") {
        box();
        color("color", true);
        color("colorTo", false);
        radius();
        if (it.border !== undefined) {
          const b = it.border;
          if (!isObj(b) || !(typeof b.color === "string" && COLOR.test(b.color)) || !num(b.width) || b.width < 1 || b.width > 40) warnings.push(`${at}.border: { color, width 1-40 }`);
        }
      } else if (it.type === "clock") {
        look();
        if (it.zone !== undefined) errors.push(`${at}.zone: never sent; send "time" (sceneForWire does it)`);
        if (!Number.isInteger(it.time) || (it.time as number) < 0 || (it.time as number) > 86399) errors.push(`${at}.time: seconds since local midnight, 0-86399`);
        if (it.format !== undefined && !["h:mm a", "h:mm", "H:mm"].includes(it.format as string)) warnings.push(`${at}.format: "h:mm a", "h:mm" or "H:mm"`);
        if (it.shift !== undefined) {
          const sh = it.shift;
          if (!isObj(sh) || !num(sh.in) || sh.in < 0 || !num(sh.by) || Math.abs(sh.by) > 7200) warnings.push(`${at}.shift: { in: seconds, by: seconds }; ignored`);
        }
      } else if (it.type === "column") {
        if (!num(it.x) || !num(it.y) || !num(it.w) || it.w <= 0) warnings.push(`${at}: needs x, y and w; skipped`);
        if (it.gap !== undefined && (!num(it.gap) || it.gap < 0 || it.gap > 400)) warnings.push(`${at}.gap: 0-400 pixels`);
        if (it.h !== undefined && (!num(it.h) || it.h <= 0)) warnings.push(`${at}.h: a height in pixels`);
        if (!Array.isArray(it.items) || it.items.length < 1) return void errors.push(`${at}.items: 1-${SCENE_MAX_COLUMN} texts`);
        if (it.items.length > SCENE_MAX_COLUMN) errors.push(`${at}.items: ${it.items.length} texts, at most ${SCENE_MAX_COLUMN}`);
        it.items.forEach((t, j) => {
          const ta = `${at}.items[${j}]`;
          if (!isObj(t) || typeof t.text !== "string") return void errors.push(`${ta}.text: required`);
          if (t.text.length > SCENE_MAX_TEXT) errors.push(`${ta}.text: at most ${SCENE_MAX_TEXT} characters`);
          noEmoji(t.text, `${ta}.text`);
          if (t.size !== undefined && (!num(t.size) || t.size < 8 || t.size > 400)) warnings.push(`${ta}.size: 8-400 pixels`);
          if (t.lines !== undefined && (!Number.isInteger(t.lines) || (t.lines as number) < 1 || (t.lines as number) > 20)) warnings.push(`${ta}.lines: 1-20`);
          if (t.color !== undefined && !(typeof t.color === "string" && COLOR.test(t.color))) warnings.push(`${ta}.color: a colour like "#f2b33d"`);
        });
      } else if (it.type === "grid") {
        box();
        const rows = it.rows;
        const cols = it.cols;
        if (!Number.isInteger(rows) || !Number.isInteger(cols) || (rows as number) < 1 || (cols as number) < 1) return void errors.push(`${at}: needs rows and cols`);
        const most = (rows as number) * (cols as number);
        if (most > SCENE_MAX_CELLS) errors.push(`${at}: ${most} cells, at most ${SCENE_MAX_CELLS}`);
        if (it.gap !== undefined && (!num(it.gap) || it.gap < 0 || it.gap > 200)) warnings.push(`${at}.gap: 0-200 pixels`);
        if (it.size !== undefined && (!num(it.size) || it.size < 8 || it.size > 400)) warnings.push(`${at}.size: 8-400 pixels`);
        color("color", false);
        color("fill", false);
        radius();
        if (!Array.isArray(it.cells)) return void errors.push(`${at}.cells: a list, row by row`);
        if (it.cells.length > most) errors.push(`${at}.cells: ${it.cells.length} for ${most} cells`);
        it.cells.forEach((c, j) => {
          const text = typeof c === "string" ? c : isObj(c) ? c.text : undefined;
          if (c !== null && typeof c !== "string" && !isObj(c)) return void warnings.push(`${at}.cells[${j}]: null, a text or { text, color, fill, bold }; left empty`);
          if (text !== undefined && typeof text !== "string") return void warnings.push(`${at}.cells[${j}].text: a text`);
          if (typeof text === "string" && text.length > SCENE_MAX_CELL_TEXT) errors.push(`${at}.cells[${j}]: at most ${SCENE_MAX_CELL_TEXT} characters`);
          noEmoji(text, `${at}.cells[${j}]`);
          if (isObj(c)) for (const k of ["color", "fill"]) if (c[k] !== undefined && !(typeof c[k] === "string" && COLOR.test(c[k] as string))) warnings.push(`${at}.cells[${j}].${k}: a colour`);
        });
      } else if (it.type === "countdown") {
        look();
        if (it.endsAt !== undefined) errors.push(`${at}.endsAt: never sent; send "seconds" (sceneForWire does it)`);
        if (!num(it.seconds) || it.seconds < 0) errors.push(`${at}.seconds: seconds left, 0 or more`);
        if (it.format !== undefined && it.format !== "m:ss" && it.format !== "s") warnings.push(`${at}.format: "m:ss" or "s"`);
        if (it.done !== undefined && (typeof it.done !== "string" || it.done.length > 40)) warnings.push(`${at}.done: up to 40 characters`);
      } else if (it.type === "progress") {
        box();
        color("color", true);
        color("track", false);
        if (!num(it.value) || it.value < 0 || it.value > 1) errors.push(`${at}.value: 0 to 1`);
        if (it.to !== undefined && (!num(it.to) || it.to < 0 || it.to > 1)) errors.push(`${at}.to: 0 to 1`);
        if (it.to !== undefined && (!num(it.seconds) || (it.seconds as number) <= 0)) errors.push(`${at}.seconds: how long the move to "to" takes`);
      } else warnings.push(`${at}: unknown type "${it.type.slice(0, 20)}"; skipped`);
    });
  };

  if (doc.overlay !== undefined) items(doc.overlay, "overlay");
  if (!Array.isArray(doc.slides) || doc.slides.length < 1) {
    errors.push('"slides": at least one slide');
    return done();
  }
  if (doc.slides.length > SCENE_MAX_SLIDES) errors.push(`"slides": ${doc.slides.length}, at most ${SCENE_MAX_SLIDES}`);
  const ids = new Set<string>();
  if (doc.slides.every((s) => isObj(s) && typeof s.id === "string" && SLIDE_ID.test(s.id) && Number.isInteger(s.every) && (s.every as number) >= 1 && (s.every as number) <= 1440)) errors.push('"slides": at least one slide without "every"');
  doc.slides.forEach((s, i) => {
    if (!isObj(s)) return void errors.push(`slides[${i}]: an object with "items"`);
    if (s.id !== undefined) {
      if (typeof s.id !== "string" || !SLIDE_ID.test(s.id)) warnings.push(`slides[${i}].id: 1-40 of A-Z a-z 0-9 _ -; ignored`);
      else if (ids.has(s.id)) warnings.push(`slides[${i}].id: "${s.id}" is used twice`);
      else ids.add(s.id);
    }
    const hasId = typeof s.id === "string" && SLIDE_ID.test(s.id);
    if (s.transition !== undefined && s.transition !== "fade" && s.transition !== "none") warnings.push(`slides[${i}].transition: "fade" or "none"`);
    if (s.overlay !== undefined && typeof s.overlay !== "boolean") warnings.push(`slides[${i}].overlay: true or false`);
    if (s.every !== undefined) {
      if (!Number.isInteger(s.every) || (s.every as number) < 1 || (s.every as number) > 1440) warnings.push(`slides[${i}].every: 1-1440 minutes; ignored (the slide plays in the rotation)`);
      else if (!hasId) warnings.push(`slides[${i}].every: needs an "id"; ignored (the slide plays in the rotation)`);
      else if (s.next === true) errors.push(`slides[${i}]: "every" or "next", not both`);
    }
    if (s.next !== undefined && (s.next !== true && s.next !== false)) warnings.push(`slides[${i}].next: true or false`);
    else if (s.next === true && !hasId) warnings.push(`slides[${i}].next: needs an "id"; ignored`);
    if (s.seconds !== undefined && (!num(s.seconds) || s.seconds < 3 || s.seconds > 3600)) warnings.push(`slides[${i}].seconds: 3-3600`);
    if (s.background !== undefined && !(typeof s.background === "string" && COLOR.test(s.background))) warnings.push(`slides[${i}].background: a colour`);
    items(s.items, `slides[${i}].items`);
  });
  return done();
}

const eachItem = (doc: SceneDocument, fn: (it: SceneItem) => SceneItem | undefined): SceneDocument => {
  const map = (list: SceneItem[]) => list.map(fn).filter((it): it is SceneItem => it !== undefined);
  return { ...doc, ...(doc.overlay ? { overlay: map(doc.overlay) } : {}), slides: doc.slides.map((s) => ({ ...s, items: map(s.items) })) };
};

/**
 * The document as it goes to the TV: every countdown's `endsAt` becomes the seconds left now,
 * and every clock's `zone` becomes the time there now (a clock whose zone isn't known is left out).
 */
export function sceneForWire(doc: SceneDocument, now = Date.now()): SceneDocument {
  return eachItem(doc, (it) => {
    if (it.type === "clock" && it.zone !== undefined) {
      const { zone, ...rest } = it;
      const c = sceneClockNow(zone, now);
      if (!c) return undefined;
      return { ...rest, time: c.time, ...(c.shift ? { shift: { in: Math.max(0, Math.ceil((c.shift.at - now) / 1000)), by: c.shift.by } } : {}) };
    }
    if (it.type !== "countdown" || it.endsAt === undefined) return it;
    const { endsAt, ...rest } = it;
    return { ...rest, seconds: Math.max(0, Math.round((endsAt - now) / 1000)) };
  });
}

/**
 * A tag that changes only when what the TV should show changes. Make it from the document
 * *before* sceneForWire: a countdown given as `endsAt` then keeps its tag while it runs.
 */
export function sceneEtag(doc: SceneDocument, now = Date.now()): string {
  let s = JSON.stringify(doc);
  // SDK 0.36.0: a clock's numbers change every second, but a TV only needs new ones when the
  // zone's offset changes or a change comes into view, so only those are in the tag.
  const zones = new Set<string>();
  for (const it of [...(doc.overlay ?? []), ...doc.slides.flatMap((sl) => sl.items ?? [])]) if (it && it.type === "clock" && it.zone !== undefined) zones.add(it.zone);
  for (const z of [...zones].sort()) {
    const c = sceneClockNow(z, now);
    s += `|${z}:${c ? `${c.offset}:${c.shift ? c.shift.at : ""}` : "?"}`;
  }
  // Two FNV-1a passes with different seeds: 64 bits, no dependency, the same in a browser.
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ s.length;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `"s${hex(a)}${hex(b)}"`;
}

/** The box's QR code for a link or text, as a picture item (white square, so no background needed). */
export function sceneQr(text: string, at: { x: number; y: number; size: number }): SceneImage {
  const px = Math.max(64, Math.min(1024, Math.round(at.size)));
  return { type: "image", url: `${SCENE_QR_PATH}?d=${encodeURIComponent(text.slice(0, 500))}&s=${px}`, x: at.x, y: at.y, w: at.size, h: at.size, fit: "contain" };
}

const cut = (s: string, n = SCENE_MAX_TEXT) => sceneText(s, n);

export interface ScenePictureOptions {
  url: string;
  caption?: string;
  /** A second, smaller line. */
  sub?: string;
  /** SDK 0.36.0: the slide's id, and "show it next" (a new photo). */
  id?: string;
  next?: boolean;
  seconds?: number;
  background?: string;
  color?: string;
  fit?: "contain" | "cover";
}

/** One slide: a full-screen picture, with a caption bar along the bottom when there's a caption. */
export function scenePicture(o: ScenePictureOptions): SceneSlide {
  o = { ...o, caption: o.caption && sceneText(o.caption), sub: o.sub && sceneText(o.sub) };
  const bar = o.caption ? (o.sub ? 190 : 140) : 0;
  const items: SceneItem[] = [{ type: "image", url: o.url, x: 0, y: 0, w: SCENE_WIDTH, h: SCENE_HEIGHT - bar, fit: o.fit ?? "contain" }];
  if (o.caption) {
    items.push({ type: "text", text: cut(o.caption), x: 96, y: SCENE_HEIGHT - bar + 26, w: SCENE_WIDTH - 192, size: 56, bold: true, align: "center", color: o.color ?? "#ffffff" });
    if (o.sub) items.push({ type: "text", text: cut(o.sub), x: 96, y: SCENE_HEIGHT - bar + 104, w: SCENE_WIDTH - 192, size: 38, align: "center", color: o.color ?? "#ffffff" });
  }
  return { ...(o.id ? { id: o.id } : {}), ...(o.next ? { next: true } : {}), ...(o.seconds ? { seconds: o.seconds } : {}), ...(o.background ? { background: o.background } : {}), items };
}

export interface SceneTableColumn {
  label?: string;
  /** Share of the width (default: equal shares). */
  width?: number;
  align?: "left" | "center" | "right";
}

export interface SceneTableOptions {
  title?: string;
  columns: SceneTableColumn[];
  rows: string[][];
  /** Rows on a page (default 8, at most 14). */
  perPage?: number;
  seconds?: number;
  background?: string;
  color?: string;
  /** The title and the header row. */
  accent?: string;
  /** Every other row's band (default: a faint white). */
  band?: string;
}

/**
 * Slides for a table of rows, paged ("2 / 3" in the corner). Column text is kept to one line
 * and to 85% of its column: a TV's font measures wider than a browser's.
 */
export function sceneTable(o: SceneTableOptions): SceneSlide[] {
  const perPage = Math.max(1, Math.min(14, Math.floor(o.perPage ?? 8)));
  const left = 96;
  const width = SCENE_WIDTH - 2 * left;
  const top = o.title ? 200 : 96;
  const head = o.columns.some((c) => c.label) ? 70 : 0;
  const rowH = Math.floor((SCENE_HEIGHT - top - head - 96) / perPage);
  const size = Math.max(24, Math.min(64, Math.floor(rowH * 0.5)));
  const total = o.columns.reduce((n, c) => n + (c.width && c.width > 0 ? c.width : 1), 0);
  let x = left;
  const cols = o.columns.map((c) => {
    const w = (width * (c.width && c.width > 0 ? c.width : 1)) / total;
    const col = { x: Math.round(x + w * 0.04), w: Math.round(w * 0.85), align: c.align ?? "left", label: c.label };
    x += w;
    return col;
  });
  const pages = Math.max(1, Math.ceil(o.rows.length / perPage));
  const color = o.color ?? "#ffffff";
  const accent = o.accent ?? color;
  const slides: SceneSlide[] = [];
  for (let p = 0; p < pages && slides.length < SCENE_MAX_SLIDES; p++) {
    const items: SceneItem[] = [];
    if (o.title) items.push({ type: "text", text: cut(o.title, 120), x: left, y: 70, w: width - 220, size: 84, bold: true, color: accent });
    if (pages > 1) items.push({ type: "text", text: `${p + 1} / ${pages}`, x: SCENE_WIDTH - left - 200, y: 96, w: 200, size: 40, align: "right", color });
    if (head) cols.forEach((c) => c.label && items.push({ type: "text", text: cut(c.label, 60), x: c.x, y: top + 10, w: c.w, size: 36, bold: true, align: c.align, color: accent }));
    o.rows.slice(p * perPage, (p + 1) * perPage).forEach((row, r) => {
      const y = top + head + r * rowH;
      if (r % 2 === 0) items.push({ type: "rect", x: left, y, w: width, h: rowH, color: o.band ?? "#ffffff14" });
      cols.forEach((c, i) => {
        const text = row[i];
        if (text) items.push({ type: "text", text: cut(String(text), 120), x: c.x, y: y + Math.round((rowH - size * 1.2) / 2), w: c.w, size, align: c.align, color });
      });
    });
    slides.push({ ...(o.seconds ? { seconds: o.seconds } : {}), ...(o.background ? { background: o.background } : {}), items });
  }
  return slides;
}
