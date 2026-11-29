// Box 0.33.0: the gateway's part of members (a one-time member link becomes a cookie, the
// cookie becomes x-bargames-member) and of on-site apps (only for people at the venue).

import { createLogger, signMember, signToken, type GatewayConfig } from "@bargames/common";
import { DEFAULT_THEME } from "@bargames/sdk";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { createGateway } from "./server.js";

const MEMBER = "0123456789abcdef";

test("members and on-site apps (box 0.33.0): a member link once; the app hears the id, never the cookie; on-site apps stay at the venue", async () => {
  const seen: { member?: string; onSite?: string; cookie?: string }[] = [];
  const upstream = createServer((req, res) => {
    seen.push({ member: req.headers["x-bargames-member"] as string | undefined, onSite: req.headers["x-bargames-on-site"] as string | undefined, cookie: req.headers.cookie });
    res.end("ok");
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
  const target = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  const cfg = {
    boxVersion: "0.33.0",
    domain: "example.com",
    venue: { name: "Kava", theme: DEFAULT_THEME, wifi: { ssid: "KavaGuest" } },
    routes: [
      { host: "play.example.com", path: "/checkin", kind: "game", gameId: "checkin", target, enabled: true, injectTheme: false, onSite: true },
      { host: "play.example.com", path: "/fantasy", kind: "game", gameId: "fantasy", target, enabled: true, injectTheme: false },
      { host: "play.example.com", kind: "hub", enabled: true, injectTheme: false },
    ],
    // Open mode: anyone on the internet may play.
    access: { pinEnabled: false, pin: "", whitelist: [{ cidr: "198.51.100.7/32" }], autoVenueIp: true, venueCidrs: [], adminRemote: false, open: true },
    contexts: { checkin: { game: { displayName: "Check-in" } } },
    hub: {
      games: [
        { id: "checkin", displayName: "Check-in", url: "https://play.example.com/checkin", enabled: true, kind: "app", onSite: true },
        { id: "fantasy", displayName: "Fantasy", url: "https://play.example.com/fantasy", enabled: true, kind: "app" },
      ],
    },
    setupRequired: false,
    adminUrl: "https://play.example.com/admin",
  } as unknown as GatewayConfig;
  const gw = createGateway({ config: () => cfg, detectedCidrs: () => ["203.0.113.10/32"], secret: "core-tok", coreToken: "core-tok", log: createLogger("t", "error") });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
  const get = (p: string, ip: string, headers: Record<string, string> = {}) =>
    new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
      const req = request(base + p, { headers: { ...headers, host: "play.example.com", "cf-connecting-ip": ip } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
  const HOME = "8.8.8.8";
  const VENUE = "203.0.113.10";
  try {
    // A member link from core: once, then this browser is the member's in every app.
    const link = signToken("core-tok", "member-link", Date.now() + 600_000, `${MEMBER}aabbccdd`);
    const opened = await get(`/fantasy/__bargames/member?t=${encodeURIComponent(link)}&next=/me`, HOME);
    assert.equal(opened.status, 303);
    assert.equal(opened.headers.location, "/fantasy/me");
    const set = String(opened.headers["set-cookie"]);
    assert.match(set, /^bg_member=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Domain=example\.com; Secure/);
    const cookie = set.split(";")[0];
    assert.equal((await get(`/fantasy/__bargames/member?t=${encodeURIComponent(link)}`, HOME)).status, 403, "a link works once");
    assert.equal((await get(`/fantasy/__bargames/member?t=${encodeURIComponent(signToken("other-box", "member-link", Date.now() + 600_000, `${MEMBER}aabbccdd`))}`, HOME)).status, 403);
    assert.equal((await get(`/fantasy/__bargames/member?t=${encodeURIComponent(signToken("core-tok", "member-link", Date.now() - 1, `${MEMBER}eeff0011`))}`, HOME)).status, 403, "expired");

    await get("/fantasy/", HOME, { cookie: `${cookie}; mine=1` });
    assert.deepEqual(seen.at(-1), { member: MEMBER, onSite: "0", cookie: "mine=1" }, "the app gets the id, never the cookie; away from the venue");
    await get("/fantasy/", VENUE, { cookie });
    assert.deepEqual(seen.at(-1), { member: MEMBER, onSite: "1", cookie: undefined });
    await get("/fantasy/", HOME, { "x-bargames-member": MEMBER, "x-bargames-on-site": "1" });
    assert.deepEqual(seen.at(-1), { member: undefined, onSite: "0", cookie: undefined }, "forged headers are dropped");
    await get("/fantasy/", HOME, { cookie: `bg_member=${signMember("other-box", MEMBER, Date.now() + 60_000)}` });
    assert.equal(seen.at(-1)!.member, undefined, "another box's cookie");
    await get("/fantasy/", HOME, { cookie: `bg_member=${signMember("core-tok", MEMBER, Date.now() - 1)}` });
    assert.equal(seen.at(-1)!.member, undefined, "expired");

    // No link: how to become a member. ?out=1: forget this browser.
    const how = await get("/fantasy/__bargames/member", HOME);
    assert.equal(how.status, 200);
    assert.match(how.body, /Check in at Kava/);
    const out = await get("/fantasy/__bargames/member?out=1", HOME, { cookie });
    assert.equal(out.status, 303);
    assert.match(String(out.headers["set-cookie"]), /^bg_member=; .*Max-Age=0/);

    // An on-site app: open mode lets the world play Fantasy, but check-in only works at the venue.
    const before = seen.length;
    const away = await get("/checkin/kiosk", HOME);
    assert.equal(away.status, 403);
    assert.match(away.body, /Only at Kava/);
    assert.match(away.body, /KavaGuest/);
    assert.equal(seen.length, before, "the app never hears the request");
    assert.equal((await get("/checkin/kiosk", VENUE)).status, 200, "the venue's own public address");
    assert.equal((await get("/checkin/kiosk", "198.51.100.7")).status, 200, "a whitelisted address");
    assert.equal(seen.at(-1)!.onSite, "1");
    const staff = signToken("core-tok", "staff", Date.now() + 60_000, "n1");
    assert.equal((await get("/checkin/admin", HOME, { cookie: `bg_staff=${staff}` })).status, 200, "staff still get in");

    // The games list offers it only to people who are there.
    const listAway = (await get("/", HOME)).body;
    assert.ok(listAway.includes("Fantasy") && !listAway.includes("Check-in"));
    const listHere = (await get("/", VENUE)).body;
    assert.ok(listHere.includes("Fantasy") && listHere.includes("Check-in"));

    // The venue lifts it (core sends the route without onSite): open like everything else.
    delete (cfg.routes[0] as { onSite?: boolean }).onSite;
    assert.equal((await get("/checkin/kiosk", HOME)).status, 200);

    // Box 0.35.0: an app only on during business hours, while the venue is closed.
    const shutWeek = { sun: null, mon: null, tue: null, wed: null, thu: null, fri: null, sat: null };
    Object.assign(cfg.venue, { timezone: "America/New_York", hours: shutWeek, hoursSupported: true });
    (cfg.routes[0] as { openHoursOnly?: boolean }).openHoursOnly = true;
    (cfg.hub.games.find((g) => g.id === "checkin") as { openHoursOnly?: boolean }).openHoursOnly = true;
    const shut = await get("/checkin/kiosk", VENUE);
    assert.equal(shut.status, 403);
    assert.match(shut.body, /closed/);
    assert.equal((await get("/checkin/admin", VENUE, { cookie: `bg_staff=${staff}` })).status, 200, "staff still get in");
    assert.ok(!(await get("/", VENUE)).body.includes("Check-in"), "not listed while closed");
    assert.equal((await get("/fantasy/", VENUE)).status, 200, "apps without it don't care");
    // Open all day: back.
    const allDay = { open: "00:00", close: "00:00" };
    Object.assign(cfg.venue, { hours: { sun: allDay, mon: allDay, tue: allDay, wed: allDay, thu: allDay, fri: allDay, sat: allDay } });
    assert.equal((await get("/checkin/kiosk", VENUE)).status, 200);
    // No hours set: always on.
    delete (cfg.venue as { hours?: unknown }).hours;
    assert.equal((await get("/checkin/kiosk", VENUE)).status, 200);
  } finally {
    gw.close();
    upstream.close();
  }
});
