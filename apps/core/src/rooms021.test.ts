// Box 0.32.0 (SDK 0.21.0): room details for the Rooms page, a game's own buttons, room
// presets, the venue's content level, attention counts, and apps reading results.

import { createLogger } from "@bargames/common";
import type { ResultRecord, VenueContext } from "@bargames/sdk";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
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

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const zinger = {
  id: "zinger",
  name: "Zinger",
  version: "1.0.0",
  image: "ghcr.io/acme/zinger:1.0.0",
  port: 3009,
  sdk: { version: "0.21.0", level: 3 },
  routes: { player: "/", table: "/room/{code}?role=table" },
  events: ["room_created", "room_closed"],
  commands: ["create_room", "next_round", "approve_item", "hide_item", "x-skip-card"],
  actions: [{ command: "x-skip-card", label: "Skip card", confirm: "Skip this card for everyone?" }],
  presets: [{ id: "chaos", label: "Chaos" }],
};
const seasons = { id: "seasons", name: "Seasons", kind: "app", version: "1.0.0", image: "ghcr.io/acme/seasons:1.0.0", port: 3010, sdk: { version: "0.21.0", level: 1 }, routes: { player: "/" }, results: { read: true } };
const menu = { id: "menu", name: "Menu", kind: "app", version: "1.0.0", image: "ghcr.io/acme/menu:1.0.0", port: 3000, sdk: { version: "0.21.0", level: 1 }, routes: { player: "/", table: "/tv" } };

