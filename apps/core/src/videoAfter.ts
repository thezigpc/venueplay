// Box 0.50.0: where a TV goes when a video an app handed it (content "external", app
// "video") ends or is stopped: back to what the box showed before, nothing, the idle screen,
// or an app's TV page (the venue's choice; TVs page).
// A video is over when the app stopped it, or its player reads stopped or failed twice in a
// row. The return waits a few seconds, so an app playing the next one keeps the TV, and is
// dropped when anything else has taken the TV meanwhile.
// Everything is in memory: after a core restart only the left-on watch (videoWatch.ts) acts.

import type { Logger } from "@bargames/common";

/** What a TV shows, as the broker reports it. */
export interface BrokerContent {
  kind: string;
  app?: string;
  [more: string]: unknown;
}

/** The venue's choice for one TV, resolved. `to` is only what the log says. */
export type VideoChoice = { kind: "previous" } | { kind: "show"; content: unknown; to: string };

export interface VideoAfterDeps {
  /** The TV's content at the broker now (undefined: nothing, or no such TV). Throws when it can't be asked. */
  content(displayId: string): Promise<BrokerContent | undefined>;
  /** The TV's player; undefined when it can't be asked (decide next time). */
  status(displayId: string): Promise<{ state: string } | undefined>;
  show(displayIds: string[], content: unknown): Promise<unknown>;
  choice(displayId: string): Promise<VideoChoice>;
  log: Logger;
  graceMs?: number;
}

interface Tv {
  /** What the box showed before the video; undefined = nothing from the box. */
  before?: BrokerContent;
  /** Plays handed to the broker and not answered yet: the TV isn't judged meanwhile. */
  starting: number;
  /** A video was already on the TV when the last play was asked for. */
  hadVideo: boolean;
  /** Stopped or failed reads in a row. */
  misses: number;
  /** A return is under way (the grace timer or the sweep): the other one leaves it alone. */
  returning?: boolean;
  /** The video is over; the TV hasn't been returned yet. */
  over: boolean;
  timer?: NodeJS.Timeout;
  /** Bumped by every new play, so a return already under way gives up. */
  gen: number;
}

/** How long what `keep` saw waits for the app's play (an Apple TV can take most of a minute). */
const KEPT_MS = 3 * 60_000;
const isVideo = (c: BrokerContent | undefined) => c?.kind === "external" && c.app === "video";
/** Only what the box itself put there can be put back. */
const restorable = (c: BrokerContent | undefined) => (c?.kind === "url" || c?.kind === "idle" ? c : undefined);

export class VideoAfter {
  private readonly tvs = new Map<string, Tv>();
  /** What `keep` saw on a TV staff are handing to a media app, until its play arrives. */
  private readonly kept = new Map<string, { before?: BrokerContent; at: number }>();
  private sweeper?: NodeJS.Timeout;
  private sweeping = false;

  constructor(private readonly d: VideoAfterDeps) {}

  start(intervalMs = 10_000): void {
    this.sweeper ??= setInterval(() => void this.sweep().catch((err) => this.d.log.warn("video", "sweep failed", { err: String(err) })), intervalMs);
    this.sweeper.unref();
  }

  stop(): void {
    clearInterval(this.sweeper);
    for (const tv of this.tvs.values()) clearTimeout(tv.timer);
  }

  /** Call before the broker is told to play: remembers what the TV shows. */
  async started(displayId: string): Promise<void> {
    const known = this.tvs.get(displayId);
    const tv: Tv = known ?? { starting: 0, hadVideo: false, misses: 0, over: false, gen: 0 };
    this.tvs.set(displayId, tv);
    tv.starting++;
    tv.gen++;
    clearTimeout(tv.timer);
    tv.timer = undefined;
    let now: BrokerContent | undefined;
    try {
      now = await this.d.content(displayId);
    } catch {
      tv.hadVideo = Boolean(known);
      return;
    }
    tv.hadVideo = isVideo(now);
    // A second film keeps what was there before the first one.
    if (tv.hadVideo) return;
    // Staff's pick marked the TV as the app's before the app asked to play: use what `keep` saw.
    const kept = this.kept.get(displayId);
    this.kept.delete(displayId);
    if (now?.kind === "external" && kept && Date.now() - kept.at < KEPT_MS) tv.before = kept.before;
    else tv.before = restorable(now);
  }

