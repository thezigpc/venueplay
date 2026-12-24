import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { checkScene, sceneEtag, sceneForWire, scenePath, scenePicture, sceneQr, sceneTable, SCENE_MAX_ITEMS, validateManifest, type SceneDocument } from "./index.js";
import { createBarGames } from "./server.js";

const base = { id: "menu", name: "Menu", kind: "app", version: "1.0.0", image: "ghcr.io/acme/menu:1.0.0", port: 3000, sdk: { version: "0.35.0", level: 2 }, routes: { player: "/", table: "/tv" } };

test("SDK 0.35.0: manifest routes.scene and views[].scene", () => {
  const ok = validateManifest({ ...base, routes: { ...base.routes, scene: "/tv.json?x=1" }, views: [{ id: "specials", name: "Specials", path: "/specials", scene: "/specials.json" }, { id: "counter", name: "Counter", path: "/counter", touch: true, scene: "/counter.json" }] });
  assert.ok(ok.ok, JSON.stringify(ok));
  assert.equal(ok.manifest.routes.scene, "/tv.json?x=1");
  assert.equal(ok.manifest.views?.[0].scene, "/specials.json");
  assert.equal(ok.manifest.views?.[1].scene, undefined, "a touch-only page has no scene");
  assert.equal(scenePath(ok.manifest), "/tv.json?x=1");
  assert.ok(!validateManifest({ ...base, routes: { ...base.routes, scene: "tv.json" } }).ok);
  assert.ok(!validateManifest({ ...base, routes: { ...base.routes, scene: "//evil/x" } }).ok);
  const noTable = validateManifest({ ...base, routes: { player: "/", scene: "/tv.json" } });
  assert.ok(noTable.ok && noTable.manifest.routes.scene === undefined && noTable.warnings.some((w) => w.includes("routes.scene")));
  const game = { ...base, kind: "game", routes: { player: "/", table: "/room/{code}?role=table", scene: "/room/{code}/scene.json" } };
  const g = validateManifest(game);
  assert.ok(g.ok, JSON.stringify(g));
  assert.equal(scenePath(g.manifest, "AB 12"), "/room/AB%2012/scene.json");
  assert.equal(scenePath(g.manifest), undefined);
  assert.ok(!validateManifest({ ...game, routes: { ...game.routes, scene: "/scene.json" } }).ok, "{code} in one, not the other");
});

test("SDK 0.35.0: checkScene", () => {
  const good: SceneDocument = {
    v: 1,
    refresh: 15,
    overlay: [sceneQr("https://play.example.com", { x: 1700, y: 860, size: 180 })],
    slides: [
      {
        seconds: 12,
        items: [
          { type: "text", text: "Happy hour", x: 100, y: 80, size: 110, bold: true, color: "#f2b33d" },
          { type: "rect", x: 0, y: 0, w: 10, h: 10, color: "#fff" },
          { type: "image", url: "slides/a.jpg", x: 0, y: 0, w: 100, h: 100, fit: "cover" },
          { type: "countdown", seconds: 42, x: 0, y: 0 },
          { type: "progress", x: 0, y: 0, w: 100, h: 10, color: "#ffffff", value: 0.2, to: 1, seconds: 100 },
        ],
      },
    ],
  };
  assert.deepEqual(checkScene(good), { ok: true, errors: [], warnings: [] });
  assert.ok(!checkScene({ v: 2, slides: [{ items: [] }] }).ok);
  assert.ok(!checkScene({ v: 1, slides: [] }).ok);
  assert.ok(!checkScene([]).ok);
  const many = checkScene({ v: 1, slides: [{ items: Array.from({ length: SCENE_MAX_ITEMS + 1 }, () => ({ type: "rect", x: 0, y: 0, w: 1, h: 1, color: "#000" })) }] });
  assert.ok(!many.ok && many.errors[0].includes("at most 80"));
  assert.ok(!checkScene({ v: 1, slides: [{ items: [{ type: "text", text: "x".repeat(501), x: 0, y: 0 }] }] }).ok);
  assert.ok(!checkScene({ v: 1, slides: [{ items: [{ type: "image", url: "javascript:alert(1)", x: 0, y: 0, w: 1, h: 1 }] }] }).ok);
  assert.ok(!checkScene({ v: 1, slides: [{ items: [{ type: "countdown", endsAt: 5, x: 0, y: 0 }] }] }).ok, "endsAt never goes out");
  const odd = checkScene({ v: 1, slides: [{ items: [{ type: "sparkle" }, { type: "image", url: "a.svg", x: 0, y: 0, w: 1, h: 1 }] }] });
  assert.ok(odd.ok && odd.warnings.length === 2, "unknown items and SVG are warnings");
  assert.ok(!checkScene({ v: 1, slides: [{ items: [] }] }, "x".repeat(300 * 1024)).ok, "256 KB");
});

