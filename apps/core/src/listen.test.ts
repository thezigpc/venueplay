import { createLogger, JsonStore } from "@bargames/common";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { validateManifest, type BarGamesEvent, type GameManifest } from "@bargames/sdk";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express, { type NextFunction, type Request, type Response } from "express";
import { HttpError, type GameRegistry } from "./games.js";
import { AppListen } from "./listen.js";
import type { CaptionSettings, InstalledGame } from "./state.js";

function manifest(extra: Record<string, unknown> = {}): GameManifest {
  const r = validateManifest({ id: "captions", name: "Captions", kind: "app", version: "0.1.0", image: "x/cc:0.1.0", port: 3000, sdk: { version: "0.28.0", level: 1 }, routes: { player: "/" }, audio: { listen: true }, captions: { show: true }, ...extra });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.manifest;
}
function game(id: string, m: GameManifest, extra: Partial<InstalledGame> = {}): InstalledGame {
  return { id, manifest: m, source: { kind: "url", ref: "x" }, verified: false, installedAt: "", updatedAt: "", enabled: true, branding: {}, token: `tok-${id}`, ...extra } as InstalledGame;
}

async function setup(games: InstalledGame[], captions: CaptionSettings = { always: ["roku:1"], style: {} }, idleMs = 60) {
  const settings = new JsonStore<CaptionSettings>(path.join(mkdtempSync(path.join(tmpdir(), "bg-cap-")), "captions.json"), captions);
  /** Which room each TV shows (tvWatch's view), for following a room. */
  const casting: { id: string; gameId: string; room: string }[] = [];
  const rooms: Record<string, string[]> = {};
  const calls: { method: string; sub: string; body?: unknown }[] = [];
  const sessions: Record<string, unknown>[] = [];
  const inputs: Record<string, unknown>[] = [{ id: "in:Device-0", name: "PA aux", available: true, default: true }];
  // The broker's PCM stream: two chunks, then the end.
  const pcmServer = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer btok") return void res.writeHead(401).end();
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.write(Buffer.alloc(640, 1));
    setTimeout(() => res.end(Buffer.alloc(640, 2)), 20);
  }).listen(0);
  const events: BarGamesEvent[] = [];
  const registry = { list: () => games, get: (id: string) => games.find((g) => g.id === id), byToken: (t: string) => games.find((g) => g.token === t) } as unknown as GameRegistry;
  /** Commands sent to apps, and what they answer. */
  const commands: { game: string; body: unknown }[] = [];
  const answer: { result: { ok: boolean; message?: string } } = { result: { ok: true } };
  const broker = { down: false };
  const listen = new AppListen({
    games: registry,
    broker: { url: `http://127.0.0.1:${(pcmServer.address() as AddressInfo).port}`, token: "btok" },
    fetch,
    publish: (e) => events.push(e),
    log: createLogger("t", "error"),
    idleMs,
    settings,
    casting: async () => casting,
    command: async (g, body) => {
      commands.push({ game: g.id, body });
      return { status: 200, result: answer.result };
    },
    status: async (g) => (rooms[g.id] ? { ok: true, sdkVersion: "0.29.0", rooms: rooms[g.id].map((code) => ({ code, players: 0 })) } : undefined) as never,
    brokerCall: async (method, sub, body) => {
      calls.push({ method, sub, body });
      if (broker.down) throw new HttpError(503, "down");
      if (sub === "/audio/inputs") return inputs;
      if (sub.startsWith("/audio/listen?owner=")) return sessions.filter((s) => s.owner === decodeURIComponent(sub.split("=")[1]));
      if (sub === "/audio/listen") {
        const s = { id: `ls-${sessions.length + 1}`, input: (body as { input: string }).input, owner: (body as { owner: string }).owner, sampleRate: 16000, channels: 1, format: "s16le", state: "listening", startedAt: "" };
        sessions.push(s);
        return s;
      }
      if (sub.endsWith("/stop")) {
        const s = sessions.find((x) => sub.includes(String(x.id)))!;
        Object.assign(s, { state: "ended", endReason: "stopped" });
        return s;
      }
      if (sub === "/captions") return { shown: ["roku:1"], skipped: [] };
      if (sub === "/captions/clear") return { shown: ["roku:1"], skipped: [] };
      return { ok: true };
    },
  });
  const app = express();
  app.use(express.json());
  listen.mount(app, (req) => {
    const g = registry.byToken(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    if (!g) throw new HttpError(401, "bad game token");
    return g;
  });
  listen.mountAdmin(app);
  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => res.status(err.status ?? 500).json({ error: err.message }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, p: string, token: string, body?: unknown) => {
    const r = await fetch(base + p, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const buf = Buffer.from(await r.arrayBuffer());
    let json: Record<string, unknown> & Record<string, unknown>[] = {} as never;
    try {
      json = JSON.parse(buf.toString());
    } catch {
      // PCM
    }
    return { status: r.status, json, buf };
  };
  return { calls, sessions, inputs, events, listen, call, settings, casting, rooms, commands, answer, broker, close: () => (server.close(), pcmServer.close()) };
}

test("listen: inputs before approval; listen needs the venue's OK; other apps' inputs are busy (409 without replace)", async () => {
  const t = await setup([
    game("captions", manifest()),
    game("trivia", manifest({ id: "trivia", name: "Trivia", audio: undefined, captions: undefined })),
    game("karaoke", manifest({ id: "karaoke", name: "Karaoke" }), { listenApproved: true }),
  ]);
  try {
    const ins = await t.call("GET", "/internal/audio/inputs", "tok-captions");
    assert.deepEqual(ins.json, [{ id: "in:Device-0", name: "PA aux", kind: "usb", available: true, default: true }]);
    const no = await t.call("POST", "/internal/audio/listen", "tok-captions", {});
    assert.equal(no.status, 403);
    assert.match(String(no.json.error), /hasn't allowed Captions to use the microphone/);
    assert.equal((await t.call("GET", "/internal/audio/inputs", "tok-trivia")).status, 403);

    const k = await t.call("POST", "/internal/audio/listen", "tok-karaoke", { sampleRate: 16000 });
    assert.equal(k.status, 200);
    assert.equal(k.json.owner, undefined, "the owner isn't the app's business");
    // Captions approved now: Karaoke holds the input.
    const cc = game("captions", manifest(), { listenApproved: true });
    const t3 = await setup([cc, game("karaoke", manifest({ id: "karaoke", name: "Karaoke" }), { listenApproved: true })]);
    try {
      t3.inputs[0].session = { id: "ls-9", owner: "app:karaoke", state: "listening" };
      const busy = await t3.call("POST", "/internal/audio/listen", "tok-captions", {});
      assert.deepEqual([busy.status, busy.json.error], [409, "Karaoke is using PA aux. Pass replace: true to take it over."]);
      assert.equal((await t3.call("GET", "/internal/audio/inputs", "tok-captions")).json[0].busy, true);
      assert.equal((await t3.call("POST", "/internal/audio/listen", "tok-captions", { replace: true })).status, 200);
      assert.equal((await t3.call("POST", "/internal/audio/listen", "tok-captions", { input: "in:gone" })).status, 404);
      assert.equal((await t3.call("POST", "/internal/audio/listen", "tok-captions", { format: "f32le" })).status, 400);
    } finally {
      t3.close();
    }
  } finally {
    t.close();
  }
});

test("listen: the PCM passes through; only the app's own sessions; stop", async () => {
  const t = await setup([game("captions", manifest(), { listenApproved: true }), game("karaoke", manifest({ id: "karaoke", name: "Karaoke" }), { listenApproved: true })]);
  try {
    const s = await t.call("POST", "/internal/audio/listen", "tok-captions", {});
    const id = String(s.json.id);
    const pcm = await t.call("GET", `/internal/audio/listen/${id}/stream`, "tok-captions");
    assert.equal(pcm.status, 200);
    assert.equal(pcm.buf.length, 1280);
    assert.equal((await t.call("GET", `/internal/audio/listen/${id}`, "tok-karaoke")).status, 404);
    assert.equal((await t.call("GET", `/internal/audio/listen/${id}/stream`, "tok-karaoke")).status, 404);
    const stop = await t.call("POST", `/internal/audio/listen/${id}/stop`, "tok-captions");
    assert.deepEqual([stop.json.state, stop.json.endReason], ["ended", "stopped"]);
  } finally {
    t.close();
  }
});

test("captions: need captions.show and approval; captions_on/off with no text; one app at a time; appGone clears", async () => {
  const t = await setup([game("captions", manifest(), { captionsApproved: true }), game("other", manifest({ id: "other", name: "Other" }), { captionsApproved: true }), game("nope", manifest({ id: "nope" }))], undefined, 400);
  try {
    assert.equal((await t.call("POST", "/internal/captions/show", "tok-nope", { text: "x", final: true })).status, 403);
    assert.equal((await t.call("POST", "/internal/captions/show", "tok-captions", { text: "x" })).status, 400);
    assert.equal((await t.call("POST", "/internal/captions/show", "tok-captions", { text: "x", final: true, tvs: "all" })).status, 400);
    const r = await t.call("POST", "/internal/captions/show", "tok-captions", { text: "B 12", final: true, tvs: ["roku:1"] });
    assert.deepEqual(r.json, { shown: ["roku:1"], skipped: [] });
    assert.deepEqual(t.calls.at(-1), { method: "POST", sub: "/captions", body: { text: "B 12", final: true, tvs: ["roku:1"] } });
    await t.call("POST", "/internal/captions/show", "tok-captions", { text: "O 71", final: false });
    assert.deepEqual(t.events.map((e) => [e.type, e.gameId, e.data]), [["captions_on", "captions", undefined]], "one captions_on, no text");
    const other = await t.call("POST", "/internal/captions/show", "tok-other", { text: "hi", final: true });
    assert.deepEqual([other.status, other.json.error], [409, "Captions is showing captions now."]);
    await t.call("POST", "/internal/captions/clear", "tok-captions", {});
    assert.deepEqual(t.events.map((e) => e.type), ["captions_on", "captions_off"]);
    // Quiet for a while: captions_off by itself.
    await t.call("POST", "/internal/captions/show", "tok-other", { text: "hi", final: true });
    await new Promise((res) => setTimeout(res, 600));
    assert.deepEqual(t.events.map((e) => e.type), ["captions_on", "captions_off", "captions_on", "captions_off"]);
    // The app is turned off mid-captions: its listen sessions stop and the TVs clear.
    await t.call("POST", "/internal/captions/show", "tok-captions", { text: "B 1", final: true });
    t.sessions.push({ id: "ls-7", owner: "app:captions", state: "listening" });
    await t.listen.appGone("captions");
    assert.ok(t.calls.some((c) => c.sub === "/audio/listen/ls-7/stop"));
    assert.equal(t.calls.at(-1)?.sub, "/captions/clear");
    assert.equal(t.events.at(-1)?.type, "captions_off");
  } finally {
    t.close();
  }
});

test("box 0.42.0: captions go to the venue's caption TVs and the room a host chose; it ends with the room; style", async () => {
  const bingo = game("bingo", manifest({ id: "bingo", name: "Bingo", audio: undefined, captions: { follow: true } }));
  const t = await setup([game("captions", manifest(), { captionsApproved: true }), bingo, game("trivia", manifest({ id: "trivia", name: "Trivia", audio: undefined, captions: undefined }))], { always: [], style: {} });
  try {
    const shows = () => t.calls.filter((c) => c.sub === "/captions");
    // No caption TVs: nothing shown, and the app is told why.
    const none = await t.call("POST", "/internal/captions/show", "tok-captions", { text: "hello", final: true });
    assert.deepEqual([none.json.shown, typeof none.json.note], [[], "string"]);
    assert.deepEqual((shows().at(-1)?.body as { tvs: string[] }).tvs, [], "sent with no TVs (clears ones that just stopped)");

    // A host chooses captions for room KQ7P, shown on two TVs; another TV shows the menu.
    assert.equal((await t.call("POST", "/internal/captions/follow", "tok-trivia", { room: "AB", on: true })).status, 403, "needs captions.follow");
    assert.equal((await t.call("POST", "/internal/captions/follow", "tok-bingo", { room: "../x", on: true })).status, 400);
    t.casting.push({ id: "roku:1", gameId: "bingo", room: "KQ7P" }, { id: "roku:2", gameId: "bingo", room: "KQ7P" }, { id: "roku:3", gameId: "bingo", room: "ZZZZ" });
    const f = await t.call("POST", "/internal/captions/follow", "tok-bingo", { room: "kq7p", on: true });
    assert.deepEqual([f.json.mine, f.json.tvs, (f.json.following as { room: string }).room], [true, ["roku:1", "roku:2"], "KQ7P"]);
    await t.call("POST", "/internal/captions/show", "tok-captions", { text: "B 12", final: true });
    assert.deepEqual((shows().at(-1)?.body as { tvs: string[] }).tvs, ["roku:1", "roku:2"]);
    // The app's own list only narrows it.
    await t.call("POST", "/internal/captions/show", "tok-captions", { text: "B 13", final: true, tvs: ["roku:2", "roku:3"] });
    assert.deepEqual((shows().at(-1)?.body as { tvs: string[] }).tvs, ["roku:2"]);

    // Always-on TVs (scenes, Connected devices) add to it; the style goes along.
    const put = await t.call("PUT", "/api/captions", "", { always: ["vb:bar"], style: { caps: true, size: "large" } });
    assert.deepEqual([put.json.always, put.json.style, put.json.tvs], [["vb:bar"], { caps: true, size: "large" }, ["vb:bar", "roku:1", "roku:2"]]);
    await t.call("POST", "/internal/captions/show", "tok-captions", { text: "N 40", final: true });
    assert.deepEqual(shows().at(-1)?.body, { text: "N 40", final: true, tvs: ["vb:bar", "roku:1", "roku:2"], style: { caps: true, size: "large" } });
    assert.equal((await t.call("PUT", "/api/captions", "", { style: { size: "huge" } })).status, 400);

    // The room ends: following stops, its TVs are cleared (the always-on TV keeps captions).
    await t.listen.roomClosed("bingo", "KQ7P");
    assert.deepEqual(t.calls.at(-1), { method: "POST", sub: "/captions/clear", body: { tvs: ["roku:1", "roku:2"] } });
    assert.equal(t.settings.get().follow, undefined);
    assert.deepEqual((await t.call("GET", "/internal/captions/target", "tok-bingo")).json, { tvs: ["vb:bar"], names: {}, active: true, available: true, style: { caps: true, size: "large" } });

    // Following again, then the game stops listing the room (no room_closed): ends after two checks.
    await t.call("POST", "/internal/captions/follow", "tok-bingo", { room: "KQ7P", on: true });
    t.rooms.bingo = ["ZZZZ"];
    await t.listen.checkFollow();
    assert.ok(t.settings.get().follow, "one miss: kept");
    await t.listen.checkFollow();
    assert.equal(t.settings.get().follow, undefined);
    // Another room's host turning theirs off doesn't touch the followed room; staff can stop it.
    await t.call("POST", "/internal/captions/follow", "tok-bingo", { room: "KQ7P", on: true });
    await t.call("POST", "/internal/captions/follow", "tok-bingo", { room: "ZZZZ", on: false });
    assert.equal(t.settings.get().follow?.room, "KQ7P");
    assert.equal((await t.call("PUT", "/api/captions", "", { following: null })).json.following, undefined);
  } finally {
    t.close();
  }
});

test("box 0.49.0: the Captions switch tells apps with captions.switch, on a change only; ok:false comes back as a note", async () => {
  const withSwitch = (id: string) => manifest({ id, captions: { show: true, switch: true } });
  const t = await setup(
    [
      game("captions", withSwitch("captions"), { captionsApproved: true }),
      game("noflag", manifest({ id: "noflag" }), { captionsApproved: true }),
      game("unapproved", withSwitch("unapproved")),
      game("off", withSwitch("off"), { captionsApproved: true, enabled: false }),
    ],
    { always: [], style: {}, off: true },
  );
  try {
    const on = await t.call("PUT", "/api/captions", "", { off: false });
    assert.deepEqual([on.json.off, on.json.note], [false, undefined]);
    assert.deepEqual(t.commands, [{ game: "captions", body: { command: "captions_switch", args: { on: true } } }]);
    await t.call("PUT", "/api/captions", "", { off: false });
    assert.equal(t.commands.length, 1, "already on: nothing sent");
    await t.call("PUT", "/api/captions", "", { off: true });
    assert.deepEqual(t.commands.at(-1)?.body, { command: "captions_switch", args: { on: false } });
    t.answer.result = { ok: false, message: "No microphone." };
    const refused = await t.call("PUT", "/api/captions", "", { off: false });
    assert.deepEqual([refused.json.off, refused.json.note], [false, "Captions couldn't start: No microphone."]);
    assert.equal(t.settings.get().off, undefined, "the switch still ends up on");
    const offAgain = await t.call("PUT", "/api/captions", "", { off: true });
    assert.deepEqual([offAgain.json.off, offAgain.json.note], [true, undefined], "no note for switching off");
  } finally {
    t.close();
  }
});

test("box 0.49.0: switchApps says who is really listening, with the ended session's message; start: true sends the command again", async () => {
  const t = await setup(
    [
      game("captions", manifest({ captions: { show: true, switch: true } }), { captionsApproved: true }),
      game("typed", manifest({ id: "typed", name: "Typed", audio: undefined, captions: { show: true, switch: true } }), { captionsApproved: true }),
      game("noflag", manifest({ id: "noflag" }), { captionsApproved: true }),
    ],
    { always: [], style: {} },
    60_000,
  );
  const states =async () => (await t.call("GET", "/api/captions", "")).json.switchApps as unknown;
  try {
    assert.deepEqual(await states(), [
      { id: "captions", name: "Captions", running: false },
      { id: "typed", name: "Typed", running: false },
    ]);
    t.sessions.push({ id: "ls-1", owner: "app:captions", state: "ended", endedAt: "2026-12-03T01:00:00Z", message: "Older." });
    t.sessions.push({ id: "ls-2", owner: "app:captions", state: "ended", endedAt: "2026-12-03T01:05:00Z", message: "The mic was unplugged." });
    assert.deepEqual(((await states()) as unknown[])[0], { id: "captions", name: "Captions", running: false, message: "The mic was unplugged." });
    t.sessions.push({ id: "ls-3", owner: "app:captions", state: "listening" });
    await t.call("POST", "/internal/captions/show", "tok-typed", { text: "hi", final: true });
    assert.deepEqual(await states(), [
      { id: "captions", name: "Captions", running: true },
      { id: "typed", name: "Typed", running: true },
    ]);
    t.broker.down = true;
    assert.deepEqual(((await states()) as unknown[])[0], { id: "captions", name: "Captions", running: false });
    t.broker.down = false;

    assert.equal(t.commands.length, 0);
    t.answer.result = { ok: false, message: "No microphone." };
    const started = await t.call("PUT", "/api/captions", "", { start: true });
    assert.deepEqual(t.commands.map((c) => [c.game, c.body]), [
      ["captions", { command: "captions_switch", args: { on: true } }],
      ["typed", { command: "captions_switch", args: { on: true } }],
    ]);
    assert.equal(started.json.note, "Captions couldn't start: No microphone. Typed couldn't start: No microphone.");
    assert.equal(t.settings.get().off, undefined);
    await t.call("PUT", "/api/captions", "", { off: true });
    const n = t.commands.length;
    const refused = await t.call("PUT", "/api/captions", "", { start: true });
    assert.deepEqual([refused.status, refused.json.error], [409, "Captions are switched off."]);
    assert.equal(t.commands.length, n, "nothing sent");
  } finally {
    t.close();
  }
});

test("box 0.43.0: captions switched off box-wide: cleared at once, nothing shown, kept; back on", async () => {
  const t = await setup([game("captions", manifest(), { captionsApproved: true })], { always: ["roku:1"], style: {} });
  try {
    const off = await t.call("PUT", "/api/captions", "", { off: true });
    assert.equal(off.json.off, true);
    assert.deepEqual(t.calls.at(-1), { method: "POST", sub: "/captions/clear", body: {} });
    const n = t.calls.length;
    const r = await t.call("POST", "/internal/captions/show", "tok-captions", { text: "B 12", final: true });
    assert.deepEqual([r.json.shown, /switched captions off/.test(String(r.json.note))], [[], true]);
    assert.equal(t.calls.length, n, "nothing sent to the TVs");
    assert.equal(t.settings.get().off, true, "kept (captions.json)");
    assert.equal((await t.call("PUT", "/api/captions", "", { off: "no" })).status, 400);
    await t.call("PUT", "/api/captions", "", { off: false });
    await t.call("POST", "/internal/captions/show", "tok-captions", { text: "B 13", final: true });
    assert.deepEqual((t.calls.at(-1)?.body as { tvs: string[] }).tvs, ["roku:1"]);
  } finally {
    t.close();
  }
});
