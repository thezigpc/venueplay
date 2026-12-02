// Box 0.40.0: live captions on the venue's TVs (SDK 0.28.0 bg.captions, e.g. Venuebox Captions).
// The broker draws a caption bar into the pages its own Chromium shows (plugged-in screens,
// the virtual TV, and the AirPlay renderer that feeds Apple TVs and Rokus), and sends Venuebox
// apps a "caption" message. Pages that place captions themselves (client watchCaptions marks
// <html data-bargames-captions="place">) get the frame as a window event and no bar.
// Caption text is never logged or stored.

import { CAPTION_BOTTOM_VAR, CAPTION_EVENT, CAPTION_PLACE_ATTR, type CaptionFrame, type CaptionStyle } from "@bargames/sdk";

/** The bar fades this long after the last update. */
export const CAPTION_FADE_MS = 8000;
const MAX_TEXT = 300;

/**
 * The script a page runs for one frame: dispatches the event, then draws (or removes) the
 * bar unless the page places captions itself. Self-contained; safe to run again and again.
 */
export function captionScript(frame: CaptionFrame): string {
  return `(function(f){var d=document,h=d.documentElement;if(!h)return;
try{window.dispatchEvent(new CustomEvent(${JSON.stringify(CAPTION_EVENT)},{detail:f}))}catch(e){}
var V=${JSON.stringify(CAPTION_BOTTOM_VAR)},el=d.getElementById("bargames-captions");
function gone(){var x=d.getElementById("bargames-captions");if(x)x.remove();h.style.setProperty(V,"0px")}
clearTimeout(window.__bgCapT);
if(h.getAttribute(${JSON.stringify(CAPTION_PLACE_ATTR)})==="place"||f.clear||(!f.lines.length&&!f.partial)){gone();return}
if(!el){el=d.createElement("div");el.id="bargames-captions";el.setAttribute("aria-live","polite");el.setAttribute("role","status");
el.style.cssText="position:fixed;left:0;right:0;bottom:var(--bargames-announcement-bottom,0px);z-index:2147483646;box-sizing:border-box;padding:.3em 4vw .4em;background:rgba(0,0,0,.84);color:#fff;font:600 clamp(22px,3.3vw,72px)/1.25 var(--bargames-font,system-ui,sans-serif);text-align:center;pointer-events:none;text-shadow:0 2px 4px #000;transition:opacity .3s";
(d.body||h).appendChild(el)}
var st=f.style||{},k=st.size==="small"?.75:st.size==="large"?1.4:1;
el.style.fontSize="clamp("+Math.round(22*k)+"px,"+(3.3*k).toFixed(2)+"vw,"+Math.round(72*k)+"px)";
el.style.textTransform=st.caps?"uppercase":"none";
var rows=f.partial?f.lines.slice(-1).concat([f.partial]):f.lines.slice(-2);
el.textContent="";
for(var i=0;i<rows.length;i++){var r=d.createElement("div");r.textContent=rows[i];r.style.cssText="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"+(f.partial&&i===rows.length-1?";opacity:.85":"");el.appendChild(r)}
h.style.setProperty(V,el.offsetHeight+"px");
window.__bgCapT=setTimeout(gone,${CAPTION_FADE_MS});
})(${JSON.stringify(frame)})`;
}

/** Tidies caption text: one line, no control characters, at most 300 characters. */
export function cleanCaption(text: unknown): string {
  if (typeof text !== "string") return "";
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_TEXT);
}

/**
 * The caption bar's state: the last 2 finished lines and the line in progress. It clears
 * itself CAPTION_FADE_MS after the last update (onClear is told, to clear the TVs).
 */
export class CaptionState {
  private lines: string[] = [];
  private partial?: string;
  private timer?: NodeJS.Timeout;
  constructor(private readonly onClear: () => void, private readonly fadeMs = CAPTION_FADE_MS) {}

  update(text: string, final: boolean): CaptionFrame {
    if (final) {
      this.lines = [...this.lines, text].slice(-2);
      this.partial = undefined;
    } else this.partial = text;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.lines = [];
      this.partial = undefined;
      this.onClear();
    }, this.fadeMs);
    this.timer.unref?.();
    return this.frame();
  }
  clear(): CaptionFrame {
    clearTimeout(this.timer);
    this.lines = [];
    this.partial = undefined;
    return { lines: [], clear: true, at: Date.now() };
  }
  frame(): CaptionFrame {
    return { lines: [...this.lines], ...(this.partial ? { partial: this.partial } : {}), at: Date.now() };
  }
  stop() {
    clearTimeout(this.timer);
  }
}

// ---------------------------------------------------------------- DevTools

