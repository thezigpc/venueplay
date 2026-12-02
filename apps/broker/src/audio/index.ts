// The box's sound: outputs (its own jack/HDMI, paired Bluetooth speakers, AirPlay TVs),
// Bluetooth pairing, and playback sessions. Core calls these routes for the admin's
// Connected devices page and for apps that play sound (SDK 0.13.0 bg.audio).

import { existsSync } from "node:fs";
import path from "node:path";
import { JsonStore, type Logger } from "@bargames/common";
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import type { DisplayRegistry } from "../registry.js";
import { hostOf } from "../registry.js";
import { Bluetooth, isBtAddress } from "./bluetooth.js";
import { boxOutputs } from "./boxOutputs.js";
import { AudioEngine, type Spawn } from "./engine.js";
import { AudioInputs, boxInputs, type InputSettings, type InputSpawn, type InputTarget } from "./inputs.js";
import type { AudioSettings, OutputTarget } from "./types.js";

export interface BoxAudio {
  engine: AudioEngine;
  bluetooth?: Bluetooth;
  /** Box 0.40.0: microphone inputs (absent: no arecord). */
  inputs?: AudioInputs;
  /** Box 0.41.0: re-reads the Bluetooth headset inputs (after a mode change). */
  btMicsChanged?: () => Promise<void>;
}

/** Box 0.41.0: a headset's mic as an input: BlueALSA's SCO capture, converted by ALSA's plug. */
export function btMicTarget(address: string, name: string): InputTarget {
  return { id: `bt:${address}`, name, address: `plug:'bluealsa:DEV=${address},PROFILE=sco'` };
}

export function createBoxAudio(o: {
  registry: DisplayRegistry;
  dataDir: string;
  log: Logger;
  /** pyatv for AirPlay audio (absent: no TV outputs). */
  airplay?: { python: string; script: string };
  bluetooth?: Bluetooth;
  /** Overrides for tests and development. */
  boxTargets?: () => OutputTarget[];
  spawn?: Spawn;
  /** Box 0.40.0: inputs (false: none). */
  inputs?: false | { targets?: () => InputTarget[]; spawn?: InputSpawn };
}): BoxAudio {
  const bluetooth = o.bluetooth;
  const targets = async (): Promise<OutputTarget[]> => {
    const out: OutputTarget[] = [...(o.boxTargets ?? boxOutputs)()];
    if (bluetooth) {
      const devices = await bluetooth.paired().catch(() => []);
      for (const d of devices.filter((x) => x.audio)) {
        out.push({
          id: `bt:${d.address}`,
          kind: "bluetooth",
          name: d.name,
          address: d.address,
          available: true,
          detail: d.connected ? "Connected" : "Paired; the box connects to it when it plays",
        });
      }
    }
    if (o.airplay) {
      const views = await o.registry.view(false).catch(() => []);
      for (const v of views) {
        const host = hostOf(v.address);
        if (!host || !v.capabilities?.delivery.includes("airplay")) continue;
        out.push({
          id: `tv:${v.id}`,
          kind: "tv",
          name: v.label || v.name,
          address: host,
          available: true,
          detail: "Over AirPlay. Stops anything the box is casting to this TV while it plays",
        });
      }
    }
    return out;
  };
  const engine = new AudioEngine({
    settings: new JsonStore<AudioSettings>(path.join(o.dataDir, "audio.json"), { volumes: {}, labels: {} }),
    targets,
    ensureBluetooth: bluetooth ? (addr) => bluetooth.ensureConnected(addr) : undefined,
    log: o.log,
    spawn: o.spawn,
    airplay: o.airplay,
  });
  // Box 0.41.0: paired Bluetooth devices in headset mode are inputs too (their mic over SCO).
  // The list is read in the background (bluetoothctl is slow) and kept for a few seconds.
  let btMics: { at: number; list: InputTarget[]; busy?: boolean } = { at: 0, list: [] };
  const refreshBtMics = () => {
    if (!bluetooth || btMics.busy || Date.now() - btMics.at < 4000) return;
    btMics.busy = true;
    void bluetooth
      .paired()
      .then((devices) => {
        btMics = { at: Date.now(), list: devices.filter((d) => engine.btMode(d.address) === "headset").map((d) => btMicTarget(d.address, d.name)) };
      })
      .catch(() => (btMics = { ...btMics, at: Date.now(), busy: false }));
  };
  const boxIns = o.inputs ? o.inputs.targets : undefined;
  const inputs =
    o.inputs === false
      ? undefined
      : new AudioInputs({
          settings: new JsonStore<InputSettings>(path.join(o.dataDir, "inputs.json"), { labels: {}, gains: {}, known: {} }),
          targets: () => {
            refreshBtMics();
            return [...(boxIns ?? boxInputs)(), ...btMics.list];
          },
          spawn: o.inputs?.spawn,
          log: o.log,
        });
  /** After a mode change: read the Bluetooth inputs again now. */
  const btMicsChanged = async () => {
    if (!bluetooth) return;
    const devices = await bluetooth.paired().catch(() => []);
    btMics = { at: Date.now(), list: devices.filter((d) => engine.btMode(d.address) === "headset").map((d) => btMicTarget(d.address, d.name)) };
  };
  return { engine, bluetooth, ...(inputs ? { inputs, btMicsChanged } : {}) };
}

