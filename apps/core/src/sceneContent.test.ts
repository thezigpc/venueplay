import assert from "node:assert/strict";
import { test } from "node:test";
import { hasScene, sceneFor, type SceneGame } from "./sceneContent.js";

const menu: SceneGame = { id: "menu", enabled: true, publicUrl: "https://play.example.com/menu", manifest: { routes: { player: "/", table: "/tv", scene: "/tv.json" }, views: [{ id: "specials", name: "Specials", path: "/specials", scene: "/specials.json" }, { id: "plain", name: "Plain", path: "/plain" }] } };
const trivia: SceneGame = { id: "trivia", enabled: true, publicUrl: "https://play.example.com/trivia", manifest: { routes: { player: "/", table: "/room/{code}?role=table", scene: "/room/{code}/scene.json" } } };
const bingo: SceneGame = { id: "bingo", enabled: true, publicUrl: "https://play.example.com/bingo", manifest: { routes: { player: "/", table: "/join/{code}?as=table" } } };
const ownHost: SceneGame = { id: "pool", enabled: true, publicUrl: "https://pool.example.com", manifest: { routes: { player: "/", table: "/tv", scene: "/tv.json" } } };
const games = [menu, trivia, bingo, ownHost];
const play = "https://play.example.com";

test("box 0.54.0: where a shown page is as a native scene", () => {
  assert.deepEqual(sceneFor({ kind: "url", url: "https://play.example.com/menu/tv" }, games, play), { host: "play.example.com", path: "/menu/tv.json", app: "menu" });
  assert.deepEqual(sceneFor({ kind: "idle", url: "https://play.example.com/menu/tv" }, games, play), { host: "play.example.com", path: "/menu/tv.json", app: "menu" }, "a menu as the idle screen");
  assert.deepEqual(sceneFor({ kind: "url", url: "https://play.example.com/menu/tv?stage=2" }, games, play)?.path, "/menu/tv.json?stage=2", "the page's own query is kept");
  assert.deepEqual(sceneFor({ kind: "url", url: "https://play.example.com/trivia/room/AB12?role=table" }, games, play), { host: "play.example.com", path: "/trivia/room/AB12/scene.json", app: "trivia", room: "AB12" });
  assert.deepEqual(sceneFor({ kind: "url", url: "https://play.example.com/menu/specials", view: { app: "menu", id: "specials" } }, games, play)?.path, "/menu/specials.json");
  assert.equal(sceneFor({ kind: "url", url: "https://play.example.com/menu/plain", view: { app: "menu", id: "plain" } }, games, play), undefined);
  assert.equal(sceneFor({ kind: "url", url: "https://play.example.com/bingo/join/AB12?as=table" }, games, play), undefined, "no routes.scene");
  assert.equal(sceneFor({ kind: "url", url: "https://play.example.com/menu/" }, games, play), undefined, "not the TV page");
  assert.equal(sceneFor({ kind: "url", url: "https://pool.example.com/tv" }, games, play), undefined, "an app on its own hostname has no path a TV can ask by IP");
  assert.equal(sceneFor({ kind: "url", url: "https://play.example.com/menu/tv" }, [{ ...menu, enabled: false }], play), undefined);
  assert.deepEqual(sceneFor({ kind: "idle", url: "data:text/html,x" }, games, play), { host: "play.example.com", path: "/__bargames/idle-scene.json" });
  assert.equal(sceneFor({ kind: "idle", url: "data:text/html,x" }, games, undefined), undefined);
  assert.equal(sceneFor({ kind: "off" }, games, play), undefined);
  assert.equal(sceneFor({ kind: "external", provider: "movies", app: "video" }, games, play), undefined);
  assert.ok(hasScene(menu.manifest) && hasScene(trivia.manifest) && !hasScene(bingo.manifest));
  assert.ok(hasScene({ routes: { player: "/" }, views: [{ id: "a", name: "A", path: "/a", scene: "/a.json" }] }));
});