interface Conn {
  ws: WebSocket;
  open: Promise<void>;
  nextId: number;
  waiting: Map<number, (ok: boolean) => void>;
}
const conns = new Map<number, Conn>();

async function connect(port: number): Promise<Conn> {
  const have = conns.get(port);
  if (have && have.ws.readyState <= 1) {
    await have.open;
    return have;
  }
  const list = (await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })).json()) as { type: string; webSocketDebuggerUrl?: string }[];
  const url = list.find((p) => p.type === "page" && p.webSocketDebuggerUrl)?.webSocketDebuggerUrl;
  if (!url) throw new Error("no page");
  const ws = new WebSocket(url);
  const c: Conn = {
    ws,
    nextId: 1,
    waiting: new Map(),
    open: new Promise((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("DevTools connection failed")), { once: true });
    }),
  };
  ws.addEventListener("message", (e) => {
    try {
      const m = JSON.parse(String(e.data)) as { id?: number; error?: unknown };
      if (m.id !== undefined) {
        c.waiting.get(m.id)?.(!m.error);
        c.waiting.delete(m.id);
      }
    } catch {
      /* not ours */
    }
  });
  ws.addEventListener("close", () => {
    if (conns.get(port) === c) conns.delete(port);
    for (const w of c.waiting.values()) w(false);
    c.waiting.clear();
  });
  conns.set(port, c);
  await c.open;
  return c;
}

/** Runs an expression in the page of the Chromium on this DevTools port. False when it couldn't. */
export async function cdpEvaluate(port: number, expression: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const c = await connect(port);
    const id = c.nextId++;
    return await new Promise<boolean>((resolve) => {
      const t = setTimeout(() => {
        c.waiting.delete(id);
        resolve(false);
      }, timeoutMs);
      c.waiting.set(id, (ok) => {
        clearTimeout(t);
        resolve(ok);
      });
      c.ws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression } }));
    });
  } catch {
    conns.get(port)?.ws.close();
    conns.delete(port);
    return false;
  }
}

/** Closes the cached DevTools connection for a port (its Chromium went away). */
export function cdpForget(port: number) {
  conns.get(port)?.ws.close();
  conns.delete(port);
}

// ---------------------------------------------------------------- the box's captions

export interface CaptionDrawResult {
  shown: string[];
  skipped: { tv: string; reason: string }[];
}
export type CaptionDraw = (frame: CaptionFrame, script: string, tvs?: string[]) => Promise<CaptionDrawResult>;

/**
 * One caption bar for the whole box (one app shows captions at a time). A partial that
 * arrives while the last update is still being drawn is dropped (the next one carries the
 * whole state); finished lines are always drawn.
 */
export class BoxCaptions {
  private readonly state: CaptionState;
  private tvs?: string[];
  /** Box 0.42.0: the venue's caption style, on every frame. */
  private style?: CaptionStyle;
  private busy?: Promise<CaptionDrawResult>;
  private last: CaptionDrawResult = { shown: [], skipped: [] };

  constructor(
    private readonly draw: CaptionDraw,
    fadeMs = CAPTION_FADE_MS,
  ) {
    this.state = new CaptionState(() => {
      const f: CaptionFrame = { lines: [], clear: true, at: Date.now(), ...(this.style ? { style: this.style } : {}) };
      void this.draw(f, captionScript(f), this.tvs).catch(() => undefined);
    }, fadeMs);
  }

  async show(text: unknown, final: boolean, tvs?: string[], style?: CaptionStyle): Promise<CaptionDrawResult> {
    const t = cleanCaption(text);
    if (!t) return this.last;
    // Box 0.42.0: TVs that stopped being caption TVs (the room moved, a TV was switched off
    // for captions) are cleared now rather than when the bar fades.
    const gone = this.tvs && tvs ? this.tvs.filter((x) => !tvs.includes(x)) : [];
    if (gone.length) {
      const c: CaptionFrame = { lines: [], clear: true, at: Date.now() };
      void this.draw(c, captionScript(c), gone).catch(() => undefined);
    }
    this.tvs = tvs;
    this.style = style;
    if (this.busy && !final) {
      this.state.update(t, false);
      return this.last;
    }
    const f = { ...this.state.update(t, final), ...(style ? { style } : {}) };
    const p = this.draw(f, captionScript(f), tvs);
    this.busy = p;
    try {
      this.last = await p;
      return this.last;
    } finally {
      if (this.busy === p) this.busy = undefined;
    }
  }

  async clear(tvs?: string[]): Promise<CaptionDrawResult> {
    const f = this.state.clear();
    return this.draw(f, captionScript(f), tvs ?? this.tvs);
  }

  stop() {
    this.state.stop();
  }
}
