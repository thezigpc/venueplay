import { createLogger, JsonStore } from "@bargames/common";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { DisplayRegistry, type DisplayRecord } from "../../registry.js";
import type { DisplayContent, DisplayDevice, DisplayDriver, ShowResult, StreamService, StreamState } from "../../types.js";
import { DeviceStore, Pairings } from "../../venuebox/devices.js";
import { VenueboxHub } from "../../venuebox/hub.js";
import { RokuDriver, type RokuCompanion } from "./index.js";

const tv: DisplayDevice = { id: "roku:X1", driver: "roku", name: "Pool TV", address: "http://10.0.0.9:8060", isTv: true, meta: { supportsAirplay: true } };
const page: DisplayContent = { kind: "url", url: "https://play.example.com/menu/tv", scene: { host: "play.example.com", path: "/menu/tv.json", app: "menu" } };
const plain: DisplayContent = { kind: "url", url: "https://play.example.com/bingo/tv" };

function setup(o: { installed?: boolean; running?: boolean; startFails?: string; connects?: boolean } = {}) {
  const log: string[] = [];
  let streaming: StreamState | undefined;
  const streams: StreamService = {
    startAirplay: async (_d, c) => {
      log.push("airplay");
      streaming = { delivery: "airplay", url: c.url, state: "streaming", needsCode: false };
      return { ok: true, delivery: "airplay" };
    },
    state: () => streaming,
    hlsUrl: async () => "",
    stopFor: async () => {
      if (streaming) log.push("stream-stop");
      streaming = undefined;
    },
  };
  let running = o.running ?? false;
  const display: DisplayDevice = { id: "venuebox:abc:main", driver: "venuebox", name: "Pool TV app", address: "venuebox:abc" };
  const shown: { device: DisplayDevice; content: DisplayContent }[] = [];
  const companion: RokuCompanion = {
    appAt: (host) => (o.installed === false || host !== "10.0.0.9" ? undefined : { display, info: { device: "abc", running, version: "0.5.0" } }),
    waitForApp: async () => running,
    show: async (device, content): Promise<ShowResult> => {
      shown.push({ device, content });
      log.push(content.kind === "off" ? "app-off" : "app-show");
      return { ok: true, delivery: "scene" };
    },
    streamState: () => undefined,
    caption: async () => undefined,
    announce: async () => undefined,
    start: async () => {
      log.push("start");
      if (o.startFails) return o.startFails;
      if (o.connects !== false) running = true;
      return undefined;
    },
    waitMs: 10,
  };
  const roku = new RokuDriver(streams);
  roku.companion = companion;
  return { roku, log, shown };
}

test("roku + Venuebox app: a page with a scene goes to the app, which the cast opens first (box 0.56.0)", async () => {
  const { roku, log, shown } = setup();
  assert.deepEqual((await roku.capabilities(tv)).delivery, ["scene", "airplay"]);
  assert.equal((await roku.capabilities(tv)).app?.running, false);
  const r = await roku.show(tv, page, "scene");
  assert.deepEqual(r, { ok: true, delivery: "scene" });
  assert.deepEqual(log, ["start", "app-show"], "opened, then shown: no stream");
  assert.deepEqual(shown[0].device.screenAs, { id: "roku:X1", name: "Pool TV" }, "the screen cookie names the TV, not the app");
  assert.equal(roku.drawsAnnouncements(tv), true);
  assert.equal(roku.streamState(tv)?.delivery, "scene");
  // Already open: never started again (a launch would restart the app).
  await roku.show(tv, page, "scene");
  assert.deepEqual(log, ["start", "app-show", "app-show"]);
  await roku.stop(tv);
  assert.equal(log.at(-1), "app-off");
  assert.equal(roku.drawsAnnouncements(tv), false);
});

