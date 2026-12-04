// Box 0.40.0 (SDK 0.28.0): apps that hear the box's microphone input and show live captions.
//   audio.listen   bg.audio.inputs() / listen(): the broker captures (arecord), core checks the
//                  app and passes the PCM through. Needs the venue's approval
//                  (InstalledGame.listenApproved, Settings → Connected devices).
//   captions.show  bg.captions.show() / clear(): the broker draws the caption bar on the TVs.
//                  Needs the venue's approval too (InstalledGame.captionsApproved).
// Nothing heard or captioned is stored or logged. Core sends captions_on / captions_off
// (no text) when an app's captions start and stop.

import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import type { JsonStore, Logger } from "@bargames/common";
import { isIntegration, type AudioInput, type BarGamesEvent, type CaptionResult, type CaptionsSwitchArgs, type CaptionTarget, type CommandRequest, type CommandResult, type GameStatus } from "@bargames/sdk";
import type { Express, Request, RequestHandler, Response } from "express";
import { HttpError, type GameRegistry } from "./games.js";
import type { CaptionSettings, InstalledGame } from "./state.js";

/** What the broker says about an input (apps/broker/src/audio/inputs.ts InputView). */
interface BrokerInput {
  id: string;
  name: string;
  kind?: "usb" | "bluetooth";
  available: boolean;
  default: boolean;
  session?: BrokerListen;
}
interface BrokerListen {
  id: string;
  input: string;
  owner: string;
  sampleRate: number;
  channels: number;
  format: "s16le";
  state: "listening" | "ended";
  startedAt: string;
  endedAt?: string;
  endReason?: string;
  message?: string;
}

/** Captions go quiet (captions_off) after this long without an update. */
export const CAPTIONS_IDLE_MS = 60_000;

const h =
  (fn: (req: Request, res: Response) => unknown): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res)).catch(next);

const tvList = (v: unknown): string[] | undefined => {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 100 || !v.every((t) => typeof t === "string")) throw new HttpError(400, "tvs: a list of TV ids (bg.tvs())");
  return v as string[];
};

export class AppListen {
  /** The app showing captions now, and when it last sent one (for captions_off). */
  private captioning?: { gameId: string; at: number; timer?: NodeJS.Timeout };

  constructor(
    private readonly o: {
      games: GameRegistry;
      brokerCall: (method: string, sub: string, body?: unknown) => Promise<unknown>;
      /** The broker's base URL and token, for the PCM stream (brokerCall buffers JSON). */
      broker: { url: string; token: string };
      fetch: typeof fetch;
      publish: (evt: BarGamesEvent) => void;
      log: Logger;
      idleMs?: number;
      /** Box 0.42.0: caption TVs, the followed room, the style. */
      settings: JsonStore<CaptionSettings>;
      /** Which game room each TV shows (tvWatch's view). */
      casting: () => Promise<{ id: string; gameId: string; room: string }[]>;
      /** Box 0.42.2: TV names by id, for CaptionTarget.names. */
      names?: () => Promise<Record<string, string>>;
      /** A game's status, for "is the followed room still open" (undefined: can't tell). */
      status?: (game: InstalledGame) => Promise<GameStatus | undefined>;
      /** Box 0.42.3: the box can caption now (capabilities.ts; box 0.43.0: captions.on, not switched off, mic not muted). */
      available?: () => Promise<boolean>;
      /** Box 0.49.0: calls an app's command endpoint, for "captions_switch". */
      command?: (game: InstalledGame, body: CommandRequest) => Promise<{ status: number; result: CommandResult }>;
    },
  ) {}

  // ---------------------------------------------------------------- where captions go (box 0.42.0)

  private castCache?: { at: number; list: { id: string; gameId: string; room: string }[] };
  private async castingNow() {
    if (this.castCache && Date.now() - this.castCache.at < 2000) return this.castCache.list;
    const list = await this.o.casting().catch(() => this.castCache?.list ?? []);
    this.castCache = { at: Date.now(), list };
    return list;
  }

  /** The TVs that get captions now: the always-on ones plus the TVs showing the followed room. */
  async targetTvs(): Promise<string[]> {
    const c = this.o.settings.get();
    const out = new Set(c.always);
    const f = c.follow;
    if (f) {
      const g = this.o.games.get(f.gameId);
      if (!g || !g.enabled) await this.unfollow(f.gameId, f.room, "game off");
      else for (const t of await this.castingNow()) if (t.gameId === f.gameId && t.room.toUpperCase() === f.room) out.add(t.id);
    }
    return [...out];
  }

