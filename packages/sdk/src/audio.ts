// @bargames/sdk/audio: play your app's audio on the box's sound outputs (SDK 0.13.0).
// Node-only (server side). createBarGames() exposes the same thing as bg.audio.
//
//   import { createAudio } from "@bargames/sdk/audio";
//   const audio = createAudio();                       // reads BG_CORE_URL and BG_GAME_TOKEN
//   const outs = await audio.outputs();               // the venue's outputs, default marked
//   const s = await audio.play({ path: "/tracks/12.mp3", title: "Song", artist: "Band" });
//   const stop = audio.watch((sessions) => { if (sessions.find((x) => x.id === s.id)?.state === "ended") playNext(); });
//
// SDK 0.28.0: the box's microphone input ("audio": { "listen": true }; the venue approves it):
//   const mic = await audio.listen({ sampleRate: 16000, channels: 1 });
//   for await (const pcm of mic.stream) model.feed(pcm);   // s16le chunks (~20 ms)
//   const { reason, message } = await mic.ended;
//
// Needs "audio": { "play": true } in bargames.json. Off a box (no BG_CORE_URL) onBox is
// false and every call rejects with AudioUnavailable: play through your own fallback (a
// browser "speaker page", say). `bargames mock-box` pretends to play.

import { AUDIO_PATHS, CAPTION_PATHS, ENV, LISTEN_PATHS, type CaptionResult, type CaptionShowOptions, type CaptionTarget, type AudioInput, type AudioOutput, type AudioPlayOptions, type AudioSession, type ListenEndReason, type ListenOptions, type ListenSession } from "./protocol.js";

export interface AudioClientOptions {
  /** Default: process.env.BG_CORE_URL. */
  coreUrl?: string;
  /** Default: process.env.BG_GAME_TOKEN. */
  token?: string;
  fetch?: typeof fetch;
}

/** Not on a box: no outputs to play on. */
export class AudioUnavailable extends Error {}
/**
 * The box said no. play: 403 the manifest lacks audio.play; 409 output busy or can't play.
 * listen (SDK 0.28.0): 403 not allowed (manifest audio.listen, and the venue's approval in
 * Settings → Connected devices); 404 no such input; 409 another app is listening to it;
 * 503 the box's sound service isn't answering.
 */
