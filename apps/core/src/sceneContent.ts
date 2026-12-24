// Box 0.54.0: native scenes (docs/NATIVE-CLIENTS.md). Works out, for something the box is
// about to show on TVs, where the same thing is as a scene document: the app's manifest
// `routes.scene` (or a view's `scene`), or the box's own idle scene. The broker hands it to TV
// apps that have no browser (the Venuebox Roku app).

import { roomFromTableUrl, SCENE_IDLE_PATH, scenePath, type GameManifest } from "@bargames/sdk";

/** Where a page's scene document is: a path on the venue's hostname. */
export interface SceneRef {
  /** The venue hostname the path is served on (the broker checks the link through it). */
  host: string;
  /** "/menu/tv.json": the app's prefix and its scene route. */
  path: string;
  /** The app or game whose scene it is; absent for the box's idle scene. */
  app?: string;
  room?: string;
}

export interface SceneGame {
  id: string;
  enabled: boolean;
  manifest: Pick<GameManifest, "routes" | "views">;
  /** The game's public address ("https://play.example.com/menu"). */
  publicUrl?: string;
}

interface Content {
  kind?: unknown;
  url?: unknown;
  view?: unknown;
}

/**
 * The scene for `content`, or undefined when it has none. Only apps served under a path of the
 * venue's hostname have one: a TV asks the box by its IP address, where the path alone has to
 * say which app is meant.
 */
export function sceneFor(content: unknown, games: SceneGame[], playUrl?: string): SceneRef | undefined {
  const c = (content ?? {}) as Content;
  if (c.kind !== "url" && c.kind !== "idle") return undefined;
  const url = typeof c.url === "string" ? c.url : undefined;
  if (c.kind === "idle" && (!url || url.startsWith("data:"))) {
    try {
      return playUrl ? { host: new URL(playUrl).host, path: SCENE_IDLE_PATH } : undefined;
    } catch {
      return undefined;
    }
  }
  if (!url) return undefined;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  const view = c.view && typeof c.view === "object" ? (c.view as { app?: unknown; id?: unknown }) : undefined;
  for (const g of games) {
    if (!g.enabled || !g.publicUrl) continue;
    let base: URL;
    try {
      base = new URL(g.publicUrl);
    } catch {
      continue;
    }
    const prefix = base.pathname.replace(/\/$/, "");
    if (!prefix || u.origin !== base.origin || !u.pathname.startsWith(`${prefix}/`)) continue;
    const rest = u.pathname.slice(prefix.length) + u.search;
    const ref = (path: string, room?: string): SceneRef => ({ host: base.host, path: prefix + path, app: g.id, ...(room ? { room } : {}) });
    if (view?.app === g.id) {
      const v = g.manifest.views?.find((x) => x.id === view.id);
      return v?.scene ? ref(v.scene) : undefined;
    }
    const { table, scene } = g.manifest.routes;
    if (!table || !scene) return undefined;
    if (table.includes("{code}")) {
      const room = roomFromTableUrl(g.manifest, rest);
      const path = room && scenePath(g.manifest, room);
      return path ? ref(path, room) : undefined;
    }
    // An app's TV page, maybe with more in its query ("/tv?stage=2"): the scene keeps that.
    if (rest === table) return ref(scene);
    const more = rest.startsWith(table) && (rest[table.length] === "?" || rest[table.length] === "&") ? rest.slice(table.length + 1) : undefined;
    return more ? ref(scene + (scene.includes("?") ? "&" : "?") + more) : undefined;
  }
  return undefined;
}

/** True when the app has any scene to change (manifest routes.scene or a view's scene). */
export const hasScene = (m: Pick<GameManifest, "routes" | "views">): boolean => Boolean(m.routes.scene || m.views?.some((v) => v.scene));
