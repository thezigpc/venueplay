// SDK 0.35.0: native scenes. A TV page described as JSON (pictures, text, boxes on a
// 1920x1080 layout) that a TV app with no browser draws itself: the Venuebox Roku app.
// Pure and browser-safe: types, the check both the box and `bargames check` run, and helpers
// for the common layouts. Contract: docs/NATIVE-CLIENTS.md "Native scenes".

export const SCENE_WIDTH = 1920;
export const SCENE_HEIGHT = 1080;
/** The document as sent, in bytes of UTF-8. */
export const SCENE_MAX_BYTES = 256 * 1024;
export const SCENE_MAX_SLIDES = 60;
export const SCENE_MAX_ITEMS = 80;
export const SCENE_MAX_URL = 2000;
export const SCENE_MAX_TEXT = 500;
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

export type SceneItem = SceneImage | SceneText | SceneRect | SceneCountdown | SceneProgress;

export interface SceneSlide {
  /** 3-3600 (default 12). */
  seconds?: number;
  background?: string;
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
  slides: SceneSlide[];
}

export interface SceneCheck {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

const COLOR = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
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

  const items = (list: unknown, where: string) => {
    if (!Array.isArray(list)) return void errors.push(`${where}: a list of items`);
    if (list.length > SCENE_MAX_ITEMS) errors.push(`${where}: ${list.length} items, at most ${SCENE_MAX_ITEMS}`);
    list.forEach((it, i) => {
      const at = `${where}[${i}]`;
      if (!isObj(it) || typeof it.type !== "string") return void warnings.push(`${at}: not an item; skipped`);
      const color = (k: string, need: boolean) => {
        if (it[k] === undefined ? need : !(typeof it[k] === "string" && COLOR.test(it[k] as string))) warnings.push(`${at}.${k}: a colour like "#f2b33d"`);
      };
      const box = () => {
        if (![it.x, it.y, it.w, it.h].every(num) || (it.w as number) <= 0 || (it.h as number) <= 0) warnings.push(`${at}: needs x, y, w and h; skipped`);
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
      } else if (it.type === "text") {
        look();
        if (typeof it.text !== "string") errors.push(`${at}.text: required`);
        else if (it.text.length > SCENE_MAX_TEXT) errors.push(`${at}.text: at most ${SCENE_MAX_TEXT} characters`);
      } else if (it.type === "rect") {
        box();
        color("color", true);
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
  doc.slides.forEach((s, i) => {
    if (!isObj(s)) return void errors.push(`slides[${i}]: an object with "items"`);
    if (s.seconds !== undefined && (!num(s.seconds) || s.seconds < 3 || s.seconds > 3600)) warnings.push(`slides[${i}].seconds: 3-3600`);
    if (s.background !== undefined && !(typeof s.background === "string" && COLOR.test(s.background))) warnings.push(`slides[${i}].background: a colour`);
    items(s.items, `slides[${i}].items`);
  });
  return done();
}

const eachItem = (doc: SceneDocument, fn: (it: SceneItem) => SceneItem): SceneDocument => ({
  ...doc,
  ...(doc.overlay ? { overlay: doc.overlay.map(fn) } : {}),
  slides: doc.slides.map((s) => ({ ...s, items: s.items.map(fn) })),
});

/** The document as it goes to the TV: every countdown's `endsAt` becomes the seconds left now. */
export function sceneForWire(doc: SceneDocument, now = Date.now()): SceneDocument {
  return eachItem(doc, (it) => {
    if (it.type !== "countdown" || it.endsAt === undefined) return it;
    const { endsAt, ...rest } = it;
    return { ...rest, seconds: Math.max(0, Math.round((endsAt - now) / 1000)) };
  });
}

/**
 * A tag that changes only when what the TV should show changes. Make it from the document
 * *before* sceneForWire: a countdown given as `endsAt` then keeps its tag while it runs.
 */
export function sceneEtag(doc: SceneDocument): string {
  const s = JSON.stringify(doc);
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

const cut = (s: string, n = SCENE_MAX_TEXT) => (s.length > n ? s.slice(0, n - 3) + "..." : s);

export interface ScenePictureOptions {
  url: string;
  caption?: string;
  /** A second, smaller line. */
  sub?: string;
  seconds?: number;
  background?: string;
  color?: string;
  fit?: "contain" | "cover";
}

/** One slide: a full-screen picture, with a caption bar along the bottom when there's a caption. */
export function scenePicture(o: ScenePictureOptions): SceneSlide {
  const bar = o.caption ? (o.sub ? 190 : 140) : 0;
  const items: SceneItem[] = [{ type: "image", url: o.url, x: 0, y: 0, w: SCENE_WIDTH, h: SCENE_HEIGHT - bar, fit: o.fit ?? "contain" }];
  if (o.caption) {
    items.push({ type: "text", text: cut(o.caption), x: 96, y: SCENE_HEIGHT - bar + 26, w: SCENE_WIDTH - 192, size: 56, bold: true, align: "center", color: o.color ?? "#ffffff" });
    if (o.sub) items.push({ type: "text", text: cut(o.sub), x: 96, y: SCENE_HEIGHT - bar + 104, w: SCENE_WIDTH - 192, size: 38, align: "center", color: o.color ?? "#ffffff" });
  }
  return { ...(o.seconds ? { seconds: o.seconds } : {}), ...(o.background ? { background: o.background } : {}), items };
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
