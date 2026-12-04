// Box 0.40.0: microphone input (USB audio cards and mics), for apps that listen (SDK 0.28.0
// bg.audio.listen, e.g. Venuebox Captions). The broker captures with arecord; core hands the
// PCM to the app. Nothing is recorded or stored: audio only passes through, and only while
// a session is open. Never log what's captured.
//
// Inputs are named by the card's ALSA id ("in:Device-0" → plughw:CARD=Device,DEV=0), so a
// USB card keeps its settings when it's replugged and gets another card number.

import { spawn as nodeSpawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { JsonStore, Logger } from "@bargames/common";

export interface InputTarget {
  id: string;
  /** What the hardware calls itself ("USB Audio Device"). */
  name: string;
  /** ALSA device for arecord ("plughw:CARD=Device,DEV=0"). */
  address: string;
}

export interface InputSettings {
  labels: Record<string, string>;
  /** Software gain per input, in dB (-20..+30). */
  gains: Record<string, number>;
  default?: string;
  /** Inputs seen before (id → hardware name), listed as unplugged while they're away. */
  known: Record<string, string>;
  /**
   * Box 0.43.0: staff switched the microphone off (TVs and Devices, or a scene). A hard mute:
   * nothing captures from any input, every listener is stopped. Kept across restarts.
   */
  muted?: boolean;
}

export const MUTED_MESSAGE = "The microphone is switched off at the box (TVs and Devices). Staff can switch it back on.";

export type ListenEndReason = "stopped" | "replaced" | "disconnected" | "error";

export interface ListenView {
  id: string;
  input: string;
  /** "app:<id>" or "admin". */
  owner: string;
  sampleRate: number;
  channels: number;
  format: "s16le";
  state: "listening" | "ended";
  startedAt: string;
  endedAt?: string;
  endReason?: ListenEndReason;
  message?: string;
}

export interface InputView {
  id: string;
  name: string;
  /** The hardware's own name. */
  hardware: string;
  /** Box 0.41.0: "bluetooth" for a headset's mic. */
  kind: "usb" | "bluetooth";
  label?: string;
  available: boolean;
  default: boolean;
  gain: number;
  /** The session listening to it now. */
  session?: ListenView;
}

/**
 * `arecord -l` → capture devices. Lines look like
 *   card 2: Device [USB Audio Device], device 0: USB Audio [USB Audio]
 * The box's own codec (HDA analog / DMIC) is left out unless it's the only thing: venues
 * plug a USB card into the PA, and an onboard mic jack picks up hum.
 */
export function parseArecordList(text: string): InputTarget[] {
  const out: InputTarget[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^card \d+: ([^\s[]+) \[([^\]]*)\], device (\d+): (.*?)\s*\[[^\]]*\]\s*$/.exec(line.trim());
    if (!m) continue;
    const [, cardId, cardName, dev, devName] = m;
    if (/hdmi|displayport/i.test(devName)) continue;
    out.push({ id: `in:${cardId}-${dev}`, name: cardName.trim() || devName.trim(), address: `plughw:CARD=${cardId},DEV=${dev}` });
  }
  const usb = out.filter((i) => !/^in:(PCH|sofhdadsp|HDA|Generic|NVidia|sof-)/i.test(i.id));
  return usb.length ? usb : out;
}

let cache: { at: number; list: InputTarget[] } | undefined;
/** The box's capture devices, re-read at most every 5 s. */
export function boxInputs(): InputTarget[] {
  if (cache && Date.now() - cache.at < 5000) return cache.list;
  let list: InputTarget[] = [];
  try {
    list = parseArecordList(execFileSync("arecord", ["-l"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }));
  } catch {
    // no capture hardware
  }
  cache = { at: Date.now(), list };
  return list;
}

/** Peak of s16le samples as dBFS (-90 for silence). */
export function peakDb(pcm: Buffer): number {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = Math.abs(pcm.readInt16LE(i));
    if (v > peak) peak = v;
  }
  return peak === 0 ? -90 : Math.max(-90, Math.round(20 * Math.log10(peak / 32768) * 10) / 10);
}

/** Multiplies s16le samples by a gain in dB, clipping. 0 dB returns the same buffer. */
export function applyGain(pcm: Buffer, db: number): Buffer {
  if (!db) return pcm;
  const k = Math.pow(10, db / 20);
  const out = Buffer.allocUnsafe(pcm.length - (pcm.length % 2));
  for (let i = 0; i < out.length; i += 2) out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * k))), i);
  return out;
}

export type InputSpawn = (cmd: string, args: string[]) => ChildProcess;

/** What a session's reader gets: PCM chunks, then null when it ends. */
type Sink = (chunk: Buffer | null) => void;

