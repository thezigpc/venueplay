// Box 0.54.0: what the gateway itself gives a TV app that draws native scenes (the Venuebox
// Roku app): the venue's idle screen as a scene document, and QR codes as PNG pictures.
// Contract: docs/NATIVE-CLIENTS.md "Native scenes".

import { SCENE_HEIGHT, SCENE_QR_PATH, SCENE_WIDTH, sceneQr, wifiQrPayload, type SceneDocument, type SceneItem, type VenueInfo } from "@bargames/sdk";
import QRCode from "qrcode";

/** A QR code as a PNG: black on white with a quiet border, `size` pixels square (64-1024). */
export async function qrPng(text: string, size: number): Promise<Buffer> {
  const width = Math.max(64, Math.min(1024, Math.round(size) || 360));
  return QRCode.toBuffer(text, { type: "png", width, margin: 2, errorCorrectionLevel: "M" });
}

/** `?d=<text>&s=<pixels>` of a QR request, or undefined when there's nothing to draw. */
export function qrRequest(url: URL): { text: string; size: number } | undefined {
  if (url.pathname !== SCENE_QR_PATH) return undefined;
  const text = url.searchParams.get("d") ?? "";
  if (!text || text.length > 500) return undefined;
  return { text, size: Number(url.searchParams.get("s")) || 360 };
}

const hex = (c: string | undefined, fallback: string) => (c && /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c) ? c : fallback);

/**
 * The idle screen as a scene: the venue's name, "Scan to play" and the Wi-Fi code, and the
 * venue countdown when one runs. Announcements aren't in it: the TV app draws those itself.
 */
export function idleScene(venue: VenueInfo, now = Date.now()): SceneDocument {
  const c = venue.theme.colors;
  const bg = hex(c.background, "#101528");
  const fg = hex(c.text, "#ffffff");
  const accent = hex(c.primary, "#f2b33d");
  const items: SceneItem[] = [{ type: "text", text: venue.name.slice(0, 80), x: 96, y: 110, w: SCENE_WIDTH - 192, size: 120, bold: true, align: "center", color: accent }];
  const cd = venue.countdown && Date.parse(venue.countdown.endsAt) > now ? venue.countdown : undefined;
  if (cd) {
    items.push({ type: "text", text: cd.label.slice(0, 80), x: 96, y: 290, w: SCENE_WIDTH - 192, size: 64, align: "center", color: fg });
    items.push({ type: "countdown", endsAt: Date.parse(cd.endsAt), x: 96, y: 370, w: SCENE_WIDTH - 192, size: 150, bold: true, align: "center", color: fg, format: "m:ss" });
  }
  const codes: { text: string; title: string; sub: string }[] = [];
  if (venue.playUrl) codes.push({ text: venue.playUrl, title: "Scan to play", sub: venue.playUrl.replace(/^https?:\/\//, "").replace(/\/$/, "") });
  if (venue.wifi?.ssid) codes.push({ text: wifiQrPayload(venue.wifi), title: "Wi-Fi", sub: venue.wifi.ssid });
  const size = cd ? 300 : 380;
  const top = cd ? 590 : 380;
  const gap = 240;
  const total = codes.length * size + Math.max(0, codes.length - 1) * gap;
  codes.forEach((q, i) => {
    const x = Math.round((SCENE_WIDTH - total) / 2 + i * (size + gap));
    items.push({ type: "rect", x: x - 16, y: top - 16, w: size + 32, h: size + 32, color: "#ffffff" });
    items.push(sceneQr(q.text, { x, y: top, size }));
    items.push({ type: "text", text: q.title, x: x - 120, y: top + size + 34, w: size + 240, size: 48, bold: true, align: "center", color: fg });
    items.push({ type: "text", text: q.sub.slice(0, 60), x: x - 120, y: Math.min(SCENE_HEIGHT - 60, top + size + 96), w: size + 240, size: 34, align: "center", color: fg });
  });
  return { v: 1, refresh: 30, transition: "none", background: bg, slides: [{ seconds: 3600, items }] };
}
