// Box 0.46.0: an announcement for some TVs only. Pages draw the venue's announcement
// themselves, but a page doesn't know which TV it's on, so core keeps a TV-targeted
// announcement off the pages' feed (phones still get it, unless it's "TVs only") and the broker
// draws it on the chosen TVs instead: a bar in the page the box's own Chromium renders (plugged-in
// screens, the virtual TV, and the AirPlay channels that feed Rokus and Apple TVs). It's drawn
// again every few seconds, so it survives the TV moving to another page. A chosen TV that
// shares an AirPlay channel with TVs that aren't chosen gets a channel of its own first
// (`separate`), or they'd all show it. Venuebox apps can't draw it yet.

export interface TvAnnouncement {
  text: string;
  position?: "top" | "bottom";
  /** ISO time it comes down; the page also takes it down itself then. */
  until?: string;
  /** Display ids. */
  tvs: string[];
  colors?: { background?: string; text?: string };
}

/** `a` is what the script draws (null = take it down), for screens that draw it themselves. */
export type Overlay = (tv: string, script: string, a: TvAnnouncement | null) => Promise<string | undefined>;

const ELEMENT = "bargames-tv-announcement";
const COLOR = /^#[0-9a-f]{3,8}$/i;

/** The script a page runs: draws, updates or removes the bar. Self-contained; safe to run again and again. */
export function announcementScript(a: TvAnnouncement | null, n = 0): string {
  const data = a
    ? {
        text: a.text,
        bottom: a.position === "bottom",
        until: a.until ? Date.parse(a.until) : 0,
        bg: a.colors?.background && COLOR.test(a.colors.background) ? a.colors.background : "#101528",
        fg: a.colors?.text && COLOR.test(a.colors.text) ? a.colors.text : "#f4f6ff",
      }
    : null;
  // `n` keeps each run's text different, so nothing upstream skips it as "already drawn".
  return `/*${n}*/(function(a){var d=document,h=d.documentElement,el=d.getElementById(${JSON.stringify(ELEMENT)});
function off(){var e=d.getElementById(${JSON.stringify(ELEMENT)});if(e)e.remove();if(h&&h.dataset.bgTvAnn){h.style.removeProperty("--bargames-announcement-bottom");delete h.dataset.bgTvAnn}}
if(!a||(a.until&&a.until<=Date.now())){off();return}
if(!d.body)return;
if(!el){el=d.createElement("div");el.id=${JSON.stringify(ELEMENT)};el.setAttribute("role","status");d.body.appendChild(el)}
if(el.textContent!==a.text)el.textContent=a.text;
el.style.cssText="position:fixed;left:0;right:0;"+(a.bottom?"bottom:0;":"top:0;")+"z-index:2147483647;box-sizing:border-box;padding:.45em 4vw;margin:0;background:"+a.bg+";color:"+a.fg+";font:700 clamp(20px,2.6vw,60px)/1.25 var(--bargames-font,system-ui,sans-serif);text-align:center;box-shadow:0 2px 14px rgba(0,0,0,.45);pointer-events:none";
if(a.bottom){h.style.setProperty("--bargames-announcement-bottom",el.offsetHeight+"px");h.dataset.bgTvAnn="1"}else if(h.dataset.bgTvAnn){h.style.removeProperty("--bargames-announcement-bottom");delete h.dataset.bgTvAnn}
clearTimeout(window.__bgTvAnnT);if(a.until)window.__bgTvAnnT=setTimeout(off,Math.max(0,a.until-Date.now()));
})(${JSON.stringify(data).replace(/</g, "\\u003c")})`;
}

export interface AnnounceResult {
  shown: string[];
  skipped: { tv: string; reason: string }[];
}

export class TvAnnouncer {
  private current: TvAnnouncement | null = null;
  /** TVs it was last drawn on (to take it off them). */
  private drawn = new Set<string>();
  private timer?: NodeJS.Timeout;
  private n = 0;

  constructor(
    private readonly o: {
      overlay: Overlay;
      /** Gives the chosen TVs AirPlay channels of their own ([] = forget). */
      separate?: (tvs: string[]) => Promise<void>;
      repaintMs?: number;
    },
  ) {}

  get state(): TvAnnouncement | null {
    return this.current;
  }

  async set(a: TvAnnouncement | null): Promise<AnnounceResult> {
    const live = a && a.tvs.length && a.text && !(a.until && Date.parse(a.until) <= Date.now()) ? a : null;
    this.current = live;
    const gone = [...this.drawn].filter((tv) => !live?.tvs.includes(tv));
    await Promise.all(gone.map((tv) => this.o.overlay(tv, announcementScript(null, ++this.n), null).catch(() => undefined)));
    for (const tv of gone) this.drawn.delete(tv);
    await this.o.separate?.(live?.tvs ?? []).catch(() => undefined);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (!live) return { shown: [], skipped: [] };
    this.timer = setInterval(() => void this.paint().catch(() => undefined), this.o.repaintMs ?? 4000);
    this.timer.unref?.();
    return this.paint();
  }

  /** Draws it on every chosen TV (again). */
  async paint(): Promise<AnnounceResult> {
    const a = this.current;
    if (!a) return { shown: [], skipped: [] };
    if (a.until && Date.parse(a.until) <= Date.now()) {
      await this.set(null);
      return { shown: [], skipped: [] };
    }
    const shown: string[] = [];
    const skipped: { tv: string; reason: string }[] = [];
    await Promise.all(
      a.tvs.map(async (tv) => {
        const why = await this.o.overlay(tv, announcementScript(a, ++this.n), a).catch(() => "error");
        if (why) skipped.push({ tv, reason: why });
        else {
          shown.push(tv);
          this.drawn.add(tv);
        }
      }),
    );
    return { shown, skipped };
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
