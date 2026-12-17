import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { checkTheme, contrastRatio, DEFAULT_THEME, roomFromTableUrl, tableUrl, themeToCss, cleanSceneArgs, validateManifest, wifiQrPayload } from "./index.js";
import { createBarGames } from "./server.js";

const base = {
  id: "pool",
  name: "Pool",
  version: "1.0.0",
  image: "ghcr.io/x/pool:1.0.0",
  port: 3000,
  sdk: { version: "0.1.0", level: 2 },
  routes: { player: "/", table: "/room/{code}?role=table" },
  events: ["winner", "x-break"],
};

test("manifest: valid with defaults filled", () => {
  const r = validateManifest(base);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.manifest.health, "/health");
  assert.deepEqual(r.manifest.sessionKinds, ["venue", "patron", "private"]);
  assert.equal(r.manifest.network.internet, false);
  assert.ok(r.warnings.some((w) => w.includes("digest")));
  assert.equal(tableUrl(r.manifest, "AB 12"), "/room/AB%2012?role=table");
});

test("manifest: rejects bad fields and reserved env", () => {
  const r = validateManifest({ ...base, id: "Pool!", port: 0, env: { BG_GAME_ID: "x" }, events: ["Bad Event"] });
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.ok(r.errors.some((e) => e.startsWith("id")));
  assert.ok(r.errors.some((e) => e.startsWith("port")));
  assert.ok(r.errors.some((e) => e.includes("reserved")));
  assert.ok(r.errors.some((e) => e.includes("Bad Event")));
});

test("manifest: level 3 requires commands", () => {
  const r = validateManifest({ ...base, sdk: { version: "0.1.0", level: 3 } });
  assert.equal(r.ok, false);
});

test("theme: default passes contrast, bad theme flagged", () => {
  assert.deepEqual(checkTheme(DEFAULT_THEME), []);
  assert.ok(contrastRatio("#000000", "#ffffff") > 20);
  const bad = { ...DEFAULT_THEME, colors: { ...DEFAULT_THEME.colors, text: "#202640" } };
  assert.ok(checkTheme(bad).some((p) => p.startsWith("text on background")));
  assert.match(themeToCss(DEFAULT_THEME), /--venue-bg: #101528;/);
});

test("wifi QR payload escapes specials", () => {
  assert.equal(wifiQrPayload({ ssid: "Kava;Bar", password: "a:b" }), "WIFI:T:WPA;S:Kava\\;Bar;P:a\\:b;;");
  assert.equal(wifiQrPayload({ ssid: "Open" }), "WIFI:T:nopass;S:Open;;");
});

test("server sdk: standalone serves defaults and ignores emit", async () => {
  const bg = createBarGames({ gameId: "pool", defaultName: "Pool Night", coreUrl: "", token: "" });
  assert.equal(bg.connected, false);
  const ctx = await bg.venue();
  assert.equal(ctx.standalone, true);
  assert.equal(ctx.game.displayName, "Pool Night");
  bg.emit({ type: "winner" }); // no throw, no network

  // Box-only features stay invisible and inert off a box, and never touch the network.
  let fetched = false;
  const off = createBarGames({ gameId: "pool", coreUrl: "", token: "", fetch: (async () => ((fetched = true), new Response("{}"))) as typeof fetch });
  assert.deepEqual(await off.displays(), { enabled: false, pinRequired: false, displays: [] });
  assert.equal((await off.cast("ABCD", ["tv1"])).ok, false);
  assert.equal((await off.stopCast(["tv1"])).ok, false);
  let created = false;
  off.onCreateRoom(() => ((created = true), { roomCode: "X" }));
  const res = { statusCode: 0, writeHead(s: number) { this.statusCode = s; return this; }, setHeader() {}, end() {} };
  off.middleware()({ url: "/__bargames/command", method: "POST", headers: { authorization: "Bearer " } } as never, res as never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(res.statusCode, 401, "nobody can create rooms through a standalone game");
  assert.equal(created, false);
  assert.equal(fetched, false);
});

test("server sdk: connected flow (venue, emit, command auth)", async () => {
  const received: unknown[] = [];
  const core = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer t0k") return void res.writeHead(401).end();
    if (req.url === "/internal/venue") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ protocol: 1, standalone: false, venue: { name: "Kava", theme: DEFAULT_THEME }, game: { id: "pool", displayName: "Kava Pool", theme: DEFAULT_THEME }, generatedAt: "" }));
    }
    let body = "";
    req.on("data", (c) => (body += c)).on("end", () => {
      received.push(JSON.parse(body));
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => core.listen(0, "127.0.0.1", r));
  const coreUrl = `http://127.0.0.1:${(core.address() as AddressInfo).port}`;

  const bg = createBarGames({ gameId: "pool", coreUrl, token: "t0k" });
  assert.equal((await bg.venue()).game.displayName, "Kava Pool");
  bg.emit({ type: "winner", roomCode: "ABCD", data: { name: "Sam" } });
  await bg.flush();
  assert.equal((received[0] as { type: string; gameId: string }).gameId, "pool");

  bg.onCommand("start", (req) => ({ ok: true, data: req.roomCode }));
  const game = createServer((req, res) => bg.middleware()(req, res, () => res.writeHead(404).end()));
  await new Promise<void>((r) => game.listen(0, "127.0.0.1", r));
  const gameUrl = `http://127.0.0.1:${(game.address() as AddressInfo).port}`;

  const denied = await fetch(`${gameUrl}/__bargames/command`, { method: "POST", body: "{}" });
  assert.equal(denied.status, 401);
  const ok = await fetch(`${gameUrl}/__bargames/command`, {
    method: "POST",
    headers: { authorization: "Bearer t0k" },
    body: JSON.stringify({ command: "start", roomCode: "ABCD" }),
  });
  assert.deepEqual(await ok.json(), { ok: true, data: "ABCD" });
  const css = await fetch(`${gameUrl}/__bargames/theme.css`);
  assert.match(await css.text(), /--venue-primary/);

  // create_room: the helper wraps the result and turns a throw into a refusal.
  let full = false;
  const seenArgs: unknown[] = [];
  bg.onCreateRoom((args) => {
    seenArgs.push(args);
    if (full) throw new Error("too many rooms");
    return { roomCode: `R-${args.kind}-${args.title ?? ""}`, hostUrl: "/host?key=k" };
  });
  const create = (args: unknown) =>
    fetch(`${gameUrl}/__bargames/command`, { method: "POST", headers: { authorization: "Bearer t0k" }, body: JSON.stringify({ command: "create_room", args }) }).then((r) => r.json());
  assert.deepEqual(await create({ kind: "venue", purpose: "display", title: "Fri" }), { ok: true, data: { roomCode: "R-venue-Fri", hostUrl: "/host?key=k" } });
  assert.deepEqual(await create(undefined), { ok: true, data: { roomCode: "R-venue-", hostUrl: "/host?key=k" } });
  // SDK 0.23.1: so do the preset staff picked and a bracket match (both were dropped).
  await create({ kind: "venue", preset: "chaos", match: { id: "m1", players: [{ name: "A" }, { name: "B" }] } });
  assert.deepEqual(seenArgs.at(-1), { kind: "venue", purpose: undefined, title: undefined, preset: "chaos", match: { id: "m1", players: [{ name: "A" }, { name: "B" }] } });
  // SDK 0.7.1: the box's "first joiner hosts" flag reaches the game (0.7.0 dropped it).
  await create({ kind: "venue", purpose: "display", firstJoinerHosts: true });
  assert.equal((seenArgs.at(-1) as { firstJoinerHosts?: boolean }).firstJoinerHosts, true);
  await create({ kind: "venue", firstJoinerHosts: "yes" });
  assert.equal((seenArgs.at(-1) as { firstJoinerHosts?: boolean }).firstJoinerHosts, undefined, "only a real true counts");
  full = true;
  assert.deepEqual(await create({ kind: "venue" }), { ok: false, message: "too many rooms" });

  core.close();
  game.close();
});

test("server sdk: gateway headers are trusted only on a box", async () => {
  const req = (headers: Record<string, string>) =>
    ({ headers, socket: { remoteAddress: "10.0.0.9" } }) as unknown as import("node:http").IncomingMessage;
  const spoof = { "x-bargames-via": "1", "x-bargames-client-ip": "6.6.6.6", "x-bargames-access": "pin" };

  const standalone = createBarGames({ gameId: "pool", coreUrl: "", token: "" });
  assert.equal(standalone.clientIp(req(spoof)), "10.0.0.9", "standalone ignores spoofable gateway headers");
  assert.equal(standalone.gateway(req(spoof)).viaGateway, false);
  assert.equal(standalone.clientIp(req({ "cf-connecting-ip": "203.0.113.5" })), "203.0.113.5", "standalone keeps the old cf-connecting-ip behavior");

  const onBox = createBarGames({ gameId: "pool", coreUrl: "http://core", token: "t" });
  assert.equal(onBox.clientIp(req(spoof)), "6.6.6.6");
  assert.deepEqual(onBox.gateway(req(spoof)), { viaGateway: true, clientIp: "6.6.6.6", access: "pin", staff: false });
  // Staff (SDK 0.7.0): only from the gateway, only on a box.
  const staff = { ...spoof, "x-bargames-staff": "1" };
  assert.equal(onBox.isStaff(req(staff)), true);
  assert.equal(onBox.isStaff(req({ "x-bargames-staff": "1" })), false, "not via the gateway");
  assert.equal(standalone.isStaff(req(staff)), false, "standalone never trusts it");
  assert.equal(await standalone.checkVenuePassword("anything"), false, "standalone: never the box password");
});

test("client sdk: standalone context never restyles the game", async () => {
  const { applyTheme, isOnBox, gameName } = await import("./client.js");
  const { standaloneContext } = await import("./context.js");
  const set: string[] = [];
  const root = { style: { setProperty: (k: string) => set.push(k) } } as unknown as HTMLElement;
  const ctx = standaloneContext("pool", "Pool");
  applyTheme(ctx, { root });
  applyTheme(null, { root });
  assert.equal(set.length, 0);
  assert.equal(isOnBox(ctx), false);
  assert.equal(gameName(ctx, "8-Ball Night"), "8-Ball Night");
  applyTheme({ ...ctx, standalone: false }, { root });
  assert.ok(set.includes("--venue-bg"));
});

