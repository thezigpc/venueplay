// Box 0.54.0, native scenes: a TV app on the venue network asks the box by its IP address.
// On the plain-HTTP direct listener a LAN GET finds an app by its path alone; the gateway
// itself serves QR pictures and the idle screen as a scene.

import { createLogger, type GatewayConfig } from "@bargames/common";
import { checkScene, DEFAULT_THEME } from "@bargames/sdk";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { idleScene, qrRequest } from "./scenes.js";
import { createGateway } from "./server.js";

type Res = { status: number; headers: IncomingHttpHeaders; body: Buffer };

test("native scenes: by IP from the LAN an app answers on its path; QR pictures and the idle scene", async () => {
  const asked: string[] = [];
  const upstream = createServer((req, res) => {
    asked.push(`${req.method} ${req.url} prefix=${req.headers["x-forwarded-prefix"] ?? ""} access=${req.headers["x-bargames-access"] ?? ""}`);
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"v":1,"slides":[{"items":[]}]}');
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const venue = { name: "Kava Bar", theme: DEFAULT_THEME, wifi: { ssid: "KavaGuest", password: "secret" }, playUrl: "https://play.example.com", countdown: { id: "c", label: "Trivia starts in", endsAt: new Date(Date.now() + 90_000).toISOString() } };
  const cfg: GatewayConfig = {
    boxVersion: "0.54.0",
    domain: "example.com",
    venue,
    routes: [
      { host: "play.example.com", kind: "game", gameId: "menu", target, enabled: true, injectTheme: false, path: "/menu" },
      { host: "play.example.com", kind: "game", gameId: "vip", target, enabled: true, injectTheme: false, path: "/vip", openHoursOnly: true },
      { host: "play.example.com", kind: "hub", enabled: true, injectTheme: false },
      { host: "play.example.com", kind: "admin", target, enabled: true, injectTheme: false, path: "/admin" },
    ],
    access: { pinEnabled: true, pin: "4321", whitelist: [], autoVenueIp: true, venueCidrs: [], adminRemote: false },
    contexts: {},
    hub: { games: [] },
    setupRequired: false,
    adminUrl: "https://play.example.com/admin",
  };
  const gw = createGateway({ config: () => cfg, detectedCidrs: () => [], secret: "s", coreToken: "core-tok", log: createLogger("t", "error") });
  await gw.listenAll({ tunnel: 0, direct: 0, secure: 0 }, "127.0.0.1");
  const ask = (which: "tunnel" | "direct", method: string, host: string, p: string, headers: Record<string, string> = {}) =>
    new Promise<Res>((resolve, reject) => {
      const s = which === "tunnel" ? gw : gw.direct;
      const req = httpRequest({ host: "127.0.0.1", port: ((s as { address(): unknown }).address() as AddressInfo).port, path: p, method, headers: { ...headers, host } }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on("error", reject);
      req.end();
    });
  try {
    // By IP, from the LAN, on plain HTTP: the app's own path reaches the app, prefix stripped.
    const scene = await ask("direct", "GET", "192.168.1.20", "/menu/tv.json?x=1");
    assert.equal(scene.status, 200);
    assert.equal(asked.at(-1), "GET /tv.json?x=1 prefix=/menu access=local");
    // Only GET: nothing can be posted to an app by IP.
    await ask("direct", "POST", "192.168.1.20", "/menu/api/x");
    assert.equal(asked.at(-1)!.includes("prefix=/menu"), false, "a POST by IP never reaches the app");
    // Another app by its path (no hours are set, so its open-hours rule lets everyone in).
    assert.equal((await ask("direct", "GET", "192.168.1.20", "/vip/tv.json")).status, 200);
    // The admin by IP is as before.
    await ask("direct", "GET", "192.168.1.20", "/admin/x");
    assert.equal(asked.at(-1)!.startsWith("GET /x "), true, "the admin answers by IP as before");
    // Through the tunnel listener an unknown host still finds nothing of an app's.
    const viaTunnel = await ask("tunnel", "GET", "192.168.1.20", "/menu/tv.json");
    assert.equal(asked.at(-1)!.includes("prefix=/menu"), false, "7080 doesn't route by path alone");
    assert.ok(viaTunnel.status > 0);

    // A QR picture, by IP and by name.
    const qr = await ask("direct", "GET", "192.168.1.20", "/__bargames/qr.png?d=https%3A%2F%2Fplay.example.com&s=200");
    assert.equal(qr.status, 200);
    assert.equal(qr.headers["content-type"], "image/png");
    assert.deepEqual([...qr.body.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "a PNG");
    assert.equal(qr.body.readUInt32BE(16), 200, "as wide as asked");
    assert.equal((await ask("tunnel", "GET", "play.example.com", "/__bargames/qr.png?d=x")).status, 200);
    assert.equal((await ask("direct", "GET", "192.168.1.20", "/__bargames/qr.png")).status, 400);
    assert.equal((await ask("direct", "GET", "192.168.1.20", `/__bargames/qr.png?d=${"x".repeat(501)}`)).status, 400);

    // The idle screen as a scene: valid, with the countdown as seconds, and a tag.
    const idle = await ask("direct", "GET", "192.168.1.20", "/__bargames/idle-scene.json");
    assert.equal(idle.status, 200);
    const doc = JSON.parse(idle.body.toString("utf8"));
    assert.deepEqual(checkScene(doc, idle.body.toString("utf8")), { ok: true, errors: [], warnings: [] });
    const items = doc.slides[0].items as { type: string; text?: string; seconds?: number; endsAt?: number; url?: string }[];
    assert.ok(items.some((i) => i.type === "text" && i.text === "Kava Bar"));
    const cd = items.find((i) => i.type === "countdown")!;
    assert.ok(cd.endsAt === undefined && cd.seconds! > 80 && cd.seconds! <= 90);
    assert.equal(items.filter((i) => i.type === "image" && i.url!.startsWith("/__bargames/qr.png?d=")).length, 2, "play and Wi-Fi codes");
    const again = await ask("direct", "GET", "192.168.1.20", "/__bargames/idle-scene.json", { "if-none-match": String(idle.headers.etag) });
    assert.equal(again.status, 304, "the running countdown doesn't change the tag");
  } finally {
    gw.closeAll();
    upstream.closeAllConnections();
    upstream.close();
  }
});

test("native scenes: the idle scene without a countdown, and QR requests", () => {
  const doc = idleScene({ name: "Kava", theme: DEFAULT_THEME, playUrl: "https://play.example.com" });
  assert.ok(checkScene(doc).ok);
  assert.equal(doc.slides[0].items.filter((i) => i.type === "image").length, 1);
  assert.equal(doc.slides[0].items.some((i) => i.type === "countdown"), false);
  assert.ok(checkScene(idleScene({ name: "Kava", theme: DEFAULT_THEME })).ok, "nothing to scan: the name alone");
  assert.deepEqual(qrRequest(new URL("http://x/__bargames/qr.png?d=hi&s=128")), { text: "hi", size: 128 });
  assert.equal(qrRequest(new URL("http://x/__bargames/qr.png")), undefined);
});