  async target(gameId?: string, room?: string): Promise<CaptionTarget> {
    const tvs = await this.targetTvs();
    const f = this.o.settings.get().follow;
    return {
      ...(f ? { following: f } : {}),
      ...(f && gameId ? { mine: f.gameId === gameId && (!room || f.room === room.toUpperCase()) } : {}),
      tvs,
      names: Object.fromEntries(Object.entries(((await this.o.names?.().catch(() => ({}))) ?? {}) as Record<string, string>).filter(([id]) => tvs.includes(id))),
      active: Boolean(this.captioning),
      // Box 0.42.3: can the box caption at all (a captioning app that's on, allowed, with a mic)?
      available: this.o.available ? await this.o.available().catch(() => true) : true,
      style: this.o.settings.get().style,
    };
  }

  /** A host chose captions for their room (the newest host wins). */
  async follow(gameId: string, room: string): Promise<void> {
    const r = room.trim().toUpperCase();
    const before = this.o.settings.get().follow;
    await this.o.settings.update((s) => void (s.follow = { gameId, room: r, since: new Date().toISOString() }));
    this.castCache = undefined;
    this.o.log.info("captions", "following a room", { game: gameId, room: r, ...(before ? { replaced: `${before.gameId}:${before.room}` } : {}) });
  }

  /** Stops following the room (if it's the one followed) and clears its TVs' captions. */
  async unfollow(gameId: string, room: string, why: string): Promise<boolean> {
    const f = this.o.settings.get().follow;
    if (!f || f.gameId !== gameId || f.room !== room.trim().toUpperCase()) return false;
    const tvs = (await this.castingNow()).filter((t) => t.gameId === gameId && t.room.toUpperCase() === f.room).map((t) => t.id);
    await this.o.settings.update((s) => void delete s.follow);
    this.castCache = undefined;
    this.o.log.info("captions", "stopped following a room", { game: gameId, room: f.room, why });
    const always = this.o.settings.get().always;
    const clear = tvs.filter((t) => !always.includes(t));
    if (clear.length) await this.o.brokerCall("POST", "/captions/clear", { tvs: clear }).catch(() => undefined);
    return true;
  }

  /** The game said the room ended (room_closed), or tvWatch found it gone. */
  async roomClosed(gameId: string, room: string): Promise<void> {
    await this.unfollow(gameId, room, "room ended");
  }

  /** Every minute: a followed room the game no longer lists (twice running) ends the follow. */
  private followMisses = 0;
  async checkFollow(): Promise<void> {
    const f = this.o.settings.get().follow;
    if (!f || !this.o.status) return void (this.followMisses = 0);
    const g = this.o.games.get(f.gameId);
    if (!g || !g.enabled) return void (await this.unfollow(f.gameId, f.room, "game off"));
    const st = await this.o.status(g).catch(() => undefined);
    if (!st || !Array.isArray(st.rooms)) return;
    if (st.rooms.some((r) => r.code.toUpperCase() === f.room)) return void (this.followMisses = 0);
    if (++this.followMisses >= 2) {
      this.followMisses = 0;
      await this.unfollow(f.gameId, f.room, "room gone");
    }
  }
  startFollowCheck(intervalMs = 60_000) {
    setInterval(() => void this.checkFollow().catch(() => undefined), intervalMs).unref();
  }

  /**
   * Box 0.43.0: captions off (or back on) box-wide. Off clears every TV now. Box 0.49.0: on
   * a change, apps with captions.switch are told; the answer is a note for staff when
   * switching on and one of them couldn't start.
   */
  async setOff(off: boolean): Promise<string | undefined> {
    if (Boolean(this.o.settings.get().off) === off) return undefined;
    await this.o.settings.update((s) => {
      if (off) s.off = true;
      else delete s.off;
    });
    this.o.log.info("captions", off ? "captions switched off" : "captions switched on", {});
    if (off) await this.o.brokerCall("POST", "/captions/clear", {}).catch(() => undefined);
    return this.tellApps(!off);
  }

  /** The apps the Captions switch commands: on, allowed to caption, with captions.switch. */
  private switchedApps(): InstalledGame[] {
    return this.o.games.list().filter((g) => g.enabled && g.manifest.captions?.show && g.manifest.captions.switch && g.captionsApproved);
  }

