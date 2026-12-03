import { createLogger, JsonStore } from "@bargames/common";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { DisplayRegistry } from "../registry.js";
import type { DisplayRecord } from "../types.js";
import { DeviceStore, Pairings } from "./devices.js";
import { VenueboxHub } from "./hub.js";

test("venuebox: an announcement aimed at a screen goes to its app once, again after a change, and is cleared (box 0.47.0)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vb-ann-"));
  const drivers = new Map();
  const reg = new DisplayRegistry(new JsonStore<{ displays: DisplayRecord[] }>(path.join(dir, "displays.json"), { displays: [] }), drivers);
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
  });
  drivers.set(hub.id, hub);
  const server = hub.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const screens = [{ id: "hdmi", name: "TV", w: 1920, h: 1080 }];
  const connect = async (name: string, announcements: boolean, overVideo = false) => {
    const start = (await (await fetch(base + "/pair/start", { method: "POST", body: JSON.stringify({ name, platform: "windows", screens }) })).json()) as { pairingId: string; code: string };
    const dev = await hub.approve(start.code);
    const { token } = (await (await fetch(`${base}/pair/status?id=${start.pairingId}`)).json()) as { token: string };
    const ws = new WebSocket(base.replace("http", "ws") + "/client");
    const got: Record<string, unknown>[] = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw)) as Record<string, unknown>));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "hello", v: 1, token, platform: "windows", screens, deliveries: ["native-url"], ...(announcements ? { announcements: true } : {}), ...(overVideo ? { announcementsOverVideo: true } : {}) }));
    await new Promise((r) => setTimeout(r, 80));
    return { id: `venuebox:${dev.id}:hdmi`, ws, got, sent: () => got.filter((m) => m.type === "announcement") };
  };
  try {
    const a = await connect("Bar laptop", true);
    const old = await connect("Old stick", false);
    const ann = { text: "Bingo at 9", tvs: [a.id, old.id], position: "bottom" as const, colors: { background: "#f2b33d", text: "#111111" } };

    assert.equal(await reg.overlay(a.id, "script", ann), "off", "nothing is on the screen yet");
    await reg.show({ displayIds: [a.id, old.id] }, { kind: "url", url: "http://box.test/bingo/table" });
    assert.equal(await reg.overlay(a.id, "script", ann), undefined);
    assert.equal(await reg.overlay(a.id, "script 2", ann), undefined, "a repaint");
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(
      a.sent(),
      [
        { type: "announcement", screen: "hdmi", clear: true },
        { type: "announcement", screen: "hdmi", text: "Bingo at 9", position: "bottom", colors: { background: "#f2b33d", text: "#111111" } },
      ],
      "a clear after welcome (nothing was aimed at it then), then the announcement once",
    );

    assert.equal(await reg.overlay(old.id, "script", ann), "its Venuebox app needs an update");
    assert.equal(old.sent().length, 0);

    await reg.overlay(a.id, "script", { ...ann, text: "Last call" });
    await reg.overlay(a.id, "script", null);
    await reg.overlay(a.id, "script", null);
    assert.equal(await reg.overlay(old.id, "script", null), undefined, "nothing to take down there");
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(a.sent().slice(2).map((m) => m.text ?? (m.clear ? "(clear)" : "?")), ["Last call", "(clear)"]);

    // Box 0.47.1: seconds left go with an end time; "off" makes the box send it again afterwards.
    const timed = { ...ann, until: new Date(Date.now() + 600_000).toISOString() };
    await reg.overlay(a.id, "script", timed);
    await reg.show({ displayIds: [a.id] }, { kind: "off" });
    await reg.show({ displayIds: [a.id] }, { kind: "url", url: "http://box.test/bingo/table" });
    await reg.overlay(a.id, "script", timed);
    await new Promise((r) => setTimeout(r, 40));
    const again = a.sent().filter((m) => m.until === timed.until);
    assert.equal(again.length, 2, "sent again after off");
    assert.ok(typeof again[0].remaining === "number" && again[0].remaining > 590 && again[0].remaining <= 600);

    // Box 0.48.0: over a video only for an app that draws above its player.
    const v = await connect("Movie stick", true, true);
    const dev = (id: string) => reg.get(id)!;
    assert.equal(await hub.announce(dev(a.id), ann, { video: true }), "video playing (its Venuebox app can't draw over a video yet)");
    assert.equal(await hub.announce(dev(v.id), ann, { video: true }), undefined);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(v.sent().filter((m) => m.text === "Bingo at 9").length, 1);
    a.ws.close();
    old.ws.close();
    v.ws.close();
  } finally {
    hub.close();
    server.close();
  }
});