test("box 0.32.0: room details, own buttons, presets, content level, attention counts, reading results", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bg-rooms021-"));
  const state = openState(dir);
  const games = new GameRegistry(state.games);
  const sent: { command: string; args?: Record<string, unknown> }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (url.startsWith("http://broker/displays")) return reply([{ id: "tv1", name: "Bar", health: { online: true } }]);
    if (url === "http://broker/show") return reply(Object.fromEntries((body.displayIds ?? []).map((id: string) => [id, { ok: true }])));
    if (url === "http://zinger/__bargames/status")
      return reply({
        rooms: [
          {
            code: "ZING",
            kind: "venue",
            players: 8,
            phase: "writing",
            phaseLabel: "Writing answers",
            next: { label: "End writing now" },
            spectators: 14,
            round: 2,
            rounds: 5,
            review: [{ id: "a1", text: "A perfectly\nfine answer", author: "Sam" }, { id: 7, text: "no id" }, { id: "a2", text: "x".repeat(500) }],
          },
          // Malformed details are left out, never passed on.
          { code: "BAD1", kind: "venue", players: 1, next: { label: 42 }, spectators: -3, round: 0, rounds: 2, phaseLabel: { html: "<b>" }, review: "nope" },
        ],
      });
    if (url === "http://zinger/__bargames/command") {
      sent.push(body);
      return reply(body.command === "create_room" ? { ok: true, data: { roomCode: "NEW1" } } : { ok: true });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  const app = createApp({
    state,
    games,
    runtime: new NoopRuntime(),
    bus: new EventBus(),
    auth: new AdminAuth(state.auth, "secret"),
    cloudflare: new CloudflareService({ store: state.cloudflare, connector: new NoopRuntime(), desiredHosts: () => [], tunnelName: () => "t", origin: "http://gw", log: createLogger("test", "error") }),
    log: createLogger("test", "error"),
    config: { gatewayToken: "gw", brokerUrl: "http://broker", brokerToken: "b", internalUrl: "http://core:7100", adminDist: path.join(dir, "none"), boxVersion: "0.32.0", opsToken: "ops-secret", dataDir: dir },
    fetch: fakeFetch,
  });
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const json = (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => fetch(base + p, { method, headers: { "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  try {
    const authed = { cookie: (await json("POST", "/api/auth/setup", { password: "correct horse" })).headers.get("set-cookie")!.split(";")[0] };
    for (const m of [zinger, seasons, menu]) {
      assert.equal((await json("POST", "/api/games/install", { manifest: m, devTarget: `http://${m.id}` }, authed)).status, 200, m.id);
      await json("PATCH", `/api/games/${m.id}`, { enabled: true }, authed);
    }
    const as = (id: string) => ({ authorization: `Bearer ${games.get(id)!.token}` });

    // Rooms page: the details arrive checked; the game's own button is listed.
    type Row = { id: string; actions: unknown[]; rooms: Record<string, unknown>[] };
    const z = ((await (await json("GET", "/api/rooms", undefined, authed)).json()) as { games: Row[] }).games.find((g) => g.id === "zinger")!;
    assert.deepEqual(z.actions, [{ command: "x-skip-card", label: "Skip card", confirm: "Skip this card for everyone?" }]);
    const [good, bad] = z.rooms;
    assert.deepEqual(good.next, { label: "End writing now" });
    assert.deepEqual([good.spectators, good.round, good.rounds, good.phaseLabel, good.phase], [14, 2, 5, "Writing answers", "writing"]);
    const review = good.review as { id: string; text: string; author?: string }[];
    assert.deepEqual(review.map((r) => r.id), ["a1", "a2"], "an item without a string id is dropped");
    assert.equal(review[0].text, "A perfectly fine answer", "one line");
    assert.equal(review[1].text.length, 200);
    for (const k of ["next", "spectators", "round", "rounds", "phaseLabel", "review"]) assert.equal(bad[k], undefined, `malformed ${k} is left out`);
    assert.equal(bad.code, "BAD1");

    // Staff press the game's own button and resolve a review item: plain commands.
    assert.equal((await json("POST", "/api/games/zinger/command", { command: "x-skip-card", roomCode: "ZING" }, authed)).status, 200);
    assert.equal((await json("POST", "/api/games/zinger/command", { command: "hide_item", roomCode: "ZING", args: { itemId: "a1" } }, authed)).status, 200);
    assert.equal((await json("POST", "/api/games/zinger/command", { command: "x-not-declared", roomCode: "ZING" }, authed)).status, 400);

    // A new room with a preset: only one the manifest lists.
    assert.equal((await json("POST", "/api/cast", { gameId: "zinger", displayIds: ["tv1"], preset: "nope" }, authed)).status, 400);
    assert.equal((await json("POST", "/api/cast", { gameId: "zinger", displayIds: ["tv1"], preset: "chaos" }, authed)).status, 200);
    assert.equal(sent.find((c) => c.command === "create_room")?.args?.preset, "chaos");

    // The venue's content level reaches every game.
    assert.equal((await json("PUT", "/api/venue", { contentLevel: "spicy" }, authed)).status, 400);
    assert.equal((await json("PUT", "/api/venue", { contentLevel: "family" }, authed)).status, 200);
    assert.equal(((await (await json("GET", "/internal/venue", undefined, as("zinger"))).json()) as VenueContext).venue.contentLevel, "family");
    assert.equal((await json("PUT", "/api/venue", { contentLevel: null }, authed)).status, 200);
    assert.equal(((await (await json("GET", "/internal/venue", undefined, as("zinger"))).json()) as VenueContext).venue.contentLevel, undefined);

    // Attention items carry a count.
    await json("POST", "/internal/attention", { items: [{ level: "info", message: "Photos to approve", count: 3 }, { level: "info", message: "Bad count", count: -1 }] }, as("menu"));
    const items = ((await (await json("GET", "/api/attention", undefined, authed)).json()) as { items: { message: string; count?: number }[] }).items;
    assert.deepEqual(items.map((i) => [i.message, i.count]), [["Photos to approve", 3], ["Bad count", undefined]]);

    // Results: games report them; only an app that declares results.read reads them back.
    await json("POST", "/internal/results", { roomCode: "ZING", results: [{ player: { name: "Sam" }, place: 1, score: 12 }, { player: { name: "Riley" }, place: 1, score: 12 }] }, as("zinger"));
    assert.equal((await json("GET", "/internal/results", undefined, as("menu"))).status, 403);
    assert.equal((await json("GET", "/internal/results", undefined, as("zinger"))).status, 403, "games can't read other games' results");
    assert.equal((await json("GET", "/internal/results?since=yesterday", undefined, as("seasons"))).status, 400);
    const all = ((await (await json("GET", "/internal/results", undefined, as("seasons"))).json()) as { results: ResultRecord[] }).results;
    assert.equal(all.length, 1);
    assert.deepEqual([all[0].gameId, all[0].roomCode, all[0].results.map((r) => r.player.name)], ["zinger", "ZING", ["Sam", "Riley"]]);
    assert.ok(!Number.isNaN(Date.parse(all[0].at)));
    const none = (await (await json("GET", `/internal/results?gameId=bingo&since=${encodeURIComponent(new Date(Date.now() - 60_000).toISOString())}`, undefined, as("seasons"))).json()) as { results: unknown[] };
    assert.deepEqual(none.results, []);
    const later = (await (await json("GET", `/internal/results?since=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, undefined, as("seasons"))).json()) as { results: unknown[] };
    assert.deepEqual(later.results, []);
  } finally {
    server.close();
  }
});
