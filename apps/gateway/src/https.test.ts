// Box HTTPS: the direct listeners (7081 plain, 7443 HTTPS). CF-Connecting-IP means nothing
// there, Docker's bridge address is never "local", 7081 sends covered names to HTTPS, and
// cookies are Secure on 7443. The 7080 tests in gateway.test.ts stay as they were.

import { createLogger, type GatewayConfig } from "@bargames/common";
import { DEFAULT_THEME } from "@bargames/sdk";
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { test } from "node:test";
import { makeCert } from "../../core/src/testing/selfSigned.js";
import { checkAccess, defaultGateway } from "./ipgate.js";
import { createGateway } from "./server.js";

test("direct access rule: CF-Connecting-IP ignored, peer judged, Docker's bridge address not local", () => {
  const policy = { venueCidrs: ["203.0.113.10/32"], whitelist: [{ cidr: "198.51.100.0/24" }] };
  // A public peer with a forged venue address: not let in.
  assert.equal(checkAccess({ cfIp: "203.0.113.10", remote: "8.8.8.8", direct: true }, policy).allowed, false);
  // A private peer with a forged header: still "local", judged by itself.
  assert.deepEqual(checkAccess({ cfIp: "8.8.8.8", remote: "192.168.1.20", direct: true }, policy), { allowed: true, reason: "local", clientIp: "192.168.1.20" });
  // Public peers: venue range, whitelist, open; like tunnel visitors.
  assert.equal(checkAccess({ remote: "203.0.113.10", direct: true }, policy).reason, "venue-ip");
  assert.equal(checkAccess({ remote: "::ffff:198.51.100.9", direct: true }, policy).reason, "whitelist");
  assert.equal(checkAccess({ remote: "8.8.8.8", direct: true }, { ...policy, open: true }).reason, "open");
  // Docker's userland proxy address: an unknown visitor, in only where anyone is.
  assert.equal(checkAccess({ remote: "::ffff:172.18.0.1", direct: true, dockerGateway: "172.18.0.1" }, policy).allowed, false);
  assert.equal(checkAccess({ remote: "172.18.0.1", direct: true, dockerGateway: "172.18.0.1" }, { ...policy, open: true }).reason, "open");
  assert.equal(checkAccess({ remote: "172.18.0.5", direct: true, dockerGateway: "172.18.0.1" }, policy).reason, "local", "other bridge peers stay local");
  // 7080 is unchanged: the gateway address there is local as before.
  assert.equal(checkAccess({ remote: "172.18.0.1" }, policy).reason, "local");

  const route = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\neth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0\neth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n";
  assert.equal(defaultGateway(route), "172.18.0.1");
  assert.equal(defaultGateway(undefined), undefined);
  assert.equal(defaultGateway("Iface\tDestination\tGateway\n"), undefined);
});

type Res = { status: number; headers: IncomingHttpHeaders; body: string };

