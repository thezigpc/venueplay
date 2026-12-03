import { JsonStore } from "@bargames/common";
import type { CaptionFrame } from "@bargames/sdk";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BoxCaptions, captionScript, CaptionState, cleanCaption } from "./captions.js";
import { MockDriver } from "./drivers/mock.js";
import { DisplayRegistry, type DisplayRecord } from "./registry.js";

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

/** Just enough DOM to run the caption script. */
function fakePage(place = false) {
  const attrs: Record<string, string> = place ? { "data-bargames-captions": "place" } : {};
  const vars: Record<string, string> = {};
  const nodes: Record<string, { id: string; children: { textContent: string }[]; textContent: string; removed?: boolean }> = {};
  const events: CaptionFrame[] = [];
  const mk = () => {
    const el = {
      id: "",
      style: { cssText: "" },
      children: [] as { textContent: string }[],
      text: "",
      set textContent(v: string) {
        el.text = v;
        if (v === "") el.children = [];
      },
      get textContent(): string {
        return el.children.length ? el.children.map((c) => c.textContent).join("\n") : el.text;
      },
      offsetHeight: 90,
      setAttribute() {},
      appendChild(c: { textContent: string; id?: string }) {
        if (c.id) nodes[c.id] = c as never;
        else el.children.push(c);
      },
      remove() {
        delete nodes[el.id];
      },
    };
    return el;
  };
  const documentElement = { getAttribute: (k: string) => attrs[k] ?? null, style: { setProperty: (k: string, v: string) => (vars[k] = v) }, appendChild: () => undefined };
  const body = { appendChild: (c: { id: string }) => (nodes[c.id] = c as never) };
  const document = { documentElement, body, getElementById: (id: string) => nodes[id] ?? null, createElement: mk };
  const timers: (() => void)[] = [];
  const window = {
    dispatchEvent: (e: { detail: CaptionFrame }) => events.push(e.detail),
    __bgCapT: 0,
  };
  class CustomEvent {
    constructor(
      readonly type: string,
      readonly init: { detail: CaptionFrame },
    ) {}
    get detail() {
      return this.init.detail;
    }
  }
  const run = (frame: CaptionFrame) =>
    new Function("document", "window", "CustomEvent", "setTimeout", "clearTimeout", captionScript(frame))(document, window, CustomEvent, (fn: () => void) => timers.push(fn), () => undefined);
  return { run, nodes, vars, events, fade: () => timers.at(-1)?.() };
}

test("caption script: draws the last 2 lines (or 1 + the partial), sets the height variable, fades", () => {
  const p = fakePage();
  p.run({ lines: ["B 12"], at: 1 });
  assert.equal(p.nodes["bargames-captions"]?.textContent, "B 12");
  assert.equal(p.vars["--bargames-caption-bottom"], "90px");
  p.run({ lines: ["B 12", "O 71", "N 40"], partial: "I 2", at: 2 });
  assert.equal(p.nodes["bargames-captions"]?.textContent, "N 40\nI 2");
  assert.equal(p.events.length, 2, "the event fires for every frame");
  p.fade();
  assert.equal(p.nodes["bargames-captions"], undefined);
  assert.equal(p.vars["--bargames-caption-bottom"], "0px");
  p.run({ lines: ["G 50"], at: 3 });
  p.run({ lines: [], clear: true, at: 4 });
  assert.equal(p.nodes["bargames-captions"], undefined);
});

test("caption script: a page that places captions gets the event and no bar", () => {
  const p = fakePage(true);
  p.run({ lines: ["B 12"], at: 1 });
  assert.equal(p.nodes["bargames-captions"], undefined);
  assert.deepEqual(p.events, [{ lines: ["B 12"], at: 1 }]);
});

test("caption text: one line, no control characters, 300 at most; </script> stays text", () => {
  assert.equal(cleanCaption("  B\n12\t\u0007 "), "B 12");
  assert.equal(cleanCaption(42), "");
  assert.equal(cleanCaption("x".repeat(400)).length, 300);
  const s = captionScript({ lines: ['"); alert(1); ("'], at: 1 });
  assert.ok(s.includes(JSON.stringify('"); alert(1); ("')));
});

