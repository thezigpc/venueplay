// Box 0.33.0 (SDK 0.22.0): members in core. Who may reach them (an approved check-in app,
// read-only apps, POS connectors, the admin), PINs on check-in, member links, on-site apps.

import { createLogger, memberOfLink } from "@bargames/common";
import type { MemberPublic, MemberView } from "@bargames/sdk";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createApp } from "./app.js";
import { AdminAuth } from "./auth.js";
import { CloudflareService } from "./cloudflare/service.js";
import { EventBus } from "./events.js";
import { GameRegistry } from "./games.js";
import { NoopRuntime } from "./runtime/types.js";
import { openState } from "./state.js";

const mod = (id: string, extra: Record<string, unknown>) => ({ id, name: id, version: "1.0.0", image: `ghcr.io/acme/${id}:1.0.0`, port: 3000, sdk: { version: "0.22.0", level: 1 }, routes: { player: "/" }, ...extra });
const checkin = mod("checkin", { kind: "app", routes: { player: "/", table: "/kiosk" }, kiosk: true, onSite: true, members: { manage: true } });
const fantasy = mod("fantasy", { kind: "app", members: { read: true, points: true }, results: { read: true } });
const houseitems = mod("houseitems", { kind: "app", members: { lookup: true } });
const bingo = mod("bingo", {});
const clover = mod("clover", { kind: "integration", integration: { permissions: ["members"] }, network: { internet: true } });