test("gateway direct listeners: forged CF header ignored and not passed on, 7081 redirects covered names, Secure cookies on 7443, cert without restart", async () => {
  const seen: IncomingHttpHeaders[] = [];
  const upstream = createServer((req, res) => {
    seen.push({ ...req.headers });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("game");
  });
  upstream.on("upgrade", (req, socket) => {
    seen.push({ ...req.headers });
    socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  const leaf = makeCert({ names: ["pool.example.com", "play.example.com"] });
  const venue = { name: "Kava", theme: DEFAULT_THEME, wifi: { ssid: "KavaGuest" }, playUrl: "https://play.example.com" };
  const cfg: GatewayConfig = {
    boxVersion: "0.1.0",
    domain: "example.com",
    venue,
    routes: [
      { host: "pool.example.com", kind: "game", gameId: "pool", target, enabled: true, injectTheme: false },
      { host: "quiz.example.com", kind: "game", gameId: "quiz", target, enabled: true, injectTheme: false },
      { host: "play.example.com", kind: "hub", enabled: true, injectTheme: false },
      { host: "admin.example.com", kind: "admin", target, enabled: true, injectTheme: false },
    ],
    access: { pinEnabled: true, pin: "4321", whitelist: [], autoVenueIp: true, venueCidrs: [], adminRemote: false },
    contexts: {},
    hub: { games: [] },
    setupRequired: false,
    adminUrl: "https://admin.example.com",
  };
  let current: GatewayConfig = cfg;
  const gw = createGateway({ config: () => current, detectedCidrs: () => ["203.0.113.10/32"], secret: "s", coreToken: "core-tok", log: createLogger("t", "error") });
  await gw.listenAll({ tunnel: 0, direct: 0, secure: 0 }, "127.0.0.1");
  const port = (s: { address(): unknown }) => (s.address() as AddressInfo).port;
  const plain = (which: "tunnel" | "direct", method: string, host: string, p: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<Res>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: port(which === "tunnel" ? gw : gw.direct), path: p, method, headers: { ...headers, host } }, (res) => {
        let data = "";
        res.on("data", (c) => (data += c)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
      });
      req.on("error", reject);
      req.end(body);
    });
  const secure = (method: string, host: string, p: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<Res>((resolve, reject) => {
      const req = httpsRequest(
        { host: "127.0.0.1", port: port(gw.secure), servername: host, ca: leaf.cert, path: p, method, headers: { ...headers, host }, agent: false },
        (res) => {
          let data = "";
          res.on("data", (c) => (data += c)).on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: data }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  const handshake = () =>
    new Promise<boolean>((resolve) => {
      const s = tlsConnect({ host: "127.0.0.1", port: port(gw.secure), servername: "pool.example.com", ca: leaf.cert }, () => {
        s.end();
        resolve(true);
      });
      s.on("error", () => resolve(false));
    });
  const pinForm = { "content-type": "application/x-www-form-urlencoded" };

  try {
    // No certificate yet: 443's handshake fails, 7081 doesn't redirect, and the listener stays up.
    assert.equal(await handshake(), false);
    assert.equal((await plain("direct", "GET", "pool.example.com", "/")).status, 200);

    // A certificate arrives in the config: used at once, no restart.
    current = { ...cfg, tls: { cert: leaf.cert, key: leaf.key, id: "one" } };
    assert.equal(await handshake(), true);

    // 7081: covered names go to HTTPS (path and query kept, port dropped); others stay on HTTP.
    const moved = await plain("direct", "GET", "pool.example.com:80", "/room/AB?x=1");
    assert.equal(moved.status, 308);
    assert.equal(moved.headers.location, "https://pool.example.com/room/AB?x=1");
    assert.equal((await plain("direct", "GET", "quiz.example.com", "/")).status, 200, "a name the certificate doesn't cover");
    const byIp = await plain("direct", "GET", "127.0.0.1", "/");
    assert.notEqual(byIp.status, 308, "the bare IP keeps working over HTTP (first-run setup)");
    // 7080 never redirects.
    assert.equal((await plain("tunnel", "GET", "pool.example.com", "/")).status, 200);

    // A forged CF-Connecting-IP on a direct listener: ignored, and not passed upstream.
    seen.length = 0;
    const forged = await plain("direct", "GET", "quiz.example.com", "/", { "cf-connecting-ip": "8.8.8.8" });
    assert.equal(forged.status, 200, "a private peer stays local");
    assert.equal(seen[0]["x-bargames-access"], "local");
    assert.equal(seen[0]["x-bargames-client-ip"], "127.0.0.1");
    assert.equal(seen[0]["cf-connecting-ip"], undefined);
    assert.equal(seen[0]["x-forwarded-proto"], "http");
    // The same header on 7080 is the tunnel's, as before: 8.8.8.8 isn't at the venue.
    assert.equal((await plain("tunnel", "GET", "quiz.example.com", "/", { "cf-connecting-ip": "8.8.8.8" })).status, 403);

    // 7443: proxied with x-forwarded-proto https; cookies are Secure.
    seen.length = 0;
    const r = await secure("GET", "pool.example.com", "/", { "cf-connecting-ip": "8.8.8.8" });
    assert.equal(r.status, 200);
    assert.equal(seen[0]["x-forwarded-proto"], "https");
    assert.equal(seen[0]["x-bargames-access"], "local");
    assert.equal(seen[0]["cf-connecting-ip"], undefined);
    const pinTls = await secure("POST", "pool.example.com", "/__bargames/pin", pinForm, "pin=4321&to=/");
    assert.equal(pinTls.status, 303);
    assert.match(String(pinTls.headers["set-cookie"]), /; Secure$/);
    const pinPlain = await plain("direct", "POST", "quiz.example.com", "/__bargames/pin", pinForm, "pin=4321&to=/");
    assert.doesNotMatch(String(pinPlain.headers["set-cookie"]), /Secure/, "plain HTTP: no Secure");
    const pinTunnel = await plain("tunnel", "POST", "quiz.example.com", "/__bargames/pin", { ...pinForm, "cf-connecting-ip": "203.0.113.10" }, "pin=4321&to=/");
    assert.match(String(pinTunnel.headers["set-cookie"]), /; Secure$/, "7080 with the tunnel's header: Secure as before");

    // WebSocket upgrades on the direct listeners.
    const upgrade = (which: "direct" | "secure") =>
      new Promise<number>((resolve, reject) => {
        const opts = { host: "127.0.0.1", path: "/ws", headers: { host: which === "secure" ? "pool.example.com" : "quiz.example.com", connection: "Upgrade", upgrade: "websocket" } };
        const req =
          which === "secure"
            ? httpsRequest({ ...opts, port: port(gw.secure), servername: "pool.example.com", ca: leaf.cert, agent: false })
            : httpRequest({ ...opts, port: port(gw.direct) });
        req.on("upgrade", (res, socket) => {
          socket.destroy();
          resolve(res.statusCode!);
        });
        req.on("response", (res) => resolve(res.statusCode!));
        req.on("error", reject);
        req.end();
      });
    assert.equal(await upgrade("direct"), 101);
    assert.equal(await upgrade("secure"), 101);

    // The health path is 7080's only.
    assert.equal((await plain("tunnel", "GET", "x", "/__bargames/gateway-health")).status, 200);
    assert.notEqual((await plain("direct", "GET", "x", "/__bargames/gateway-health")).body, '{"ok":true}');

    // The certificate goes: 443 stops answering, 7081 stops redirecting.
    current = cfg;
    assert.equal(await handshake(), false);
    assert.equal((await plain("direct", "GET", "pool.example.com", "/")).status, 200);
  } finally {
    gw.closeAll();
    upstream.close();
    upstream.closeAllConnections();
  }
});

test("gateway direct listeners: a peer with Docker's bridge address isn't local", async () => {
  const upstream = createServer((_req, res) => res.end("game"));
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const cfg: GatewayConfig = {
    boxVersion: "0.1.0",
    domain: "example.com",
    venue: { name: "Kava", theme: DEFAULT_THEME },
    routes: [
      { host: "quiz.example.com", kind: "game", gameId: "quiz", target, enabled: true, injectTheme: false },
      { host: "admin.example.com", kind: "admin", target, enabled: true, injectTheme: false },
    ],
    access: { pinEnabled: false, pin: "", whitelist: [], autoVenueIp: false, venueCidrs: [], adminRemote: false },
    contexts: {},
    hub: { games: [] },
    setupRequired: true,
    adminUrl: "https://admin.example.com",
  };
  let current = cfg;
  // In this test the "bridge address" is loopback, where the requests come from.
  const gw = createGateway({ config: () => current, detectedCidrs: () => [], secret: "s", coreToken: "core-tok", log: createLogger("t", "error"), dockerGateway: "127.0.0.1" });
  await gw.listenAll({ tunnel: 0, direct: 0, secure: 0 }, "127.0.0.1");
  const get = (srv: { address(): unknown }, host: string) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port: (srv.address() as AddressInfo).port, path: "/", headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.on("error", reject);
      req.end();
    });
  try {
    assert.equal(await get(gw.direct, "quiz.example.com"), 403, "not local, not open: the Wi-Fi page");
    assert.equal(await get(gw.direct, "192.168.1.9"), 404, "no admin console by IP for it either");
    assert.equal(await get(gw, "quiz.example.com"), 200, "7080 unchanged");
    current = { ...cfg, access: { ...cfg.access, open: true } };
    assert.equal(await get(gw.direct, "quiz.example.com"), 200, "in where anyone is");
  } finally {
    gw.closeAll();
    upstream.close();
  }
});