interface Session extends ListenView {
  proc?: ChildProcess;
  sink?: Sink;
  /** Chunks captured before the reader connected (kept up to ~2 s). */
  backlog: Buffer[];
  backlogBytes: number;
  level: number;
  levelAt: number;
  stopping?: { reason: ListenEndReason; message: string };
  stderr: string;
  /** Box 0.49.0: the capture produced audio at least once (a headset's voice channel opened). */
  delivered: boolean;
}

const KEEP_ENDED_MS = 2 * 60_000;
const clampGain = (db: number) => Math.max(-20, Math.min(30, Math.round(db)));

export class AudioInputs {
  private sessions = new Map<string, Session>();
  constructor(
    private readonly o: {
      settings: JsonStore<InputSettings>;
      targets?: () => InputTarget[];
      spawn?: InputSpawn;
      log: Logger;
    },
  ) {}

  private targets(): InputTarget[] {
    return (this.o.targets ?? boxInputs)();
  }

  private live(input: string): Session | undefined {
    return [...this.sessions.values()].find((s) => s.input === input && s.state === "listening");
  }

  private view(s: Session): ListenView {
    const { proc: _p, sink: _s, backlog: _b, backlogBytes: _n, level: _l, levelAt: _a, stopping: _x, stderr: _e, delivered: _d, ...v } = s;
    return v;
  }

  /** Every input: plugged in now, plus ones seen before (unplugged). The first plugged-in one is the default unless the venue picked one. */
  list(): InputView[] {
    const st = this.o.settings.get();
    const now = this.targets();
    const known = new Map(Object.entries(st.known ?? {}));
    // Remember new hardware (so its settings and name stay while it's unplugged). Bluetooth
    // headsets aren't remembered here: they're listed while they're paired and in headset mode.
    const usb = now.filter((t) => !t.id.startsWith("bt:"));
    for (const k of known.keys()) if (k.startsWith("bt:")) known.delete(k);
    if (usb.some((t) => st.known?.[t.id] !== t.name)) void this.o.settings.update((d) => void (d.known = { ...(d.known ?? {}), ...Object.fromEntries(usb.map((t) => [t.id, t.name])) }));
    const ids = [...new Set([...now.map((t) => t.id), ...known.keys()])];
    const def = st.default && ids.includes(st.default) ? st.default : now[0]?.id;
    return ids.map((id) => {
      const t = now.find((x) => x.id === id);
      const hardware = t?.name ?? known.get(id) ?? id;
      const label = st.labels?.[id];
      const s = this.live(id);
      return { id, name: label || hardware, hardware, kind: id.startsWith("bt:") ? "bluetooth" : "usb", ...(label ? { label } : {}), available: Boolean(t), default: id === def, gain: st.gains?.[id] ?? 0, ...(s ? { session: this.view(s) } : {}) };
    });
  }

  async setLabel(id: string, label: string | null): Promise<void> {
    if (!this.list().some((i) => i.id === id)) throw Object.assign(new Error("no such input"), { status: 404 });
    await this.o.settings.update((d) => {
      d.labels = { ...(d.labels ?? {}) };
      if (label && label.trim()) d.labels[id] = label.trim().slice(0, 60);
      else delete d.labels[id];
    });
  }
  async setGain(id: string, db: number): Promise<void> {
    if (!Number.isFinite(db)) throw Object.assign(new Error("gain: -20 to 30 (dB)"), { status: 400 });
    if (!this.list().some((i) => i.id === id)) throw Object.assign(new Error("no such input"), { status: 404 });
    await this.o.settings.update((d) => void (d.gains = { ...(d.gains ?? {}), [id]: clampGain(db) }));
  }
  async setDefault(id: string): Promise<void> {
    if (!this.list().some((i) => i.id === id)) throw Object.assign(new Error("no such input"), { status: 404 });
    await this.o.settings.update((d) => void (d.default = id));
  }
  get muted(): boolean {
    return Boolean(this.o.settings.get().muted);
  }
  /** Box 0.43.0: the hard mute. Muting stops every listener at once. */
  async setMuted(muted: boolean): Promise<void> {
    await this.o.settings.update((d) => {
      if (muted) d.muted = true;
      else delete d.muted;
    });
    if (muted) this.stopAll(undefined, "Staff switched the microphone off.");
    this.o.log.info("audio", muted ? "microphone switched off" : "microphone switched on", {});
  }

  /** Forgets an unplugged input (its name and settings). */
  async forget(id: string): Promise<void> {
    if (this.targets().some((t) => t.id === id)) throw Object.assign(new Error("It's plugged in; unplug it first."), { status: 409 });
    await this.o.settings.update((d) => {
      delete d.known?.[id];
      delete d.labels?.[id];
      delete d.gains?.[id];
      if (d.default === id) delete d.default;
    });
  }

