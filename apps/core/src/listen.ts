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
import type { Logger } from "@bargames/common";
import { isIntegration, type AudioInput, type BarGamesEvent, type CaptionResult } from "@bargames/sdk";
import type { Express, Request, RequestHandler, Response } from "express";
import { HttpError, type GameRegistry } from "./games.js";
import type { InstalledGame } from "./state.js";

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
    },
  ) {}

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
        this.captionsOn(game);
        res.json(await this.o.brokerCall("POST", "/captions", { text: b.text, final: b.final, ...(tvs ? { tvs } : {}) }));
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
  }
}
