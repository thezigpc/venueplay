import { createLogger, JsonStore } from "@bargames/common";
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { applyGain, AudioInputs, parseArecordList, peakDb, type InputSettings, type InputTarget } from "./inputs.js";

const log = createLogger("test", "error");
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const ARECORD = `**** List of CAPTURE Hardware Devices ****
card 0: PCH [HDA Intel PCH], device 0: ALC233 Analog [ALC233 Analog]
  Subdevices: 1/1
card 2: Device [USB Audio Device], device 0: USB Audio [USB Audio]
  Subdevices: 1/1
  Subdevice #0: subdevice #0`;

test("inputs: arecord -l → USB inputs by card id (the onboard codec left out when there's USB)", () => {
  assert.deepEqual(parseArecordList(ARECORD), [{ id: "in:Device-0", name: "USB Audio Device", address: "plughw:CARD=Device,DEV=0" }]);
  assert.deepEqual(
    parseArecordList(ARECORD.split("\n").slice(0, 3).join("\n")).map((i) => i.id),
    ["in:PCH-0"],
    "only the onboard one: offered",
  );
  assert.deepEqual(parseArecordList("arecord: device_list:274: no soundcards found..."), []);
});

test("inputs: gain and level helpers", () => {
  const b = Buffer.alloc(4);
  b.writeInt16LE(16384, 0);
  b.writeInt16LE(-30000, 2);
  assert.equal(peakDb(Buffer.alloc(8)), -90);
  assert.ok(Math.abs(peakDb(b) - -0.8) < 0.1);
  const up = applyGain(b, 6);
  assert.equal(up.readInt16LE(2), -32768, "clips");
  assert.ok(Math.abs(up.readInt16LE(0) - 32690) < 100);
  assert.equal(applyGain(b, 0), b);
});

/** A fake arecord: the test pushes PCM into stdout and ends it. */
function fakeSpawn() {
  const procs: { args: string[]; stdout: PassThrough; exit: (code?: number) => void; killed: boolean }[] = [];
  const spawn = (_cmd: string, args: string[]) => {
    const p = new EventEmitter() as ChildProcess & EventEmitter;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(p, { stdout, stderr });
    const rec = {
      args,
      stdout,
      killed: false,
      exit: (code = 0) => setImmediate(() => p.emit("exit", code)),
    };
    (p as unknown as { kill: () => boolean }).kill = () => {
      rec.killed = true;
      rec.exit(0);
      return true;
    };
    procs.push(rec);
    return p as ChildProcess;
  };
  return { spawn, procs };
}

function setup(targets: InputTarget[]) {
  const dir = mkdtempSync(path.join(tmpdir(), "bg-inputs-"));
  const settings = new JsonStore<InputSettings>(path.join(dir, "inputs.json"), { labels: {}, gains: {}, known: {} });
  const fake = fakeSpawn();
  const inputs = new AudioInputs({ settings, targets: () => targets, spawn: fake.spawn, log });
  return { inputs, fake, settings };
}

test("inputs: names, gain, default, and remembered while unplugged", async () => {
  const targets: InputTarget[] = [
    { id: "in:Device-0", name: "USB Audio Device", address: "plughw:CARD=Device,DEV=0" },
    { id: "in:Mic-0", name: "Yeti", address: "plughw:CARD=Mic,DEV=0" },
  ];
  const { inputs } = setup(targets);
  let list = inputs.list();
  assert.deepEqual(list.map((i) => [i.id, i.name, i.default, i.available]), [["in:Device-0", "USB Audio Device", true, true], ["in:Mic-0", "Yeti", false, true]]);
  await inputs.setLabel("in:Device-0", "PA aux send");
  await inputs.setGain("in:Device-0", 99);
  await inputs.setDefault("in:Mic-0");
  list = inputs.list();
  assert.deepEqual([list[0].name, list[0].gain, list[1].default], ["PA aux send", 30, true]);
  targets.splice(0, 1);
  list = inputs.list();
  assert.deepEqual(list.map((i) => [i.id, i.name, i.available]), [["in:Mic-0", "Yeti", true], ["in:Device-0", "PA aux send", false]]);
  await assert.rejects(inputs.forget("in:Mic-0"), /plugged in/);
  await inputs.forget("in:Device-0");
  assert.deepEqual(inputs.list().map((i) => i.id), ["in:Mic-0"]);
  await assert.rejects(inputs.setLabel("in:nope", "x"), /no such input/);
});

