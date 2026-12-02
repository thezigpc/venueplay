import { validateManifest, type GameManifest } from "@bargames/sdk";
import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilitiesOf } from "./capabilities.js";
import type { InstalledGame } from "./state.js";

function manifest(extra: Record<string, unknown> = {}): GameManifest {
  const r = validateManifest({ id: "xapp", name: "X", kind: "app", version: "0.1.0", image: "x/x:0.1.0", port: 3000, sdk: { version: "0.29.3", level: 1 }, routes: { player: "/" }, ...extra });
  if (!r.ok) throw new Error(r.errors.join("; "));
  return r.manifest;
}
const game = (id: string, m: GameManifest, extra: Partial<InstalledGame> = {}) => ({ id, manifest: m, enabled: true, ...extra }) as InstalledGame;

test("box 0.42.3: captions are ready only with a captioning app that's on, allowed, and has a mic", () => {
  const cc = (extra: Partial<InstalledGame> = {}) => game("captions", manifest({ name: "Captions", audio: { listen: true }, captions: { show: true } }), { listenApproved: true, captionsApproved: true, ...extra });
  const bingo = game("bingo", manifest({ name: "Bingo", captions: { follow: true } }));

  // Nothing installed: no controls anywhere.
  const none = capabilitiesOf([bingo], { inputs: 1, outputs: 2 });
  assert.deepEqual([none.captions.apps, none.captions.ready, none.captionRooms.apps.map((a) => a.id)], [[], false, ["bingo"]]);

  assert.equal(capabilitiesOf([cc(), bingo], { inputs: 1 }).captions.ready, true);
  assert.equal(capabilitiesOf([cc({ enabled: false })], { inputs: 1 }).captions.ready, false, "app off");
  assert.equal(capabilitiesOf([cc({ captionsApproved: false })], { inputs: 1 }).captions.ready, false, "not allowed to show");
  assert.equal(capabilitiesOf([cc({ listenApproved: false })], { inputs: 1 }).captions.ready, false, "not allowed to hear");
  assert.equal(capabilitiesOf([cc()], { inputs: 0 }).captions.ready, false, "no microphone");
  assert.equal(capabilitiesOf([cc()], {}).captions.ready, true, "broker not answering: don't hide the controls");

  const l = capabilitiesOf([cc({ captionsApproved: false })], { inputs: 2 });
  assert.deepEqual([l.listen.ready, l.listen.inputs, l.captions.apps[0]], [true, 2, { id: "captions", name: "Captions", enabled: true, approved: false }]);
});

test("box 0.43.0: captions are 'on' only when not switched off and the mic isn't muted", () => {
  const cc = game("captions", manifest({ name: "Captions", audio: { listen: true }, captions: { show: true } }), { listenApproved: true, captionsApproved: true });
  const c = (hw: { inputs?: number; micMuted?: boolean }, off = false) => capabilitiesOf([cc], hw, off);
  assert.deepEqual([c({ inputs: 1 }).captions.on, c({ inputs: 1 }, true).captions.on, c({ inputs: 1, micMuted: true }).captions.on], [true, false, false]);
  assert.equal(c({ inputs: 1, micMuted: true }).captions.ready, true, "controls stay (to switch the mic back on)");
  assert.equal(c({ inputs: 1, micMuted: true }).listen.muted, true);
});
