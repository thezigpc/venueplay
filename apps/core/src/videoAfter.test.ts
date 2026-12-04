import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "@bargames/common";
import { VideoAfter, type BrokerContent, type VideoChoice } from "./videoAfter.js";

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const FILM: BrokerContent = { kind: "external", app: "video", provider: "movies", title: "A film" };
const PAGE: BrokerContent = { kind: "url", url: "http://bingo.test/table/AB", title: "Bingo" };

function setup(first: BrokerContent | undefined = PAGE) {
  const tvs = new Map<string, BrokerContent | undefined>([["tv1", first]]);
  const player = { state: "playing" as string | undefined };
  const choice: { is: VideoChoice } = { is: { kind: "previous" } };
  const shown: unknown[] = [];
  const after = new VideoAfter({
    content: async (id) => tvs.get(id),
    status: async () => (player.state ? { state: player.state } : undefined),
    show: async (ids, content) => {
      shown.push(content);
      for (const id of ids) tvs.set(id, content as BrokerContent);
    },
    choice: async () => choice.is,
    log: createLogger("test", "error"),
    graceMs: 10,
  });
  /** What core does around a play that works. */
  const play = async (id = "tv1") => {
    await after.started(id);
    tvs.set(id, FILM);
    player.state = "playing";
    after.playing(id);
  };
  return { after, tvs, player, choice, shown, play };
}

test("videoafter: the previous page comes back after the app stops its video", async () => {
  const { after, shown, play } = setup();
  await play();
  after.stopped("tv1");
  await wait();
  assert.deepEqual(shown, [PAGE]);
  await after.sweep();
  assert.equal(shown.length, 1, "returned once");
});

test("videoafter: two stopped reads return the TV; one bad read doesn't, and an unreadable player waits", async () => {
  const { after, player, shown, play } = setup();
  await play();
  player.state = "error";
  await after.sweep();
  player.state = "playing";
  await after.sweep();
  player.state = "stopped";
  await after.sweep();
  player.state = undefined;
  await after.sweep();
  await wait();
  assert.deepEqual(shown, []);
  player.state = "stopped";
  await after.sweep();
  await wait();
  assert.deepEqual(shown, [PAGE]);
});

test("videoafter: the next video in the grace time keeps the TV, and keeps the first 'before'", async () => {
  const { after, shown, play } = setup();
  await play();
  after.stopped("tv1");
  await play();
  await wait();
  assert.deepEqual(shown, []);
  after.stopped("tv1");
  await wait();
  assert.deepEqual(shown, [PAGE]);
});

test("videoafter: whatever else took the TV wins, and is forgotten", async () => {
  const { after, tvs, player, shown, play } = setup();
  await play();
  after.stopped("tv1");
  tvs.set("tv1", { kind: "idle" });
  await wait();
  assert.deepEqual(shown, []);
  tvs.set("tv1", FILM);
  player.state = "stopped";
  await after.sweep();
  await after.sweep();
  await wait();
  assert.deepEqual(shown, [], "forgotten");
});

test("videoafter: nothing from the box before = the box lets go; so does a TV that ran its own app", async () => {
  for (const before of [undefined, { kind: "off" }, { kind: "external", app: "Netflix", provider: "remote" }]) {
    const { after, tvs, shown, play } = setup();
    tvs.set("tv1", before);
    await play();
    after.stopped("tv1");
    await wait();
    assert.deepEqual(shown, [{ kind: "off" }]);
  }
});

test("videoafter: a chosen page replaces the previous one", async () => {
  const { after, choice, shown, play } = setup();
  choice.is = { kind: "show", content: { kind: "idle" }, to: "idle" };
  await play();
  after.stopped("tv1");
  await wait();
  assert.deepEqual(shown, [{ kind: "idle" }]);
});

test("videoafter: a play that fails is forgotten; one over a playing video keeps the 'before'", async () => {
  const a = setup();
  await a.after.started("tv1");
  a.after.failed("tv1");
  a.after.stopped("tv1");
  await wait();
  assert.deepEqual(a.shown, []);

  const b = setup();
  await b.play();
  b.after.stopped("tv1");
  await b.after.started("tv1");
  b.after.failed("tv1");
  await wait();
  assert.deepEqual(b.shown, [PAGE], "the stopped film still ends");
});

test("videoafter: a video still being handed over isn't judged", async () => {
  const { after, tvs, player, shown } = setup();
  await after.started("tv1");
  player.state = "stopped";
  await after.sweep(); // the TV still shows the page: must not be forgotten
  tvs.set("tv1", FILM);
  await after.sweep();
  await after.sweep();
  await wait();
  assert.deepEqual(shown, []);
  after.playing("tv1");
  after.stopped("tv1");
  await wait();
  assert.deepEqual(shown, [PAGE]);
});

test("videoafter: a staff pick marks the TV as the app's first; keep remembers the page, also for a second pick during a film", async () => {
  const { after, tvs, shown, play } = setup();
  const APP: BrokerContent = { kind: "external", app: "movies", provider: "movies" };
  await after.keep("tv1");
  tvs.set("tv1", APP);
  assert.equal(after.tracking("tv1"), false);
  await play();
  assert.equal(after.tracking("tv1"), true);
  // A second pick while the film plays: the sweep must not lose the page from before the first.
  await after.keep("tv1");
  tvs.set("tv1", APP);
  await after.sweep();
  await play();
  after.stopped("tv1");
  await wait();
  assert.deepEqual(shown, [PAGE]);
  assert.equal(after.tracking("tv1"), false);
});

test("videoafter: without keep, a TV marked as an app's before the play is let go", async () => {
  const { after, tvs, shown, play } = setup();
  tvs.set("tv1", { kind: "external", app: "movies", provider: "movies" });
  await play();
  after.stopped("tv1");
  await wait();
  assert.deepEqual(shown, [{ kind: "off" }]);
});
