// @bargames/sdk/client: browser helpers. No framework dependency; see docs/SDK.md
// for a 10-line React hook built on these.

import { CAPTION_EVENT, CAPTION_PLACE_ATTR, PATHS, type CaptionFrame, type VenueContext } from "./protocol.js";
import { themeCssVars } from "./theme.js";
import { basePath, bgUrl, joinUrl as joinAt, shortAddress } from "./base.js";
import { activeAnnouncement, activeCountdown, ANNOUNCEMENT_BOTTOM_VAR, ANNOUNCEMENT_TOP_VAR, formatCountdown, GAMES_LINK_CSS, gamesLinkHtml, type GamesLinkOptions } from "./links.js";

let cache: Promise<VenueContext | null> | undefined;

export interface VenueOptions {
  /**
   * Origin of the game server when the page isn't served by it (e.g. a Vite dev
   * server on another port). Default: the page's own origin.
   */
  base?: string;
}

/**
 * Loads the venue context from the game server. Resolves null when the server
 * doesn't run the SDK middleware or can't be reached.
 */
export function getVenue(opts: VenueOptions & { refresh?: boolean } = {}): Promise<VenueContext | null> {
  if (!cache || opts.refresh) {
    const url = opts.base ? new URL(basePath() + PATHS.venue, opts.base).toString() : bgUrl(PATHS.venue);
    cache = fetch(url, { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<VenueContext>) : null))
      .catch(() => null);
  }
  return cache;
}

/** True when the game is running on a Bar Games box (not standalone). */
export function isOnBox(ctx: VenueContext | null | undefined): ctx is VenueContext {
  return Boolean(ctx && !ctx.standalone);
}

/**
 * Sets the --venue-* CSS variables (and optionally the page title) from the context.
 * Does nothing standalone, so a game off a box keeps its own look (your CSS
 * fallbacks apply). Pass force: true to apply the default theme anyway.
 */
export function applyTheme(ctx: VenueContext | null | undefined, opts: { root?: HTMLElement; title?: boolean; force?: boolean } = {}): void {
  if (!ctx || (ctx.standalone && !opts.force)) return;
  const root = opts.root ?? document.documentElement;
  for (const [k, v] of Object.entries(themeCssVars(ctx.game.theme))) root.style.setProperty(k, v);
  if (opts.title) document.title = ctx.game.displayName;
}

/** The venue's name for this game, or the fallback when unbranded. */
export function gameName(ctx: VenueContext | null, fallback: string): string {
  return ctx && !ctx.standalone ? ctx.game.displayName : fallback;
}

/**
 * Calls fn with the venue context now and whenever branding changes (polls every
 * intervalMs). Only on a box: standalone, fn is never called. Returns a stop function.
 */
export function watchVenue(fn: (ctx: VenueContext) => void, opts: number | (VenueOptions & { intervalMs?: number }) = {}): () => void {
  const { intervalMs = 60_000, base } = typeof opts === "number" ? { intervalMs: opts, base: undefined } : opts;
  let last = "";
  let stopped = false;
  let ctrl: AbortController | undefined;
  let wake: (() => void) | undefined;
  const deliver = (ctx: VenueContext | null) => {
    if (stopped || !isOnBox(ctx)) return;
    const key = JSON.stringify({ v: ctx.venue, g: ctx.game });
    if (key !== last) {
      last = key;
      fn(ctx);
    }
  };
  const pause = (ms: number) =>
    new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      wake = () => {
        clearTimeout(t);
        r();
      };
    });
  const url = (wait: string) => {
    const u = base ? new URL(basePath() + PATHS.venue, base).toString() : bgUrl(PATHS.venue);
    return wait ? `${u}?wait=${encodeURIComponent(wait)}` : u;
  };
  void (async () => {
    deliver(await getVenue({ base }));
    let etag = "";
    while (!stopped) {
      let held = false;
      try {
        // SDK 0.11.0: a box gateway holds the request until the venue changes (x-bargames-wait),
        // so an announcement comes down in seconds; anything else is polled every intervalMs.
        ctrl = new AbortController();
        const r = await fetch(url(etag), { cache: "no-store", signal: ctrl.signal });
        const ctx = r.ok ? ((await r.json()) as VenueContext) : null;
        if (ctx) {
          cache = Promise.resolve(ctx);
          deliver(ctx);
        }
        const tag = r.headers.get("x-bargames-etag") ?? "";
        held = r.headers.get("x-bargames-wait") === "1" && Boolean(tag);
        if (held) etag = tag;
      } catch {
        if (stopped) return;
      }
      await pause(held ? 500 : intervalMs);
    }
  })();
  return () => {
    stopped = true;
    ctrl?.abort();
    wake?.();
  };
}