test("mock-box: fake TVs answer displays/cast/stopCast like the real box", async () => {
  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const game = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ rooms: [{ code: "ABCD", kind: "venue", players: 0 }] }));
  });
  await new Promise<void>((r) => game.listen(0, "127.0.0.1", r));
  const manifest = validateManifest({ ...base, sdk: { version: "0.2.1", level: 2 } });
  assert.ok(manifest.ok);
  const log = console.log;
  console.log = () => {};
  const box = mockBox({ gameId: "pool", displayName: "Pool (mock)", gameUrl: `http://127.0.0.1:${(game.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: manifest.manifest, tvPin: "4321" });
  try {
    await new Promise((r) => box.core.once("listening", r));
    const bg = createBarGames({ gameId: "pool", coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
    const tvs = await bg.displays();
    assert.equal(tvs.enabled, true);
    assert.equal(tvs.pinRequired, true);
    assert.deepEqual(tvs.displays.map((d) => d.id), ["fake-bar", "fake-patio", "fake-unpaired"]);
    const unpaired = await bg.cast("ABCD", ["fake-unpaired"], { pin: "4321" });
    assert.equal(unpaired.results?.["fake-unpaired"]?.needsCode, true);
    assert.match(String((await bg.cast("ABCD", ["fake-bar"])).message), /PIN required/);
    assert.match(String((await bg.cast("ABCD", ["fake-bar"], { pin: "0000" })).message), /wrong/);
    assert.match(String((await bg.cast("NOPE", ["fake-bar"], { pin: "4321" })).message), /no room/);
    assert.equal((await bg.cast("ABCD", ["fake-bar"], { pin: "4321" })).ok, true);
    const after = (await bg.displays()).displays.find((d) => d.id === "fake-bar");
    assert.deepEqual([after?.showingThisGame, after?.roomCode], [true, "ABCD"]);
    assert.equal((await bg.stopCast(["fake-bar"], { pin: "4321" })).ok, true);
    assert.equal(box.showing.size, 0);
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
    game.close();
  }
});

test("manifest: claim commands are standard", async () => {
  const { STANDARD_COMMANDS } = await import("./protocol.js");
  assert.ok(STANDARD_COMMANDS.includes("confirm_claim") && STANDARD_COMMANDS.includes("reject_claim"));
  const r = validateManifest({ ...base, sdk: { version: "0.2.1", level: 3 }, commands: ["confirm_claim", "reject_claim"] });
  assert.equal(r.ok, true);
});

test("server sdk: publicUrl follows the box's address, undefined standalone", async () => {
  const off = createBarGames({ gameId: "pool", coreUrl: "", token: "" });
  assert.equal(await off.publicUrl("/join/AB"), undefined);
  const ctx = { protocol: 1, standalone: false, venue: { name: "V", theme: DEFAULT_THEME }, game: { id: "pool", displayName: "P", theme: DEFAULT_THEME, publicUrl: "https://billiards.kava.example" }, generatedAt: "" };
  const on = createBarGames({ gameId: "pool", coreUrl: "http://core", token: "t", fetch: (async () => new Response(JSON.stringify(ctx))) as typeof fetch });
  assert.equal(await on.publicUrl("/join/AB"), "https://billiards.kava.example/join/AB");
});

test("client sdk: tableMode is inert standalone, hides the pointer and shows banners on a box", async () => {
  const { tableMode, isSharedScreen } = await import("./client.js");
  const { standaloneContext } = await import("./context.js");
  const added: { id?: string; hidden?: boolean; textContent?: string; dataset: Record<string, string>; remove(): void }[] = [];
  const el = () => {
    const e = { hidden: false, textContent: "", dataset: {} as Record<string, string>, remove: () => void added.splice(added.indexOf(e), 1) } as (typeof added)[number];
    return e;
  };
  const attrs = new Map<string, string>();
  const doc = {
    visibilityState: "hidden",
    documentElement: { getAttribute: (k: string) => attrs.get(k) ?? null, setAttribute: (k: string, v: string) => attrs.set(k, v), removeAttribute: (k: string) => attrs.delete(k) },
    createElement: el,
    head: { appendChild: (e: (typeof added)[number]) => added.push(e) },
    body: { appendChild: (e: (typeof added)[number]) => added.push(e) },
    addEventListener() {},
    removeEventListener() {},
  } as unknown as Document;
  const ctx = standaloneContext("pool", "Pool");
  tableMode(ctx, { doc }).setState("closed");
  assert.equal(added.length, 0, "standalone: nothing added");

  assert.equal(isSharedScreen(doc), false, "standalone: not marked");
  const tm = tableMode({ ...ctx, standalone: false }, { doc });
  assert.equal(isSharedScreen(doc), true, "on a box the TV page is marked shared");
  assert.equal(added.length, 2);
  assert.match(String(added[0].textContent), /cursor:none/);
  tm.setState("reconnecting");
  assert.deepEqual([added[1].hidden, added[1].textContent], [false, "Reconnecting…"]);
  tm.setState("connected");
  assert.equal(added[1].hidden, true);
  tm.stop();
  assert.equal(added.length, 0, "stop removes everything");
  assert.equal(isSharedScreen(doc), false, "stop unmarks the page");
});

test("manifest: roomFromTableUrl reverses tableUrl", () => {
  const m = { routes: { player: "/", table: "/join/{code}?as=table" } };
  assert.equal(roomFromTableUrl(m, "/join/AB%20C?as=table"), "AB C");
  assert.equal(roomFromTableUrl(m, "/join/ABCD?as=player"), undefined);
  assert.equal(roomFromTableUrl(m, "/join/A/B?as=table"), undefined);
  assert.equal(roomFromTableUrl({ routes: { player: "/", table: "/table?code={code}" } }, "/table?code=XY"), "XY");
});

// ---------------------------------------------------------------- 0.4.0: games list, also playing, announcements

const boxCtx = (venue: Record<string, unknown> = {}) => ({
  protocol: 1,
  standalone: false,
  venue: { name: "V", theme: DEFAULT_THEME, playUrl: "https://play.kava.example", ...venue },
  game: { id: "pool", displayName: "Pool", theme: DEFAULT_THEME, publicUrl: "https://pool.kava.example" },
  generatedAt: "",
});

test("links: games list, other games and announcements only on a box", async () => {
  const { gamesListUrl, otherGames, activeAnnouncement, gamesLinkHtml } = await import("./links.js");
  const { standaloneContext } = await import("./context.js");
  const off = standaloneContext("pool", "Pool");
  assert.equal(gamesListUrl(off), undefined);
  assert.deepEqual(otherGames(off), []);
  assert.equal(gamesLinkHtml(off), "");
  assert.equal(gamesLinkHtml(null), "");

  const games = [
    { id: "pool", displayName: "Pool", url: "https://pool.kava.example" },
    { id: "bingo", displayName: "Kava <Bingo>", url: "https://bingo.kava.example" },
  ];
  const on = boxCtx({ games, announcement: { id: "a1", text: "Last call", until: "2026-01-01T02:00:00Z" } });
  assert.equal(gamesListUrl(on), "https://play.kava.example");
  assert.deepEqual(otherGames(on).map((g) => g.id), ["bingo"]);
  const html = gamesLinkHtml(on);
  assert.match(html, /href="https:\/\/play\.kava\.example"/);
  assert.match(html, /Also playing: <a href="https:\/\/bingo\.kava\.example">Kava &lt;Bingo&gt;<\/a>/);
  assert.doesNotMatch(gamesLinkHtml(on, { alsoPlaying: false }), /Also playing/);
  assert.equal(activeAnnouncement(on, Date.parse("2026-01-01T01:00:00Z"))?.text, "Last call");
  assert.equal(activeAnnouncement(on, Date.parse("2026-01-01T03:00:00Z")), undefined, "expired");
});

test("links: a 0.3.0-era box context (no games, no announcement) still works", async () => {
  const { gamesListUrl, otherGames, activeAnnouncement, gamesLinkHtml } = await import("./links.js");
  const old = boxCtx();
  assert.equal(gamesListUrl(old), "https://play.kava.example");
  assert.deepEqual(otherGames(old), []);
  assert.equal(activeAnnouncement(old), undefined);
  assert.doesNotMatch(gamesLinkHtml(old), /Also playing/);
  assert.equal(gamesLinkHtml(boxCtx({ playUrl: undefined })), "", "no games list address: no link");
});

function fakeDoc() {
  type El = { id?: string; className?: string; hidden: boolean; textContent: string; innerHTML: string; dataset: Record<string, string>; children: El[]; attrs: Record<string, string>; onclick?: () => void; type?: string; remove(): void; appendChild(e: El): void; setAttribute(k: string, v: string): void };
  const added: El[] = [];
  const el = (): El => {
    const e: El = {
      hidden: false,
      textContent: "",
      innerHTML: "",
      dataset: {},
      children: [],
      attrs: {},
      remove: () => void (added.includes(e) && added.splice(added.indexOf(e), 1)),
      appendChild: (c: El) => void e.children.push(c),
      setAttribute: (k, v) => void (e.attrs[k] = v),
    };
    Object.defineProperty(e, "textContent", { get: () => e.attrs._text ?? "", set: (v: string) => ((e.attrs._text = v), (e.children = [])) });
    return e;
  };
  const vars = new Map<string, string>();
  const doc = { createElement: el, head: { appendChild: (e: El) => added.push(e) }, body: { appendChild: (e: El) => added.push(e) }, documentElement: { style: { setProperty: (k: string, v: string) => void vars.set(k, v) } } } as unknown as Document;
  return { doc, added, vars };
}

test("client sdk: gamesLink adds nothing standalone, renders and updates on a box", async () => {
  const { gamesLink } = await import("./client.js");
  const { standaloneContext } = await import("./context.js");
  const { doc, added } = fakeDoc();
  gamesLink(standaloneContext("pool", "Pool"), { doc });
  assert.equal(added.length, 0);
  const ctl = gamesLink(boxCtx(), { doc });
  assert.equal(added.length, 2, "style + nav");
  const nav = added[1];
  assert.match(nav.innerHTML, /All games/);
  ctl.update(boxCtx({ games: [{ id: "bingo", displayName: "Bingo", url: "https://b" }] }));
  assert.match(nav.innerHTML, /Also playing/);
  ctl.update(null);
  assert.equal(nav.hidden, true);
  ctl.remove();
  assert.equal(added.length, 0);
});

test("client sdk: announcementBanner shows, dismisses per message, and follows updates", async () => {
  const { announcementBanner } = await import("./client.js");
  const { doc, added } = fakeDoc();
  const mem = new Map<string, string>();
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) };
  const ctl = announcementBanner(boxCtx(), { doc, storage });
  assert.equal(added.length, 0, "no announcement: nothing");
  ctl.update(boxCtx({ announcement: { id: "a1", text: "Last call at 1:30" } }));
  const bar = added[1];
  assert.equal(bar.hidden, false);
  assert.equal(bar.textContent, "Last call at 1:30");
  bar.children[0].onclick!();
  assert.equal(bar.hidden, true);
  ctl.update(boxCtx({ announcement: { id: "a1", text: "Last call at 1:30" } }));
  assert.equal(bar.hidden, true, "same message stays dismissed");
  ctl.update(boxCtx({ announcement: { id: "a2", text: "Trivia at 9" } }));
  assert.equal(bar.hidden, false, "a new message shows again");
  ctl.remove();
  assert.equal(added.length, 0);
});

test("mock box: venue context carries the games list, a second game and the announcement", async () => {
  const { mockContext, MOCK_GAMES_PATH } = await import("./devbox.js");
  const ctx = mockContext("pool", "Pool (mock)", "http://localhost:7080", { announcement: "Hi" });
  assert.equal(ctx.venue.playUrl, `http://localhost:7080${MOCK_GAMES_PATH}`);
  assert.deepEqual(ctx.venue.games?.map((g) => g.id), ["pool", "other-game"]);
  assert.equal(ctx.venue.announcement?.text, "Hi");
  assert.equal(mockContext("pool", "P", "http://localhost:7080").venue.announcement, undefined);
  // 0.11.1: a pretend box admin and the announcement's placement.
  assert.equal(ctx.venue.adminUrl, "http://localhost:7080/__bargames/dev/admin");
  const placed = mockContext("pool", "P", "http://localhost:7080", { announcement: "Hi", announcementShow: "tvs", announcementPosition: "bottom" });
  assert.deepEqual([placed.venue.announcement?.show, placed.venue.announcement?.position], ["tvs", "bottom"]);
});

// ---------------------------------------------------------------- 0.5.0: display modules, venue location, on-primary

test("manifest: apps (SDK 0.6.0) have no rooms; \"display\" still works and reads as app; games are the default", async () => {
  const { isApp, isDisplayModule } = await import("./manifest.js");
  const g = validateManifest(base);
  assert.ok(g.ok && g.manifest.kind === "game" && !isApp(g.manifest));
  const a = validateManifest({ ...base, kind: "app", sdk: { version: "0.6.0", level: 1 }, routes: { player: "/", table: "/tv" }, events: [] });
  assert.ok(a.ok, JSON.stringify(a));
  if (a.ok) {
    assert.equal(a.manifest.kind, "app");
    assert.deepEqual(a.manifest.sessionKinds, []);
    assert.ok(isApp(a.manifest));
  }
  const d = validateManifest({ ...base, kind: "display", sdk: { version: "0.5.0", level: 1 }, routes: { player: "/", table: "/tv" }, events: [] });
  assert.ok(d.ok && d.manifest.kind === "app", "0.5.0 display modules are apps");
  assert.ok(d.warnings.some((w) => w.includes('"display" is now "app"')));
  assert.ok(isApp({ kind: "display" }) && isDisplayModule({ kind: "app" }), "a manifest saved by a 0.5.0 box still counts");
  const noTv = validateManifest({ ...base, kind: "app", routes: { player: "/" }, events: [] });
  assert.ok(noTv.ok && noTv.warnings.some((w) => w.startsWith("routes.table: no TV view")), "an app without a TV view is fine, with a note");
  const code = validateManifest({ ...base, kind: "app", routes: { player: "/", table: "/tv/{code}" } });
  assert.ok(!code.ok && code.errors.some((e) => e.includes("{code}")));
  const bad = validateManifest({ ...base, kind: "kiosk" });
  assert.ok(!bad.ok && bad.errors.some((e) => e.startsWith("kind")));
});

test("theme: --venue-on-primary picks a readable ink unless the venue set one", async () => {
  const { onPrimary, themeCssVars } = await import("./theme.js");
  assert.equal(onPrimary({ primary: "#f2b33d" }), "#111111");
  assert.equal(onPrimary({ primary: "#1a237e" }), "#ffffff");
  assert.equal(onPrimary({ primary: "#1a237e", onPrimary: "#ffeb3b" }), "#ffeb3b");
  assert.equal(themeCssVars(DEFAULT_THEME)["--venue-on-primary"], "#111111");
  const t = { ...DEFAULT_THEME, colors: { ...DEFAULT_THEME.colors, onPrimary: "#f2b33d" } };
  assert.ok(checkTheme(t).some((p) => p.startsWith("onPrimary on primary")), "unreadable onPrimary is flagged");
  assert.deepEqual(checkTheme(DEFAULT_THEME), [], "no onPrimary: nothing to check");
});

test("devbox: mock context carries location, time zone, units; display modules list under modules", async () => {
  const { mockContext } = await import("./devbox.js");
  const { otherGames } = await import("./links.js");
  const g = mockContext("menu", "Menu", "http://localhost:7080");
  assert.equal(g.venue.timezone, "America/New_York");
  assert.equal(g.venue.units, "imperial");
  assert.equal(typeof g.venue.location?.latitude, "number");
  const d = mockContext("menu", "Menu", "http://localhost:7080", { app: true });
  assert.deepEqual(d.venue.apps?.map((m) => m.id), ["menu"]);
  assert.deepEqual(d.venue.modules?.map((m) => m.id), ["menu"], "0.5.0 name, same list");
  assert.ok(!d.venue.games?.some((x) => x.id === "menu"), "a display module is not in the game lineup");
  assert.deepEqual(otherGames(d).map((x) => x.id), ["other-game"]);
});