test("caption state: finals keep 2 lines, a partial replaces the line in progress, fades by itself", async () => {
  let cleared = 0;
  const st = new CaptionState(() => cleared++, 40);
  st.update("B 12", true);
  st.update("O", false);
  // Without `at`: frame() reads the clock again, which can be a millisecond later.
  const { at: _at, ...frame } = st.update("O 7", false);
  assert.deepEqual(frame, { lines: ["B 12"], partial: "O 7" });
  st.update("O 71", true);
  st.update("N 40", true);
  assert.deepEqual(st.frame().lines, ["O 71", "N 40"]);
  await tick(80);
  assert.equal(cleared, 1);
  assert.deepEqual(st.frame().lines, []);
});

test("captions: to every TV showing something, or the listed ones; skips say why", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "bg-cap-"));
  const mock = new MockDriver(3);
  const registry = new DisplayRegistry(new JsonStore<{ displays: DisplayRecord[] }>(path.join(dir, "d.json"), { displays: [] }), new Map([["mock", mock]]));
  await registry.discover();
  await registry.show({ displayIds: ["mock:tv1"] }, { kind: "url", url: "http://x/bingo/table" });
  await registry.show({ displayIds: ["mock:tv2"] }, { kind: "external", provider: "movies", app: "video" });
  const box = new BoxCaptions((f, s, tvs) => registry.caption(f, s, tvs), 50);
  const r = await box.show("B 12", true);
  assert.deepEqual(r, { shown: ["mock:tv1"], skipped: [{ tv: "mock:tv2", reason: "video playing" }] });
  assert.deepEqual(mock.captions.get("mock:tv1")?.lines, ["B 12"]);
  const r2 = await box.show("O 71", false, ["mock:tv1", "mock:tv3", "mock:nope"]);
  assert.deepEqual(r2.skipped, [{ tv: "mock:tv3", reason: "off" }, { tv: "mock:nope", reason: "no such TV" }]);
  await registry.show({ displayIds: ["mock:tv3"] }, { kind: "external", provider: "roku", app: "12" });
  assert.deepEqual((await registry.caption({ lines: ["x"], at: 0 }, "", ["mock:tv3"])).skipped, [{ tv: "mock:tv3", reason: "TV app showing" }], "box 0.41.1");
  assert.equal(mock.captions.get("mock:tv1")?.partial, "O 71");
  assert.deepEqual(await box.show("   ", true), r2, "empty text: nothing sent");
  await tick(120);
  assert.equal(mock.captions.get("mock:tv1")?.clear, true, "faded: the TVs were told to clear");
  box.stop();
});

test("box 0.42.0: the venue's style (caps, size) on the bar; TVs that drop out of the caption TVs are cleared", async () => {
  const p = fakePage();
  p.run({ lines: ["B 12"], at: 1, style: { caps: true, size: "large" } });
  const st = (p.nodes["bargames-captions"] as unknown as { style: Record<string, string> }).style;
  assert.deepEqual([st.textTransform, st.fontSize], ["uppercase", "clamp(31px,4.62vw,101px)"]);
  p.run({ lines: ["B 12"], at: 2 });
  assert.deepEqual([st.textTransform, st.fontSize], ["none", "clamp(22px,3.30vw,72px)"]);

  const draws: { tvs?: string[]; clear?: boolean; style?: unknown }[] = [];
  const box = new BoxCaptions(async (f, _s, tvs) => (draws.push({ tvs, clear: f.clear, style: f.style }), { shown: tvs ?? [], skipped: [] }), 50);
  await box.show("one", true, ["a", "b"], { caps: true });
  await box.show("two", true, ["b"], { caps: true });
  assert.deepEqual(draws, [
    { tvs: ["a", "b"], clear: undefined, style: { caps: true } },
    { tvs: ["a"], clear: true, style: undefined },
    { tvs: ["b"], clear: undefined, style: { caps: true } },
  ]);
  box.stop();
});