/** Absolute join link for a room, on the game's public address when known (path prefix included, SDK 0.10.2). */
export function joinUrl(ctx: VenueContext | null, path: string): string {
  return joinAt(ctx?.game.publicUrl ?? location.origin + basePath(), path);
}

/**
 * SDK 0.13.1: what a "Join at …" line under a QR code needs. `url` is the full link (for
 * the QR code); `short` is the game's address to print, "play.example.net/bingo" (no
 * scheme, no room path). Break `short` after "." and "/" (<wbr>) so it fits narrow boxes;
 * GameKit's <JoinAddress> does that.
 */
export function joinDisplay(ctx: VenueContext | null, path: string, code?: string): { url: string; short: string; roomShort?: string } {
  const base = ctx?.game.publicUrl ?? location.origin + basePath();
  const out: { url: string; short: string; roomShort?: string } = { url: joinAt(base, path), short: shortAddress(base) };
  // SDK 0.13.2: on a box with short room links, "play.example.net/AB12" opens the room directly.
  const room = roomLink(ctx, code);
  if (room) out.roomShort = room.short;
  return out;
}

/**
 * SDK 0.13.2 (box 0.15.6): the room's short link, { url: "https://play.example.net/AB12",
 * short: "play.example.net/AB12" }, when the box serves them (ctx.venue.roomLinks) and your
 * status gives the room a joinPath. Undefined off a box or on older boxes.
 */
export function roomLink(ctx: VenueContext | null, code: string | undefined): { url: string; short: string } | undefined {
  const play = ctx && !ctx.standalone && ctx.venue.roomLinks ? ctx.venue.playUrl : undefined;
  if (!play || !code || !/^[A-Za-z0-9]{3,8}$/.test(code)) return undefined;
  // Room links live at the root of the games list's address.
  const url = `${new URL(play).origin}/${code.toUpperCase()}`;
  return { url, short: shortAddress(url) };
}

export type TableState = "connected" | "reconnecting" | "closed";

export interface TableModeController {
  /** Show the standard banner: "reconnecting" (top strip) or "closed" (full screen). */
  setState(state: TableState, message?: string): void;
  /** Undo everything tableMode did. */
  stop(): void;
}

const NOOP: TableModeController = { setState: () => undefined, stop: () => undefined };

/**
 * For the table (TV) view. On a box it:
 *  - hides the mouse pointer (nobody can use one on a cast TV);
 *  - keeps the screen awake (Wake Lock, re-taken when the page becomes visible);
 *  - sets --bg-safe-x / --bg-safe-y (5% margins) for your layout;
 *  - gives you a standard "Reconnecting…" strip and "Room closed" screen via setState();
 *  - marks the page as a shared screen (SDK 0.5.0+), so the announcement banner and other
 *    personal-device extras hide themselves (see markSharedScreen).
 * It does NOT need your own wake-lock code alongside it; drop yours while it's on.
 * Off a box it does nothing and setState is a no-op (rule 1), unless always: true.
 */
export function tableMode(ctx: VenueContext | null | undefined, opts: { always?: boolean; doc?: Document } = {}): TableModeController {
  if (!isOnBox(ctx) && !opts.always) return NOOP;
  const doc = opts.doc ?? document;
  const style = doc.createElement("style");
  style.dataset.bargames = "table";
  style.textContent = [
    ":root{--bg-safe-x:5vw;--bg-safe-y:5vh}",
    "html,body,*{cursor:none!important}",
    "#bargames-table-banner{position:fixed;z-index:2147483647;left:0;right:0;font:600 3.2vh/1.3 system-ui,sans-serif;text-align:center;color:#fff;pointer-events:none}",
    "#bargames-table-banner[data-state=reconnecting]{top:0;padding:1.2vh;background:rgba(180,90,0,.92)}",
    "#bargames-table-banner[data-state=closed]{inset:0;display:flex;align-items:center;justify-content:center;font-size:6vh;background:var(--venue-bg,#101528)}",
  ].join("\n");
  doc.head.appendChild(style);
  const unmark = markSharedScreen(true, doc);
  const banner = doc.createElement("div");
  banner.id = "bargames-table-banner";
  banner.hidden = true;
  doc.body.appendChild(banner);

  type Sentinel = { release(): Promise<void> };
  let lock: Sentinel | undefined;
  const nav = (doc.defaultView?.navigator ?? (globalThis as { navigator?: Navigator }).navigator) as (Navigator & { wakeLock?: { request(t: "screen"): Promise<Sentinel> } }) | undefined;
  const wake = () => {
    if (doc.visibilityState !== "visible" || !nav?.wakeLock) return;
    nav.wakeLock.request("screen").then((l) => (lock = l), () => undefined);
  };
  wake();
  doc.addEventListener("visibilitychange", wake);

  return {
    setState(state, message) {
      banner.hidden = state === "connected";
      banner.dataset.state = state;
      banner.textContent = state === "connected" ? "" : (message ?? (state === "reconnecting" ? "Reconnecting…" : "This room has closed"));
    },
    stop() {
      doc.removeEventListener("visibilitychange", wake);
      void lock?.release().catch(() => undefined);
      unmark();
      style.remove();
      banner.remove();
    },
  };
}

