// Box 0.33.1: ends a video nobody is watching. A TV that was handed a video (content
// "external", app "video") is let go (box 0.34.0: the box stops sending to it; or the idle
// screen, if the venue chose that) when the video has made no progress for two hours:
// paused, stopped, failed, or "playing" at the same second.
// A player that reports no position at all (an Apple TV often reports none) can't be told
// from one that is playing, so it gets five hours from when the video was first seen:
// longer than a film. Another video on the same TV starts the count again, and so does
// playing the same one again (`started`).

import type { Logger } from "@bargames/common";
import type { IdleContent } from "./tvWatch.js";

/** What the TV gets when its video is ended: nothing from the box, or the idle screen. */
export type AfterVideo = IdleContent | { kind: "off" };

export const VIDEO_STALE_MS = 2 * 60 * 60_000;
export const VIDEO_BLIND_MS = 5 * 60 * 60_000;

export interface VideoDisplay {
  id: string;
  content?: { kind: string; app?: string; provider?: string; title?: string };
}

export interface VideoWatchDeps {
  displays(): Promise<VideoDisplay[]>;
  /** The TV's player; undefined when it can't be asked (decide next time). */
  status(displayId: string): Promise<{ state: string; position?: number } | undefined>;
  stop(displayId: string): Promise<unknown>;
  show(displayIds: string[], content: AfterVideo): Promise<unknown>;
  after(): Promise<AfterVideo>;
  log: Logger;
  now?: () => number;
  staleMs?: number;
  blindMs?: number;
}

interface Seen {
  title: string;
  /** When this video was first seen on the TV. */
  since: number;
  /** When it last moved (or was first seen). */
  moved: number;
  position?: number;
}

export class VideoWatch {
  private readonly seen = new Map<string, Seen>();
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(private readonly d: VideoWatchDeps) {}

  start(intervalMs = 5 * 60_000): void {
    this.timer ??= setInterval(() => void this.sweep().catch((err) => this.d.log.warn("videowatch", "sweep failed", { err: String(err) })), intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** A video was just handed to this TV: its count starts now, even for the same title. */
  started(displayId: string): void {
    this.seen.delete(displayId);
  }

  async sweep(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = (this.d.now ?? Date.now)();
      const staleMs = this.d.staleMs ?? VIDEO_STALE_MS;
      const blindMs = this.d.blindMs ?? VIDEO_BLIND_MS;
      const live = new Set<string>();
      for (const tv of await this.d.displays()) {
        const c = tv.content;
        if (c?.kind !== "external" || c.app !== "video") continue;
        live.add(tv.id);
        const title = c.title ?? "";
        let s = this.seen.get(tv.id);
        if (!s || s.title !== title) this.seen.set(tv.id, (s = { title, since: now, moved: now }));
        const st = await this.d.status(tv.id).catch(() => undefined);
        if (!st) continue;
        let why: string | undefined;
        if (st.state === "playing" && st.position === undefined) {
          if (now - s.since >= blindMs) why = "playing for longer than a film, with no position";
        } else {
          if (st.state === "playing" && st.position !== s.position) s.moved = now;
          s.position = st.position;
          if (now - s.moved >= staleMs) why = st.state === "playing" ? "stuck at the same second" : st.state;
        }
        if (!why) continue;
        this.seen.delete(tv.id);
        this.d.log.info("videowatch", "video left on, ended", { display: tv.id, provider: c.provider, why, hours: Math.round((now - s.since) / 360_000) / 10 });
        await this.d.stop(tv.id).catch(() => undefined);
        await this.d.show([tv.id], await this.d.after());
      }
      for (const id of [...this.seen.keys()]) if (!live.has(id)) this.seen.delete(id);
    } finally {
      this.running = false;
    }
  }
}
