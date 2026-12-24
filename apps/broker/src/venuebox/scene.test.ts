import { createLogger, JsonStore, screenKey } from "@bargames/common";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { cleanScene } from "../app.js";
import { DisplayRegistry } from "../registry.js";
import type { DisplayRecord, SceneRef } from "../types.js";
import { DeviceStore, Pairings } from "./devices.js";
import { lanHost, VenueboxHub } from "./hub.js";
import { sceneProblem } from "./sceneCheck.js";

test("venuebox: a client with no browser gets pages as native scenes, and hears when one changed (box 0.54.0)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vb-scene-"));
  const drivers = new Map();
  const reg = new DisplayRegistry(new JsonStore<{ displays: DisplayRecord[] }>(path.join(dir, "displays.json"), { displays: [] }), drivers);
  const checked: SceneRef[] = [];
  let problem: string | undefined;
  const hub = new VenueboxHub({
    devices: new DeviceStore(new JsonStore(path.join(dir, "devices.json"), { devices: [] })),
    pairings: new Pairings(),
    log: createLogger("test", "error"),
    boxName: () => "Test box",
    displaysChanged: async (found, removed) => {
      await reg.merge(found);
      await reg.removeMany(removed);
    },
    reconnected: () => {},
    screenKey: screenKey("broker-token"),
    sceneCheck: async (scene) => {
      checked.push(scene);
      return problem;
    },
    lanAddress: () => "192.168.1.20",
  });
  drivers.set(hub.id, hub);
  const server = hub.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const screens = [{ id: "tv", name: "TV", w: 1920, h: 1080 }];
  const connect = async (name: string, deliveries: string[]) => {
    const start = (await (await fetch(base + "/pair/start", { method: "POST", body: JSON.stringify({ name, platform: "roku", screens }) })).json()) as { pairingId: string; code: string };
    const dev = await hub.approve(start.code);
    const { token } = (await (await fetch(`${base}/pair/status?id=${start.pairingId}`)).json()) as { token: string };
    const ws = new WebSocket(base.replace("http", "ws") + "/client");
    const got: Record<string, unknown>[] = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw)) as Record<string, unknown>));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "hello", v: 1, token, platform: "roku", screens, deliveries }));
    await new Promise((r) => setTimeout(r, 80));
    return { id: `venuebox:${dev.id}:tv`, ws, got, of: (type: string) => got.filter((m) => m.type === type) };
  };
  try {
    const roku = await connect("Roku", ["hls", "scene"]);
    const laptop = await connect("Laptop", ["native-url"]);
    const stream = await connect("Stream only", ["hls"]);
    const menu = { kind: "url" as const, url: "https://play.example.com/menu/tv", title: "Menu", scene: { host: "play.example.com", path: "/menu/tv.json", app: "menu" } };

    const r = await reg.show({ displayIds: [roku.id, laptop.id, stream.id] }, menu);
    assert.deepEqual(r[roku.id], { ok: true, delivery: "scene" });
    assert.deepEqual(r[laptop.id], { ok: true, delivery: "native-url" });
    assert.equal(r[stream.id].ok, false, "no browser and no scenes: nothing to send");
    await new Promise((r) => setTimeout(r, 40));
    const show = roku.of("show")[0] as { url: string; kind: string; title: string; cookie?: { url: string; name: string; value: string } };
    assert.equal(show.kind, "scene");
    assert.equal(show.url, "http://192.168.1.20/menu/tv.json", "the box's LAN address, plain HTTP");
    assert.equal(show.title, "Menu");
    assert.equal(show.cookie?.url, "http://192.168.1.20", "the screen cookie, for the address the TV asks");
    assert.equal((laptop.of("show")[0] as { kind: string; url: string }).url, "https://play.example.com/menu/tv", "a browser client is unchanged");
    assert.deepEqual(checked, [menu.scene], "checked once, for the client that gets it");
    assert.deepEqual((await hub.capabilities((reg.get(roku.id) as DisplayRecord))).delivery, ["scene"]);
    assert.equal(hub.streamState(reg.get(roku.id) as DisplayRecord), undefined, "no state reported yet");

    // The app says its scene changed: only the screen drawing it is told.
    assert.equal(hub.sceneChanged("menu"), 1);
    assert.equal(hub.sceneChanged("trivia"), 0);
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(roku.of("scene"), [{ type: "scene", screen: "tv", changed: true }]);
    assert.equal(laptop.of("scene").length, 0);

    // A room's scene: only that room.
    const room = { kind: "url" as const, url: "https://play.example.com/trivia/room/AB12?role=table", scene: { host: "play.example.com", path: "/trivia/room/AB12/scene.json", app: "trivia", room: "AB12" } };
    assert.equal((await reg.show({ displayIds: [roku.id] }, room))[roku.id].ok, true);
    assert.equal(hub.sceneChanged("trivia", "ZZ99"), 0);
    assert.equal(hub.sceneChanged("trivia", "AB12"), 1);
    assert.equal(hub.sceneChanged("trivia"), 1, "no room: every screen of the app");
    assert.equal(hub.sceneChanged("menu"), 0, "the menu is no longer on it");

    // A page with no scene, and a scene the box can't fetch: staff are told, nothing is sent.
    await new Promise((r) => setTimeout(r, 40));
    const before = roku.of("show").length;
    const none = await reg.show({ displayIds: [roku.id] }, { kind: "url", url: "https://play.example.com/bingo/join/AB12?as=table" });
    assert.match(none[roku.id].message ?? "", /no version a TV can draw/);
    problem = "its link redirects (a scene link has to answer directly)";
    const bad = await reg.show({ displayIds: [roku.id] }, menu);
    assert.equal(bad[roku.id].ok, false);
    assert.match(bad[roku.id].message ?? "", /redirects/);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(roku.of("show").length, before);
    problem = undefined;

    // The idle screen: the box's own scene; off forgets it.
    const idle = await reg.show({ displayIds: [roku.id] }, { kind: "idle", url: "data:text/html,idle", scene: { host: "play.example.com", path: "/__bargames/idle-scene.json" } });
    assert.deepEqual(idle[roku.id], { ok: true, delivery: "scene" });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((roku.of("show").at(-1) as { url: string }).url, "http://192.168.1.20/__bargames/idle-scene.json");
    await reg.show({ displayIds: [roku.id] }, { kind: "off" });
    assert.equal(hub.sceneChanged("trivia"), 0);
    for (const c of [roku, laptop, stream]) c.ws.close();
  } finally {
    hub.close();
    server.close();
  }
});

