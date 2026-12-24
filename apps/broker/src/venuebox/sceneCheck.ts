// Box 0.54.0: before a TV app is sent to a native scene, the broker asks for the scene itself,
// through the box's own gateway (its loopback port, by the venue's hostname). A TV follows
// redirects and would carry its screen cookie along, so a scene link has to answer 200 with
// a scene directly; anything else is refused here and staff are told why.

import { request } from "node:http";
import type { SceneRef } from "../types.js";

const MAX_BYTES = 256 * 1024;

export interface SceneAnswer {
  status: number;
  body: string;
}

/** GET the scene through the gateway on this box (node:http: fetch drops a custom Host). */
export function fetchScene(scene: SceneRef, port: number, timeoutMs = 4000): Promise<SceneAnswer> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: scene.path, method: "GET", headers: { host: scene.host, accept: "application/json" }, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BYTES) return void req.destroy(new Error("larger than 256 KB"));
        chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("no answer in time")));
    req.on("error", reject);
    req.end();
  });
}

/** Why this answer isn't a scene a TV can be sent to, or undefined when it is. */
export function sceneProblem(a: SceneAnswer): string | undefined {
  if (a.status >= 300 && a.status < 400) return "its link redirects (a scene link has to answer directly)";
  if (a.status !== 200) return `its link answers ${a.status}`;
  let doc: unknown;
  try {
    doc = JSON.parse(a.body);
  } catch {
    return "its link doesn't answer with JSON";
  }
  const d = doc as { v?: unknown; slides?: unknown };
  if (!d || typeof d !== "object" || d.v !== 1) return 'it isn\'t a scene this box knows ("v": 1)';
  if (!Array.isArray(d.slides) || !d.slides.length) return "it has no slides";
  return undefined;
}

export const sceneChecker =
  (port: number) =>
  async (scene: SceneRef): Promise<string | undefined> => {
    try {
      return sceneProblem(await fetchScene(scene, port));
    } catch (err) {
      return `the box got no answer from it (${(err as Error).message})`;
    }
  };
