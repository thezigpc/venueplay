import assert from "node:assert/strict";
import { test } from "node:test";
import { forPages, liveAnnouncement } from "./venue.js";

test("announcement for some TVs: pages only show it on phones; the TV list stays with core (box 0.46.0)", () => {
  const base = { id: "a1", text: "Bingo at 9" };
  assert.deepEqual(forPages(liveAnnouncement(base)), base, "an ordinary one is unchanged");
  const some = liveAnnouncement({ ...base, tvs: ["roku:1"] });
  assert.deepEqual(some?.tvs, ["roku:1"]);
  assert.deepEqual(forPages(some), { ...base, show: "phones" }, "phones and TVs: pages show it on phones only");
  assert.equal(forPages(liveAnnouncement({ ...base, show: "tvs", tvs: ["roku:1"] })), undefined, "TVs only: pages don't show it at all");
  assert.deepEqual(liveAnnouncement({ ...base, show: "phones", tvs: ["roku:1"] }), { ...base, show: "phones" }, "phones only drops the TV list");
  assert.equal(liveAnnouncement({ ...base, tvs: ["roku:1"], until: new Date(Date.now() - 1000).toISOString() }), undefined);
});