test("inputs: listen captures in 20 ms chunks with gain; replaced, stopped and unplugged end it with reasons", async () => {
  const targets: InputTarget[] = [{ id: "in:Device-0", name: "USB Audio Device", address: "plughw:CARD=Device,DEV=0" }];
  const { inputs, fake } = setup(targets);
  assert.throws(() => inputs.start({ owner: "app:cc", input: "in:nope" }), /isn't there/);
  const s = inputs.start({ owner: "app:cc", sampleRate: 16000, channels: 1 });
  assert.deepEqual(fake.procs[0].args, ["-q", "-D", "plughw:CARD=Device,DEV=0", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "raw"]);
  assert.equal(inputs.list()[0].session?.id, s.id);
  // Captured before the reader connected: kept (backlog), then live.
  const tone = Buffer.alloc(640 + 100);
  for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(1000, i * 2);
  fake.procs[0].stdout.write(tone);
  await tick();
  const got: (Buffer | null)[] = [];
  const detach = inputs.attach(s.id, (b) => got.push(b));
  assert.throws(() => inputs.attach(s.id, () => undefined), /already open/);
  assert.deepEqual(got.map((b) => b?.length), [640], "one 20 ms chunk; the rest waits for more");
  fake.procs[0].stdout.write(Buffer.alloc(540));
  await tick();
  assert.deepEqual(got.map((b) => b?.length), [640, 640]);
  detach();

  // Another app takes the input: the first session ends "replaced".
  const s2 = inputs.start({ owner: "app:other" });
  assert.equal(inputs.get(s.id)?.endReason, "replaced");
  assert.equal(fake.procs[0].killed, true);
  const end2: (Buffer | null)[] = [];
  inputs.attach(s2.id, (b) => end2.push(b));
  inputs.stop(s2.id);
  assert.deepEqual([inputs.get(s2.id)?.state, inputs.get(s2.id)?.endReason, end2.at(-1)], ["ended", "stopped", null]);

  // arecord exits by itself and the card is gone: "disconnected".
  const s3 = inputs.start({ owner: "app:cc" });
  targets.splice(0, 1);
  fake.procs[2].exit(1);
  await tick();
  assert.deepEqual([inputs.get(s3.id)?.endReason, inputs.get(s3.id)?.message], ["disconnected", "USB Audio Device was unplugged."]);
  assert.deepEqual(inputs.sessionsOf("app:cc").map((x) => x.id), [s.id, s3.id]);
  assert.throws(() => inputs.start({ owner: "app:cc" }), /isn't plugged in|No microphone/);
});

test("box 0.41.0: Bluetooth headsets: mic detected from their profiles; headset-mode inputs over SCO; stopAll for one input", async () => {
  const { parseInfo } = await import("./bluetooth.js");
  const { btMicTarget } = await import("./index.js");
  const jabra = parseInfo(
    "50:C2:75:CC:C5:DB",
    "Device 50:C2:75:CC:C5:DB (public)\n\tName: Jabra Evolve 75 SE\n\tPaired: yes\n\tConnected: yes\n\tUUID: Headset (00001108-0000-1000-8000-00805f9b34fb)\n\tUUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)\n\tUUID: Handsfree (0000111e-0000-1000-8000-00805f9b34fb)\n",
  );
  assert.deepEqual([jabra?.audio, jabra?.mic], [true, true]);
  const speaker = parseInfo("00:11:22:33:44:55", "Device 00:11:22:33:44:55\n\tName: Patio\n\tPaired: yes\n\tUUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)\n");
  assert.equal(speaker?.mic, false);
  assert.deepEqual(btMicTarget("50:C2:75:CC:C5:DB", "Jabra"), { id: "bt:50:C2:75:CC:C5:DB", name: "Jabra", address: "plug:'bluealsa:DEV=50:C2:75:CC:C5:DB,PROFILE=sco'" });

  const targets: InputTarget[] = [{ id: "in:Device-0", name: "USB", address: "x" }, btMicTarget("50:C2:75:CC:C5:DB", "Jabra")];
  const { inputs, settings } = setup(targets);
  assert.deepEqual(inputs.list().map((i) => [i.id, i.kind]), [["in:Device-0", "usb"], ["bt:50:C2:75:CC:C5:DB", "bluetooth"]]);
  await tick();
  assert.deepEqual(Object.keys(settings.get().known), ["in:Device-0"], "headsets aren't remembered as unplugged inputs");
  const a = inputs.start({ owner: "app:cc", input: "bt:50:C2:75:CC:C5:DB" });
  const b = inputs.start({ owner: "app:other", input: "in:Device-0" });
  inputs.stopAll(undefined, "The headset was switched to speaker mode.", "bt:50:C2:75:CC:C5:DB");
  assert.deepEqual([inputs.get(a.id)?.endReason, inputs.get(b.id)?.state], ["disconnected", "listening"]);
  targets.splice(1, 1);
  assert.deepEqual(inputs.list().map((i) => i.id), ["in:Device-0"], "out of headset mode: gone from the list");
});

test("box 0.49.0: a headset whose voice channel never opens says so; one that stops after sending sound keeps the old message", async () => {
  const targets: InputTarget[] = [{ id: "bt:50:C2:75:CC:C5:DB", name: "Jabra", address: "x" }];
  const { inputs, fake } = setup(targets);
  const a = inputs.start({ owner: "app:cc" });
  fake.procs[0].exit(1);
  await tick();
  assert.deepEqual(
    [inputs.get(a.id)?.endReason, inputs.get(a.id)?.message],
    ["disconnected", "Jabra's microphone channel didn't open. Try once more in a few seconds; if it keeps happening, the box's Wi-Fi may be crowding its Bluetooth (wire the box, or use 5 GHz Wi-Fi)."],
  );
  assert.equal("delivered" in inputs.get(a.id)!, false, "not part of the view");
  const b = inputs.start({ owner: "app:cc" });
  fake.procs[1].stdout.write(Buffer.alloc(640));
  await tick();
  fake.procs[1].exit(1);
  await tick();
  assert.deepEqual([inputs.get(b.id)?.endReason, inputs.get(b.id)?.message], ["disconnected", "Jabra stopped sending sound (out of range, or switched off?)."]);
});

test("box 0.43.0: the microphone's hard mute stops every listener, refuses new ones and the level check, and is kept", async () => {
  const targets: InputTarget[] = [{ id: "in:Device-0", name: "USB Audio Device", address: "plughw:CARD=Device,DEV=0" }];
  const { inputs, fake, settings } = setup(targets);
  const s = inputs.start({ owner: "app:cc" });
  await inputs.setMuted(true);
  assert.equal(fake.procs[0].killed, true, "arecord stopped");
  assert.deepEqual([inputs.get(s.id)?.state, inputs.get(s.id)?.endReason], ["ended", "stopped"]);
  assert.throws(() => inputs.start({ owner: "app:cc" }), (e: Error & { status?: number }) => e.status === 423 && /switched off/.test(e.message));
  await assert.rejects(inputs.sample("in:Device-0"), /switched off/);
  assert.equal(settings.get().muted, true, "kept across restarts");
  await inputs.setMuted(false);
  assert.equal(settings.get().muted, undefined);
  inputs.start({ owner: "app:cc" });
  assert.equal(fake.procs.length, 2);
});