  /**
   * Staff picked something for a media app to play on this TV, and the box is about to mark
   * the TV as that app's (so its own cast lets go): remember what it shows now, for the play
   * that follows. During a film, that is what was on before the film.
   */
  async keep(displayId: string): Promise<void> {
    const known = this.tvs.get(displayId);
    if (known) return void this.kept.set(displayId, { before: known.before, at: Date.now() });
    const now = await this.d.content(displayId).catch(() => undefined);
    if (now && !isVideo(now) && now.kind !== "external") this.kept.set(displayId, { before: restorable(now), at: Date.now() });
  }

  /** Is this TV's return being looked after here (a video an app handed it, not yet returned)? */
  tracking(displayId: string): boolean {
    return this.tvs.has(displayId);
  }

  /** The broker took the video. */
  playing(displayId: string): void {
    const tv = this.tvs.get(displayId);
    if (!tv) return;
    tv.starting = Math.max(0, tv.starting - 1);
    tv.misses = 0;
    tv.over = false;
  }

  /** The play didn't happen: forget what `started` remembered, unless a video was on already. */
  failed(displayId: string): void {
    const tv = this.tvs.get(displayId);
    if (!tv) return;
    tv.starting = Math.max(0, tv.starting - 1);
    if (!tv.hadVideo && !tv.starting) this.forget(displayId);
    else if (tv.over) this.ended(displayId);
  }

  /** The app stopped its video. */
  stopped(displayId: string): void {
    if (this.tvs.has(displayId)) this.ended(displayId);
  }

  async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      for (const [id, tv] of [...this.tvs]) {
        if (tv.starting) continue;
        const gen = tv.gen;
        const same = () => this.tvs.get(id) === tv && tv.gen === gen;
        let now: BrokerContent | undefined;
        try {
          now = await this.d.content(id);
        } catch {
          continue;
        }
        if (!same()) continue;
        if (!isVideo(now)) {
          this.forget(id);
          continue;
        }
        if (tv.timer) continue;
        // A return that couldn't reach the broker: try again.
        if (tv.over) {
          await this.back(id);
          continue;
        }
        const st = await this.d.status(id).catch(() => undefined);
        if (!st || !same() || tv.timer) continue;
        if (st.state !== "stopped" && st.state !== "error") tv.misses = 0;
        else if (++tv.misses >= 2) this.ended(id);
      }
    } finally {
      this.sweeping = false;
    }
  }

  private forget(displayId: string): void {
    clearTimeout(this.tvs.get(displayId)?.timer);
    this.tvs.delete(displayId);
  }

  private ended(displayId: string): void {
    const tv = this.tvs.get(displayId);
    if (!tv) return;
    tv.over = true;
    if (tv.timer) return;
    tv.timer = setTimeout(() => {
      tv.timer = undefined;
      void this.back(displayId).catch((err) => this.d.log.warn("video", "couldn't return the TV", { display: displayId, err: String(err) }));
    }, this.d.graceMs ?? 8000);
    tv.timer.unref?.();
  }

  private async back(displayId: string): Promise<void> {
    const tv = this.tvs.get(displayId);
    // Box 0.56.0: the grace timer and the sweep could both get here for one video (two shows, two log lines).
    if (!tv || tv.starting || tv.returning) return;
    tv.returning = true;
    try {
      await this.backNow(displayId, tv);
    } finally {
      tv.returning = false;
    }
  }

  private async backNow(displayId: string, tv: Tv): Promise<void> {
    const gen = tv.gen;
    const same = () => this.tvs.get(displayId) === tv && tv.gen === gen;
    // Whatever took the TV meanwhile (staff, a scene, closing time, the left-on watch) wins.
    const now = await this.d.content(displayId);
    if (!same()) return;
    if (!isVideo(now)) return this.forget(displayId);
    const choice = await this.d.choice(displayId);
    if (!same()) return;
    const content = choice.kind === "show" ? choice.content : (tv.before ?? { kind: "off" });
    const to = choice.kind === "show" ? choice.to : tv.before ? "previous" : "off";
    await this.d.show([displayId], content);
    if (same()) this.forget(displayId);
    this.d.log.info("video", "returned after video", { display: displayId, to });
  }
}