/** The real thing in the broker image; nothing (no outputs) on a dev machine without the tools. */
export function audioFromEnv(registry: DisplayRegistry, dataDir: string, log: Logger, atv: { python: string; script: string }): BoxAudio | undefined {
  if (process.env.AUDIO === "off" || !existsSync("/usr/bin/aplay")) return undefined;
  const streamScript = path.join(path.dirname(atv.script), "atv-stream.py");
  const airplay = existsSync(atv.python) && existsSync(streamScript) ? { python: atv.python, script: streamScript } : undefined;
  const bluetooth = existsSync("/usr/bin/bluetoothctl") ? new Bluetooth(undefined, log) : undefined;
  if (bluetooth) void bluetooth.powerOn().catch(() => undefined);
  return createBoxAudio({ registry, dataDir, log, airplay, bluetooth, inputs: existsSync("/usr/bin/arecord") ? {} : false });
}

const h =
  (fn: (req: Request, res: Response) => unknown): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res)).catch(next);

const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** Mounts /audio/* on the broker app (behind its bearer check). */
export function mountAudio(app: Express, audio: BoxAudio | undefined): void {
  const need = (_req: Request, res: Response, next: NextFunction) => {
    if (!audio) return void res.status(503).json({ error: "This box has no sound outputs." });
    next();
  };
  const a = () => audio!;
  const bt = () => {
    if (!audio?.bluetooth) throw Object.assign(new Error("This box has no Bluetooth."), { status: 409 });
    return audio.bluetooth;
  };

  /** Everything the Connected devices page shows, in one call. */
  app.get(
    "/audio",
    h(async (_req, res) => {
      if (!audio) return void res.json({ available: false, outputs: [], sessions: [], bluetooth: null });
      const [outputs, bluetooth] = await Promise.all([a().engine.outputs(), audio.bluetooth ? audio.bluetooth.status() : Promise.resolve(null)]);
      res.json({ available: true, outputs, sessions: a().engine.list(), bluetooth, inputs: audio.inputs?.list() ?? [], micMuted: audio.inputs?.muted ?? false });
    }),
  );

  app.get("/audio/outputs", need, h(async (_req, res) => res.json(await a().engine.outputs())));

  /** { label?, volume?, default?: true } */
  app.patch(
    "/audio/outputs/:id",
    need,
    h(async (req, res) => {
      const { label, volume } = req.body ?? {};
      if (volume !== undefined) await a().engine.setVolume(req.params.id, Number(volume));
      if (label !== undefined) await a().engine.setLabel(req.params.id, label === null ? null : String(label));
      if (req.body?.default === true) await a().engine.setDefault(req.params.id);
      res.json((await a().engine.outputs()).find((o) => o.id === req.params.id) ?? { ok: true });
    }),
  );

  app.post(
    "/audio/outputs/:id/test",
    need,
    h(async (req, res) => res.json(await a().engine.play({ output: req.params.id, tone: true, owner: "admin", title: "Test sound" }))),
  );

  app.get("/audio/sessions", need, (req, res) => res.json(a().engine.list(str(req.query.owner))));

  /** { url, owner, output?, title?, artist?, album?, durationMs? } (core: an app's audio). */
  app.post(
    "/audio/play",
    need,
    h(async (req, res) => {
      const b = req.body ?? {};
      const owner = str(b.owner);
      if (!owner || !/^(admin|app:[a-z][a-z0-9-]{1,31})$/.test(owner)) return void res.status(400).json({ error: "owner: admin or app:<id>" });
      res.json(await a().engine.play({ url: str(b.url), owner, output: str(b.output), title: str(b.title), artist: str(b.artist), album: str(b.album), durationMs: num(b.durationMs) }));
    }),
  );

  app.post(
    "/audio/sessions/:id/:action(pause|resume|stop)",
    need,
    h((req, res) => {
      const e = a().engine;
      const id = req.params.id;
      res.json(req.params.action === "pause" ? e.pause(id) : req.params.action === "resume" ? e.resume(id) : e.stop(id, req.body?.by === "admin" ? "Stopped by staff." : "Stopped."));
    }),
  );

  // ---- Box 0.40.0: microphone inputs and listen sessions (core: apps' bg.audio.listen; admin: Connected devices)
  const inp = () => {
    if (!audio?.inputs) throw Object.assign(new Error("This box can't take sound in."), { status: 503 });
    return audio.inputs;
  };
  app.get("/audio/inputs", (_req, res) => res.json(audio?.inputs ? audio.inputs.list() : []));
  /** { label?, gain? (dB), default?: true } */
  app.patch(
    "/audio/inputs/:id",
    h(async (req, res) => {
      const b = req.body ?? {};
      const i = inp();
      if (b.label !== undefined) await i.setLabel(req.params.id, b.label === null ? null : String(b.label));
      if (b.gain !== undefined) await i.setGain(req.params.id, Number(b.gain));
      if (b.default === true) await i.setDefault(req.params.id);
      res.json(i.list().find((x) => x.id === req.params.id) ?? { ok: true });
    }),
  );
  app.delete(
    "/audio/inputs/:id",
    h(async (req, res) => {
      await inp().forget(req.params.id);
      res.json({ ok: true });
    }),
  );
  /** The level meter: { level: dBFS peak, live } (a one-second sample when nobody listens). */
  app.get("/audio/inputs/:id/level", h(async (req, res) => res.json(await inp().sample(req.params.id))));
  /** Box 0.43.0: { muted } — the microphone's hard mute (TVs and Devices, scenes). */
  app.get("/audio/mic", (_req, res) => res.json({ muted: audio?.inputs?.muted ?? false }));
  app.put(
    "/audio/mic",
    h(async (req, res) => {
      if (typeof req.body?.muted !== "boolean") return void res.status(400).json({ error: "muted: true or false" });
      await inp().setMuted(req.body.muted);
      res.json({ muted: inp().muted });
    }),
  );
  app.get("/audio/listen", (req, res) => res.json(audio?.inputs ? audio.inputs.sessionsOf(str(req.query.owner)) : []));
  /** { owner, input?, sampleRate?, channels? } */
  app.post(
    "/audio/listen",
    h(async (req, res) => {
      const b = req.body ?? {};
      const owner = str(b.owner);
      if (!owner || !/^(admin|app:[a-z][a-z0-9-]{1,31})$/.test(owner)) return void res.status(400).json({ error: "owner: admin or app:<id>" });
      const want = str(b.input) ?? inp().list().find((x) => x.default)?.id;
      // Box 0.41.0: a Bluetooth headset drops off when idle; connect it before capturing.
      if (want?.startsWith("bt:") && audio?.bluetooth) await audio.bluetooth.ensureConnected(want.slice(3));
      res.json(inp().start({ owner, input: str(b.input), sampleRate: num(b.sampleRate), channels: num(b.channels) }));
    }),
  );
  app.get("/audio/listen/:id", (req, res) => {
    const s = audio?.inputs?.get(req.params.id);
    if (!s) return void res.status(404).json({ error: "no such session" });
    res.json(s);
  });
  /** The raw PCM (s16le), chunked, until the session ends. One reader at a time. */
  app.get(
    "/audio/listen/:id/stream",
    h((req, res) => {
      let detach: (() => void) | undefined;
      let opened = false;
      detach = inp().attach(req.params.id, (chunk) => {
        if (!opened) {
          opened = true;
          res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
          res.flushHeaders();
        }
        if (chunk === null) return void res.end();
        // A reader that can't keep up loses audio rather than the box buffering it.
        if (res.writableLength < 512 * 1024) res.write(chunk);
      });
      if (!opened) {
        opened = true;
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
        res.flushHeaders();
      }
      req.on("close", () => detach?.());
    }),
  );
  app.post("/audio/listen/:id/stop", (req, res) => {
    const s = audio?.inputs?.stop(req.params.id, req.body?.by === "admin" ? "Stopped by staff." : "Stopped.");
    if (!s) return void res.status(404).json({ error: "no such session" });
    res.json(s);
  });

  // ---- Bluetooth
  app.get(
    "/audio/bluetooth",
    need,
    h(async (_req, res) => {
      const b = bt();
      const status = await b.status();
      const devices = status.available ? await b.devices() : [];
      res.json({ status, devices: devices.map((d) => (d.paired ? { ...d, mode: a().engine.btMode(d.address) } : d)) });
    }),
  );
  app.post(
    "/audio/bluetooth/scan",
    need,
    h(async (req, res) => {
      const seconds = Math.min(60, Math.max(5, Number(req.body?.seconds) || 20));
      await bt().scan(seconds);
      res.json({ ok: true, seconds });
    }),
  );
  app.post(
    "/audio/bluetooth/:address/:action(pair|connect|disconnect)",
    need,
    h(async (req, res) => {
      const addr = req.params.address.toUpperCase();
      if (!isBtAddress(addr)) return void res.status(400).json({ error: "bad Bluetooth address" });
      const b = bt();
      if (req.params.action === "pair") b.pair(addr);
      else if (req.params.action === "connect") await b.connect(addr);
      else await b.disconnect(addr);
      res.json({ ok: true });
    }),
  );
  /** Box 0.41.0: { mode: "speaker" | "headset" }. Reconnects a connected device so its profiles follow. */
  app.patch(
    "/audio/bluetooth/:address",
    need,
    h(async (req, res) => {
      const addr = req.params.address.toUpperCase();
      if (!isBtAddress(addr)) return void res.status(400).json({ error: "bad Bluetooth address" });
      const mode = req.body?.mode;
      if (mode !== "speaker" && mode !== "headset") return void res.status(400).json({ error: 'mode: "speaker" or "headset"' });
      const b = bt();
      const d = await b.info(addr);
      if (!d?.paired) return void res.status(404).json({ error: "That device isn't paired with the box." });
      if (mode === "headset" && !d.mic) return void res.status(409).json({ error: `${d.name} doesn't say it has a microphone (no Hands-Free or Headset profile).` });
      // Whatever is playing or listening on it stops: the profile underneath changes.
      const playing = a().engine.list().find((s) => s.output === `bt:${addr}` && (s.state === "playing" || s.state === "paused" || s.state === "starting"));
      if (playing) a().engine.stop(playing.id, "The speaker's mode changed.", "disconnected");
      if (mode === "speaker") audio!.inputs?.stopAll(undefined, "The headset was switched to speaker mode.", `bt:${addr}`);
      await a().engine.setBtMode(addr, mode);
      let message = mode === "headset" ? `${d.name} is a headset now: its mic is under Microphone inputs, and sound to it is phone quality.` : `${d.name} is a speaker now: full-quality sound, no mic.`;
      if (d.connected) await b.reconnect(addr).catch((err: Error) => (message += ` Reconnecting didn't work (${err.message}); turn it off and on.`));
      await audio!.btMicsChanged?.();
      res.json({ ok: true, mode, message });
    }),
  );
  app.delete(
    "/audio/bluetooth/:address",
    need,
    h(async (req, res) => {
      const addr = req.params.address.toUpperCase();
      if (!isBtAddress(addr)) return void res.status(400).json({ error: "bad Bluetooth address" });
      const playing = a().engine.list().find((s) => s.output === `bt:${addr}` && (s.state === "playing" || s.state === "paused" || s.state === "starting"));
      if (playing) a().engine.stop(playing.id, "The speaker was removed.", "disconnected");
      audio!.inputs?.stopAll(undefined, "The headset was removed.", `bt:${addr}`);
      await bt().forget(addr);
      await a().engine.setBtMode(addr, "speaker");
      await audio!.btMicsChanged?.();
      res.json({ ok: true });
    }),
  );
}
