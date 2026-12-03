import assert from "node:assert/strict";
import { test } from "node:test";
import { announcementScript, TvAnnouncer } from "./tvAnnouncement.js";

test("tv announcement: drawn on the chosen TVs, taken off the others, gone when cleared", async () => {
  const calls: { tv: string; script: string }[] = [];
  const separated: string[][] = [];
  const a = new TvAnnouncer({
    overlay: async (tv, script) => (calls.push({ tv, script }), tv === "venuebox:x" ? "this TV can't show it yet" : undefined),
    separate: async (tvs) => void separated.push(tvs),
    repaintMs: 60_000,
  });
  const r = await a.set({ text: "Last call", tvs: ["roku:1", "venuebox:x"], colors: { background: "#ff0000", text: "javascript:x" } });
  assert.deepEqual(r.shown, ["roku:1"]);
  assert.deepEqual(r.skipped, [{ tv: "venuebox:x", reason: "this TV can't show it yet" }]);
  assert.deepEqual(separated, [["roku:1", "venuebox:x"]]);
  assert.ok(calls[0].script.includes('"text":"Last call"') && calls[0].script.includes("#ff0000") && !calls[0].script.includes("javascript:x"), "colors are checked");

  calls.length = 0;
  await a.set({ text: "Bingo at 9", tvs: ["roku:2"] });
  const off = calls.find((c) => c.tv === "roku:1");
  assert.ok(off && off.script.includes("})(null)"), "taken off a TV that's no longer chosen");
  assert.ok(calls.some((c) => c.tv === "roku:2" && c.script.includes("Bingo at 9")));

  calls.length = 0;
  await a.set(null);
  assert.deepEqual(calls.map((c) => c.tv), ["roku:2"]);
  assert.equal(a.state, null);
  assert.deepEqual(separated.at(-1), []);
  assert.equal((await a.set({ text: "old", tvs: ["roku:1"], until: new Date(Date.now() - 1000).toISOString() })).shown.length, 0, "already over");
  a.stop();
});

test("tv announcement: each script differs (so nothing skips a repaint) and escapes the text", () => {
  const x = { text: "</script><b>hi", tvs: ["a"] };
  assert.notEqual(announcementScript(x, 1), announcementScript(x, 2));
  assert.ok(!announcementScript(x, 1).includes("</script>"));
});