test("0.9.0: off a box the new calls do nothing; on the mock box they work; manifest media", async () => {
  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const { activeCountdown, formatCountdown } = await import("./links.js");
  // Off a box: inert (rule 1).
  const off = createBarGames({ gameId: "yt", coreUrl: "", token: "" });
  await off.setAttention([{ level: "warn", message: "x" }]);
  assert.equal(await off.startCountdown({ label: "x", minutes: 1 }), undefined);
  assert.deepEqual(await off.tvs(), []);
  assert.equal((await off.launchApp("tv", "youtube")).ok, false);
  assert.equal(await off.profile({} as import("node:http").IncomingMessage), undefined);
  assert.deepEqual(await off.audioOutputs(), []);
  assert.deepEqual(await off.playSound("ding"), { ok: false, reason: "standalone" });

  // Manifest: media needs level 3 (warning), launch names are checked.
  const m = validateManifest({ ...base, kind: "app", sdk: { version: "0.9.0", level: 3 }, routes: { player: "/" }, commands: ["media_list", "media_play", "media_stop"], media: { launch: ["youtube"] } });
  assert.ok(m.ok && m.manifest.media?.launch[0] === "youtube");
  assert.ok(!validateManifest({ ...base, media: { launch: ["You Tube!"] } }).ok);
  assert.ok((validateManifest({ ...base, sdk: { version: "0.9.0", level: 1 }, media: { launch: ["youtube"] } }) as { warnings: string[] }).warnings.some((w) => w.startsWith("media:")));

  // On the mock box.
  const game = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((r) => game.listen(0, "127.0.0.1", r));
  const box = mockBox({ gameId: "yt", displayName: "YouTube (mock)", gameUrl: `http://127.0.0.1:${(game.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined });
  await new Promise((r) => box.core.once("listening", r));
  const bg = createBarGames({ gameId: "yt", coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
  const log = console.log;
  console.log = () => undefined;
  try {
    const tvs = await bg.tvs();
    assert.deepEqual(tvs[0].canLaunch, ["youtube"]);
    assert.equal(tvs[0].youtubeScreenId, "fake-screen-id-bar");
    assert.equal(tvs[0].activeApp, "home", "0.10.4: the fake Roku starts on its home screen");
    assert.deepEqual(await bg.launchApp(tvs[0].id, "youtube"), { ok: true });
    assert.equal((await bg.tvs())[0].activeApp, "youtube", "and shows the app after a launch");
    assert.equal((await bg.launchApp(tvs[0].id, "netflix")).ok, false);
    const cd = await bg.startCountdown({ label: "Trivia starts in", minutes: 5 });
    assert.equal(cd?.label, "Trivia starts in");
    const ctx = await (await fetch(`http://127.0.0.1:${(box.core.address() as AddressInfo).port}/internal/venue`, { headers: { authorization: `Bearer ${DEV_TOKEN}` } })).json();
    const live = activeCountdown(ctx);
    assert.ok(live && live.secondsLeft > 290 && live.secondsLeft <= 300);
    assert.equal(formatCountdown(245), "4:05");
    await bg.reportResults({ results: [{ player: { name: "Ann" }, place: 1 }] });
    await bg.setAttention([]);
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
    game.close();
  }
});

test("0.10.0: base path helpers, manifest routing, publicUrl keeps the prefix", async () => {
  const { normalizeBasePath, injectBasePath, joinUrl, basePath, bgUrl, socketIoPath, basePathFromEnv } = await import("./base.js");
  assert.equal(normalizeBasePath("bingo/"), "/bingo");
  assert.equal(normalizeBasePath("/a/b//"), "/a/b");
  assert.equal(normalizeBasePath("/"), "");
  assert.equal(normalizeBasePath(undefined), "");
  assert.equal(normalizeBasePath('/x"><script>'), "");
  assert.equal(basePathFromEnv({ BASE_PATH: "/pool" }), "/pool");
  assert.equal(basePathFromEnv({ BG_BASE_PATH: "/bingo", BASE_PATH: "/pool" }), "/bingo");
  assert.equal(basePathFromEnv({}), "");

  const html = "<!doctype html><html><head><title>x</title></head></html>";
  assert.equal(injectBasePath(html, ""), html.replace("<head>", '<head><base href="/">'), "root: <base href=/> so deep links find relative assets");
  assert.equal(injectBasePath('<html><head><base href="/x/"></head></html>', ""), '<html><head><base href="/x/"></head></html>', "the page's own <base> stays");
  assert.equal(injectBasePath(injectBasePath(html, ""), ""), injectBasePath(html, ""));
  const once = injectBasePath(html, "/bingo");
  assert.ok(once.includes('<head><meta name="bargames-base" content="/bingo"><base href="/bingo/">'));
  assert.equal(injectBasePath(once, "/bingo"), once);

  assert.equal(joinUrl("https://v.example.com/bingo", "/join/AB"), "https://v.example.com/bingo/join/AB");
  assert.equal(joinUrl("https://v.example.com/", "/join/AB"), "https://v.example.com/join/AB");
  assert.equal(joinUrl("https://v.example.com/bingo/", "/"), "https://v.example.com/bingo/");

  const fakeDoc = (content?: string) => ({ querySelector: () => (content === undefined ? null : { getAttribute: () => content }) }) as unknown as Document;
  assert.equal(basePath(fakeDoc("/bingo")), "/bingo");
  assert.equal(bgUrl("/api/rooms", fakeDoc("/bingo")), "/bingo/api/rooms");
  assert.equal(bgUrl("//cdn.example/x", fakeDoc("/bingo")), "//cdn.example/x");
  assert.equal(bgUrl("/api/rooms", fakeDoc()), "/api/rooms");
  assert.equal(socketIoPath(fakeDoc("/bingo")), "/bingo/socket.io");
  assert.equal(basePath(), ""); // no document in Node
  const { joinUrl: clientJoin } = await import("./client.js");
  assert.equal(clientJoin({ game: { publicUrl: "https://v.example.com/bingo" } } as never, "/join/AB"), "https://v.example.com/bingo/join/AB");

  const m = validateManifest({ ...base, routing: { basePath: true } });
  assert.ok(m.ok && m.manifest.routing?.basePath === true);
  assert.ok(!validateManifest({ ...base, routing: { basePath: "yes" } }).ok);
  assert.ok(validateManifest(base).ok && !(validateManifest(base) as { manifest: { routing?: unknown } }).manifest.routing);
});

test("0.10.0: the mock box serves a game under a prefix (strip, redirect, Location, publicUrl)", async () => {
  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const seen: string[] = [];
  const game = createServer((req, res) => {
    seen.push(req.url ?? "");
    if (req.url === "/old") return void res.writeHead(302, { location: "/new" }).end();
    res.end("ok");
  });
  await new Promise<void>((r) => game.listen(0, "127.0.0.1", r));
  const box = mockBox({ gameId: "pool", displayName: "Pool (mock)", gameUrl: `http://127.0.0.1:${(game.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, basePath: "pool/" });
  await Promise.all([new Promise((r) => box.core.once("listening", r)), new Promise((r) => box.gateway.once("listening", r))]);
  const gw = `http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}`;
  try {
    assert.ok(box.publicUrl.endsWith("/pool"));
    let r = await fetch(`${gw}/pool/api/x?y=1`);
    assert.equal(await r.text(), "ok");
    assert.equal(seen.at(-1), "/api/x?y=1");
    r = await fetch(`${gw}/`, { redirect: "manual" });
    assert.equal(r.headers.get("location"), "/pool/");
    r = await fetch(`${gw}/pool?a=1`, { redirect: "manual" });
    assert.equal(r.headers.get("location"), "/pool/?a=1");
    r = await fetch(`${gw}/other/thing`);
    assert.equal(r.status, 404);
    r = await fetch(`${gw}/pool/old`, { redirect: "manual" });
    assert.equal(r.headers.get("location"), "/pool/new");
    const log = console.log;
    console.log = () => undefined;
    try {
      r = await fetch(`${gw}/pool/__bargames/staff?next=/admin`, { redirect: "manual" });
      assert.equal(r.headers.get("location"), "/pool/admin");
      r = await fetch(`${gw}/__bargames/staff?next=/pool/admin`, { redirect: "manual" });
      assert.equal(r.headers.get("location"), "/pool/admin");
    } finally {
      console.log = log;
    }

    const bg = createBarGames({ gameId: "pool", coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
    assert.equal(await bg.publicUrl("/join/ABCD"), `${box.publicUrl}/join/ABCD`);
    assert.equal((await bg.venue()).game.basePath, "/pool");
  } finally {
    box.core.close();
    box.gateway.close();
    game.close();
  }
});

test("0.11.0: announcement where/position, boxAdminUrl, and watchVenue follows a held venue.json", async () => {
  const { announcementBanner, watchVenue, boxAdminUrl } = await import("./client.js");
  const { doc, added, vars } = fakeDoc();
  const ctl = announcementBanner(boxCtx({ announcement: { id: "b1", text: "TVs only", show: "tvs", position: "bottom" } }), { doc });
  const bar = added[1];
  assert.deepEqual([bar.dataset.show, bar.dataset.position], ["tvs", "bottom"]);
  // 0.11.2: a bottom strip publishes its height for games' bottom-fixed bars.
  (bar as unknown as { offsetHeight: number }).offsetHeight = 44;
  ctl.update(boxCtx({ announcement: { id: "b1", text: "TVs only", show: "tvs", position: "bottom" } }));
  assert.equal(vars.get("--bargames-announcement-bottom"), "44px");
  ctl.update(boxCtx({ announcement: { id: "b2", text: "Plain" } }));
  assert.deepEqual([bar.dataset.show, bar.dataset.position], ["everywhere", "top"], "defaults");
  assert.equal(vars.get("--bargames-announcement-bottom"), "0px", "a top strip: 0px at the bottom");
  assert.equal(vars.get("--bargames-announcement-top"), "44px", "0.11.3: and its height at the top");
  ctl.remove();
  assert.equal(boxAdminUrl(boxCtx({ adminUrl: "https://play.example.com/admin" })), "https://play.example.com/admin");
  assert.equal(boxAdminUrl(null), undefined);

  // A gateway that holds ?wait=<tag>: the change arrives without waiting out intervalMs.
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  let version = 1;
  const ctxV = () => boxCtx({ announcement: version > 1 ? { id: "n", text: "New" } : undefined });
  globalThis.fetch = (async (url: string) => {
    asked.push(String(url));
    if (String(url).includes("wait=v1")) {
      await new Promise((r) => setTimeout(r, 50));
      version = 2;
    }
    return new Response(JSON.stringify(ctxV()), { headers: { "x-bargames-etag": `v${version}`, "x-bargames-wait": "1" } });
  }) as typeof fetch;
  try {
    const seen: (string | undefined)[] = [];
    const stop = watchVenue((c) => seen.push(c.venue.announcement?.text), { intervalMs: 60_000, base: "http://box.test" });
    await new Promise((r) => setTimeout(r, 1500));
    stop();
    assert.deepEqual(seen, [undefined, "New"], "the change arrived in well under intervalMs");
    assert.ok(asked.some((u) => u.includes("?wait=v1")), "held requests carry the last tag");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("integration helper against the mock box: catalog, permissions, scenes, TV power, stream", async () => {
  const { createIntegration } = await import("./integration.js");
  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const m = validateManifest({ id: "ha", name: "HA", kind: "integration", version: "0.1.0", image: "x/ha:0.1.0", sdk: { version: "0.12.0", level: 0 }, integration: { permissions: ["scenes", "events"] } });
  assert.ok(m.ok);
  const box = mockBox({ gameId: "ha", displayName: "HA (mock)", gameUrl: "http://127.0.0.1:9", corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined });
  await new Promise((r) => box.core.once("listening", r));
  const log = console.log;
  console.log = () => undefined;
  try {
    const it = createIntegration({ coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
    const cat = await it.catalog();
    assert.deepEqual(cat.permissions, ["events", "scenes"]);
    assert.equal(cat.tvs, undefined, "no tvs permission");
    assert.equal((await it.runScene("bingo-night")).ok, true);
    await assert.rejects(it.tvPower("fake-bar", true), /hasn't allowed "tvs"/);
    assert.deepEqual(await it.report({ state: "ok", message: "fine" }), { ok: true });
    const first = await new Promise<number>((resolve) => {
      const stop = it.connect({ onCatalog: (c) => (stop(), resolve(c.scenes?.length ?? 0)) });
    });
    assert.equal(first, 3);
    // Off a box: nothing to call.
    const off = createIntegration({ coreUrl: "", token: "" });
    assert.equal(off.onBox, false);
    await assert.rejects(off.catalog(), /not running on a Bar Games box/);
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
  }
});

test("audio against the mock box: outputs, play (file fetched with the app's token), pause, volume, end; playSound off a box", async () => {
  const { createAudio } = await import("./audio.js");
  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const { createBarGames } = await import("./server.js");
  const fetched: { path: string; auth?: string; marker?: string }[] = [];
  const game = createServer((req, res) => {
    fetched.push({ path: req.url ?? "", auth: req.headers.authorization, marker: String(req.headers["x-bargames-audio"] ?? "") });
    if (req.url === "/tracks/1.mp3") return void res.writeHead(200, { "content-type": "audio/mpeg" }).end("ID3");
    res.writeHead(404).end();
  }).listen(0);
  await new Promise((r) => game.once("listening", r));
  const m = validateManifest({ id: "music", name: "Music", kind: "app", version: "0.1.0", image: "x/music:0.1.0", port: 3009, sdk: { version: "0.13.0", level: 1 }, routes: { player: "/" }, audio: { play: true } });
  assert.ok(m.ok);
  const box = mockBox({ gameId: "music", displayName: "Music (mock)", gameUrl: `http://127.0.0.1:${(game.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined });
  await new Promise((r) => box.core.once("listening", r));
  const log = console.log;
  console.log = () => undefined;
  try {
    const coreUrl = `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`;
    const audio = createAudio({ coreUrl, token: DEV_TOKEN });
    const outs = await audio.outputs();
    assert.deepEqual(outs.map((o) => o.kind), ["box", "bluetooth", "tv"]);
    assert.equal(outs.find((o) => o.default)?.id, "box:0-0");

    // Polls instead of fixed sleeps, so a slow CI machine doesn't fail it.
    const until = async (cond: () => boolean | Promise<boolean>, ms = 5000) => {
      const end = Date.now() + ms;
      while (!(await cond())) {
        if (Date.now() > end) throw new Error("timed out");
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const stateOf = async (id: string) => (await audio.sessions()).find((x) => x.id === id)?.state;
    const changes: string[] = [];
    const stopWatch = audio.watch((list) => changes.push(list.map((s) => s.state).join(",")), 20);
    const s = await audio.play({ path: "/tracks/1.mp3", title: "Song", durationMs: 300 });
    assert.equal(s.state, "starting");
    await until(async () => (await stateOf(s.id)) === "playing");
    assert.deepEqual(fetched[0], { path: "/tracks/1.mp3", auth: `Bearer ${DEV_TOKEN}`, marker: "1" });
    assert.equal((await audio.pause(s.id)).state, "paused");
    assert.equal((await audio.setVolume("box:0-0", 25)).volume, 25);
    await assert.rejects(audio.setVolume("tv:fake-bar", 25), /Only the app playing/);
    assert.equal((await audio.resume(s.id)).state, "playing");
    await until(async () => (await stateOf(s.id)) === "ended");
    assert.equal((await audio.sessions()).find((x) => x.id === s.id)?.endReason, "finished", "SDK 0.13.1: endReason");
    await until(() => changes.some((c) => c.includes("ended")));
    stopWatch();
    assert.ok(changes.some((c) => c.includes("ended")), "watch saw the end");

    const missing = await audio.play({ path: "/tracks/nope.mp3" });
    await until(async () => (await stateOf(missing.id)) === "error");
    const failed = (await audio.sessions()).find((x) => x.id === missing.id)!;
    assert.equal(failed.state, "error");
    assert.match(failed.message!, /wasn't found/);
    assert.equal(failed.endReason, "error");

    // bg.audio / playSound / fromBox
    const bg = createBarGames({ coreUrl, token: DEV_TOKEN, gameId: "music" });
    assert.equal((await bg.audioOutputs()).length, 3);
    const ps = await bg.playSound("/tracks/1.mp3", { outputId: "tv:fake-bar" });
    assert.equal(ps.ok, true);
    await until(async () => (await stateOf(ps.sessionId!)) === "playing"); // settled before the servers close
    assert.equal(bg.fromBox({ headers: { authorization: `Bearer ${DEV_TOKEN}` } } as never), true);
    assert.equal(bg.fromBox({ headers: {} } as never), false);
    const off = createBarGames({ coreUrl: "", token: "", gameId: "music" });
    assert.deepEqual(await off.playSound("/x.mp3"), { ok: false, reason: "standalone" });
    assert.deepEqual(await off.audioOutputs(), []);
    await assert.rejects(createAudio({ coreUrl: "", token: "" }).outputs(), /not running on a Bar Games box/);
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
    game.close();
  }
});

test("SDK 0.13.1: shortAddress / joinUrl for 'Join at' lines; apps that declare events aren't warned about level 2", async () => {
  const { shortAddress, joinUrl } = await import("./base.js");
  assert.equal(shortAddress("https://play.example.net/bingo"), "play.example.net/bingo");
  assert.equal(shortAddress("https://play.example.net/bingo/"), "play.example.net/bingo");
  assert.equal(shortAddress("http://localhost:7082/"), "localhost:7082");
  assert.equal(joinUrl("https://play.example.net/bingo", "/join/AB"), "https://play.example.net/bingo/join/AB");
  const app = (events: string[]) => validateManifest({ id: "music", name: "Music", kind: "app", version: "0.1.0", image: "x/music:0.1.0", port: 3009, sdk: { version: "0.13.1", level: 2 }, routes: { player: "/" }, events });
  const quiet = app(["x-track-started"]);
  assert.ok(quiet.ok && !quiet.warnings.some((w) => /apps have no rooms/.test(w)), "events declared: no warning");
  const loud = app([]);
  assert.ok(loud.ok && loud.warnings.some((w) => /apps have no rooms/.test(w)), "no events: still warned");
});

test("SDK 0.13.1 mock box: --public-url reaches venue.json; integration controls (press, drop, catalog), pairing expiry", async () => {
  const { createIntegration } = await import("./integration.js");
  const { mockBox, DEV_TOKEN, MOCK_INTEGRATION_PATH } = await import("./devbox.js");
  const log = console.log;
  console.log = () => undefined;
  // --public-url: the game's address in the venue context; links to the mock box stay local.
  const g = validateManifest({ id: "bingo", name: "Bingo", version: "0.1.0", image: "x/bingo:0.1.0", port: 3002, sdk: { version: "0.13.1", level: 1 }, routes: { player: "/", table: "/room/{code}?role=table" } });
  const gameBox = mockBox({ gameId: "bingo", displayName: "Bingo (mock)", gameUrl: "http://127.0.0.1:9", corePort: 0, gatewayPort: 0, manifest: g.ok ? g.manifest : undefined, basePath: "/bingo", publicUrl: "https://play.example.net/bingo/" });
  await new Promise((r) => gameBox.core.once("listening", r));
  const m = validateManifest({ id: "matter", name: "Matter", kind: "integration", version: "0.1.0", image: "x/matter:0.1.0", sdk: { version: "0.13.1", level: 0 }, integration: { permissions: ["scenes", "tvs"] } });
  assert.ok(m.ok);
  const box = mockBox({ gameId: "matter", displayName: "Matter (mock)", gameUrl: "http://127.0.0.1:9", corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined });
  await Promise.all([new Promise((r) => box.core.once("listening", r)), new Promise((r) => box.gateway.once("listening", r))]);
  const until = async (cond: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  let stop: (() => void) | undefined;
  try {
    const venue = (await (await fetch(`http://127.0.0.1:${(gameBox.core.address() as AddressInfo).port}/internal/venue`, { headers: { authorization: `Bearer ${DEV_TOKEN}` } })).json()) as { game: { publicUrl: string; basePath?: string }; venue: { adminUrl: string } };
    assert.equal(venue.game.publicUrl, "https://play.example.net/bingo");
    assert.equal(venue.game.basePath, "/bingo");
    assert.match(venue.venue.adminUrl, /^http:\/\/localhost:/, "box links still open locally");

    const ctl = (sub: string, method = "POST", body?: unknown) =>
      fetch(`http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}${MOCK_INTEGRATION_PATH}${sub}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    const it = createIntegration({ coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    await it.report({ state: "setup", pairing: { qr: "MT:TEST", code: "12345678901", expiresAt }, actions: [{ id: "pair-another", label: "Pair another app" }] });
    assert.equal(((await (await ctl("", "GET")).json()) as { report: { pairing: { expiresAt: string } } }).report.pairing.expiresAt, expiresAt);
    assert.equal((await ctl("/action/pair-another")).status, 409, "no stream yet: the press would be lost");

    const actions: string[] = [];
    const catalogs: string[][] = [];
    let ups = 0;
    stop = it.connect({ onAction: (a) => actions.push(a), onCatalog: (c) => catalogs.push((c.scenes ?? []).map((s) => s.id)), onConnection: (up) => void (up && ups++) });
    await until(() => catalogs.length === 1);
    assert.equal((await ctl("/action/nope")).status, 404, "only buttons from the report");
    assert.equal((await ctl("/action/pair-another")).status, 200);
    await until(() => actions.length === 1);
    assert.deepEqual(actions, ["pair-another"]);

    assert.equal((await ctl("/catalog", "PUT", { scenes: [{ id: "trivia", name: "Trivia night" }] })).status, 200);
    await until(() => catalogs.length === 2);
    assert.deepEqual(catalogs[1], ["trivia"]);
    assert.equal((await ctl("/catalog", "PUT", { tvs: [{ name: "no id" }] })).status, 400);
    assert.equal((await ctl("/catalog", "DELETE")).status, 200);
    await until(() => catalogs.length === 3);
    assert.equal(catalogs[2].length, 3, "back to the pretend scenes");

    assert.equal(((await (await ctl("/drop")).json()) as { dropped: number }).dropped, 1);
    await until(() => ups >= 2, 15_000); // the helper reconnects on its own
  } finally {
    stop?.();
    console.log = log;
    for (const b of [box, gameBox]) {
      b.core.closeAllConnections?.();
      b.core.close();
      b.gateway.close();
    }
  }
});

test("SDK 0.13.2: roomLink / joinDisplay roomShort only where the box serves short room links", async () => {
  const { roomLink, joinDisplay } = await import("./client.js");
  const ctx = (roomLinks?: boolean, standalone = false) =>
    ({ standalone, venue: { name: "V", theme: DEFAULT_THEME, playUrl: "https://play.example.net", ...(roomLinks ? { roomLinks } : {}) }, game: { id: "bingo", displayName: "Bingo", publicUrl: "https://play.example.net/bingo", theme: DEFAULT_THEME } }) as never;
  assert.deepEqual(roomLink(ctx(true), "ab12"), { url: "https://play.example.net/AB12", short: "play.example.net/AB12" });
  assert.equal(roomLink(ctx(false), "AB12"), undefined, "older box");
  assert.equal(roomLink(ctx(true, true), "AB12"), undefined, "standalone");
  assert.equal(roomLink(ctx(true), "../x"), undefined, "not a code");
  const d = joinDisplay(ctx(true), "/join/AB12", "AB12");
  assert.deepEqual(d, { url: "https://play.example.net/bingo/join/AB12", short: "play.example.net/bingo", roomShort: "play.example.net/AB12" });
  assert.equal(joinDisplay(ctx(false), "/join/AB12", "AB12").roomShort, undefined);
});

test("SDK 0.13.2 mock box: short room links, TV power from the edited catalog, drop?for=N, ending a sound session", async () => {
  const { mockBox, DEV_TOKEN, MOCK_INTEGRATION_PATH, MOCK_AUDIO_END_PATH } = await import("./devbox.js");
  const { createIntegration } = await import("./integration.js");
  const { createAudio } = await import("./audio.js");
  const log = console.log;
  console.log = () => undefined;
  const game = createServer((req, res) => {
    if (req.url === "/__bargames/status") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ rooms: [{ code: "AB12", kind: "venue", players: 1, joinPath: "/join/AB12" }, { code: "PRIV", kind: "private", players: 1, joinPath: "/join/PRIV" }] }));
    if (req.url?.startsWith("/t.mp3")) return void res.writeHead(200, { "content-type": "audio/mpeg" }).end("ID3");
    res.writeHead(404).end();
  }).listen(0);
  await new Promise((r) => game.once("listening", r));
  const m = validateManifest({ id: "kitchen", name: "Kitchen", kind: "integration", version: "0.1.0", image: "x/k:0.1.0", sdk: { version: "0.13.2", level: 0 }, integration: { permissions: ["tvs"] } });
  const a = validateManifest({ id: "music", name: "Music", kind: "app", version: "0.1.0", image: "x/m:0.1.0", port: 3009, sdk: { version: "0.13.2", level: 1 }, routes: { player: "/" }, audio: { play: true } });
  assert.ok(m.ok && a.ok);
  const gameUrl = `http://127.0.0.1:${(game.address() as AddressInfo).port}`;
  const box = mockBox({ gameId: "kitchen", displayName: "K", gameUrl, corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined, basePath: "/kitchen" });
  const music = mockBox({ gameId: "music", displayName: "M", gameUrl, corePort: 0, gatewayPort: 0, manifest: a.ok ? a.manifest : undefined, basePath: "/music" });
  await Promise.all([box, music].flatMap((b) => [new Promise((r) => b.core.once("listening", r)), new Promise((r) => b.gateway.once("listening", r))]));
  const gw = (b: typeof box) => `http://127.0.0.1:${(b.gateway.address() as AddressInfo).port}`;
  try {
    // Short room links (with --base): venue rooms only.
    const link = await fetch(`${gw(box)}/ab12`, { redirect: "manual" });
    assert.equal(link.status, 302);
    assert.match(link.headers.get("location")!, /\/kitchen\/join\/AB12$/);
    assert.equal((await fetch(`${gw(box)}/PRIV`, { redirect: "manual" })).status, 404, "private rooms aren't linked");
    const venue = (await (await fetch(`http://127.0.0.1:${(box.core.address() as AddressInfo).port}/internal/venue`, { headers: { authorization: `Bearer ${DEV_TOKEN}` } })).json()) as { venue: { roomLinks?: boolean } };
    assert.equal(venue.venue.roomLinks, true);

    // TV power answers from the edited catalog.
    const it = createIntegration({ coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
    const ctl = (sub: string, method = "POST", body?: unknown) => fetch(`${gw(box)}${MOCK_INTEGRATION_PATH}${sub}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
    await ctl("/catalog", "PUT", { tvs: [{ id: "new-tv", name: "New", online: true, power: true }, { id: "away", name: "Away", online: false, power: true }, { id: "dumb", name: "Dumb", online: true, power: false }] });
    assert.deepEqual(await it.tvPower("new-tv", true), { ok: true });
    await assert.rejects(it.tvPower("away", true), /didn't answer/);
    await assert.rejects(it.tvPower("dumb", true), /can't be switched/);
    await assert.rejects(it.tvPower("fake-bar", true), /no TV/);

    // drop?for=N: the box stays down.
    assert.equal(((await (await ctl("/drop?for=2")).json()) as { downForSeconds: number }).downForSeconds, 2);
    await assert.rejects(it.catalog(), /restarting|503/);
    await new Promise((r) => setTimeout(r, 2100));
    assert.ok((await it.catalog()).tvs);

    // Ending a sound session as the real box can.
    const audio = createAudio({ coreUrl: `http://127.0.0.1:${(music.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
    const s = await audio.play({ path: "/t.mp3", durationMs: 60_000 });
    const end = await fetch(`${gw(music)}${MOCK_AUDIO_END_PATH}?reason=disconnected&session=${s.id}`, { method: "POST" });
    assert.equal(end.status, 200);
    const after = (await audio.sessions()).find((x) => x.id === s.id)!;
    assert.deepEqual([after.state, after.endReason], ["ended", "disconnected"]);
    assert.equal((await fetch(`${gw(music)}${MOCK_AUDIO_END_PATH}?reason=nope`, { method: "POST" })).status, 400);
  } finally {
    console.log = log;
    for (const b of [box, music]) {
      b.core.closeAllConnections?.();
      b.core.close();
      b.gateway.close();
    }
    game.close();
  }
});

test("SDK 0.14.0: hosting commands are standard; mock box --play-url / --no-room-links; apps aren't asked for events", async () => {
  const { STANDARD_COMMANDS } = await import("./protocol.js");
  for (const c of ["host_link", "cohost_link", "remove_cohost"]) assert.ok((STANDARD_COMMANDS as readonly string[]).includes(c));
  const app = validateManifest({ id: "yt", name: "YT", kind: "app", version: "0.1.0", image: "x/yt:0.1.0", port: 3000, sdk: { version: "0.14.0", level: 3 }, routes: { player: "/" }, events: [], commands: ["media_list"] });
  assert.ok(app.ok && !app.warnings.some((w) => /should declare the events/.test(w)));
  const game = validateManifest({ id: "gamey", name: "G", version: "0.1.0", image: "x/g:0.1.0", port: 3000, sdk: { version: "0.14.0", level: 3 }, routes: { player: "/" }, events: [], commands: ["media_list"] });
  assert.ok(game.ok && game.warnings.some((w) => /should declare the events/.test(w)));

  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const log = console.log;
  console.log = () => undefined;
  const venueOf = async (o: { playUrl?: string; noRoomLinks?: boolean }) => {
    const box = mockBox({ gameId: "g", displayName: "G", gameUrl: "http://127.0.0.1:9", corePort: 0, gatewayPort: 0, basePath: "/g", ...o });
    await new Promise((r) => box.core.once("listening", r));
    try {
      return ((await (await fetch(`http://127.0.0.1:${(box.core.address() as AddressInfo).port}/internal/venue`, { headers: { authorization: `Bearer ${DEV_TOKEN}` } })).json()) as { venue: { playUrl: string; roomLinks?: boolean } }).venue;
    } finally {
      box.core.close();
      box.gateway.close();
    }
  };
  try {
    const long = await venueOf({ playUrl: "https://play.the-longest-bar-name-in-town.example.net" });
    assert.equal(long.playUrl, "https://play.the-longest-bar-name-in-town.example.net");
    assert.equal(long.roomLinks, true);
    assert.equal((await venueOf({ noRoomLinks: true })).roomLinks, undefined);
  } finally {
    console.log = log;
  }
});

test("SDK 0.15.0: matches/tournaments in the manifest; bg.matches against the mock box, result via onResult", async () => {
  const pool = validateManifest({ id: "pool", name: "Pool", version: "1.0.0", image: "x/p:1", port: 3000, sdk: { version: "0.15.0", level: 3 }, routes: { player: "/" }, events: ["game_over"], commands: ["create_room"], matches: { players: [2, 2] } });
  assert.ok(pool.ok);
  assert.deepEqual(pool.ok && pool.manifest.matches, { players: [2, 2] });
  assert.equal(validateManifest({ id: "pool", name: "Pool", version: "1.0.0", image: "x/p:1", port: 3000, sdk: { version: "0.15.0", level: 3 }, routes: { player: "/" }, events: ["x"], commands: ["create_room"], matches: { players: [3, 2] } }).ok, false);
  const app = { id: "tourney", name: "Tournament", kind: "app", version: "1.0.0", image: "x/t:1", port: 3000, sdk: { version: "0.15.0", level: 3 }, routes: { player: "/" }, commands: ["match_result"], tournaments: true };
  const t = validateManifest(app);
  assert.ok(t.ok && t.manifest.tournaments === true);

  const { mockBox, MOCK_MATCHES_PATH } = await import("./devbox.js");
  const heard: { id: string; status: string; winner?: string }[] = [];
  // The app's own server, answering the box's commands with the SDK's handler (set once the box is up).
  let handler: ((req: unknown, res: unknown) => void) | undefined;
  const appServer = createServer((req, res) => (handler ? handler(req, res) : res.writeHead(503).end())).listen(0);
  await new Promise((r) => appServer.once("listening", r));
  const log = console.log;
  console.log = () => undefined;
  const box = mockBox({ gameId: "tourney", displayName: "T", gameUrl: `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: t.ok ? t.manifest : undefined });
  await Promise.all([new Promise((r) => box.core.once("listening", r)), new Promise((r) => box.gateway.once("listening", r))]);
  try {
    const bg = createBarGames({ coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: "dev-token", gameId: "tourney" });
    const bgApp = bg;
    handler = bg.middleware() as never;
    bgApp.matches.onResult((m) => void heard.push({ id: m.matchId, status: m.status, winner: m.result?.results[0]?.player.name }));
    assert.deepEqual((await bg.matches.games()).map((g) => g.id), ["fake-pool"]);
    const m = await bg.matches.start({ gameId: "fake-pool", matchId: "sf-1", players: [{ name: "Ann" }, { name: "Bo" }] });
    assert.equal(m.status, "playing");
    await assert.rejects(bg.matches.start({ gameId: "nope", matchId: "x", players: [{ name: "A" }, { name: "B" }] }), /can't play matches/);
    const done = await fetch(`http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}${MOCK_MATCHES_PATH}/sf-1/result`, { method: "POST", body: JSON.stringify({ winner: "Bo" }) });
    assert.equal(done.status, 200);
    assert.deepEqual(heard, [{ id: "sf-1", status: "done", winner: "Bo" }]);
    assert.equal((await bg.matches.get("sf-1"))?.status, "done");
    const off = createBarGames({ coreUrl: "", token: "", gameId: "tourney" });
    assert.deepEqual(await off.matches.games(), []);
  } finally {
    console.log = log;
    box.core.closeAllConnections?.();
    box.core.close();
    box.gateway.close();
    appServer.close();
  }
});

test("SDK 0.16.0: guests in the manifest; bg.guest / bg.guests against the mock box; team results", async () => {
  const m = validateManifest({ id: "signup", name: "Stage Signup", kind: "app", version: "0.2.0", image: "x/s:1", port: 3000, sdk: { version: "0.16.0", level: 1 }, routes: { player: "/", host: "/kj" }, guests: { cohosts: true } });
  assert.ok(m.ok && m.manifest.guests?.cohosts === true);
  assert.deepEqual(validateManifest({ id: "signup", name: "S", kind: "app", version: "0.2.0", image: "x/s:1", port: 3000, sdk: { version: "0.16.0", level: 1 }, routes: { player: "/" }, guests: true }).ok && "ok", "ok");
  assert.equal(validateManifest({ id: "signup", name: "S", kind: "app", version: "0.2.0", image: "x/s:1", port: 3000, sdk: { version: "0.16.0", level: 1 }, routes: { player: "/" }, guests: { path: "kj" } }).ok, false);
  const r: import("./protocol.js").GameResult = { results: [{ player: { name: "Quizzly Bears", team: true }, place: 1 }] };
  assert.equal(r.results[0].player.team, true);

  const { mockBox } = await import("./devbox.js");
  let bg: ReturnType<typeof createBarGames> | undefined;
  const appServer = createServer(async (req, res) => {
    if (!bg) return void res.writeHead(503).end();
    if (req.url === "/add") {
      try {
        const co = await bg.guests.addCohost(req, "Sam");
        return void res.end(JSON.stringify(co));
      } catch (e) {
        return void res.writeHead(400).end(JSON.stringify({ error: (e as Error).message }));
      }
    }
    res.end(JSON.stringify({ guest: bg.guest(req) ?? null, staff: bg.isStaff(req) }));
  }).listen(0);
  await new Promise((r2) => appServer.once("listening", r2));
  const log = console.log;
  console.log = () => undefined;
  const box = mockBox({ gameId: "signup", displayName: "S", gameUrl: `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined });
  await Promise.all([new Promise((r2) => box.core.once("listening", r2)), new Promise((r2) => box.gateway.once("listening", r2))]);
  try {
    bg = createBarGames({ coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: "dev-token", gameId: "signup" });
    const gw = `http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}`;
    const signIn = await fetch(`${gw}/__bargames/guest?name=${encodeURIComponent("Dana – karaoke")}`, { redirect: "manual" });
    assert.equal(signIn.status, 303);
    assert.equal(signIn.headers.get("location"), "/kj");
    const cookie = signIn.headers.get("set-cookie")!.split(";")[0];
    const me = (await (await fetch(`${gw}/kj`, { headers: { cookie } })).json()) as { guest: { id: string; role: string; name: string }; staff: boolean };
    assert.deepEqual({ role: me.guest.role, name: me.guest.name, staff: me.staff }, { role: "host", name: "Dana – karaoke", staff: false });
    assert.equal(((await (await fetch(`${gw}/kj`)).json()) as { guest: unknown }).guest, null);

    const co = (await (await fetch(`${gw}/add`, { headers: { cookie } })).json()) as { id: string; role: string; parentId: string; url: string };
    assert.equal(co.role, "cohost");
    assert.equal(co.parentId, me.guest.id);
    const coIn = await fetch(co.url.replace(/^http:\/\/localhost:\d+/, gw), { redirect: "manual" });
    const coCookie = coIn.headers.get("set-cookie")!.split(";")[0];
    assert.equal((await fetch(`${gw}/add`, { headers: { cookie: coCookie } })).status, 400, "a co-host can't add anyone");
    assert.equal((await bg.guests.list()).length, 2);
    await bg.guests.revoke(me.guest.id);
    assert.equal(((await (await fetch(`${gw}/kj`, { headers: { cookie: coCookie } })).json()) as { guest: unknown }).guest, null, "a co-host ends with their host");

    const off = createBarGames({ coreUrl: "", token: "", gameId: "signup" });
    assert.deepEqual(await off.guests.list(), []);
  } finally {
    console.log = log;
    box.core.closeAllConnections?.();
    box.core.close();
    box.gateway.close();
    appServer.close();
  }
});

test("0.17.0 video: manifest video.play; the mock box's fake video TVs (a Roku without seek, an Apple TV with it)", async () => {
  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const base = { id: "movies", name: "Movies", kind: "app", version: "0.1.0", image: "x/movies:0.1.0", port: 3017, sdk: { version: "0.17.0", level: 3 }, routes: { player: "/" }, commands: ["media_list", "media_play", "media_stop"], media: { launch: [] } };
  const bad = validateManifest({ ...base, video: { play: "yes" } });
  assert.ok(!bad.ok && bad.errors.some((e) => e.startsWith("video:")));
  const m = validateManifest({ ...base, video: { play: true } });
  assert.ok(m.ok);
  assert.deepEqual(m.ok && m.manifest.video, { play: true });
  assert.deepEqual(m.ok && m.manifest.media, { launch: [] }, "a media provider that launches no TV app");

  const box = mockBox({ gameId: "movies", displayName: "Movies (mock)", gameUrl: "http://127.0.0.1:9", corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined });
  await new Promise((r) => box.core.once("listening", r));
  const log = console.log;
  console.log = () => undefined;
  try {
    const bg = createBarGames({ gameId: "movies", coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: DEV_TOKEN });
    const tvs = await bg.tvs();
    assert.deepEqual(
      tvs.filter((t) => t.video).map((t) => [t.id, t.video?.kind]),
      [["fake-bar", "roku"], ["fake-patio", "appletv"], ["fake-den", "venuebox"]],
    );
    // SDK 0.18.0: a Venuebox app's player says what it plays, and can start part-way.
    const den = tvs.find((t) => t.id === "fake-den")!;
    assert.equal(den.video?.formats?.seek, true);
    assert.ok(den.video?.formats?.video.includes("hevc"));
    assert.deepEqual(await bg.playVideo("fake-den", { url: "http://media.example/v.mkv?api_key=k", title: "A movie", startAt: 30 }), { ok: true });
    assert.equal((await bg.videoStatus("fake-den")).position, 30);
    await bg.videoControl("fake-den", "stop");
    // SDK 0.19.0: tracks: the player switches to one in the stream; another is yours to restart; the TV's remote asks.
    assert.equal(den.video?.formats?.tracks, true);
    const tracks = { audio: [{ id: "a1", label: "English", index: 0 }, { id: "a2", label: "Dub" }], subtitles: [{ id: "s1", label: "English", url: "http://media.example/s.vtt" }], audioId: "a1", subtitleId: null };
    await bg.playVideo("fake-den", { url: "http://media.example/v.mkv?api_key=k", title: "A movie", tracks });
    assert.deepEqual(await bg.videoControl("fake-den", { subtitle: "s1" }), { ok: true });
    assert.equal((await bg.videoControl("fake-den", { audio: "a2" })).reason, "unsupported");
    const mock = `http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}/__bargames/dev/video-remote`;
    assert.equal((await fetch(mock, { method: "POST", body: JSON.stringify({ displayId: "fake-den", action: "next" }) })).status, 200);
    const withRemote = await bg.videoStatus("fake-den");
    assert.deepEqual({ audio: withRemote.audio, subtitle: withRemote.subtitle, remote: withRemote.remote }, { audio: "a1", subtitle: "s1", remote: ["next"] });
    assert.equal((await bg.videoStatus("fake-den")).remote, undefined);
    assert.equal((await bg.videoControl("fake-bar", { audio: "a1" })).ok, false);
    await bg.videoControl("fake-den", "stop");
    const link = "http://media.example/Videos/1/master.m3u8?api_key=k";
    assert.match((await bg.playVideo("fake-bar", { url: link, title: "A movie", startAt: 40 })).message ?? "", /from the beginning/);
    assert.equal((await bg.videoControl("fake-bar", { seek: 10 })).reason, "unsupported");
    assert.deepEqual(await bg.playVideo("fake-patio", { url: link, title: "A movie", startAt: 40 }), { ok: true });
    assert.equal((await bg.videoStatus("fake-patio")).position, 40);
    await bg.videoControl("fake-patio", "pause");
    assert.equal((await bg.videoStatus("fake-patio")).state, "paused");
    await bg.videoControl("fake-patio", { seek: 80 });
    assert.equal((await bg.videoStatus("fake-patio")).position, 80);
    await bg.videoControl("fake-patio", "stop");
    assert.equal((await bg.videoStatus("fake-patio")).state, "stopped");
    assert.equal((await bg.playVideo("fake-unpaired", { url: link, title: "x" })).reason, "unsupported");

    const off = createBarGames({ gameId: "movies", coreUrl: "", token: "" });
    assert.equal((await off.playVideo("tv", { url: link, title: "x" })).reason, "unsupported", "off a box: nothing happens");
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
  }
});

test("0.20.0: bg.screen(req) on the box's own screens; kiosk apps; checked_in; venue country", async () => {
  const { STANDARD_EVENTS } = await import("./protocol.js");
  assert.ok((STANDARD_EVENTS as readonly string[]).includes("checked_in"));
  const app = { id: "checkin", name: "Check-in", kind: "app", version: "0.1.0", image: "x/c:1", port: 3016, sdk: { version: "0.20.0", level: 2 }, routes: { player: "/", table: "/kiosk" } };
  const m = validateManifest({ ...app, kiosk: true });
  assert.ok(m.ok && m.manifest.kiosk === true);
  assert.equal(validateManifest({ ...app, kiosk: "yes" }).ok, false);
  const noTable = validateManifest({ ...app, routes: { player: "/" }, kiosk: true });
  assert.ok(noTable.ok && noTable.manifest.kiosk === undefined && noTable.warnings.some((w) => w.startsWith("kiosk:")));

  const { mockBox, MOCK_SCREEN_PATH } = await import("./devbox.js");
  let bg: ReturnType<typeof createBarGames> | undefined;
  const appServer = createServer((req, res) => res.end(JSON.stringify({ screen: bg?.screen(req) ?? null, cookie: req.headers.cookie ?? null }))).listen(0);
  await new Promise((r2) => appServer.once("listening", r2));
  const log = console.log;
  console.log = () => undefined;
  const box = mockBox({ gameId: "checkin", displayName: "Check-in", gameUrl: `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: m.ok ? m.manifest : undefined });
  await Promise.all([new Promise((r2) => box.core.once("listening", r2)), new Promise((r2) => box.gateway.once("listening", r2))]);
  try {
    bg = createBarGames({ coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: "dev-token", gameId: "checkin" });
    const gw = `http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}`;
    assert.equal(((await (await fetch(`${gw}/kiosk`)).json()) as { screen: unknown }).screen, null, "a phone is no screen");
    const r = await fetch(`${gw}${MOCK_SCREEN_PATH}?name=${encodeURIComponent("Door – kiosk")}&touch=1`, { redirect: "manual" });
    assert.equal(r.headers.get("location"), "/kiosk");
    const cookie = r.headers.get("set-cookie")!.split(";")[0];
    const me = (await (await fetch(`${gw}/kiosk`, { headers: { cookie: `${cookie}; mine=1` } })).json()) as { screen: unknown; cookie: string };
    assert.deepEqual(me, { screen: { id: "local:MOCK-1", name: "Door – kiosk", touch: true }, cookie: "mine=1" });
    const forged = (await (await fetch(`${gw}/kiosk`, { headers: { "x-bargames-screen": "local:X" } })).json()) as { screen: unknown };
    assert.equal(forged.screen, null);
    assert.equal(createBarGames({ coreUrl: "", token: "", gameId: "checkin" }).screen({ headers: { "x-bargames-via": "1", "x-bargames-screen": "local:X" } } as never), undefined, "off a box: never");
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
    appServer.close();
  }
});

test("0.21.0: room details, review, own buttons, presets, content level, derived colors, results, event bursts", async () => {
  const { STANDARD_COMMANDS } = await import("./protocol.js");
  const { roomExtras, roomExtrasProblems, themeCssVars, mixHex } = await import("./index.js");
  assert.ok(["approve_item", "hide_item"].every((c) => (STANDARD_COMMANDS as readonly string[]).includes(c)));

  // Manifest: buttons for the game's own commands, presets, reading results.
  const game = { id: "zinger", name: "Zinger", version: "1.0.0", image: "x/z:1", port: 3009, sdk: { version: "0.21.0", level: 3 }, routes: { player: "/", table: "/room/{code}" }, events: ["room_closed"], commands: ["create_room", "x-skip-card"] };
  const m = validateManifest({ ...game, actions: [{ command: "x-skip-card", label: " Skip card ", confirm: "Skip it?", danger: true }], presets: [{ id: "chaos", label: "Chaos" }] });
  assert.ok(m.ok);
  assert.deepEqual(m.manifest.actions, [{ command: "x-skip-card", label: "Skip card", confirm: "Skip it?", danger: true }]);
  assert.deepEqual(m.manifest.presets, [{ id: "chaos", label: "Chaos" }]);
  const undeclared = validateManifest({ ...game, actions: [{ command: "x-other", label: "Other" }] });
  assert.ok(!undeclared.ok && undeclared.errors.some((e) => e.includes("isn't in commands")));
  assert.equal(validateManifest({ ...game, actions: [{ command: "end", label: "End" }] }).ok, false, "only x- commands get a button");
  assert.equal(validateManifest({ ...game, presets: [{ id: "a", label: "A" }, { id: "a", label: "B" }] }).ok, false);
  const typo = validateManifest({ ...game, events: ["room_closed", "leader_changed"], commands: ["create_room", "nextround"] });
  assert.ok(typo.ok && typo.warnings.some((w) => w.includes('"x-leader-changed"')) && typo.warnings.some((w) => w.includes('"nextround"')));
  assert.ok(m.warnings.every((w) => !w.startsWith("events:") && !w.startsWith("commands:")), "standard and x- names: no warning");
  const app = { id: "seasons", name: "Seasons", kind: "app", version: "1.0.0", image: "x/s:1", port: 3010, sdk: { version: "0.21.0", level: 1 }, routes: { player: "/" } };
  const reads = validateManifest({ ...app, results: { read: true } });
  assert.ok(reads.ok && reads.manifest.results?.read === true);
  const gameReads = validateManifest({ ...game, results: { read: true } });
  assert.ok(gameReads.ok && gameReads.manifest.results === undefined && gameReads.warnings.some((w) => w.startsWith("results:")));

  // Room details: what's well-formed, and what to tell the developer.
  assert.deepEqual(roomExtras({ next: { label: "  Reveal\nanswers " }, spectators: 3, round: 2, rounds: 5, phaseLabel: "Voting", review: [{ id: "a", text: "hi", author: "Sam", at: "nope" }] }), {
    next: { label: "Reveal answers" },
    spectators: 3,
    round: 2,
    rounds: 5,
    phaseLabel: "Voting",
    review: [{ id: "a", text: "hi", author: "Sam" }],
  });
  assert.deepEqual(roomExtras({ next: "Next", spectators: 1.5, round: 3, rounds: 2, review: [{ id: "a" }] }), { round: 3 });
  assert.deepEqual(roomExtrasProblems({ code: "AB", kind: "venue", players: 2 }), []);
  assert.equal(roomExtrasProblems({ next: {}, spectators: -1, round: 0, rounds: 3, review: [{ id: 1 }] }).length, 4);

  // Derived colors follow the venue and stay readable.
  const vars = themeCssVars(DEFAULT_THEME);
  for (const k of ["--venue-surface-2", "--venue-border", "--venue-muted"]) assert.match(vars[k], /^#[0-9a-f]{6}$/, k);
  assert.ok(contrastRatio(vars["--venue-muted"], DEFAULT_THEME.colors.background) >= 4.5 && contrastRatio(vars["--venue-muted"], DEFAULT_THEME.colors.surface) >= 4.5);
  assert.equal(mixHex("#000000", "#ffffff", 0.5), "#808080");
  const lowContrast = themeCssVars({ colors: { background: "#777777", surface: "#777777", text: "#ffffff", primary: "#000000", accent: "#000000" } });
  assert.equal(lowContrast["--venue-muted"], "#ffffff", "no room to fade: the text color itself");
  assert.equal(themeCssVars({ colors: { ...DEFAULT_THEME.colors, surface: "navy" } })["--venue-border"], undefined);

  // On the mock box: content level, results and the review commands.
  const { mockBox } = await import("./devbox.js");
  const log = console.log;
  console.log = () => undefined;
  let bg: ReturnType<typeof createBarGames> | undefined;
  const appServer = createServer((req, res) => bg!.middleware()(req, res, () => res.writeHead(404).end())).listen(0);
  await new Promise((r2) => appServer.once("listening", r2));
  const appUrl = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`;
  const box = mockBox({ gameId: "seasons", displayName: "Seasons", gameUrl: appUrl, corePort: 0, gatewayPort: 0, manifest: reads.ok ? reads.manifest : undefined });
  await Promise.all([new Promise((r2) => box.core.once("listening", r2)), new Promise((r2) => box.gateway.once("listening", r2))]);
  try {
    const coreUrl = `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`;
    bg = createBarGames({ coreUrl, token: "dev-token", gameId: "seasons" });
    assert.equal((await bg.venue()).venue.contentLevel, "family");
    await bg.reportResults({ roomCode: "AB12", results: [{ player: { name: "Sam" }, place: 1 }] });
    const all = await bg.results();
    assert.deepEqual(all.map((r) => r.gameId), ["fake-trivia", "fake-bingo", "seasons"]);
    assert.deepEqual((await bg.results({ gameId: "fake-bingo" })).map((r) => r.roomCode), ["BING"]);
    assert.equal((await bg.results({ since: new Date(Date.now() - 3 * 3600_000) })).length, 2, "the last three hours");
    assert.deepEqual(await createBarGames({ coreUrl: "", token: "", gameId: "seasons" }).results(), [], "off a box: nothing");

    const seen: [string, string, boolean][] = [];
    bg.onReview((room, item, approve) => {
      if (item === "gone") throw new Error("That answer is gone.");
      seen.push([room, item, approve]);
    });
    const run = async (body: unknown) => (await (await fetch(`${appUrl}/__bargames/command`, { method: "POST", headers: { authorization: "Bearer dev-token", "content-type": "application/json" }, body: JSON.stringify(body) })).json()) as { ok: boolean; message?: string };
    assert.deepEqual(await run({ command: "approve_item", roomCode: "AB12", args: { itemId: "a1" } }), { ok: true });
    assert.deepEqual(await run({ command: "hide_item", roomCode: "AB12", args: { itemId: "a2" } }), { ok: true });
    assert.deepEqual(await run({ command: "hide_item", roomCode: "AB12", args: { itemId: "gone" } }), { ok: false, message: "That answer is gone." });
    assert.equal((await run({ command: "hide_item", roomCode: "AB12" })).ok, false);
    assert.deepEqual(seen, [["AB12", "a1", true], ["AB12", "a2", false]]);
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
    appServer.close();
  }

  // A lobby filling up: the events waiting in line collapse to the newest per room.
  const got: string[] = [];
  let release: (() => void) | undefined;
  const slow = (async (_url: string, init?: RequestInit) => {
    const evt = JSON.parse(String(init?.body)) as { type: string; roomCode?: string; data?: { n?: number } };
    if (!got.length) await new Promise<void>((r2) => (release = r2));
    got.push(`${evt.type}:${evt.roomCode}:${evt.data?.n ?? ""}`);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
  const burst = createBarGames({ coreUrl: "http://core", token: "t", gameId: "g", fetch: slow });
  burst.emit({ type: "players_changed", roomCode: "A", data: { n: 1 } }); // being sent: never replaced
  for (const n of [2, 3, 4]) burst.emit({ type: "players_changed", roomCode: "A", data: { n } });
  burst.emit({ type: "players_changed", roomCode: "B", data: { n: 1 } });
  burst.emit({ type: "round_started", roomCode: "A" });
  burst.emit({ type: "players_changed", roomCode: "A", data: { n: 5 } }); // after another event: kept in order
  await new Promise((r2) => setTimeout(r2, 20));
  release!();
  await burst.flush();
  assert.deepEqual(got, ["players_changed:A:1", "players_changed:A:4", "players_changed:B:1", "round_started:A:", "players_changed:A:5"]);
});

test("0.22.0: members: the rules (MemberBook), the manifest, and the mock box end to end", async () => {
  const { MemberBook, MemberError, memberView, displayName, hashPin, checkPin, maskPhone, maskEmail, cleanEmail, SDK_VERSION, INTEGRATION_PERMISSIONS } = await import("./index.js");
  assert.match(SDK_VERSION, /^0\.(2\d|[3-9]\d)\./);
  assert.ok((INTEGRATION_PERMISSIONS as readonly string[]).includes("members"));

  // ---- the rules
  const changes: string[] = [];
  const book = new MemberBook(undefined, (c) => changes.push(c.type));
  assert.throws(() => book.create({ firstName: "Nobody" }), (e: unknown) => e instanceof MemberError && e.status === 400);
  assert.throws(() => book.create({ phone: "8285550142" }), /E\.164/);
  assert.throws(() => book.create({ email: "not-an-email" }), /email/);
  const sam = book.create({ phone: "+18285550142", firstName: "  Sam\n " });
  assert.match(sam.id, /^[a-f0-9]{16}$/);
  assert.deepEqual([sam.firstName, sam.visitCount, sam.points, sam.consent.sms.status, sam.consent.email.status], ["Sam", 0, 0, "none", "none"]);
  assert.equal(book.create({ phone: "+18285550142" }), sam, "the same number is the same member");
  assert.equal(book.create({ email: " Sam@Example.COM ", phone: "+18285550142" }).email, "sam@example.com", "and an email is filled in");
  const riley = book.create({ email: "riley@example.com", nickname: "Rye" });
  assert.equal(riley.phone, undefined);
  assert.equal(book.find({ email: "RILEY@example.com" }), riley);
  assert.equal(cleanEmail("a b@c"), undefined);

  assert.equal(displayName(sam), "Sam");
  book.update(sam.id, { handle: "sammy" });
  assert.equal(displayName(sam), "sammy");
  book.update(sam.id, { nickname: "Big Sam", birthday: { month: 2, day: 29 }, ageChecked: true, tags: ["VIP", "vip", "League Night", "bad tag!"], avatar: { color: "#FF8800", icon: "🎱" }, language: "pt-BR", note: " Tips well ", profile: { favoriteDrink: "Kava", "bad key": "x" }, consent: { sms: { status: "yes", at: "2026-11-28T00:00:00.000Z" } } });
  assert.equal(displayName(sam), "Big Sam", "games show the nickname");
  assert.deepEqual([sam.birthday, sam.tags, sam.avatar, sam.language, sam.note, sam.profile, sam.consent.sms.status, sam.consent.email.status], [{ month: 2, day: 29 }, ["vip", "league-night"], { color: "#ff8800", icon: "🎱" }, "pt-BR", "Tips well", { favoriteDrink: "Kava" }, "yes", "none"]);
  assert.ok(sam.ageChecked?.at);
  assert.throws(() => book.update(sam.id, { birthday: { month: 2, day: 30 } }), /birthday/);
  assert.throws(() => book.update(riley.id, { handle: "SAMMY" }), (e: unknown) => e instanceof MemberError && e.status === 409);
  assert.throws(() => book.update(riley.id, { handle: "no" }), /handle/);
  assert.throws(() => book.update(riley.id, { phone: "+18285550142" }), /Another member/);
  assert.throws(() => book.update(riley.id, { email: null }), /needs a phone number or an email/);
  assert.equal(riley.email, "riley@example.com", "a refused change changes nothing");
  book.update(riley.id, { phone: "+18285550199", email: null });
  assert.deepEqual([riley.phone, riley.email, book.findByEmail("riley@example.com")], ["+18285550199", undefined, undefined]);

  // Visits, points, blocking.
  assert.equal(book.recordVisit(sam.id, Date.parse("2026-11-28T20:00:00Z")).visitCount, 1);
  assert.equal(book.publicView(sam, new Date("2026-11-28T09:00:00Z"))?.checkedInRecently, true);
  assert.equal(book.publicView(sam, new Date(Date.now() + 60_000))?.checkedInRecently, false, "no visit since the day began");
  assert.equal(book.publicView(sam, new Date(0))?.lastVisitAt, sam.lastSeen, "SDK 0.24.0: the last check-in");
  assert.deepEqual(book.publicView(riley, new Date(0)), { memberId: riley.id, displayName: "Rye", checkedInRecently: false }, "no visit yet");
  assert.equal(book.award(sam.id, { points: 50, note: "Trivia win" }, "trivia").points, 50);
  assert.throws(() => book.award(sam.id, { points: -51 }, "clover"), (e: unknown) => e instanceof MemberError && e.status === 409);
  assert.throws(() => book.award(sam.id, { points: 1.5 }, "x"), /whole number/);
  assert.deepEqual(book.award(sam.id, { points: -20 }, "clover").pointsLog?.map((e) => [e.delta, e.by]), [[50, "trivia"], [-20, "clover"]]);
  book.update(riley.id, { blocked: { reason: "Ask the owner" } });
  assert.throws(() => book.recordVisit(riley.id), (e: unknown) => e instanceof MemberError && e.status === 403);
  assert.equal(book.publicView(riley, new Date(0)), undefined, "blocked: not a member to apps");
  book.update(riley.id, { blocked: false });

  // Search, links, PINs.
  assert.deepEqual(book.search({ digits: "0142" }).members.map((m) => m.id), [sam.id]);
  assert.deepEqual(book.search({ name: "rye" }).members.map((m) => m.id), [riley.id]);
  assert.deepEqual(book.search({ tag: "vip" }).members.map((m) => m.id), [sam.id]);
  assert.equal(book.search().total, 2);
  book.setLink(sam.id, "clover", { externalId: "CUST-1", note: "Tab open" });
  book.setLink(sam.id, "square", { externalId: "SQ-9" });
  assert.equal(book.findByLink("clover", "CUST-1"), sam);
  assert.deepEqual(Object.keys(book.setLink(sam.id, "clover", null).links ?? {}), ["square"]);
  const pin = await hashPin("4821");
  assert.ok(!JSON.stringify(pin).includes("4821"));
  assert.deepEqual([await checkPin(pin, "4821"), await checkPin(pin, "4822"), await checkPin(undefined, "4821"), await checkPin(pin, "48")], [true, false, false, false]);
  await assert.rejects(hashPin("12"), /4-8 digits/);
  book.setPin(sam.id, pin);
  const view = memberView(sam) as ReturnType<typeof memberView> & { pin?: unknown };
  assert.deepEqual([view.hasPin, view.pin], [true, undefined], "apps never get the PIN, not even hashed");
  assert.deepEqual([maskPhone("+18285550142"), maskEmail("sam@example.com")], ["(•••) •••-0142", "s•••@example.com"]);

  // Saved and loaded back; junk and duplicates are dropped; importing merges by number or email.
  const again = new MemberBook(JSON.parse(JSON.stringify({ members: [...book.toJSON().members, { id: "zz", phone: "+1" }, { ...sam, id: "ffffffffffffffff" }] })));
  assert.equal(again.count(), 2);
  assert.deepEqual(again.get(sam.id), sam);
  const merged = again.import([{ phone: "+18285550142", firstSeen: "2020-01-01T00:00:00.000Z", visitCount: 40, points: 999, pin, links: { clover: { externalId: "x" } } }, { email: "new@example.com", firstName: "New", points: 999, pin }, { firstName: "No contact" }]);
  assert.deepEqual(merged, { added: 1, merged: 1, skipped: 1 });
  assert.deepEqual([again.get(sam.id)!.firstSeen, again.get(sam.id)!.visitCount, again.get(sam.id)!.points], ["2020-01-01T00:00:00.000Z", 40, 30], "history merges; points stay this box's");
  const fresh = again.findByEmail("new@example.com")!;
  assert.deepEqual([fresh.points, fresh.pin, fresh.links], [0, undefined, undefined]);
  assert.equal(book.remove(riley.id), true);
  assert.equal(book.find({ phone: "+18285550199" }), undefined);
  assert.ok(changes.includes("created") && changes.includes("visit") && changes.includes("points") && changes.includes("removed"));

  // ---- the manifest
  const app = { id: "checkin", name: "Check-in", kind: "app", version: "0.2.0", image: "x/c:1", port: 3016, sdk: { version: "0.22.0", level: 1 }, routes: { player: "/", table: "/kiosk" } };
  const m = validateManifest({ ...app, members: { manage: true }, onSite: true });
  assert.ok(m.ok);
  assert.deepEqual([m.manifest.members, m.manifest.onSite], [{ read: true, manage: true }, true]);
  const g = validateManifest({ id: "bingo", name: "Bingo", version: "1.0.0", image: "x/b:1", port: 3002, sdk: { version: "0.22.0", level: 1 }, routes: { player: "/" }, members: { manage: true } });
  assert.ok(g.ok && g.manifest.members?.manage === undefined && g.manifest.members?.read === true && g.warnings.some((w) => w.startsWith("members.manage")), "a game only reads");
  assert.equal(validateManifest({ ...app, members: true }).ok, false);
  assert.equal(validateManifest({ ...app, onSite: "yes" }).ok, false);
  const plain = validateManifest(app);
  assert.ok(plain.ok && plain.manifest.members === undefined && plain.manifest.onSite === undefined, "members are optional");
  const pos = validateManifest({ id: "clover", name: "Clover", kind: "integration", version: "0.1.0", image: "x/cl:1", sdk: { version: "0.22.0", level: 1 }, integration: { permissions: ["members"] }, network: { internet: true } });
  assert.ok(pos.ok && pos.manifest.integration?.permissions.includes("members"));

  // ---- the mock box, as a check-in app sees it
  const { mockBox, MOCK_MEMBERS, MOCK_MEMBER_PATH, MOCK_OFFSITE_PATH } = await import("./devbox.js");
  const log = console.log;
  console.log = () => undefined;
  let bg: ReturnType<typeof createBarGames> | undefined;
  const appServer = createServer((req, res) => {
    void (async () => res.end(JSON.stringify({ member: (await bg!.member(req)) ?? null, onSite: bg!.onSite(req) ?? null, cookie: req.headers.cookie ?? null })))();
  }).listen(0);
  await new Promise((r2) => appServer.once("listening", r2));
  const box = mockBox({ gameId: "checkin", displayName: "Check-in", gameUrl: `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: m.manifest });
  await Promise.all([new Promise((r2) => box.core.once("listening", r2)), new Promise((r2) => box.gateway.once("listening", r2))]);
  try {
    bg = createBarGames({ coreUrl: `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`, token: "dev-token", gameId: "checkin" });
    const gw = `http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}`;
    assert.deepEqual(await bg.members.access(), { read: true, manage: true, points: false, lookup: true, box: "ok" });
    assert.equal(await bg.members.count(), 2);
    const known = await bg.members.find({ phone: MOCK_MEMBERS[0].phone });
    assert.equal(known?.nickname, "Big Sam");
    assert.equal(await bg.members.find({ phone: "+18285559999" }), undefined);
    // SDK 0.34.0: a lookup answers a name and a masked number only (manage may look up too).
    const seen = await bg.members.lookup({ phone: MOCK_MEMBERS[0].phone });
    assert.deepEqual([seen?.memberId, seen?.displayName, Object.keys(seen ?? {}).sort()], [MOCK_MEMBERS[0].id, "Big Sam", ["checkedInRecently", "displayName", "maskedPhone", "memberId"]]);
    assert.ok(!JSON.stringify(seen).includes(MOCK_MEMBERS[0].phone!));
    assert.equal(await bg.members.lookup({ phone: "+18285559999" }), undefined);
    const made = await bg.members.create({ phone: "+18285559999", firstName: "Pat" });
    assert.ok(made.created && made.member.hasPin === false);
    assert.equal((await bg.members.recordVisit(made.member.id)).visit, 1);
    assert.equal((await bg.members.update(made.member.id, { nickname: "Patty" })).nickname, "Patty");
    assert.equal((await bg.members.award(made.member.id, 10, "First visit")).points, 10);
    await assert.rejects(bg.members.award(made.member.id, -50), (e: unknown) => e instanceof MemberError && e.status === 409);
    assert.equal(await bg.members.get("ffffffffffffffff"), undefined);

    // A PIN: a number alone no longer checks them in.
    await bg.members.setPin(made.member.id, "2468");
    // SDK 0.23.0: several members in one call, and a check-in replayed with its own time.
    const everyone = await bg.members.list();
    const some = await bg.members.getMany([made.member.id, "0000000000000000", everyone[0].id, made.member.id]);
    assert.deepEqual(some.map((m) => m.id), [...new Set([made.member.id, everyone[0].id])], "in the order asked, unknown and repeated ids left out");
    assert.deepEqual(await bg.members.getMany([]), []);
    const before = (await bg.members.get(made.member.id))!;
    const replayed = await bg.members.recordVisit(made.member.id, { override: true, at: new Date(Date.now() - 3 * 3600_000) });
    assert.equal(replayed.visit, before.visitCount + 1);
    assert.equal(replayed.member.lastSeen, before.lastSeen, "a replayed check-in never moves the last visit back");
    await assert.rejects(bg.members.recordVisit(made.member.id, { override: true, at: Date.now() + 3600_000 }), (e: unknown) => e instanceof MemberError && e.status === 400);
    await assert.rejects(bg.members.recordVisit(made.member.id, { override: true, at: "2020-01-01T00:00:00Z" }), (e: unknown) => e instanceof MemberError && e.status === 400);
    await bg.members.update(made.member.id, {});
    await assert.rejects(bg.members.recordVisit(made.member.id), (e: unknown) => e instanceof MemberError && e.status === 401);
    await assert.rejects(bg.members.recordVisit(made.member.id, { pin: "0000" }), (e: unknown) => e instanceof MemberError && e.status === 403);
    assert.equal((await bg.members.recordVisit(made.member.id, { pin: "2468" })).visit, 3);
    assert.deepEqual([await bg.members.checkPin(made.member.id, "2468"), await bg.members.checkPin(made.member.id, "1111")], [true, false]);
    await assert.rejects(bg.members.setPin(made.member.id, "1357"), (e: unknown) => e instanceof MemberError && e.status === 403);
    await bg.members.clearPin(made.member.id, { override: true });
    assert.equal((await bg.members.get(made.member.id))?.hasPin, false);

    // The member link: a phone opens it once, and every page then knows the member.
    const page = async (cookie?: string) => (await (await fetch(`${gw}/`, { headers: cookie ? { cookie } : {} })).json()) as { member: { memberId: string; displayName: string } | null; onSite: boolean | null; cookie: string | null };
    assert.deepEqual(await page(), { member: null, onSite: true, cookie: null }, "no member: the page works as before");
    const link = await bg.members.linkUrl(made.member.id, { next: "/me" });
    const opened = await fetch(link.url.replace(/^http:\/\/[^/]+/, gw), { redirect: "manual" });
    assert.equal(opened.headers.get("location"), "/me");
    const cookie = opened.headers.get("set-cookie")!.split(";")[0];
    const me = await page(`${cookie}; mine=1`);
    assert.deepEqual([me.member?.memberId, me.member?.displayName, me.cookie], [made.member.id, "Patty", "mine=1"]);
    assert.equal((await fetch(link.url.replace(/^http:\/\/[^/]+/, gw), { redirect: "manual" })).status, 403, "once");
    const dev = await fetch(`${gw}${MOCK_MEMBER_PATH}`, { redirect: "manual" });
    assert.equal((await page(dev.headers.get("set-cookie")!.split(";")[0])).member?.displayName, "Big Sam");
    assert.match(String(await bg.memberSignInUrl("/league")), /\/__bargames\/member\?next=%2Fleague$/);
    assert.equal((await page(`x=1`)).member, null);
    const forged = (await (await fetch(`${gw}/`, { headers: { "x-bargames-member": MOCK_MEMBERS[0].id } })).json()) as { member: unknown };
    assert.equal(forged.member, null);

    // Away from the venue: an on-site app answers 403; staff still get in.
    const away = (await fetch(`${gw}${MOCK_OFFSITE_PATH}`, { redirect: "manual" })).headers.get("set-cookie")!.split(";")[0];
    assert.equal((await fetch(`${gw}/`, { headers: { cookie: away } })).status, 403);

    assert.equal(await bg.members.remove(made.member.id), true);
    assert.equal(await bg.describeMember(made.member.id), undefined, "a removed member stops being one");

    // Off a box: no members, and nothing throws for a game that only reads.
    const alone = createBarGames({ coreUrl: "", token: "", gameId: "checkin" });
    assert.deepEqual(await alone.members.access(), { read: false, manage: false, points: false, lookup: false, box: "none" });
    assert.equal(await alone.member({ headers: { "x-bargames-via": "1", "x-bargames-member": MOCK_MEMBERS[0].id } } as never), undefined);
    assert.equal(alone.onSite({ headers: { "x-bargames-via": "1", "x-bargames-on-site": "1" } } as never), undefined);
    assert.equal(await alone.memberSignInUrl(), undefined);
    await assert.rejects(alone.members.count(), (e: unknown) => e instanceof MemberError && e.status === 503);
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
    appServer.close();
  }

  // ---- the mock box, as a POS connector sees it
  const { createIntegration, BoxError } = await import("./integration.js");
  console.log = () => undefined;
  const posBox = mockBox({ gameId: "clover", displayName: "Clover", gameUrl: "http://127.0.0.1:9", corePort: 0, gatewayPort: 0, manifest: pos.ok ? pos.manifest : undefined });
  await Promise.all([new Promise((r2) => posBox.core.once("listening", r2)), new Promise((r2) => posBox.gateway.once("listening", r2))]);
  try {
    const conn = createIntegration({ coreUrl: `http://127.0.0.1:${(posBox.core.address() as AddressInfo).port}`, token: "dev-token" });
    const heard: string[] = [];
    const stop = conn.connect({ onMember: (msg) => heard.push(`${msg.change}:${msg.memberId}`) });
    await new Promise((r2) => setTimeout(r2, 150));
    const who = await conn.members.find({ phone: MOCK_MEMBERS[0].phone });
    assert.equal(who?.firstName, "Sam");
    assert.equal((await conn.members.link(who!.id, "CUST-1042", "Tab open")).links?.clover.externalId, "CUST-1042");
    assert.equal((await conn.members.find({ externalId: "CUST-1042" }))?.id, who!.id);
    assert.equal((await conn.members.award(who!.id, 5, "Purchase")).points, 125);
    assert.equal((await conn.members.unlink(who!.id)).links, undefined);
    await assert.rejects(conn.members.get("ffffffffffffffff"), (e: unknown) => e instanceof BoxError && e.status === 404);
    // SDK 0.22.1: a pretend check-in on the mock box.
    const { MOCK_CHECKIN_PATH } = await import("./devbox.js");
    const visit = (await (await fetch(`http://127.0.0.1:${(posBox.gateway.address() as AddressInfo).port}${MOCK_CHECKIN_PATH}`)).json()) as { visit: number };
    assert.equal(visit.visit, 13);
    await new Promise((r2) => setTimeout(r2, 100));
    stop();
    assert.ok(heard.includes(`updated:${who!.id}`) && heard.includes(`points:${who!.id}`) && heard.includes(`visit:${who!.id}`), "the connector hears changes, by id only");
  } finally {
    console.log = log;
    posBox.core.close();
    posBox.gateway.close();
  }
});

test("SDK 0.24.0: venueOpen follows the week, past midnight, special dates, margins and DST", async () => {
  const { venueOpen, hoursError, specialHoursError, businessDate, cleanHours } = await import("./hours.js");
  const night = { open: "16:00", close: "02:00" };
  const week = { sun: null, mon: night, tue: night, wed: night, thu: night, fri: { open: "16:00", close: "03:00" }, sat: night };
  const v = { hours: week, timezone: "America/New_York", hoursSupported: true };
  // Monday 2026-11-30, New York is UTC-5.
  const at = (iso: string) => new Date(iso);
  assert.deepEqual(venueOpen(v, at("2026-11-30T20:00:00Z")), { known: true, open: false, opensAt: "2026-11-30T21:00:00.000Z" }, "Monday 3 PM");
  assert.deepEqual(venueOpen(v, at("2026-11-30T21:00:00Z")), { known: true, open: true, closesAt: "2026-12-01T07:00:00.000Z" }, "opens on the minute");
  assert.equal(venueOpen(v, at("2026-12-01T06:59:00Z")).open, true, "1:59 AM Tuesday is still Monday night");
  assert.equal(venueOpen(v, at("2026-12-01T07:00:00Z")).open, false, "closed at 2:00");
  // Saturday night into Sunday (closed Sunday): open until 2, then next opens Monday 4 PM.
  assert.equal(venueOpen(v, at("2026-12-06T06:30:00Z")).open, true, "Sunday 1:30 AM, Saturday's night");
  assert.equal(venueOpen(v, at("2026-12-06T12:00:00Z")).opensAt, "2026-12-07T21:00:00.000Z", "Sunday closed");
  // Special date: Monday closes at 4 instead; Tuesday closed.
  const sv = { ...v, specialHours: [{ date: "2026-11-30", hours: { open: "16:00", close: "04:00" } }, { date: "2026-12-01", hours: null }] };
  assert.equal(venueOpen(sv, at("2026-12-01T08:30:00Z")).open, true, "3:30 AM: the late night");
  assert.equal(venueOpen(sv, at("2026-12-01T22:00:00Z")).open, false, "Tuesday closed");
  assert.equal(venueOpen(sv, at("2026-12-01T22:00:00Z")).opensAt, "2026-12-02T21:00:00.000Z");
  // Margins: 30 minutes early, an hour late.
  assert.equal(venueOpen(v, at("2026-11-30T20:40:00Z"), { before: 30 }).open, true);
  assert.equal(venueOpen(v, at("2026-12-01T07:30:00Z"), { after: 60 }).open, true);
  assert.equal(venueOpen(v, at("2026-12-01T07:30:00Z")).open, false);
  // Open all day every day: joined, so no close inside the week.
  const allDay = { open: "00:00", close: "00:00" };
  const always = venueOpen({ ...v, hours: { sun: allDay, mon: allDay, tue: allDay, wed: allDay, thu: allDay, fri: allDay, sat: allDay } }, at("2026-11-30T20:00:00Z"));
  assert.deepEqual(always, { known: true, open: true });
  // DST: Saturday 2027-03-13 night into Sunday (clocks jump at 2 AM); 16:00 EDT on Monday 3-15 = 20:00Z.
  assert.equal(venueOpen(v, at("2027-03-15T20:00:00Z")).open, true);
  assert.equal(venueOpen(v, at("2027-03-15T19:59:00Z")).open, false);
  // Unknown.
  assert.deepEqual(venueOpen({ timezone: "America/New_York" }), { known: false, open: false, why: "unsupported" });
  assert.deepEqual(venueOpen({ timezone: "America/New_York", hoursSupported: true }), { known: false, open: false, why: "not-set" });
  assert.deepEqual(venueOpen({ hours: week }), { known: false, open: false, why: "no-timezone" });
  assert.equal(venueOpen(undefined).known, false);
  // Checks.
  assert.equal(hoursError(week), undefined);
  assert.match(hoursError({ mon: { open: "4pm", close: "02:00" } })!, /hours.mon.open/);
  assert.match(hoursError({ funday: null })!, /weekday/);
  assert.deepEqual(cleanHours({ mon: night })!.tue, null, "missing days are closed");
  assert.equal(specialHoursError([{ date: "2026-12-31", hours: night, note: "NYE" }]), undefined);
  assert.match(specialHoursError([{ date: "2026-12-31", hours: null }, { date: "2026-12-31", hours: null }])!, /twice/);
  assert.match(specialHoursError([{ date: "12/31", hours: null }])!, /YYYY-MM-DD/);
  assert.equal(businessDate("America/New_York", at("2026-12-01T07:30:00Z")), "2026-11-30", "2:30 AM belongs to the night before");
  assert.equal(businessDate("America/New_York", at("2026-12-01T15:00:00Z")), "2026-12-01");
});

test("SDK 0.24.0: onSiteVia says how the visitor is on site; venueOpen on the server", async () => {
  const bg = createBarGames({ coreUrl: "http://127.0.0.1:9", token: "t", gameId: "g" });
  const req = (h: Record<string, string>) => ({ headers: { "x-bargames-via": "1", ...h }, socket: {} }) as never;
  assert.equal(bg.onSiteVia(req({ "x-bargames-on-site": "1", "x-bargames-access": "venue-ip" })), "venue-ip");
  assert.equal(bg.onSiteVia(req({ "x-bargames-on-site": "1", "x-bargames-access": "whitelist" })), "whitelist");
  assert.equal(bg.onSiteVia(req({ "x-bargames-on-site": "0", "x-bargames-access": "open" })), undefined);
  assert.equal(bg.onSiteVia(req({})), undefined, "older box");
  const off = createBarGames({ gameId: "g", coreUrl: "", token: "" });
  assert.deepEqual(await off.venueOpen(), { known: false, open: false }, "off a box");
});

test("SDK 0.32.0: manifest sceneActions and cleanSceneArgs", () => {
  const base = { id: "movies", name: "Movies", kind: "app", version: "0.1.0", image: "ghcr.io/acme/movies:0.1.0", port: 3000, sdk: { version: "0.32.0", level: 3 }, routes: { player: "/" }, commands: ["x-vote-open"] };
  const action = {
    command: "x-vote-open",
    label: "Open the vote",
    tv: "one",
    args: [
      { id: "minutes", label: "Minutes", type: "number", min: 1, max: 30, default: 5 },
      { id: "quiet", label: "Quietly", type: "boolean", default: false },
      { id: "title", label: "Title", type: "text", max: 20 },
    ],
  };
  const ok = validateManifest({ ...base, sceneActions: [action] });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.deepEqual(ok.manifest.sceneActions, [action]);
  const low = validateManifest({ ...base, sdk: { version: "0.32.0", level: 2 }, sceneActions: [action] });
  assert.ok(low.ok && low.manifest.sceneActions === undefined && low.warnings.some((w) => w.startsWith("sceneActions")), JSON.stringify(low));
  const num = { id: "n", label: "N", type: "number", min: 1, max: 3, default: 2 };
  for (const bad of [
    { ...action, command: "start" },
    { ...action, command: "x-other" },
    { ...action, label: "" },
    { ...action, label: "x".repeat(61) },
    { ...action, tv: "two" },
    { ...action, args: [{ ...num, id: "displayId" }] },
    { ...action, args: [{ ...num, id: "Nope" }] },
    { ...action, args: [num, num] },
    { ...action, args: [{ ...num, default: 4 }] },
    { ...action, args: [{ id: "t", label: "T", type: "text", max: 201 }] },
    { ...action, args: [{ id: "t", label: "T", type: "colour" }] },
    { ...action, args: Array.from({ length: 7 }, (_, i) => ({ ...num, id: `n${i}` })) },
  ])
    assert.ok(!validateManifest({ ...base, sceneActions: [bad] }).ok, JSON.stringify(bad));
  assert.ok(!validateManifest({ ...base, sceneActions: [action, action] }).ok, "the same command twice");

  const a = ok.manifest.sceneActions![0]!;
  assert.deepEqual(cleanSceneArgs(a, undefined), { minutes: 5, quiet: false, title: "" });
  assert.deepEqual(cleanSceneArgs(a, { minutes: 30, quiet: true, title: "Tonight", extra: 1 }), { minutes: 30, quiet: true, title: "Tonight" });
  for (const bad of [{ minutes: 31 }, { minutes: "5" }, { quiet: "yes" }, { title: "x".repeat(21) }, [], "no"]) assert.equal(typeof cleanSceneArgs(a, bad), "string", JSON.stringify(bad));
});

test("SDK 0.32.0: manifest adminLinks onCast and {tv}", () => {
  const base = { id: "movies", name: "Movies", kind: "app", version: "0.1.0", image: "ghcr.io/acme/movies:0.1.0", port: 3000, sdk: { version: "0.32.0", level: 2 }, routes: { player: "/" } };
  const ok = validateManifest({ ...base, adminLinks: [{ path: "/staff#tv={tv}", name: "Remote", onCast: true }, { path: "/lists", name: "Lists", onCast: false }] });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.deepEqual(ok.manifest.adminLinks, [{ path: "/staff#tv={tv}", name: "Remote", onCast: true }, { path: "/lists", name: "Lists" }]);
  for (const adminLinks of [[{ path: "/staff#tv={tv}", name: "Remote" }], [{ path: "/staff?tv={tv}", name: "Remote", onCast: false }]]) {
    const no = validateManifest({ ...base, adminLinks });
    assert.ok(!no.ok && no.errors.includes('adminLinks[]: {tv} needs "onCast": true'), JSON.stringify(no));
  }
  assert.ok(!validateManifest({ ...base, adminLinks: [{ path: "/staff", name: "x", onCast: "yes" }] }).ok);
});

test("SDK 0.33.0: manifest adminLinks autoOpen", () => {
  const base = { id: "movies", name: "Movies", kind: "app", version: "0.1.0", image: "ghcr.io/acme/movies:0.1.0", port: 3000, sdk: { version: "0.33.0", level: 2 }, routes: { player: "/" } };
  const ok = validateManifest({ ...base, adminLinks: [{ path: "/staff#tv={tv}", name: "Pick a movie", onCast: true, autoOpen: true }, { path: "/lists", name: "Lists", autoOpen: false }] });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.deepEqual(ok.manifest.adminLinks, [{ path: "/staff#tv={tv}", name: "Pick a movie", onCast: true, autoOpen: true }, { path: "/lists", name: "Lists" }]);
  const errs = (adminLinks: unknown) => { const r = validateManifest({ ...base, adminLinks }); return r.ok ? [] : r.errors; };
  assert.ok(errs([{ path: "/staff", name: "x", autoOpen: true }]).includes('adminLinks[]: "autoOpen" needs "onCast": true'));
  assert.ok(errs([{ path: "/a", name: "a", onCast: true, autoOpen: true }, { path: "/b", name: "b", onCast: true, autoOpen: true }]).includes('adminLinks[]: at most one link with "autoOpen"'));
  assert.ok(errs([{ path: "/a", name: "a", onCast: true, autoOpen: "yes" }]).length > 0);
});

test("SDK 0.27.0: manifest views and adminLinks; bg.screen(req).view", async () => {
  const base = { id: "checkin", name: "Check-in", version: "1.0.0", kind: "app", image: "x", port: 3000, routes: { player: "/", table: "/kiosk", admin: "/admin" }, sdk: { level: 2, version: "0.27.0" } };
  const ok = validateManifest({ ...base, views: [{ id: "counter", name: "Counter (staff)", path: "/counter", touch: true, staff: true }], adminLinks: [{ path: "/counter", name: "Counter screen" }] });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  if (!ok.ok) return;
  assert.deepEqual(ok.manifest.views, [{ id: "counter", name: "Counter (staff)", path: "/counter", touch: true, staff: true }]);
  assert.deepEqual(ok.manifest.adminLinks, [{ path: "/counter", name: "Counter screen" }]);
  const errs = (m: unknown) => {
    const r = validateManifest(m);
    return r.ok ? [] : r.errors;
  };
  assert.ok(errs({ ...base, views: [{ id: "Counter", name: "x", path: "/c" }] }).some((e) => e.includes("views[].id")));
  assert.ok(errs({ ...base, views: [{ id: "c", name: "x", path: "//evil" }] }).some((e) => e.includes("views.c.path")));
  assert.ok(errs({ ...base, adminLinks: [{ path: "counter", name: "x" }] }).some((e) => e.includes("adminLinks")));
  const bg = createBarGames({ gameId: "checkin", coreUrl: "http://127.0.0.1:9", token: "t" });
  const req = (h: Record<string, string>) => ({ headers: { "x-bargames-via": "1", "x-bargames-screen": "venuebox:abc:1", "x-bargames-screen-name": "Counter", "x-bargames-screen-touch": "1", ...h }, socket: {} }) as never;
  assert.equal(bg.screen(req({ "x-bargames-screen-view": "counter" }))?.view, "counter");
  assert.equal(bg.screen(req({}))?.view, undefined);
  assert.equal(bg.screen(req({ "x-bargames-screen-view": "../x" }))?.view, undefined);
});

test("SDK 0.28.0: manifest audio.listen and captions", () => {
  const base = { id: "cc", name: "Captions", kind: "app", version: "0.1.0", image: "x/cc:0.1.0", port: 3000, sdk: { version: "0.28.0", level: 1 }, routes: { player: "/" } };
  const ok = validateManifest({ ...base, audio: { listen: true }, captions: { show: true, place: true } });
  assert.ok(ok.ok);
  assert.deepEqual([ok.manifest.audio, ok.manifest.captions], [{ listen: true }, { show: true, place: true }]);
  const both = validateManifest({ ...base, audio: { play: true, listen: false } });
  assert.ok(both.ok && JSON.stringify(both.manifest.audio) === '{"play":true}');
  assert.equal(validateManifest({ ...base, audio: {} }).ok, false);
  assert.equal(validateManifest({ ...base, captions: { show: "yes" } }).ok, false);
  const off = validateManifest({ ...base, captions: { show: false } });
  assert.ok(off.ok && off.manifest.captions === undefined);
});

test("SDK 0.28.0: readWav and toPcm resample and mix to s16le", async () => {
  const { readWav, toPcm } = await import("./devbox.js");
  // 48 kHz stereo 16-bit, 4800 frames: left +0.5, right -0.5.
  const frames = 4800;
  const data = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    data.writeInt16LE(16384, i * 4);
    data.writeInt16LE(-16384, i * 4 + 2);
  }
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVEfmt ", 8, "ascii");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(2, 22);
  head.writeUInt32LE(48000, 24);
  head.writeUInt32LE(48000 * 4, 28);
  head.writeUInt16LE(4, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "ascii");
  head.writeUInt32LE(data.length, 40);
  const wav = readWav(Buffer.concat([head, data]));
  assert.deepEqual([wav.rate, wav.channels, wav.samples[0].length], [48000, 2, frames]);
  const mono = toPcm(wav, 16000, 1);
  assert.equal(mono.length, 1600 * 2);
  assert.equal(mono.readInt16LE(100), 0, "left and right cancel out in mono");
  const st = toPcm(wav, 16000, 2);
  assert.equal(st.readInt16LE(0), 16384);
  assert.ok(Math.abs(st.readInt16LE(2) + 16384) <= 1);
  assert.throws(() => readWav(Buffer.from("nope")), /not a WAV/);
});

test("SDK 0.31.0: manifest captions.switch needs captions.show", () => {
  const base = { id: "cc", name: "Captions", kind: "app", version: "0.1.0", image: "x/cc:0.1.0", port: 3000, sdk: { version: "0.31.0", level: 2 }, routes: { player: "/" } };
  const ok = validateManifest({ ...base, captions: { show: true, switch: true } });
  assert.ok(ok.ok);
  assert.deepEqual(ok.manifest.captions, { show: true, switch: true });
  const noShow = validateManifest({ ...base, captions: { follow: true, switch: true } });
  assert.ok(noShow.ok);
  assert.deepEqual(noShow.manifest.captions, { follow: true });
  assert.ok(noShow.warnings.includes("captions.switch: needs captions.show; ignored"));
  const alone = validateManifest({ ...base, captions: { switch: true } });
  assert.ok(alone.ok && alone.manifest.captions === undefined && alone.warnings.includes("captions.switch: needs captions.show; ignored"));
  assert.equal(validateManifest({ ...base, captions: { show: true, switch: "yes" } }).ok, false);
});

test("SDK 0.28.0: listen and captions on the mock box", async () => {
  const { mockBox, DEV_TOKEN } = await import("./devbox.js");
  const { createAudio, createCaptions } = await import("./audio.js");
  const game = createServer((_q, r) => r.end("ok")).listen(0);
  await new Promise((r) => game.once("listening", r));
  const m = validateManifest({ id: "cc", name: "Captions", kind: "app", version: "0.1.0", image: "x/cc:0.1.0", port: 3000, sdk: { version: "0.28.0", level: 1 }, routes: { player: "/" }, audio: { listen: true }, captions: { show: true } });
  assert.ok(m.ok);
  const box = mockBox({ gameId: "cc", displayName: "Captions (mock)", gameUrl: `http://127.0.0.1:${(game.address() as AddressInfo).port}`, corePort: 0, gatewayPort: 0, manifest: m.manifest });
  await new Promise((r) => box.core.once("listening", r));
  const log = console.log;
  console.log = () => undefined;
  try {
    const coreUrl = `http://127.0.0.1:${(box.core.address() as AddressInfo).port}`;
    const audio = createAudio({ coreUrl, token: DEV_TOKEN });
    const inputs = await audio.inputs();
    assert.equal(inputs[0].default, true);
    await assert.rejects(audio.listen({ input: "usb:nope" }), (e: Error & { status?: number }) => e.status === 404);
    const mic = await audio.listen({ sampleRate: 16000 });
    assert.deepEqual([mic.sampleRate, mic.channels], [16000, 1]);
    let bytes = 0;
    for await (const pcm of mic.stream) {
      bytes += pcm.length;
      if (bytes >= 16000 * 2 * 0.1) break; // 100 ms
    }
    assert.ok(bytes >= 3200);
    await mic.stop();
    assert.deepEqual(await mic.ended, { reason: "stopped", message: "Stopped." });

    // Ended by the box: the stream ends and `ended` says why.
    const mic2 = await audio.listen();
    const gw = `http://127.0.0.1:${(box.gateway.address() as AddressInfo).port}`;
    const read = (async () => {
      for await (const _ of mic2.stream) {
        /* drain */
      }
    })();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await fetch(`${gw}/__bargames/dev/listen/end?reason=disconnected`, { method: "POST" })).status, 200);
    await read;
    assert.equal((await mic2.ended).reason, "disconnected");

    const cc = createCaptions({ coreUrl, token: DEV_TOKEN });
    const r = await cc.show({ text: "B 12", final: true, tvs: ["fake-bar", "nope"] });
    assert.deepEqual(r.shown, ["fake-bar"]);
    assert.deepEqual(r.skipped, [{ tv: "nope", reason: "no such TV" }]);
    assert.ok((await cc.clear()).shown.length >= 1);
  } finally {
    console.log = log;
    box.core.close();
    box.gateway.close();
    game.close();
  }
});

test("SDK 0.30.0: device rules (integrations' devices for TVs and Devices)", async () => {
  const { cleanDevices, cleanDeviceSet, levelLabel } = await import("./devices.js");
  const list = cleanDevices([{ id: "light.bar", name: "  Bar   lights ", kind: "light", online: true, state: { on: true, level: 33.4, value: "" }, controls: { onOff: true, level: { label: "" } }, extra: 1 }]);
  assert.deepEqual(list, [{ id: "light.bar", name: "Bar lights", kind: "light", state: { on: true, level: 33 }, controls: { onOff: true, level: true } }]);
  assert.match(String(cleanDevices([{ id: "x", name: "X", kind: "light" }, { id: "x", name: "Y", kind: "light" }])), /twice/);
  assert.match(String(cleanDevices(Array.from({ length: 65 }, (_, i) => ({ id: `d${i}`, name: "D", kind: "switch" })))), /64/);
  assert.match(String(cleanDevices([{ id: "x", name: "X", kind: "light", state: { level: 200 } }])), /0-100/);
  const d = (list as Exclude<typeof list, string>)[0];
  assert.deepEqual(cleanDeviceSet({ level: 50 }, d), { level: 50 });
  assert.match(String(cleanDeviceSet({}, d)), /on.*level/);
  assert.match(String(cleanDeviceSet({ on: true }, { ...d, online: false })), /offline/);
  assert.match(String(cleanDeviceSet({ on: true }, { id: "s", name: "Door", kind: "sensor" })), /can't be switched/);
  assert.equal(levelLabel(d), "Brightness");
  assert.equal(levelLabel({ id: "pa", name: "PA", kind: "speaker", controls: { level: { label: "Mains" } } }), "Mains");
});

test("SDK 0.34.0: manifest members.lookup, and the lookup limit", async () => {
  const { LookupLimiter, LOOKUP_MISSES, LOOKUP_MISS_WINDOW_MS, LOOKUP_PER_MINUTE, MemberError } = await import("./index.js");
  const base = { id: "houseitems", name: "House Items", kind: "app", version: "0.1.0", image: "ghcr.io/acme/houseitems:0.1.0", port: 3000, sdk: { version: "0.34.0", level: 2 }, routes: { player: "/" } };
  const ok = validateManifest({ ...base, members: { lookup: true } });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.deepEqual(ok.manifest.members, { read: true, lookup: true });
  const game = validateManifest({ ...base, kind: "game", members: { lookup: true } });
  assert.ok(game.ok && game.manifest.members?.lookup === undefined && game.warnings.some((w) => w.includes("members.lookup")), "games don't look members up");
  const bad = validateManifest({ ...base, members: { lookup: "yes" } });
  assert.ok(!bad.ok);

  const lim = new LookupLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < LOOKUP_MISSES; i++) {
    lim.ask("a", t0 + i * 3000);
    lim.missed("a", t0 + i * 3000);
  }
  assert.throws(() => lim.ask("a", t0 + 61_000), (e: unknown) => e instanceof MemberError && e.status === 429, "20 misses: wait");
  lim.ask("b", t0 + 61_000);
  lim.ask("a", t0 + LOOKUP_MISS_WINDOW_MS + 60_000);
  const fast = new LookupLimiter();
  for (let i = 0; i < LOOKUP_PER_MINUTE; i++) fast.ask("a", t0 + i);
  assert.throws(() => fast.ask("a", t0 + 100), (e: unknown) => e instanceof MemberError && e.status === 429, "30 a minute");
  fast.ask("a", t0 + 60_001);
});

test("SDK 0.34.1: setAttention keeps a whole-number count", async () => {
  let got: unknown;
  const core = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.url === "/internal/attention") got = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      res.end("{}");
    });
  });
  await new Promise<void>((r) => core.listen(0, "127.0.0.1", r));
  try {
    const bg = createBarGames({ gameId: "houseitems", coreUrl: `http://127.0.0.1:${(core.address() as AddressInfo).port}`, token: "test-token" });
    await bg.setAttention([
      { level: "warn", message: "3 items still out at closing", count: 3, actionPath: "/desk" },
      { level: "info", message: "half", count: 1.5 },
      { level: "info", message: "none", count: 0 },
    ]);
    assert.deepEqual(got, {
      items: [
        { level: "warn", message: "3 items still out at closing", actionPath: "/desk", count: 3 },
        { level: "info", message: "half" },
        { level: "info", message: "none" },
      ],
    });
  } finally {
    core.close();
  }
});
