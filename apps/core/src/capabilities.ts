// Box 0.42.3: what the box can do right now, in one place, so every admin page (and the
// games, through bg.captions.target()) agrees on when to show a feature's controls.
//
// A feature has providers (hardware or plugins that supply it: a USB mic, a sound output)
// and consumers (apps that use it: Captions hears the mic and shows captions). Pages show a
// feature's controls when both sides are there, a hint when only one is, nothing otherwise.

import type { InstalledGame } from "./state.js";

export interface AppRef {
  id: string;
  name: string;
  enabled: boolean;
  /** The venue allowed it (Settings → Connected devices). Always true for features with no approval. */
  approved: boolean;
}

export interface Capabilities {
  /** Apps that hear the microphone (manifest audio.listen); inputs = microphones the box has; muted (box 0.43.0) = staff switched the mic off. */
  listen: { apps: AppRef[]; inputs: number; ready: boolean; muted: boolean };
  /**
   * Apps that show captions (captions.show); ready = one is on and allowed (and a mic can feed
   * it): show the captions controls. off = staff switched captions off; on = ready, not off,
   * and the mic isn't muted: captions really can appear now.
   */
  captions: { apps: AppRef[]; ready: boolean; off: boolean; on: boolean };
  /** Games whose hosts can turn captions on for their room (captions.follow). */
  captionRooms: { apps: AppRef[] };
  /** Apps that play sound (audio.play); outputs = where the box can play it. */
  sound: { apps: AppRef[]; outputs: number };
}

const ref = (g: InstalledGame, approved: boolean): AppRef => ({ id: g.id, name: g.manifest.name, enabled: g.enabled, approved });
const live = (a: AppRef) => a.enabled && a.approved;

/** games: apps only (integrations left out). inputs/outputs: the broker's counts (undefined: it didn't answer). */
export function capabilitiesOf(games: InstalledGame[], hw: { inputs?: number; outputs?: number; micMuted?: boolean }, captionsOff = false): Capabilities {
  const listen = games.filter((g) => g.manifest.audio?.listen).map((g) => ref(g, Boolean(g.listenApproved)));
  const captions = games.filter((g) => g.manifest.captions?.show).map((g) => ref(g, Boolean(g.captionsApproved)));
  const inputs = hw.inputs ?? 0;
  // Captions need an app that may show them. A captioning app usually hears the mic too, so
  // it needs a microphone; one that only shows captions (from another source) doesn't.
  const captionsReady = games.some((g) => g.manifest.captions?.show && g.enabled && g.captionsApproved && (!g.manifest.audio?.listen || (g.listenApproved && (hw.inputs === undefined || inputs > 0))));
  const muted = Boolean(hw.micMuted);
  const usesMic = games.some((g) => g.manifest.captions?.show && g.manifest.audio?.listen && g.enabled && g.captionsApproved);
  return {
    listen: { apps: listen, inputs, ready: listen.some(live) && inputs > 0, muted },
    captions: { apps: captions, ready: captionsReady, off: captionsOff, on: captionsReady && !captionsOff && !(muted && usesMic) },
    captionRooms: { apps: games.filter((g) => g.manifest.captions?.follow).map((g) => ref(g, true)) },
    sound: { apps: games.filter((g) => g.manifest.audio?.play).map((g) => ref(g, true)), outputs: hw.outputs ?? 0 },
  };
}