/** The attribute on <html> that marks a shared screen (a TV, a table display). */
export const SHARED_SCREEN_ATTR = "data-bargames-screen";

/**
 * Marks (or unmarks) this page as a shared screen: a TV or table display that nobody holds.
 * tableMode() does this for you; call it yourself when a page becomes a shared screen some
 * other way (e.g. a table that opened a plain room URL with ?display=1). The SDK's
 * announcement banner and the kit's VenueAnnouncement hide on shared screens (the box puts
 * announcements on idle TVs itself). Returns a function that undoes it.
 */
export function markSharedScreen(on = true, doc: Document = document): () => void {
  const root = doc.documentElement;
  if (!root) return () => undefined;
  const before = root.getAttribute(SHARED_SCREEN_ATTR);
  if (on) root.setAttribute(SHARED_SCREEN_ATTR, "shared");
  else root.removeAttribute(SHARED_SCREEN_ATTR);
  return () => {
    if (before === null) root.removeAttribute(SHARED_SCREEN_ATTR);
    else root.setAttribute(SHARED_SCREEN_ATTR, before);
  };
}

/** True while the page is marked as a shared screen. */
export function isSharedScreen(doc: Document = document): boolean {
  return doc.documentElement?.getAttribute(SHARED_SCREEN_ATTR) === "shared";
}

export interface GamesLinkController {
  /** Re-render from a newer context (e.g. from watchVenue). */
  update(ctx: VenueContext | null | undefined): void;
  /** Remove the link and its CSS. */
  remove(): void;
}

/**
 * For your landing page only (not during play, never on the TV view): adds a
 * "← All games" link back to the venue's games list, with "Also playing: …" under it,
 * at the end of `container` (default document.body). Styled from the venue theme.
 * Off a box it adds nothing (rule 1); it also stays empty on a box that sent no games
 * list address. Prefer your own markup? Use gamesListUrl() / otherGames() instead.
 */
export function gamesLink(
  ctx: VenueContext | null | undefined,
  opts: GamesLinkOptions & { container?: HTMLElement; doc?: Document } = {},
): GamesLinkController {
  const doc = opts.doc ?? document;
  let nav: HTMLElement | undefined;
  let style: HTMLStyleElement | undefined;
  const render = (c: VenueContext | null | undefined) => {
    const html = gamesLinkHtml(c, opts);
    if (!html) return void (nav && (nav.hidden = true));
    if (!nav) {
      style = doc.createElement("style");
      style.dataset.bargames = "games-link";
      style.textContent = GAMES_LINK_CSS;
      doc.head.appendChild(style);
      nav = doc.createElement("nav");
      nav.className = "bargames-games-link";
      nav.setAttribute("aria-label", "Venue games");
      (opts.container ?? doc.body).appendChild(nav);
    }
    nav.hidden = false;
    nav.innerHTML = html;
  };
  render(ctx);
  return {
    update: render,
    remove() {
      nav?.remove();
      style?.remove();
      nav = style = undefined;
    },
  };
}

export interface AnnouncementController {
  update(ctx: VenueContext | null | undefined): void;
  remove(): void;
}

/**
 * Shows the staff's announcement as a strip at the top of the page (sticky, so it stays
 * in view and never covers your layout), with a close
 * button (dismissed per message, for this browser tab's session). Hides itself when the
 * announcement expires or the staff take it down. Feed it newer contexts with update()
 * (watchVenue). Off a box it shows nothing (rule 1).
 */