export class AudioError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const env = (k: string): string | undefined => (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[k];

export function createAudio(opts: AudioClientOptions = {}) {
  const coreUrl = (opts.coreUrl ?? env(ENV.coreUrl) ?? "").replace(/\/$/, "");
  const token = opts.token ?? env(ENV.token) ?? "";
  const doFetch = opts.fetch ?? fetch;
  const onBox = Boolean(coreUrl && token);

  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    if (!onBox) throw new AudioUnavailable("not running on a Bar Games box (no BG_CORE_URL / BG_GAME_TOKEN)");
    const res = await doFetch(coreUrl + path, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(45_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new AudioError(res.status, data.error ?? `HTTP ${res.status}`);
    return data;
  };

  const sessions = () => call<AudioSession[]>("GET", AUDIO_PATHS.sessions);

  /** SDK 0.28.0: starts capturing; the PCM comes through `stream` until the session ends. */
  const listen = async (o: ListenOptions = {}): Promise<Listen> => {
    const session = await call<ListenSession>("POST", LISTEN_PATHS.listen, { sampleRate: 16000, channels: 1, format: "s16le", ...o });
    let stopping = false;
    let settle!: (e: ListenEnd) => void;
    const ended = new Promise<ListenEnd>((r) => (settle = r));
    let done = false;
    const finish = async (fallback: ListenEndReason, msg: string) => {
      if (done) return;
      done = true;
      const s = await call<ListenSession>("GET", LISTEN_PATHS.session(session.id)).catch(() => undefined);
      const reason: ListenEndReason = stopping ? "stopped" : s?.endReason ?? fallback;
      settle({ reason, message: s?.message ?? (reason === "stopped" ? "Stopped." : msg) });
    };
    const ctrl = new AbortController();
    async function* chunks(): AsyncGenerator<Buffer> {
      try {
        const res = await doFetch(coreUrl + LISTEN_PATHS.stream(session.id), { headers: { authorization: `Bearer ${token}` }, signal: ctrl.signal });
        if (!res.ok || !res.body) {
          const data = (await res.json().catch(() => ({}))) as { error?: string };
          await finish("error", data.error ?? `HTTP ${res.status}`);
          return;
        }
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        for (;;) {
          const { value, done: end } = await reader.read();
          if (end) break;
          if (value?.length) yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
        await finish("disconnected", "The box stopped sending sound.");
      } catch {
        await finish(stopping ? "stopped" : "disconnected", "Lost the connection to the box.");
      }
    }
    return {
      id: session.id,
      input: session.input,
      sampleRate: session.sampleRate,
      channels: session.channels,
      stream: chunks(),
      ended,
      async stop() {
        if (done) return;
        stopping = true;
        await call("POST", LISTEN_PATHS.stop(session.id)).catch(() => undefined);
        ctrl.abort();
        await finish("stopped", "Stopped.");
      },
    };
  };

  return {
    /** True on a box. */
    onBox,
    /** SDK 0.28.0: the box's inputs (USB audio cards and mics). Needs audio.listen; works before the venue approves. */
    inputs: () => call<AudioInput[]>("GET", LISTEN_PATHS.inputs),
    /** SDK 0.28.0: hear an input (needs audio.listen and the venue's approval). One listener per input. */
    listen,
    /** SDK 0.28.0: stops a listen session by id (same as its stop()). */
    stopListening: (id: string) => call<ListenSession>("POST", LISTEN_PATHS.stop(id)),
    /** The box's outputs. The venue names them and picks the default. */
    outputs: () => call<AudioOutput[]>("GET", AUDIO_PATHS.outputs),
    /** Starts playing; resolves once the box has started (state "starting"), not when it ends. */
    play: (o: AudioPlayOptions) => call<AudioSession>("POST", AUDIO_PATHS.play, o),
    /** Your sessions: playing ones, and ended ones for about a minute. */
    sessions,
    pause: (id: string) => call<AudioSession>("POST", AUDIO_PATHS.control(id, "pause")),
    resume: (id: string) => call<AudioSession>("POST", AUDIO_PATHS.control(id, "resume")),
    stop: (id: string) => call<AudioSession>("POST", AUDIO_PATHS.control(id, "stop")),
    /** 0-100. Only while you play on that output; otherwise it's the venue's setting. */
    setVolume: (outputId: string, volume: number) => call<AudioOutput>("PUT", AUDIO_PATHS.volume(outputId), { volume }),
    /**
     * Polls your sessions (every `everyMs`, default 1000) and calls `onChange` when any
     * session's state or message changes (positions alone don't count). Use it to start
     * the next song when one ends. Returns a function that stops watching. No-op off a box.
     */
    watch(onChange: (sessions: AudioSession[]) => void, everyMs = 1000, onError?: (err: Error) => void): () => void {
      if (!onBox) return () => undefined;
      let last = "";
      let stopped = false;
      const tick = async () => {
        if (stopped) return;
        try {
          const list = await sessions();
          const key = list.map((s) => `${s.id}:${s.state}:${s.message ?? ""}`).join("|");
          if (key !== last) {
            last = key;
            onChange(list);
          }
        } catch (err) {
          onError?.(err as Error);
        }
        if (!stopped) timer = setTimeout(tick, everyMs);
      };
      let timer = setTimeout(tick, 0);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
  };
}

export type Audio = ReturnType<typeof createAudio>;

/** SDK 0.28.0: how a listen session ended. */
export interface ListenEnd {
  reason: ListenEndReason;
  /** Plain words; show them to staff. */
  message: string;
}

/** SDK 0.28.0: an open listen session. Read `stream` promptly: the box drops audio you don't take. */
export interface Listen {
  id: string;
  input: string;
  sampleRate: number;
  channels: number;
  /** Raw PCM chunks (s16le, interleaved), about 20 ms each. Ends when the session ends. */
  stream: AsyncIterable<Buffer>;
  /** Resolves once the session has ended, with the reason. */
  ended: Promise<ListenEnd>;
  stop(): Promise<void>;
}


/**
 * SDK 0.28.0: live captions on the venue's TVs ("captions": { "show": true }; the venue
 * approves it). bg.captions in createBarGames(). Send partials (final: false) as the words
 * come, then the finished line (final: true); about 5 updates a second is plenty. The box
 * keeps the last 2 lines and fades them 8 s after the last update. Off a box every call
 * rejects with AudioUnavailable. Captions are never stored or logged by the box.
 */
export function createCaptions(opts: AudioClientOptions = {}) {
  const coreUrl = (opts.coreUrl ?? env(ENV.coreUrl) ?? "").replace(/\/$/, "");
  const token = opts.token ?? env(ENV.token) ?? "";
  const doFetch = opts.fetch ?? fetch;
  const onBox = Boolean(coreUrl && token);
  const call = async <T = CaptionResult>(path: string, body?: unknown): Promise<T> => {
    if (!onBox) throw new AudioUnavailable("not running on a Bar Games box (no BG_CORE_URL / BG_GAME_TOKEN)");
    const res = await doFetch(coreUrl + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw new AudioError(res.status, data.error ?? `HTTP ${res.status}`);
    return data;
  };
  return {
    onBox,
    show: (o: CaptionShowOptions) => call(CAPTION_PATHS.show, o),
    clear: (tvs?: string[]) => call(CAPTION_PATHS.clear, tvs ? { tvs } : {}),
    /**
     * SDK 0.29.0 (manifest captions.follow): the host chose captions for their room. The box
     * puts captions on the TVs showing it (as they change) until the room ends or
     * unfollow(). Taking over from another room is allowed (the newest host wins).
     */
    follow: (room: string) => call<CaptionTarget>(CAPTION_PATHS.follow, { room, on: true }),
    /** SDK 0.29.0: stop captions following this room (nothing happens if another room has them). */
    unfollow: (room: string) => call<CaptionTarget>(CAPTION_PATHS.follow, { room, on: false }),
    /** SDK 0.29.0: where captions go now (`room`: `mine` says whether they follow that one). */
    target: (room?: string) => call<CaptionTarget>(CAPTION_PATHS.target + (room ? `?room=${encodeURIComponent(room)}` : "")),
  };
}

export type Captions = ReturnType<typeof createCaptions>;