test("roku + Venuebox app: no scene, the stream chosen, or the app failing all end in a stream (box 0.56.0)", async () => {
  const a = setup({ running: true });
  assert.equal((await a.roku.show(tv, plain, "scene")).delivery, "airplay", "a page with no scene is streamed");
  assert.deepEqual(a.log, ["airplay"]);
  assert.equal((await a.roku.show(tv, page, "airplay")).delivery, "airplay", "staff chose the stream for this cast");
  // From the app to a stream: the app is told to let go.
  await a.roku.show(tv, page, "scene");
  await a.roku.show(tv, page, "airplay");
  assert.deepEqual(a.log.slice(-4), ["app-show", "stream-stop", "app-off", "airplay"]);

  const b = setup({ startFails: "The TV didn't answer" });
  const r = await b.roku.show(tv, page, "scene");
  assert.equal(r.ok, true);
  assert.equal(r.delivery, "airplay");
  assert.match(r.message ?? "", /Streamed instead.*didn't answer/);
  assert.match(b.roku.streamState(tv)?.detail ?? "", /didn't answer/, "the tile says why");

  const c = setup({ connects: false });
  assert.match((await c.roku.show(tv, page, "scene")).message ?? "", /didn't connect in time/);

  const d = setup({ installed: false });
  assert.deepEqual((await d.roku.capabilities(tv)).delivery, ["airplay"], "no app: exactly as before");
});

test("roku + Venuebox app: putting a page back never opens the app (box 0.56.0)", async () => {
  const { roku, log } = setup();
  const r = await roku.show({ ...tv, noLaunch: true }, page, "scene");
  assert.equal(r.ok, false);
  assert.match(r.message ?? "", /waiting for its Venuebox app/);
  assert.deepEqual(log, [], "nothing started, nothing streamed");
});

test("registry: a Roku's Venuebox app is part of its TV; a cast can choose app or stream (box 0.56.0)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "roku-app-"));
  const drivers = new Map<string, DisplayDriver>();
  const reg = new DisplayRegistry(new JsonStore<{ displays: DisplayRecord[] }>(path.join(dir, "displays.json"), { displays: [] }), drivers);
  const streams: StreamService = { startAirplay: async () => ({ ok: true, delivery: "airplay" }), hlsUrl: async () => "", stopFor: async () => undefined };
  const roku = new RokuDriver(streams);
  const hub = new VenueboxHub({
    devices: new DeviceStore(new JsonStore(path.join(dir, "devices.json"), { devices: [] })),
    pairings: new Pairings(),
    log: createLogger("test", "error"),
    boxName: () => "Test box",
    displaysChanged: (found, removed, prefix) => reg.syncScreens(found, removed, prefix),
    reconnected: () => {},
    rokuAt: (host) => reg.hasAt("roku", host),
    sceneCheck: async () => undefined,
    lanAddress: () => "10.0.0.2",
  });
  drivers.set("roku", roku);
  drivers.set(hub.id, hub);
  roku.companion = { appAt: (h) => hub.appAt(h), waitForApp: (h, ms) => hub.waitForApp(h, ms), show: (d, c) => hub.show(d, c), streamState: (d) => hub.streamState(d), caption: (d, f) => hub.caption(d, f), announce: (d, a, on) => hub.announce(d, a, on), start: async () => "not in this test", waitMs: 10 };
  // The Roku TV is at the address the test's own connection comes from.
  await reg.merge([{ ...tv, address: "http://127.0.0.1:8060" }]);
  const server = hub.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = (server.address() as { port: number }).port;
  try {
    const p = (await (await fetch(`http://127.0.0.1:${port}/pair/start`, { method: "POST", body: JSON.stringify({ name: "Roku app", platform: "roku", screens: [{ id: "main", name: "main", w: 1920, h: 1080 }] }) })).json()) as { pairingId: string; code: string };
    await hub.approve(p.code);
    const { token } = (await (await fetch(`http://127.0.0.1:${port}/pair/status?id=${p.pairingId}`)).json()) as { token: string };
    const ws = new WebSocket(`ws://127.0.0.1:${port}/client`);
    const got: { type: string; kind?: string; cookie?: unknown }[] = [];
    ws.on("message", (m) => got.push(JSON.parse(String(m))));
    await new Promise((r) => ws.once("open", r));
    ws.send(JSON.stringify({ type: "hello", v: 1, token, platform: "roku", appVersion: "0.5.0", screens: [{ id: "main", name: "main", w: 1920, h: 1080 }], deliveries: ["hls", "scene"], sceneLevel: 2, effects: true, screensaver: 10 }));
    assert.equal(await hub.waitForApp("127.0.0.1", 2000), true);
    await new Promise((r) => setTimeout(r, 50));

    assert.deepEqual(reg.list().map((d) => d.id), ["roku:X1"], "one TV: the app's own screen isn't listed");
    const view = (await reg.view())[0];
    assert.deepEqual(view.capabilities?.app, { device: view.capabilities?.app?.device, running: true, version: "0.5.0", sceneLevel: 2, effects: true, screensaver: 10 });
    assert.deepEqual(view.capabilities?.delivery, ["scene", "airplay"]);

    const viaApp = await reg.show({ displayIds: ["roku:X1"] }, page);
    assert.equal(viaApp["roku:X1"].delivery, "scene");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(got.at(-1)?.type, "show");
    assert.equal(got.at(-1)?.kind, "scene");
    const viaStream = await reg.show({ displayIds: ["roku:X1"] }, page, { how: { "roku:X1": "stream" } });
    assert.equal(viaStream["roku:X1"].delivery, "airplay");
    assert.equal(reg.get("roku:X1")?.castHow, "stream", "remembered for a restart");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(got.at(-1)?.type, "off", "the app lets go when the stream takes over");
    ws.close();
  } finally {
    hub.close();
    server.close();
  }
});

test("roku + Venuebox app: a video goes to the app's player, opened first; without one the TV takes no movies (box 0.57.0)", async () => {
  const log: string[] = [];
  let streaming: StreamState | undefined = { delivery: "airplay", url: "x", state: "streaming", needsCode: false };
  const streams: StreamService = {
    startAirplay: async () => ({ ok: true, delivery: "airplay" }),
    state: () => streaming,
    hlsUrl: async () => "",
    stopFor: async () => {
      if (streaming) log.push("stream-stop");
      streaming = undefined;
    },
  };
  let running = false;
  let caps: { containers: string[]; video: string[]; audio: string[]; seek: boolean } | undefined = { containers: ["hls", "mp4"], video: ["h264"], audio: ["aac"], seek: true };
  let state: "playing" | "stopped" = "playing";
  const display: DisplayDevice = { id: "venuebox:abc:main", driver: "venuebox", name: "Pool TV app", address: "venuebox:abc" };
  const roku = new RokuDriver(streams);
  roku.companion = {
    appAt: () => ({ display, info: { device: "abc", running, ...(caps ? { video: caps } : {}) } }),
    waitForApp: async () => running,
    show: async (_d, content) => {
      log.push(content.kind === "off" ? "app-off" : "app-show");
      return { ok: true, delivery: "scene" };
    },
    streamState: () => undefined,
    caption: async () => undefined,
    announce: async () => undefined,
    playVideo: async (device, v) => {
      log.push(`play ${device.id} ${v.title}`);
      return { ok: true };
    },
    videoControl: async (_d, action) => {
      log.push(`control ${typeof action === "string" ? action : "object"}`);
      return { ok: true };
    },
    videoStatus: async () => ({ state }),
    start: async () => {
      log.push("start");
      running = true;
      return undefined;
    },
    waitMs: 10,
  };
  assert.deepEqual(roku.videoInfo(tv)?.formats?.containers, ["hls", "mp4"], "offered for movies while the app is closed");
  assert.equal(roku.videoInfo(tv)?.kind, "venuebox");
  const video = { url: "https://media.example.com/v.m3u8?key=SECRET", title: "A film" };
  assert.deepEqual(await roku.playVideo(tv, video), { ok: true });
  assert.deepEqual(log, ["start", "stream-stop", "play venuebox:abc:main A film"], "opened, the box's stream stopped, then played");
  assert.equal(roku.drawsAnnouncements(tv), true);
  assert.deepEqual(await roku.videoStatus(tv), { state: "playing" });
  await roku.videoControl(tv, "pause");
  assert.equal(log.at(-1), "control pause");

  // Someone pressed Home on the TV: the app is closed, so the video is over.
  running = false;
  assert.deepEqual(await roku.videoStatus(tv), { state: "stopped" });
  assert.equal(roku.drawsAnnouncements(tv), false);

  // Playing again doesn't open an app that is running.
  running = true;
  log.length = 0;
  await roku.playVideo(tv, video);
  assert.deepEqual(log, ["play venuebox:abc:main A film"]);
  state = "stopped";
  await roku.videoStatus(tv);
  await roku.show(tv, { kind: "off" }, "scene");

  // Stop with nothing playing (a start that never reached the TV) must not press Home on the TV.
  let ecpCalls = 0;
  const quiet = new RokuDriver(streams, (async () => {
    ecpCalls++;
    return new Response("");
  }) as typeof fetch);
  quiet.companion = roku.companion;
  assert.deepEqual(await quiet.videoControl(tv, "stop"), { ok: true });
  assert.equal((await quiet.videoControl(tv, "pause")).ok, false);
  assert.equal(ecpCalls, 0, "no key was sent to the TV");

  // An app with no player (older version): the TV isn't offered, and a play is refused.
  caps = undefined;
  assert.equal(roku.videoInfo(tv), undefined);
  const refused = await roku.playVideo(tv, video);
  assert.ok(!refused.ok && refused.reason === "unsupported");
  assert.ok(!JSON.stringify(log).includes("SECRET"));
});

test("roku + Venuebox app: a page put back after a restart is never streamed when the app can't take it yet (box 0.57.2)", async () => {
  const log: string[] = [];
  const streams: StreamService = {
    startAirplay: async () => {
      log.push("airplay");
      return { ok: true, delivery: "airplay" };
    },
    state: () => undefined,
    hlsUrl: async () => "",
    stopFor: async () => undefined,
  };
  let good = false;
  const display: DisplayDevice = { id: "venuebox:abc:main", driver: "venuebox", name: "Pool TV app", address: "venuebox:abc" };
  const roku = new RokuDriver(streams);
  roku.companion = {
    appAt: () => ({ display, info: { device: "abc", running: true } }),
    waitForApp: async () => true,
    show: async (): Promise<ShowResult> => {
      log.push(good ? "app-show" : "app-refused");
      return good ? { ok: true, delivery: "scene" } : { ok: false, message: "Pool TV app: the box couldn't check it" };
    },
    streamState: () => undefined,
    caption: async () => undefined,
    announce: async () => undefined,
    start: async () => undefined,
    retryMs: [20, 20],
  };
  const r = await roku.show({ ...tv, noLaunch: true }, page, "scene");
  assert.equal(r.ok, false);
  assert.deepEqual(log, ["app-refused"], "no stream was started");
  good = true;
  await new Promise((res) => setTimeout(res, 80));
  assert.deepEqual(log, ["app-refused", "app-show"], "tried again, and the app took it");
  assert.equal(roku.drawsAnnouncements(tv), true);
  // A cast by staff (not a put-back) still falls back to a stream.
  good = false;
  log.length = 0;
  const cast = await roku.show(tv, page, "scene");
  assert.ok(cast.ok && log.includes("airplay"));
});