export function announcementBanner(ctx: VenueContext | null | undefined, opts: { doc?: Document; storage?: Pick<Storage, "getItem" | "setItem"> } = {}): AnnouncementController {
  const doc = opts.doc ?? document;
  const store = opts.storage ?? (() => {
    try {
      return sessionStorage;
    } catch {
      return undefined;
    }
  })();
  const KEY = "bargames.dismissed";
  const dismissed = () => {
    try {
      return store?.getItem(KEY) ?? "";
    } catch {
      return "";
    }
  };
  let el: HTMLElement | undefined;
  let style: HTMLStyleElement | undefined;
  let current: VenueContext | null | undefined = ctx;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ro: { disconnect(): void } | undefined;
  /** SDK 0.11.2/0.11.3: the strip's height on <html> as --bargames-announcement-bottom or -top (0px otherwise). */
  const publish = () => {
    const h = el && !el.hidden ? el.offsetHeight || 0 : 0;
    const bottom = el?.dataset.position === "bottom";
    doc.documentElement?.style?.setProperty?.(ANNOUNCEMENT_BOTTOM_VAR, `${bottom ? Math.round(h) : 0}px`);
    doc.documentElement?.style?.setProperty?.(ANNOUNCEMENT_TOP_VAR, `${bottom ? 0 : Math.round(h)}px`);
  };
  const render = () => {
    if (timer) clearTimeout(timer);
    const a = activeAnnouncement(current);
    if (!a || dismissed() === a.id) {
      if (el) el.hidden = true;
      return publish();
    }
    if (!el) {
      style = doc.createElement("style");
      style.dataset.bargames = "announcement";
      style.textContent =
        "#bargames-announcement{position:sticky;z-index:2147483646;top:0;margin:0;display:flex;gap:12px;align-items:center;justify-content:center;padding:10px 48px 10px 16px;" +
        "background:var(--venue-primary,#f2b33d);color:var(--venue-on-primary,#111);font:600 15px/1.4 var(--venue-font,system-ui,sans-serif);text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.3)}" +
        "#bargames-announcement[data-position=bottom]{position:fixed;top:auto;bottom:0;left:0;right:0;box-shadow:0 -2px 8px rgba(0,0,0,.3)}" +
        // SDK 0.11.0: where it shows. Shared screens (TV views) are marked by tableMode()/markSharedScreen().
        "#bargames-announcement[hidden],html[data-bargames-screen=shared] #bargames-announcement[data-show=phones],html:not([data-bargames-screen=shared]) #bargames-announcement[data-show=tvs]{display:none}#bargames-announcement button{all:unset;box-sizing:border-box;position:absolute;right:6px;top:50%;transform:translateY(-50%);width:36px;height:36px;display:flex;align-items:center;justify-content:center;border-radius:50%;color:inherit;font:400 24px/1 system-ui,sans-serif;cursor:pointer}#bargames-announcement button:focus-visible{outline:2px solid currentColor}";
      doc.head.appendChild(style);
      el = doc.createElement("div");
      el.id = "bargames-announcement";
      el.setAttribute("role", "status");
      // First in the page and sticky: pushes the game down instead of covering it.
      if (typeof doc.body.prepend === "function") doc.body.prepend(el);
      else doc.body.appendChild(el);
    }
    el.hidden = false;
    el.dataset.show = a.show ?? "everywhere";
    el.dataset.position = a.position ?? "top";
    el.textContent = a.text;
    const close = doc.createElement("button");
    close.type = "button";
    close.setAttribute("aria-label", "Dismiss");
    close.textContent = "×";
    close.onclick = () => {
      try {
        store?.setItem(KEY, a.id);
      } catch {
        /* storage blocked: dismissed until reload */
      }
      if (el) el.hidden = true;
      publish();
    };
    el.appendChild(close);
    publish();
    const RO = (globalThis as { ResizeObserver?: new (cb: () => void) => { observe(e: Element): void; disconnect(): void } }).ResizeObserver;
    if (!ro && RO) {
      const obs = new RO(publish);
      obs.observe(el);
      ro = obs;
    }
    if (a.until) timer = setTimeout(render, Math.min(Math.max(Date.parse(a.until) - Date.now(), 0) + 50, 2 ** 31 - 1));
  };
  render();
  return {
    update(c) {
      current = c;
      render();
    },
    remove() {
      if (timer) clearTimeout(timer);
      ro?.disconnect();
      ro = undefined;
      if (el) el.hidden = true;
      publish();
      el?.remove();
      style?.remove();
      el = style = undefined;
    },
  };
}