  /** Sessions (live ones and those ended in the last 2 minutes), optionally one owner's. */
  sessionsOf(owner?: string): ListenView[] {
    this.prune();
    return [...this.sessions.values()].filter((s) => !owner || s.owner === owner).map((s) => this.view(s));
  }
  get(id: string): ListenView | undefined {
    const s = this.sessions.get(id);
    return s ? this.view(s) : undefined;
  }
  /** The live level (dBFS peak over the last ~300 ms) of a listening input, if it's fresh. */
  level(input: string): number | undefined {
    const s = this.live(input);
    return s && Date.now() - s.levelAt < 1000 ? s.level : undefined;
  }

  private prune() {
    const now = Date.now();
    for (const [k, s] of this.sessions) if (s.state === "ended" && now - Date.parse(s.endedAt ?? s.startedAt) > KEEP_ENDED_MS) this.sessions.delete(k);
  }

  /**
   * Starts capturing. One listener per input: a second one ends the first ("replaced").
   * The caller (core) has already checked the app may listen.
   */
  start(o: { owner: string; input?: string; sampleRate?: number; channels?: number }): ListenView {
    if (this.muted) throw Object.assign(new Error(MUTED_MESSAGE), { status: 423 });
    const list = this.list();
    const inp = o.input ? list.find((i) => i.id === o.input) : list.find((i) => i.default);
    if (!inp) throw Object.assign(new Error(o.input ? "That input isn't there any more." : "No microphone input is plugged into the box (a USB audio card or mic)."), { status: o.input ? 404 : 409 });
    if (!inp.available) throw Object.assign(new Error(`${inp.name} isn't plugged in.`), { status: 404 });
    const rate = o.sampleRate ?? 16000;
    const ch = o.channels ?? 1;
    if (!Number.isInteger(rate) || rate < 8000 || rate > 48000) throw Object.assign(new Error("sampleRate: 8000-48000"), { status: 400 });
    if (ch !== 1 && ch !== 2) throw Object.assign(new Error("channels: 1 or 2"), { status: 400 });
    const old = this.live(inp.id);
    if (old) this.end(old, "replaced", "Another listener took over this input.");
    const target = this.targets().find((t) => t.id === inp.id)!;
    const s: Session = {
      id: `ls-${randomBytes(6).toString("hex")}`,
      input: inp.id,
      owner: o.owner,
      sampleRate: rate,
      channels: ch,
      format: "s16le",
      state: "listening",
      startedAt: new Date().toISOString(),
      backlog: [],
      backlogBytes: 0,
      level: -90,
      levelAt: 0,
      stderr: "",
      delivered: false,
    };
    this.sessions.set(s.id, s);
    const proc = (this.o.spawn ?? ((c, a) => nodeSpawn(c, a, { stdio: ["ignore", "pipe", "pipe"] })))("arecord", ["-q", "-D", target.address, "-f", "S16_LE", "-r", String(rate), "-c", String(ch), "-t", "raw"]);
    s.proc = proc;
    const chunkBytes = Math.round(rate * 0.02) * ch * 2;
    let pending: Buffer = Buffer.alloc(0);
    let peakWindow = -90;
    let windowStart = Date.now();
    proc.stdout?.on("data", (data: Buffer) => {
      if (s.state !== "listening") return;
      pending = pending.length ? Buffer.concat([pending, data]) : data;
      const gain = this.o.settings.get().gains?.[s.input] ?? 0;
      while (pending.length >= chunkBytes) {
        const chunk = applyGain(pending.subarray(0, chunkBytes), gain);
        pending = pending.subarray(chunkBytes);
        const p = peakDb(chunk);
        const now = Date.now();
        if (now - windowStart > 300) {
          s.level = Math.max(peakWindow, p);
          s.levelAt = now;
          peakWindow = -90;
          windowStart = now;
        } else peakWindow = Math.max(peakWindow, p);
        this.deliver(s, Buffer.from(chunk));
      }
    });
    proc.stderr?.on("data", (d: Buffer) => (s.stderr = (s.stderr + d.toString()).slice(-400)));
    proc.on("error", (err) => this.end(s, "error", `The box couldn't capture from ${inp.name} (${err.message}).`));
    proc.on("exit", () => {
      if (s.state !== "listening") return;
      if (s.stopping) return this.end(s, s.stopping.reason, s.stopping.message);
      const still = this.targets().some((t) => t.id === s.input);
      if (!still) this.end(s, "disconnected", s.input.startsWith("bt:") ? `${inp.name} went away (out of range, off, or its mode changed).` : `${inp.name} was unplugged.`);
      else if (s.input.startsWith("bt:") && !s.delivered) {
        this.o.log.warn("audio", "headset voice channel didn't open", { session: s.id, input: s.input });
        this.end(s, "disconnected", `${inp.name}'s microphone channel didn't open. Try once more in a few seconds; if it keeps happening, the box's Wi-Fi may be crowding its Bluetooth (wire the box, or use 5 GHz Wi-Fi).`);
      } else if (s.input.startsWith("bt:")) this.end(s, "disconnected", `${inp.name} stopped sending sound (out of range, or switched off?).`);
      else this.end(s, "error", `Capture from ${inp.name} stopped${s.stderr.trim() ? `: ${s.stderr.trim().split("\n").pop()}` : "."}`);
    });
    this.o.log.info("audio", "listen started", { session: s.id, input: s.input, owner: s.owner, rate, channels: ch });
    return this.view(s);
  }

