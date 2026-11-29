import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "@bargames/common";
import { VideoWatch, type VideoDisplay } from "./videoWatch.js";

const H = 60 * 60_000;

function setup(status: () => { state: string; position?: number } | undefined) {
  const displays: VideoDisplay[] = [
    { id: "tv1", content: { kind: "external", app: "video", provider: "movies", title: "A film" } },
    { id: "tv2", content: { kind: "external", app: "Netflix", provider: "remote" } },
    { id: "tv3", content: { kind: "idle" } },
  ];
  const t = { now: 0 };
  const done: string[] = [];
  const after = { kind: "off" as "off" | "idle" };
  const watch = new VideoWatch({
    displays: async () => displays,
    status: async () => status(),
    stop: async (id) => void done.push(`stop:${id}`),
    show: async (ids) => {
      done.push(`${after.kind}:${ids.join(",")}`);
      for (const d of displays) if (ids.includes(d.id)) d.content = { kind: "idle" };
    },
    after: async () => ({ kind: after.kind }),
    log: createLogger("test", "error"),
    now: () => t.now,
  });
  return { watch, t, done, displays, after };
}

test("videowatch: a paused video ends after two hours, and only that TV", async () => {
  const { watch, t, done } = setup(() => ({ state: "paused", position: 600 }));
  await watch.sweep();
  t.now = 1.9 * H;
  await watch.sweep();
  assert.deepEqual(done, []);
  t.now = 2 * H;
  await watch.sweep();
  assert.deepEqual(done, ["stop:tv1", "off:tv1"]);
  t.now = 5 * H;
  await watch.sweep();
  assert.equal(done.length, 2, "a TV the box let go of is left alone");
});

test("videowatch: the venue can choose the idle screen; playing the same film again starts the count again", async () => {
  const { watch, t, done, after } = setup(() => ({ state: "playing" }));
  after.kind = "idle";
  await watch.sweep();
  t.now = 4 * H;
  watch.started("tv1");
  await watch.sweep();
  t.now = 8.5 * H;
  await watch.sweep();
  assert.deepEqual(done, [], "4.5 hours into the second showing");
  t.now = 9 * H;
  await watch.sweep();
  assert.deepEqual(done, ["stop:tv1", "idle:tv1"]);
});

test("videowatch: a video that keeps moving is never ended; one stuck at a second is", async () => {
  let pos = 0;
  let moving = true;
  const { watch, t, done } = setup(() => ({ state: "playing", position: moving ? (pos += 300) : pos }));
  for (t.now = 0; t.now <= 4 * H; t.now += H / 2) await watch.sweep();
  assert.deepEqual(done, []);
  moving = false;
  for (; t.now <= 6 * H; t.now += H / 2) await watch.sweep();
  assert.deepEqual(done, ["stop:tv1", "off:tv1"]);
});

test("videowatch: stopped counts from when it was first seen; a new title starts again", async () => {
  const { watch, t, done, displays } = setup(() => ({ state: "stopped" }));
  await watch.sweep();
  t.now = 1.5 * H;
  displays[0].content = { kind: "external", app: "video", provider: "movies", title: "Another film" };
  await watch.sweep();
  t.now = 3 * H;
  await watch.sweep();
  assert.deepEqual(done, [], "1.5 hours into the second film");
  t.now = 3.5 * H;
  await watch.sweep();
  assert.deepEqual(done, ["stop:tv1", "off:tv1"]);
});

test("videowatch: playing with no position gets five hours; an unreadable player is left alone", async () => {
  let st: { state: string; position?: number } | undefined = { state: "playing" };
  const { watch, t, done } = setup(() => st);
  await watch.sweep();
  t.now = 4.9 * H;
  await watch.sweep();
  assert.deepEqual(done, []);
  st = undefined;
  t.now = 9 * H;
  await watch.sweep();
  assert.deepEqual(done, [], "couldn't ask: decide next time");
  st = { state: "playing" };
  await watch.sweep();
  assert.deepEqual(done, ["stop:tv1", "off:tv1"]);
});