test("SDK 0.35.0: countdowns on the wire, the tag, and the layout helpers", () => {
  const doc: SceneDocument = { v: 1, slides: [{ items: [{ type: "countdown", endsAt: 1_000_000 + 90_400, x: 0, y: 0 }] }] };
  const wire = sceneForWire(doc, 1_000_000);
  assert.deepEqual(wire.slides[0].items[0], { type: "countdown", x: 0, y: 0, seconds: 90 });
  assert.ok(checkScene(wire).ok);
  assert.equal(sceneForWire(doc, 9_000_000).slides[0].items[0].type === "countdown" && (sceneForWire(doc, 9_000_000).slides[0].items[0] as { seconds: number }).seconds, 0);
  assert.equal(sceneEtag(doc), sceneEtag(JSON.parse(JSON.stringify(doc))), "the same document, the same tag");
  assert.notEqual(sceneEtag(doc), sceneEtag({ ...doc, refresh: 20 }));
  assert.match(sceneEtag(doc), /^"s[0-9a-f]{16}"$/);

  const pic = scenePicture({ url: "p/1.jpg", caption: "Trivia night", sub: "Thursdays at 8" });
  assert.equal(pic.items.length, 3);
  assert.ok(checkScene({ v: 1, slides: [pic] }).ok);
  const rows = Array.from({ length: 19 }, (_, i) => [`${i + 1}`, `Player ${i + 1}`, `${100 - i}`]);
  const pages = sceneTable({ title: "Standings", columns: [{ label: "#", width: 1 }, { label: "Name", width: 6 }, { label: "Pts", width: 2, align: "right" }], rows });
  assert.equal(pages.length, 3);
  const check = checkScene({ v: 1, slides: pages });
  assert.deepEqual(check.errors, []);
  assert.deepEqual(check.warnings, []);
  assert.ok(pages[0].items.some((i) => i.type === "text" && i.text === "1 / 3"));
  for (const it of pages.flatMap((p) => p.items)) if (it.type === "text") assert.ok(it.x >= 0 && it.x + (it.w ?? 0) <= 1920, "inside the screen");
  const qr = sceneQr("WIFI:T:WPA;S:Bar;P:a b;;", { x: 10, y: 10, size: 300 });
  assert.equal(qr.url, "/__bargames/qr.png?d=WIFI%3AT%3AWPA%3BS%3ABar%3BP%3Aa%20b%3B%3B&s=300");
});

test("SDK 0.35.0: bg.sendScene answers with a tag, then 304", async () => {
  const bg = createBarGames({ gameId: "menu" });
  const doc: SceneDocument = { v: 1, slides: [{ items: [{ type: "countdown", endsAt: Date.now() + 60_000, x: 0, y: 0 }] }] };
  const app = createServer((req, res) => bg.sendScene(req, res, doc));
  await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
  try {
    const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/tv.json`;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    const tag = first.headers.get("etag")!;
    const body = (await first.json()) as SceneDocument;
    const cd = body.slides[0].items[0] as { seconds?: number; endsAt?: number };
    assert.ok(cd.endsAt === undefined && cd.seconds! >= 58 && cd.seconds! <= 60);
    const again = await fetch(url, { headers: { "if-none-match": tag } });
    assert.equal(again.status, 304);
    assert.equal((await fetch(url, { headers: { "if-none-match": '"other"' } })).status, 200);
    await bg.sceneChanged({ room: "AB12" }); // off a box: nothing happens
  } finally {
    app.close();
  }
});

test("SDK 0.35.0: the mock box's scene preview page", async () => {
  const { scenePreviewHtml } = await import("./scenePreview.js");
  const html = scenePreviewHtml('/menu/tv.json?x="1"');
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
  assert.doesNotThrow(() => new Function(script), "the page's script parses");
  assert.ok(script.includes(JSON.stringify('/menu/tv.json?x="1"')), "the link is quoted, not pasted");
  assert.ok(html.includes("Inter-Regular.ttf") && html.includes("Inter-Bold.ttf"));
});