  private deliver(s: Session, chunk: Buffer) {
    s.delivered = true;
    if (s.sink) return s.sink(chunk);
    s.backlog.push(chunk);
    s.backlogBytes += chunk.length;
    const max = s.sampleRate * s.channels * 2 * 2;
    while (s.backlogBytes > max) s.backlogBytes -= s.backlog.shift()!.length;
  }

  /** Connects the reader (one at a time); it gets the backlog first, then live chunks, then null. */
  attach(id: string, sink: Sink): () => void {
    const s = this.sessions.get(id);
    if (!s || s.state !== "listening") throw Object.assign(new Error("no such session (it ended)"), { status: 404 });
    if (s.sink) throw Object.assign(new Error("this session's stream is already open"), { status: 409 });
    s.sink = sink;
    for (const b of s.backlog.splice(0)) sink(b);
    s.backlogBytes = 0;
    return () => {
      if (s.sink === sink) s.sink = undefined;
    };
  }

  stop(id: string, message = "Stopped."): ListenView | undefined {
    const s = this.sessions.get(id);
    if (!s) return undefined;
    if (s.state === "listening") this.end(s, "stopped", message);
    return this.view(s);
  }

  /** Stops every session (an app was turned off), or one input's (a headset's mode changed). */
  stopAll(owner?: string, message = "Stopped.", input?: string) {
    for (const s of this.sessions.values()) if (s.state === "listening" && (!owner || s.owner === owner) && (!input || s.input === input)) this.end(s, input ? "disconnected" : "stopped", message);
  }

  private end(s: Session, reason: ListenEndReason, message: string) {
    if (s.state !== "listening") return;
    s.state = "ended";
    s.endedAt = new Date().toISOString();
    s.endReason = reason;
    s.message = message;
    s.stopping = { reason, message };
    try {
      s.proc?.kill("SIGTERM");
    } catch {
      /* gone */
    }
    s.backlog = [];
    const sink = s.sink;
    s.sink = undefined;
    sink?.(null);
    this.o.log.info("audio", "listen ended", { session: s.id, input: s.input, owner: s.owner, reason });
  }

  /**
   * A one-second sample's peak (dBFS), for the admin's level meter while nobody listens.
   * Uses the live session's level when there is one.
   */
  async sample(id: string): Promise<{ level: number; live: boolean }> {
    if (this.muted) throw Object.assign(new Error(MUTED_MESSAGE), { status: 423 });
    const lv = this.level(id);
    if (lv !== undefined) return { level: lv, live: true };
    const t = this.targets().find((x) => x.id === id);
    if (!t) throw Object.assign(new Error("That input isn't plugged in."), { status: 404 });
    if (this.live(id)) return { level: -90, live: true };
    const gain = this.o.settings.get().gains?.[id] ?? 0;
    return new Promise((resolve, reject) => {
      const proc = (this.o.spawn ?? ((c, a) => nodeSpawn(c, a, { stdio: ["ignore", "pipe", "pipe"] })))("arecord", ["-q", "-D", t.address, "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "raw", "-d", "1"]);
      const parts: Buffer[] = [];
      let err = "";
      proc.stdout?.on("data", (d: Buffer) => parts.push(d));
      proc.stderr?.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-300)));
      const timer = setTimeout(() => proc.kill("SIGKILL"), 4000);
      proc.on("error", (e) => {
        clearTimeout(timer);
        reject(Object.assign(new Error(`couldn't capture: ${e.message}`), { status: 500 }));
      });
      proc.on("exit", () => {
        clearTimeout(timer);
        const pcm = Buffer.concat(parts);
        if (!pcm.length) return reject(Object.assign(new Error(`couldn't capture${err.trim() ? `: ${err.trim().split("\n").pop()}` : ""}`), { status: 500 }));
        resolve({ level: peakDb(applyGain(pcm, gain)), live: false });
      });
    });
  }

  /** The broker is stopping: every session ends as "disconnected". */
  shutdown() {
    for (const s of this.sessions.values()) if (s.state === "listening") this.end(s, "disconnected", "The box's sound service restarted.");
  }
}