  /** Are those apps really at it? An app that listens: has a live session. Otherwise: is captioning. */
  private async switchAppStates(): Promise<{ id: string; name: string; running: boolean; message?: string }[]> {
    return Promise.all(
      this.switchedApps().map(async (g) => {
        const app = { id: g.id, name: g.manifest.name };
        if (!g.manifest.audio?.listen) return { ...app, running: this.captioning?.gameId === g.id };
        const list = ((await this.o.brokerCall("GET", `/audio/listen?owner=${encodeURIComponent(`app:${g.id}`)}`).catch(() => [])) as BrokerListen[]) ?? [];
        if (list.some((s) => s.state === "listening")) return { ...app, running: true };
        const last = list.filter((s) => s.state === "ended").sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""))[0];
        return { ...app, running: false, ...(last?.message ? { message: last.message } : {}) };
      }),
    );
  }

  /** Box 0.49.0 (SDK 0.31.0): sends "captions_switch" to those apps; a note for staff when starting one didn't work. */
  private async tellApps(on: boolean): Promise<string | undefined> {
    const command = this.o.command;
    if (!command) return undefined;
    const notes = await Promise.all(
      this.switchedApps().map(async (g) => {
        let problem: string | undefined;
        try {
          const { result } = await command(g, { command: "captions_switch", args: { on } satisfies CaptionsSwitchArgs });
          if (result.ok === false) problem = result.message ?? "no reason given";
        } catch (err) {
          problem = (err as Error).message;
        }
        this.o.log.info("captions", on ? "app told to start" : "app told to stop", { game: g.id, ok: problem === undefined });
        return on && problem !== undefined ? `${g.manifest.name} couldn't start: ${problem}` : undefined;
      }),
    );
    return notes.filter(Boolean).join(" ") || undefined;
  }

  /** Scenes and the admin: turn captions on or off for these TVs. */
  async setAlways(tvs: string[], on: boolean): Promise<string[]> {
    await this.o.settings.update((s) => {
      const set = new Set(s.always);
      for (const t of tvs) on ? set.add(t) : set.delete(t);
      s.always = [...set];
    });
    if (!on) {
      const f = this.o.settings.get().follow;
      const roomTvs = f ? (await this.castingNow()).filter((t) => t.gameId === f.gameId && t.room.toUpperCase() === f.room).map((t) => t.id) : [];
      const clear = tvs.filter((t) => !roomTvs.includes(t));
      if (clear.length) await this.o.brokerCall("POST", "/captions/clear", { tvs: clear }).catch(() => undefined);
    }
    return this.o.settings.get().always;
  }

  // ---------------------------------------------------------------- checks

  private app(game: InstalledGame): InstalledGame {
    if (isIntegration(game.manifest)) throw new HttpError(401, "bad game token");
    if (!game.enabled) throw new HttpError(403, "This app is turned off.");
    return game;
  }
  private declaresListen(game: InstalledGame) {
    if (!game.manifest.audio?.listen) throw new HttpError(403, 'This app didn\'t ask for the microphone: add "audio": { "listen": true } to bargames.json.');
  }
  private mayListen(game: InstalledGame) {
    this.declaresListen(game);
    if (!game.listenApproved) throw new HttpError(403, `The venue hasn't allowed ${game.manifest.name} to use the microphone yet (box Settings → Connected devices).`);
  }
  private mayCaption(game: InstalledGame) {
    if (!game.manifest.captions?.show) throw new HttpError(403, 'This app didn\'t ask to show captions: add "captions": { "show": true } to bargames.json.');
    if (!game.captionsApproved) throw new HttpError(403, `The venue hasn't allowed ${game.manifest.name} to show captions on the TVs yet (box Settings → Connected devices).`);
  }

  private async inputs(): Promise<BrokerInput[]> {
    return ((await this.o.brokerCall("GET", "/audio/inputs").catch((err: HttpError) => {
      throw new HttpError(503, `The box's sound service isn't answering (${err.message}).`);
    })) as BrokerInput[]) ?? [];
  }

  private async mine(game: InstalledGame, id: string): Promise<BrokerListen> {
    const list = (await this.o.brokerCall("GET", `/audio/listen?owner=${encodeURIComponent(`app:${game.id}`)}`)) as BrokerListen[];
    const s = list.find((x) => x.id === id);
    if (!s) throw new HttpError(404, "no such session (sessions you didn't start, or that ended a while ago, aren't listed)");
    return s;
  }

  private view(s: BrokerListen) {
    const { owner: _o, ...v } = s;
    return v;
  }

  // ---------------------------------------------------------------- captions_on / off

  private captionsOn(game: InstalledGame) {
    const now = Date.now();
    if (this.captioning && this.captioning.gameId !== game.id) this.captionsOff();
    if (!this.captioning) {
      this.captioning = { gameId: game.id, at: now };
      this.o.publish({ type: "captions_on", gameId: game.id, at: new Date(now).toISOString() });
    }
    this.captioning.at = now;
    clearTimeout(this.captioning.timer);
    this.captioning.timer = setTimeout(() => this.captionsOff(), this.o.idleMs ?? CAPTIONS_IDLE_MS);
    this.captioning.timer.unref?.();
  }
  private captionsOff(gameId?: string) {
    const c = this.captioning;
    if (!c || (gameId && c.gameId !== gameId)) return;
    clearTimeout(c.timer);
    this.captioning = undefined;
    this.o.publish({ type: "captions_off", gameId: c.gameId, at: new Date().toISOString() });
  }

  /**
   * The app was turned off, or the venue took its approval away: end its listen sessions
   * and clear its captions.
   */
  async appGone(gameId: string): Promise<void> {
    const list = ((await this.o.brokerCall("GET", `/audio/listen?owner=${encodeURIComponent(`app:${gameId}`)}`).catch(() => [])) as BrokerListen[]) ?? [];
    for (const s of list.filter((x) => x.state === "listening")) await this.o.brokerCall("POST", `/audio/listen/${encodeURIComponent(s.id)}/stop`, { by: "admin" }).catch(() => undefined);
    if (this.captioning?.gameId === gameId) {
      await this.o.brokerCall("POST", "/captions/clear", {}).catch(() => undefined);
      this.captionsOff(gameId);
    }
  }

  // ---------------------------------------------------------------- routes

  mount(app: Express, gameAuth: (req: Request) => InstalledGame): void {
    const auth = (req: Request) => this.app(gameAuth(req));

    /** Works before the venue approves, so staff can pick the input first. */
    app.get(
      "/internal/audio/inputs",
      h(async (req, res) => {
        const game = auth(req);
        this.declaresListen(game);
        const out: AudioInput[] = (await this.inputs()).map((i) => ({
          id: i.id,
          name: i.name,
          kind: i.kind === "bluetooth" ? "bluetooth" : "usb",
          available: i.available,
          default: i.default,
          ...(i.session && i.session.state === "listening" && i.session.owner !== `app:${game.id}` ? { busy: true } : {}),
        }));
        res.json(out);
      }),
    );

    /** { input?, sampleRate?, channels?, format?, replace? } */
    app.post(
      "/internal/audio/listen",
      h(async (req, res) => {
        const game = auth(req);
        this.mayListen(game);
        const b = (req.body ?? {}) as Record<string, unknown>;
        if (b.format !== undefined && b.format !== "s16le") throw new HttpError(400, 'format: "s16le"');
        const list = await this.inputs();
        const want = typeof b.input === "string" ? b.input : undefined;
        const inp = want ? list.find((i) => i.id === want) : list.find((i) => i.default);
        if (!inp) throw new HttpError(want ? 404 : 409, want ? "That input isn't there any more." : "No microphone input is plugged into the box (a USB audio card or mic).");
        if (!inp.available) throw new HttpError(404, `${inp.name} isn't plugged in.`);
        const other = inp.session && inp.session.state === "listening" && inp.session.owner !== `app:${game.id}` ? inp.session : undefined;
        if (other && b.replace !== true) {
          const who = this.o.games.get(other.owner.replace(/^app:/, ""))?.manifest.name ?? "Something else";
          throw new HttpError(409, `${who} is using ${inp.name}. Pass replace: true to take it over.`);
        }
        const s = (await this.o.brokerCall("POST", "/audio/listen", {
          owner: `app:${game.id}`,
          input: inp.id,
          sampleRate: b.sampleRate === undefined ? 16000 : b.sampleRate,
          channels: b.channels === undefined ? 1 : b.channels,
        })) as BrokerListen;
        this.o.log.info("audio", "app listening", { game: game.id, input: inp.id, session: s.id });
        res.json(this.view(s));
      }),
    );

    app.get(
      "/internal/audio/listen/:id",
      h(async (req, res) => {
        const game = auth(req);
        this.declaresListen(game);
        res.json(this.view(await this.mine(game, req.params.id)));
      }),
    );

    app.post(
      "/internal/audio/listen/:id/stop",
      h(async (req, res) => {
        const game = auth(req);
        this.declaresListen(game);
        await this.mine(game, req.params.id);
        res.json(this.view((await this.o.brokerCall("POST", `/audio/listen/${encodeURIComponent(req.params.id)}/stop`, {})) as BrokerListen));
      }),
    );

    /** The PCM, straight from the broker; ends when the session ends. */
    app.get(
      "/internal/audio/listen/:id/stream",
      h(async (req, res) => {
        const game = auth(req);
        this.mayListen(game);
        const s = await this.mine(game, req.params.id);
        if (s.state !== "listening") throw new HttpError(404, "no such session (it ended)");
        const ctrl = new AbortController();
        req.on("close", () => ctrl.abort());
        const r = await this.o
          .fetch(`${this.o.broker.url}/audio/listen/${encodeURIComponent(s.id)}/stream`, { headers: { authorization: `Bearer ${this.o.broker.token}` }, signal: ctrl.signal })
          .catch(() => undefined);
        if (!r) throw new HttpError(503, "The box's sound service isn't answering.");
        if (!r.ok || !r.body) {
          const j = (await r.json().catch(() => ({}))) as { error?: string };
          throw new HttpError(r.status === 409 ? 409 : 404, j.error ?? "no such session");
        }
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store", "x-bargames-sample-rate": String(s.sampleRate), "x-bargames-channels": String(s.channels) });
        res.flushHeaders();
        // The session ended (or the app hung up): its captions are done too.
        res.on("close", () => this.captionsOff(game.id));
        Readable.fromWeb(r.body as unknown as WebReadableStream<Uint8Array>)
          .on("error", () => res.end())
          .pipe(res);
      }),
    );

    /** { text, final, tvs? } */
    app.post(
      "/internal/captions/show",
      h(async (req, res) => {
        const game = auth(req);
        this.mayCaption(game);
        const b = (req.body ?? {}) as Record<string, unknown>;
        if (typeof b.text !== "string" || typeof b.final !== "boolean") throw new HttpError(400, "text (string) and final (true/false)");
        const tvs = tvList(b.tvs);
        if (!b.text.trim()) return void res.json({ shown: [], skipped: [] } satisfies CaptionResult);
        if (this.captioning && this.captioning.gameId !== game.id) {
          const who = this.o.games.get(this.captioning.gameId)?.manifest.name ?? "Another app";
          throw new HttpError(409, `${who} is showing captions now.`);
        }
        // Box 0.43.0: staff switched captions off: nothing is shown (the TVs were cleared then).
        if (this.o.settings.get().off) return void res.json({ shown: [], skipped: [], note: "Staff switched captions off at the box (TVs and Devices)." } satisfies CaptionResult);
        this.captionsOn(game);
        // Box 0.42.0: the box decides where captions go; the app's list only narrows it.
        const target = await this.targetTvs();
        const to = tvs ? target.filter((t) => tvs.includes(t)) : target;
        if (!to.length) {
          // Still sent (with no TVs), so TVs that just stopped being caption TVs get cleared.
          await this.o.brokerCall("POST", "/captions", { text: b.text, final: b.final, tvs: [] }).catch(() => undefined);
          const note = target.length
            ? "None of those TVs is showing captions now."
            : "No TV is set to show captions. Staff turn them on per TV (Settings → Connected devices, or a scene), or a host turns them on for their room.";
          return void res.json({ shown: [], skipped: [], note } satisfies CaptionResult);
        }
        const style = this.o.settings.get().style;
        res.json(await this.o.brokerCall("POST", "/captions", { text: b.text, final: b.final, tvs: to, ...(style.caps || style.size ? { style } : {}) }));
      }),
    );

    /** { tvs? } */
    app.post(
      "/internal/captions/clear",
      h(async (req, res) => {
        const game = auth(req);
        this.mayCaption(game);
        const tvs = tvList(req.body?.tvs);
        if (this.captioning && this.captioning.gameId !== game.id) return void res.json({ shown: [], skipped: [] } satisfies CaptionResult);
        const r = await this.o.brokerCall("POST", "/captions/clear", tvs ? { tvs } : {});
        if (!tvs) this.captionsOff(game.id);
        res.json(r);
      }),
    );

    const mayFollow = (game: InstalledGame) => {
      if (!game.manifest.captions?.follow) throw new HttpError(403, 'This game didn\'t ask for captions on its rooms: add "captions": { "follow": true } to bargames.json.');
    };
    /** Box 0.42.0 (SDK 0.29.0): { room, on } → CaptionTarget. A host chose captions for their room. */
    app.post(
      "/internal/captions/follow",
      h(async (req, res) => {
        const game = auth(req);
        mayFollow(game);
        const b = (req.body ?? {}) as Record<string, unknown>;
        if (typeof b.room !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(b.room.trim()) || typeof b.on !== "boolean") throw new HttpError(400, "room (the room code) and on (true/false)");
        if (b.on) await this.follow(game.id, b.room);
        else await this.unfollow(game.id, b.room, "host turned it off");
        res.json(await this.target(game.id, b.room));
      }),
    );
    app.get(
      "/internal/captions/target",
      h(async (req, res) => {
        const game = auth(req);
        if (!game.manifest.captions?.follow && !game.manifest.captions?.show) throw new HttpError(403, 'Add "captions": { "follow": true } (or "show") to bargames.json.');
        const room = typeof req.query.room === "string" ? req.query.room : undefined;
        res.json(await this.target(game.id, room));
      }),
    );
  }

  /** Box 0.42.0: the admin's caption settings (Settings → Connected devices). Mount after staff auth. */
  mountAdmin(app: Express): void {
    const view = async () => {
      const c = this.o.settings.get();
      const t = await this.target();
      const f = c.follow;
      return {
        always: c.always,
        style: c.style,
        off: Boolean(c.off),
        ...(f ? { following: { ...f, gameName: this.o.games.get(f.gameId)?.manifest.name ?? f.gameId } } : {}),
        tvs: t.tvs,
        switchApps: await this.switchAppStates(),
        ...(this.captioning ? { captioning: { gameId: this.captioning.gameId, name: this.o.games.get(this.captioning.gameId)?.manifest.name ?? this.captioning.gameId } } : {}),
      };
    };
    app.get("/api/captions", h(async (_req, res) => res.json(await view())));
    /** { always?, style?, following?: { gameId, room } | null, off?, start?: true } */
    app.put(
      "/api/captions",
      h(async (req, res) => {
        const b = (req.body ?? {}) as Record<string, unknown>;
        if (b.always !== undefined) {
          if (!Array.isArray(b.always) || b.always.length > 100 || !b.always.every((t) => typeof t === "string")) throw new HttpError(400, "always: a list of TV ids");
          const want = new Set(b.always as string[]);
          const now = this.o.settings.get().always;
          const off = now.filter((t) => !want.has(t));
          if (off.length) await this.setAlways(off, false);
          await this.setAlways([...want], true);
        }
        if (b.style !== undefined) {
          const st = (b.style ?? {}) as Record<string, unknown>;
          if (typeof st !== "object" || (st.caps !== undefined && typeof st.caps !== "boolean") || (st.size !== undefined && !["small", "medium", "large"].includes(st.size as string)))
            throw new HttpError(400, 'style: { caps?: true/false, size?: "small" | "medium" | "large" }');
          await this.o.settings.update((s) => void (s.style = { ...(st.caps === true ? { caps: true } : {}), ...(st.size === "small" || st.size === "large" ? { size: st.size } : {}) }));
        }
        let note: string | undefined;
        if (b.off !== undefined) {
          if (typeof b.off !== "boolean") throw new HttpError(400, "off: true or false");
          note = await this.setOff(b.off);
        }
        if (b.following === null) {
          const f = this.o.settings.get().follow;
          if (f) await this.unfollow(f.gameId, f.room, "staff turned it off");
        } else if (b.following !== undefined) {
          // The Rooms page: staff turn captions on for a room (as its host could).
          const f = (b.following ?? {}) as Record<string, unknown>;
          const g = typeof f.gameId === "string" ? this.o.games.get(f.gameId) : undefined;
          if (!g || !g.enabled || typeof f.room !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(f.room.trim())) throw new HttpError(400, "following: { gameId, room } of an open room, or null");
          await this.follow(g.id, f.room);
        }
        // Box 0.49.0: the card's Start button: an app stopped by itself while the switch is on.
        if (b.start !== undefined) {
          if (b.start !== true) throw new HttpError(400, "start: true");
          if (this.o.settings.get().off) throw new HttpError(409, "Captions are switched off.");
          note = await this.tellApps(true);
        }
        res.json({ ...(await view()),...(note ? { note } : {}) });
      }),
    );
  }
}