test("box 0.33.0: members: approval, check-in with a PIN, read-only apps, connectors, admin, on-site", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bg-members-"));
  const state = openState(dir);
  const games = new GameRegistry(state.games);
  const app = createApp({
    state,
    games,
    runtime: new NoopRuntime(),
    bus: new EventBus(),
    auth: new AdminAuth(state.auth, "secret"),
    cloudflare: new CloudflareService({ store: state.cloudflare, connector: new NoopRuntime(), desiredHosts: () => [], tunnelName: () => "t", origin: "http://gw", log: createLogger("test", "error") }),
    log: createLogger("test", "error"),
    config: { gatewayToken: "gw", brokerUrl: "http://broker", brokerToken: "b", internalUrl: "http://core:7100", adminDist: path.join(dir, "none"), boxVersion: "0.33.0", opsToken: "ops-secret", dataDir: dir, trustedIntegrationOwners: ["*"] },
    fetch: (async () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch,
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(base + p, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* csv */
    }
    return { status: r.status, body: data as Record<string, never> };
  };
  try {
    const authed = { cookie: (await fetch(`${base}/api/auth/setup`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "correct horse" }) })).headers.get("set-cookie")!.split(";")[0] };
    for (const m of [checkin, fantasy, bingo, houseitems]) {
      assert.equal((await call("POST", "/api/games/install", { manifest: m, devTarget: `http://${m.id}` }, authed)).status, 200, m.id);
      await call("PATCH", `/api/games/${m.id}`, { enabled: true }, authed);
    }
    const as = (id: string) => ({ authorization: `Bearer ${games.all().find((g) => g.id === id)!.token}` });

    // Nothing until the venue says yes.
    assert.deepEqual((await call("GET", "/internal/members/access", undefined, as("checkin"))).body, { read: true, manage: false, points: false, lookup: false });
    assert.equal((await call("POST", "/internal/members", { phone: "+18285550142" }, as("checkin"))).status, 403);
    const waiting = (await call("GET", "/api/members", undefined, authed)).body as unknown as { apps: { id: string; approved: boolean }[] };
    assert.deepEqual(waiting.apps.map((a) => [a.id, a.approved]), [["checkin", false], ["fantasy", true], ["houseitems", true]]);
    assert.equal((await call("PUT", "/api/members/access/fantasy", { allow: true }, authed)).status, 404, "an app that didn't ask can't be given it");
    assert.equal((await call("PUT", "/api/members/access/checkin", { allow: true }, authed)).status, 200);
    assert.deepEqual((await call("GET", "/internal/members/access", undefined, as("checkin"))).body, { read: true, manage: true, points: false, lookup: true });
    assert.equal((await call("POST", "/internal/members", { phone: "+18285550142" }, as("fantasy"))).status, 403, "read is not manage");
    assert.equal((await call("POST", "/internal/members", { phone: "+18285550142" }, as("bingo"))).status, 403);

    // A member by phone, one by email; a member needs one of them.
    assert.equal((await call("POST", "/internal/members", { firstName: "Nobody" }, as("checkin"))).status, 400);
    const sam = ((await call("POST", "/internal/members", { phone: "+18285550142", firstName: "Sam" }, as("checkin"))).body as unknown as { member: MemberView; created: boolean });
    assert.ok(sam.created && sam.member.hasPin === false && sam.member.points === 0);
    const again = (await call("POST", "/internal/members", { phone: "+18285550142", email: "Sam@Example.com" }, as("checkin"))).body as unknown as { member: MemberView; created: boolean };
    assert.ok(!again.created && again.member.id === sam.member.id && again.member.email === "sam@example.com", "the same number is the same member, now with an email");
    const riley = ((await call("POST", "/internal/members", { email: "riley@example.com" }, as("checkin"))).body as unknown as { member: MemberView }).member;
    assert.equal(riley.phone, undefined);
    const id = sam.member.id;
    assert.equal(((await call("POST", "/internal/members/find", { email: "SAM@example.com" }, as("checkin"))).body as unknown as { member: MemberView }).member.id, id);
    assert.equal((await call("PATCH", `/internal/members/${riley.id}`, { phone: "+18285550142" }, as("checkin"))).status, 409, "a number belongs to one member");
    assert.equal((await call("PATCH", `/internal/members/${riley.id}`, { email: null }, as("checkin"))).status, 400, "a member keeps a number or an email");

    // Check-in; then a PIN, so a number alone isn't enough.
    assert.equal(((await call("POST", `/internal/members/${id}/visit`, {}, as("checkin"))).body as unknown as { visit: number }).visit, 1);
    assert.equal((await call("PUT", `/internal/members/${id}/pin`, { pin: "12" }, as("checkin"))).status, 400);
    assert.equal((await call("PUT", `/internal/members/${id}/pin`, { pin: "4821" }, as("checkin"))).status, 200);
    assert.equal(((await call("GET", `/internal/members/${id}`, undefined, as("checkin"))).body as unknown as { member: MemberView & { pin?: unknown } }).member.pin, undefined, "the PIN never leaves the box");
    // No stored value is the PIN itself. (A plain text search for the digits fails by chance now
    // and then: the file also holds random salts, hashes and timestamps.)
    const stored: unknown[] = [];
    JSON.parse(readFileSync(path.join(dir, "members.json"), "utf8"), (_k, v: unknown) => (stored.push(v), v));
    assert.ok(!stored.some((v) => v === "4821" || v === 4821), "nor is it stored as typed");
    assert.equal((await call("POST", `/internal/members/${id}/visit`, {}, as("checkin"))).status, 401);
    assert.equal((await call("POST", `/internal/members/${id}/visit`, { pin: "0000" }, as("checkin"))).status, 403);
    assert.equal(((await call("POST", `/internal/members/${id}/visit`, { pin: "4821" }, as("checkin"))).body as unknown as { visit: number }).visit, 2);
    assert.equal(((await call("POST", `/internal/members/${id}/visit`, { override: true }, as("checkin"))).body as unknown as { visit: number }).visit, 3, "staff vouch for them");
    assert.equal((await call("PUT", `/internal/members/${id}/pin`, { pin: "9999" }, as("checkin"))).status, 403, "changing a PIN needs the old one");
    assert.equal((await call("PUT", `/internal/members/${id}/pin`, { pin: "9999", currentPin: "4821" }, as("checkin"))).status, 200);
    // Five wrong guesses lock it, even for the right PIN.
    for (let i = 0; i < 5; i++) assert.equal(((await call("POST", `/internal/members/${id}/pin`, { pin: "1111" }, as("checkin"))).body as unknown as { ok: boolean }).ok, false);
    assert.equal((await call("POST", `/internal/members/${id}/visit`, { pin: "9999" }, as("checkin"))).status, 429);
    assert.equal((await call("DELETE", `/api/members/${id}/pin`, undefined, authed)).status, 200, "staff clear a forgotten PIN");
    assert.equal((await call("POST", `/internal/members/${id}/visit`, {}, as("checkin"))).status, 200);

    // What games see: a display name, never contact. Members are optional: no id, no member.
    await call("PATCH", `/internal/members/${id}`, { nickname: "Big Sam", handle: "sammy", avatar: { color: "#FF8800", icon: "🎱" } }, as("checkin"));
    const pub = (await call("GET", `/internal/members/public?id=${id}`, undefined, as("fantasy"))).body as unknown as MemberPublic;
    assert.ok(typeof pub.lastVisitAt === "string" && !Number.isNaN(Date.parse(pub.lastVisitAt)), "SDK 0.24.0: the last check-in");
    assert.deepEqual({ ...pub, lastVisitAt: undefined }, { memberId: id, displayName: "Big Sam", handle: "sammy", avatar: { color: "#ff8800", icon: "🎱" }, checkedInRecently: true, lastVisitAt: undefined });
    assert.equal(((await call("GET", `/internal/members/public?id=${riley.id}`, undefined, as("fantasy"))).body as unknown as MemberPublic).checkedInRecently, false);

    // SDK 0.25.0: a result names the member who played, from an app that declares members only.
    const ghost = "0123456789abcdef";
    await call("POST", "/internal/results", { results: [{ player: { name: "Big Sam", memberId: id }, place: 1 }, { player: { name: "Ghost", memberId: ghost }, place: 2 }] }, as("fantasy"));
    await call("POST", "/internal/results", { results: [{ player: { name: "Sam", memberId: id }, place: 1 }] }, as("bingo"));
    const reported = (await call("GET", "/internal/results", undefined, as("fantasy"))).body as unknown as { results: { gameId: string; results: { player: { name: string; memberId?: string } }[] }[] };
    const players = (reported.results ?? (reported as unknown as { gameId: string; results: { player: { name: string; memberId?: string } }[] }[])).flatMap((r) => r.results.map((e) => [r.gameId, e.player.name, e.player.memberId ?? null]));
    assert.deepEqual(players, [["fantasy", "Big Sam", id], ["fantasy", "Ghost", null], ["bingo", "Sam", null]], "unknown members and apps without members lose the id");
    assert.equal((await call("GET", `/internal/members/public?id=${id}`, undefined, as("bingo"))).status, 403, "a module that didn't ask");
    assert.equal((await call("PATCH", `/internal/members/${riley.id}`, { handle: "SAMMY" }, as("checkin"))).status, 409, "handles are unique, any case");

    // Points never go below zero.
    assert.equal(((await call("POST", `/internal/members/${id}/points`, { points: 50, note: "Trivia win" }, as("checkin"))).body as unknown as { member: MemberView }).member.points, 50);
    assert.equal((await call("POST", `/internal/members/${id}/points`, { points: -80 }, as("checkin"))).status, 409);

    // A member link: a signed, single-member token on the app's address.
    const link = (await call("POST", `/internal/members/${id}/link`, { next: "/me" }, as("checkin"))).body as unknown as { url: string; expiresAt: string };
    const u = new URL(link.url);
    assert.equal(u.pathname.endsWith("/__bargames/member"), true);
    assert.equal(u.searchParams.get("next"), "/me");
    assert.equal(memberOfLink("gw", u.searchParams.get("t")!)?.memberId, id);
    assert.equal(memberOfLink("other-box", u.searchParams.get("t")!), undefined);

    // A POS connector: nothing until the venue approves "members"; then contact, its own link, points.
    assert.equal((await call("POST", "/api/games/install", { manifest: clover, devTarget: "http://clover" }, authed)).status, 200);
    const ci = { authorization: `Bearer ${games.all().find((g) => g.id === "clover")!.token}` };
    await call("POST", "/api/integrations/clover/enable", { on: true, approve: false }, authed);
    assert.notEqual((await call("GET", `/internal/integration/members/${id}`, undefined, ci)).status, 200);
    assert.equal((await call("POST", "/api/integrations/clover/enable", { on: true, approve: true }, authed)).status, 200);
    assert.equal(((await call("GET", `/internal/integration/members/${id}`, undefined, ci)).body as unknown as { member: MemberView }).member.phone, "+18285550142");
    const linked = ((await call("PUT", `/internal/integration/members/${id}/link`, { externalId: "CUST-1042", note: "Tab open" }, ci)).body as unknown as { member: MemberView }).member;
    assert.equal(linked.links?.clover.externalId, "CUST-1042");
    assert.equal(((await call("POST", "/internal/integration/members/find", { externalId: "CUST-1042" }, ci)).body as unknown as { member: MemberView }).member.id, id);
    assert.equal(((await call("POST", `/internal/integration/members/${id}/points`, { points: 5, note: "Purchase" }, ci)).body as unknown as { member: MemberView }).member.points, 55);
    assert.equal((await call("GET", `/internal/integration/members/${id}`, undefined, as("checkin"))).status, 401, "apps use their own API");
    assert.equal((await call("POST", "/internal/members/find", { phone: "+18285550142" }, ci)).status, 401, "and connectors theirs");

    // The admin: contact masked until asked; block; export; delete.
    const rows = (await call("GET", "/api/members?q=0142", undefined, authed)).body as unknown as { count: number; members: Record<string, unknown>[]; linked: Record<string, number> };
    assert.equal(rows.count, 2);
    assert.deepEqual([rows.members.length, rows.members[0].phoneMasked, rows.members[0].phone, rows.members[0].emailMasked], [1, "(•••) •••-0142", undefined, "s•••@example.com"]);
    assert.deepEqual(rows.linked, { clover: 1 });
    assert.deepEqual((await call("POST", `/api/members/${id}/reveal`, {}, authed)).body, { phone: "+18285550142", email: "sam@example.com" });
    assert.equal((await call("GET", "/api/members")).status, 401, "signed-in staff only");
    assert.equal((await call("PATCH", `/api/members/${id}`, { blocked: { reason: "Ask the owner" }, tags: ["VIP", "regular"], phone: "+10000000000" }, authed)).status, 200);
    const blocked = ((await call("GET", `/internal/members/${id}`, undefined, as("checkin"))).body as unknown as { member: MemberView }).member;
    assert.deepEqual([blocked.blocked?.reason, blocked.tags, blocked.phone], ["Ask the owner", ["vip", "regular"], "+18285550142"]);
    assert.equal((await call("POST", `/internal/members/${id}/visit`, {}, as("checkin"))).status, 403, "blocked: no check-in");
    assert.equal((await call("GET", `/internal/members/public?id=${id}`, undefined, as("fantasy"))).status, 404, "and not a member to apps");
    assert.equal((await call("POST", `/internal/members/${id}/link`, {}, as("checkin"))).status, 403);
    assert.equal((await call("POST", "/api/members/export", {}, authed)).status, 400);
    const csv = String((await call("POST", "/api/members/export", { confirm: "export" }, authed)).body);
    assert.ok(csv.includes('"+18285550142"') && csv.includes('"riley@example.com"') && csv.split("\r\n").length === 4);
    assert.equal((await call("DELETE", `/api/members/${riley.id}`, undefined, authed)).status, 200);
    assert.equal(((await call("GET", "/internal/members/count", undefined, as("checkin"))).body as unknown as { count: number }).count, 1);

    // Saved owner-only, and back after a restart.
    const saved = JSON.parse(readFileSync(path.join(dir, "members.json"), "utf8")) as { members: { id: string }[] };
    assert.deepEqual(saved.members.map((m) => m.id), [id]);

    // An app that's only for people at the venue: the gateway is told, and the venue can lift it.
    type Cfg = { routes: { gameId?: string; onSite?: boolean }[]; hub: { games: { id: string; onSite?: boolean }[] } };
    const cfg = async () => (await call("GET", "/internal/gateway-config", undefined, { authorization: "Bearer gw" })).body as unknown as Cfg;
    let c = await cfg();
    assert.deepEqual(c.routes.filter((r) => r.onSite).map((r) => r.gameId), ["checkin"]);
    assert.deepEqual(c.hub.games.filter((g) => g.onSite).map((g) => g.id), ["checkin"]);
    await call("PATCH", "/api/games/checkin", { onSite: false }, authed);
    await call("PATCH", "/api/games/bingo", { onSite: true }, authed);
    c = await cfg();
    assert.deepEqual(c.routes.filter((r) => r.onSite).map((r) => r.gameId), ["bingo"]);
    await call("PATCH", "/api/games/checkin", { onSite: null }, authed);
    assert.ok((await cfg()).routes.some((r) => r.gameId === "checkin" && r.onSite), "null: back to what the app asks for");

    // SDK 0.34.0: an app that only looks one member up by phone or email.
    const look = (body: unknown, who = "houseitems") => call("POST", "/internal/members/lookup", body, as(who));
    const lu = ((await call("POST", "/internal/members", { phone: "+18285550177", email: "lu@example.com", firstName: "Lu" }, as("checkin"))).body as unknown as { member: MemberView }).member;
    assert.equal((await look({ phone: "+18285550177" })).status, 403, "not allowed yet");
    assert.equal((await look({ phone: "+18285550177" }, "fantasy")).status, 403, "fantasy doesn't ask");
    assert.equal((await call("PUT", "/api/members/access/fantasy", { lookup: true }, authed)).status, 404);
    assert.equal((await call("PUT", "/api/members/access/houseitems", { lookup: true }, authed)).status, 200);
    assert.deepEqual((await call("GET", "/internal/members/access", undefined, as("houseitems"))).body, { read: true, manage: false, points: false, lookup: true });
    const hit = (await look({ phone: "+18285550177" })).body as unknown as { member: Record<string, unknown> };
    assert.deepEqual(Object.keys(hit.member).sort(), ["checkedInRecently", "displayName", "maskedPhone", "memberId"], "a name and a masked number, nothing else");
    assert.deepEqual([hit.member.memberId, hit.member.displayName, hit.member.checkedInRecently], [lu.id, "Lu", false]);
    assert.ok(!JSON.stringify(hit).includes("8285550177") && !JSON.stringify(hit).includes("lu@example.com"), "never the full number or the email");
    const byMail = (await look({ email: "lu@example.com" })).body as unknown as { member: Record<string, unknown> };
    assert.deepEqual(Object.keys(byMail.member).sort(), ["checkedInRecently", "displayName", "memberId"], "by email: no part of the phone");
    assert.equal(((await look({ phone: "+18285550177" }, "checkin")).body as unknown as { member: { memberId: string } }).member.memberId, lu.id, "an app that manages may look up too");
    assert.equal((await call("POST", "/internal/members", { phone: "+18285550178" }, as("houseitems"))).status, 403, "lookup is not manage");
    assert.equal((await call("GET", "/internal/members", undefined, as("houseitems"))).status, 403);
    await call("PATCH", "/api/members/" + lu.id, { blocked: true }, authed);
    assert.equal(((await look({ phone: "+18285550177" })).body as unknown as { member: unknown }).member, null, "a blocked member is nobody");
    await call("PATCH", "/api/members/" + lu.id, { blocked: false }, authed);
    // Guessing numbers stops: 20 misses in 10 minutes (one was the blocked lookup above).
    for (let i = 0; i < 19; i++) assert.equal(((await look({ phone: `+1828555${String(9000 + i)}` })).body as unknown as { member: unknown }).member, null);
    assert.equal((await look({ phone: "+18285550177" })).status, 429, "then even a right number waits");
    assert.equal((await look({ phone: "+18285550177" }, "checkin")).status, 200, "counted per app");
    assert.equal((await call("PUT", "/api/members/access/houseitems", { lookup: false }, authed)).status, 200);
    assert.equal((await look({ phone: "+18285550177" })).status, 403);

    // SDK 0.26.0: points from an app the venue allows; the app picks how many.
    const give = (body: unknown, who = "fantasy") => call("POST", "/internal/members/award", body, as(who));
    const pat = ((await call("POST", "/internal/members", { email: "pat@example.com", firstName: "Pat" }, as("checkin"))).body as unknown as { member: MemberView }).member;
    assert.equal((await give({ memberId: pat.id, points: 10 })).status, 403, "not allowed yet");
    assert.equal((await give({ memberId: pat.id, points: 10 }, "bingo")).status, 403, "bingo doesn't ask");
    assert.equal((await call("PUT", "/api/members/access/fantasy", { points: true }, authed)).status, 200);
    assert.equal(((await call("GET", "/internal/members/access", undefined, as("fantasy"))).body as { points?: boolean }).points, true);
    const listed = ((await call("GET", "/api/members", undefined, authed)).body as unknown as { apps: { id: string; points?: boolean; pointsApproved?: boolean }[] }).apps.find((a) => a.id === "fantasy");
    assert.deepEqual([listed?.points, listed?.pointsApproved], [true, true]);
    const before = ((await call("GET", `/internal/members/award?id=${pat.id}`, undefined, as("fantasy"))).body as { points: number }).points;
    const won = (await give({ memberId: pat.id, points: 25, note: "Week 3 winner" })).body as { points: number; added: number };
    assert.deepEqual([won.added, won.points], [25, before + 25]);
    assert.equal((await give({ memberId: pat.id, points: -5 })).status, 400, "apps only give");
    assert.equal((await give({ memberId: pat.id, points: 10_001 })).status, 400);
    assert.equal((await give({ memberId: "ffffffffffffffff", points: 5 })).status, 404);
    const log = ((await call("GET", `/internal/members/${pat.id}`, undefined, as("checkin"))).body as unknown as { member: { pointsLog?: { by: string; delta: number; note?: string }[] } }).member.pointsLog!.at(-1);
    assert.deepEqual([log?.by, log?.delta, log?.note], ["fantasy", 25, "Week 3 winner"], "the log says which app gave them");
    assert.equal((await call("PUT", "/api/members/access/fantasy", { points: false }, authed)).status, 200);
    assert.equal((await give({ memberId: pat.id, points: 1 })).status, 403, "switched off again");

    // Turning the approval off takes the access away.
    await call("PUT", "/api/members/access/checkin", { allow: false }, authed);
    assert.equal((await call("GET", "/internal/members/count", undefined, as("checkin"))).status, 403);
  } finally {
    server.close();
  }
});
