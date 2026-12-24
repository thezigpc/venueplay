import { createLogger, JsonStore } from "@bargames/common";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DisplayRegistry } from "../registry.js";
import type { DisplayRecord } from "../types.js";
import { DeviceStore, Pairings } from "./devices.js";
import { VenueboxHub } from "./hub.js";

test("venuebox: a one-time setup code pairs the app the box just installed, once, from that address (box 0.55.0)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "vb-setup-"));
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
  const screens = [{ id: "tv", name: "TV", w: 1920, h: 1080 }];
  const start = async (setup?: string) => {
    const r = (await (await fetch(base + "/pair/start", { method: "POST", body: JSON.stringify({ name: "Roku", platform: "roku", screens, ...(setup ? { setup } : {}) }) })).json()) as { pairingId: string };
    return (await (await fetch(`${base}/pair/status?id=${r.pairingId}`)).json()) as { status: string; token?: string };
  };
  try {
    const code = hub.setupCode("127.0.0.1", "Left TV");
    const ok = await start(code);
    assert.equal(ok.status, "approved", "no code typed by staff");
    assert.ok(ok.token);
    assert.equal(hub.devicesView().devices.at(-1)?.name, "Left TV", "named after the TV it was installed on");
    assert.equal((await start(code)).status, "pending", "a code works once");
    assert.equal((await start("made-up")).status, "pending");
    assert.equal((await start(hub.setupCode("192.168.1.99", "Other TV"))).status, "pending", "only from the address it was given to");
  } finally {
    hub.close();
    server.close();
  }
});