export { BASE_META, basePath, bgUrl, normalizeBasePath, shortAddress, socketIoPath } from "./base.js";
export { activeAnnouncement, activeCountdown, ANNOUNCEMENT_BOTTOM_VAR, ANNOUNCEMENT_HIDE_CSS, ANNOUNCEMENT_TOP_VAR, boxAdminUrl, formatCountdown, gamesLinkHtml, gamesListUrl, otherGames, GAMES_LINK_CSS, type GamesLinkOptions } from "./links.js";
export type { Announcement, Countdown, LeaderboardSummary, PlayerProfile, VenueGameLink, VenueLocation } from "./protocol.js";

export interface CountdownController {
  update(ctx: VenueContext | null | undefined): void;
  remove(): void;
}

/**
 * SDK 0.9.0: the venue's lobby countdown ("Trivia starts in 4:05", with a Join link when
 * there's a room) as a strip at the bottom of the page, ticking every second. Fine on TV
 * pages too. Off a box it adds nothing.
 */
export function countdownBanner(ctx: VenueContext | null | undefined, opts: { doc?: Document } = {}): CountdownController {
  const doc = opts.doc ?? document;
  let current = ctx;
  let el: HTMLElement | undefined;
  let style: HTMLStyleElement | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const render = () => {
    const c = activeCountdown(current);
    if (!c) {
      if (el) el.hidden = true;
      if (timer) clearInterval(timer);
      timer = undefined;
      return;
    }
    if (!el) {
      style = doc.createElement("style");
      style.dataset.bargames = "countdown";
      style.textContent =
        "#bargames-countdown{position:fixed;z-index:2147483645;left:50%;bottom:16px;transform:translateX(-50%);padding:10px 18px;border-radius:999px;background:var(--venue-surface,#1c2346);color:var(--venue-text,#f4f6ff);font:700 16px/1.3 var(--venue-font,system-ui,sans-serif);box-shadow:0 4px 16px rgba(0,0,0,.4)}" +
        "#bargames-countdown[hidden]{display:none}#bargames-countdown b{color:var(--venue-primary,#f2b33d);font-variant-numeric:tabular-nums}#bargames-countdown a{color:inherit;margin-left:10px}";
      doc.head.appendChild(style);
      el = doc.createElement("div");
      el.id = "bargames-countdown";
      el.setAttribute("role", "timer");
      doc.body.appendChild(el);
    }
    el.hidden = false;
    el.textContent = `${c.label} `;
    const t = doc.createElement("b");
    t.textContent = formatCountdown(c.secondsLeft);
    el.appendChild(t);
    if (c.joinUrl) {
      const a = doc.createElement("a");
      a.href = c.joinUrl;
      a.textContent = "Join";
      el.appendChild(a);
    }
    timer ??= setInterval(render, 1000);
  };
  render();
  return {
    update(c) {
      current = c;
      render();
    },
    remove() {
      if (timer) clearInterval(timer);
      el?.remove();
      style?.remove();
      el = style = undefined;
    },
  };
}

/** STUB (planned): the signed-in player's venue profile. Always null for now. */
export async function venueProfile(): Promise<null> {
  return null;
}
export type { VenueContext } from "./protocol.js";

let captionWatchers = 0;

/**
 * SDK 0.28.0: live captions for a page that places them itself (manifest "captions":
 * { "place": true }; Bingo puts them where they don't cover the board). While a watcher is
 * on, the box doesn't draw its caption bar over this page, and `fn` gets each update:
 * `lines` (finished, at most 2), `partial` (the line in progress), or `clear: true`.
 * Captions reach the pages the box shows on its TVs and screens; anywhere else (phones,
 * off a box) nothing ever arrives. Returns a function that stops watching.
 */
export function watchCaptions(fn: (frame: CaptionFrame) => void, opts: { doc?: Document } = {}): () => void {
  const doc = opts.doc ?? (typeof document !== "undefined" ? document : undefined);
  const win = doc?.defaultView;
  if (!doc || !win) return () => undefined;
  const on = (e: Event) => {
    const f = (e as CustomEvent<CaptionFrame>).detail;
    if (f && Array.isArray(f.lines)) fn(f);
  };
  win.addEventListener(CAPTION_EVENT, on);
  captionWatchers++;
  doc.documentElement.setAttribute(CAPTION_PLACE_ATTR, "place");
  let off = false;
  return () => {
    if (off) return;
    off = true;
    win.removeEventListener(CAPTION_EVENT, on);
    if (--captionWatchers <= 0) {
      captionWatchers = 0;
      doc.documentElement.removeAttribute(CAPTION_PLACE_ATTR);
    }
  };
}
export { CAPTION_BOTTOM_VAR, CAPTION_EVENT, CAPTION_PLACE_ATTR } from "./protocol.js";
export type { CaptionFrame } from "./protocol.js";