test("box 0.54.0: scene references and answers are checked", () => {
  assert.deepEqual(cleanScene({ host: "play.example.com", path: "/menu/tv.json", app: "menu", room: "AB12", extra: 1 }), { host: "play.example.com", path: "/menu/tv.json", app: "menu", room: "AB12" });
  assert.equal(cleanScene({ host: "play.example.com", path: "//evil.example/x" }), undefined);
  assert.equal(cleanScene({ host: "evil.example/x?", path: "/a" }), undefined);
  assert.equal(cleanScene({ host: "play.example.com", path: "/a b" }), undefined);
  assert.equal(cleanScene("x"), undefined);
  assert.equal(sceneProblem({ status: 200, body: '{"v":1,"slides":[{"items":[]}]}' }), undefined);
  assert.match(sceneProblem({ status: 302, body: "" })!, /redirects/);
  assert.match(sceneProblem({ status: 404, body: "" })!, /404/);
  assert.match(sceneProblem({ status: 200, body: "<html>" })!, /JSON/);
  assert.match(sceneProblem({ status: 200, body: '{"v":2,"slides":[{}]}' })!, /"v": 1/);
  assert.match(sceneProblem({ status: 200, body: '{"v":1,"slides":[]}' })!, /no slides/);
  assert.equal(lanHost("::ffff:192.168.1.20"), "192.168.1.20");
  assert.equal(lanHost("fd00::1%eth0"), "[fd00::1]");
  assert.equal(lanHost("127.0.0.1"), undefined);
  assert.equal(lanHost("::1"), undefined);
});
