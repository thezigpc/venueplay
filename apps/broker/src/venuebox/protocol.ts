// Venuebox client protocol v1 (docs/NATIVE-CLIENTS.md): apps on TVs and PCs that pair with
// the box and show what it sends. Served by the broker on CLIENT_PORT (default 7210),
// for the venue LAN (never through the Cloudflare tunnel; Tailscale is for management and
// remote support, not a client path).
//
// HTTP (pairing):
//   POST /pair/start   { name, platform, model?, appVersion?, screens: Screen[] }
//                      → { pairingId, code, expiresAt, pollMs }
//   GET  /pair/status?id=<pairingId>
//                      → { status: "pending" } | { status: "approved", deviceId, token, wsPath }
//                        (the token is handed out once) | 404 { status: "expired" }
//   GET  /health       → { ok, box, protocol }
// WebSocket /client: JSON messages; the client's first message is "hello".

export const CLIENT_PROTOCOL = 1;

export interface Screen {
  /** Stable per device (e.g. the OS display id); 1-64 chars. */
  id: string;
  /** "Left HDMI", "DELL U2720Q". */
  name: string;
  w: number;
  h: number;
  hz?: number;
  /** Box 0.36.0: the device has a touchscreen on this screen (staff still switch Touch on). */
  touch?: boolean;
}

/** "scene" (box 0.54.0): the client draws scene documents itself (a TV app with no browser). */
export type Delivery = "native-url" | "hls" | "scene";

/**
 * Box 0.28.0: a client that can play a video link itself (full screen, over the page it was
 * showing) says what it plays. Lower-case names, as Jellyfin uses them: containers
 * "mp4" "mkv" "mov" "webm" "ts" "hls"; video "h264" "hevc" "av1" "vp9"; audio "aac" "mp3"
 * "ac3" "eac3" "dts" "truehd" "opus" "flac". Apps pick direct play or a transcode from it.
 */
export interface VideoCaps {
  containers: string[];
  video: string[];
  audio: string[];
  /** Tallest picture it plays (2160 for 4K). */
  maxHeight?: number;
  /** It can jump to a position (and start part-way). */
  seek: boolean;
  /** Surround audio passed through to the TV/receiver. */
  passthrough?: string[];
  /**
   * Box 0.28.1: picture ranges the device shows correctly, end to end (decoder, display mode
   * and panel): "sdr" "hdr10" "hdr10plus" "hlg" "dovi". Absent: apps guess (SDR to be safe).
   */
  ranges?: string[];
  /** Box 0.29.0: it takes play's `tracks` and the "audio" / "subtitle" ops. */
  tracks?: boolean;
}

/** Box 0.29.0: an audio track or subtitle of the video (types.ts VideoTrack). A subtitle `url` carries the key: never log it. */
export interface Track {
  id: string;
  label: string;
  language?: string;
  /** In the stream: 0-based among tracks of its kind, container order. Absent: not in this stream. */
  index?: number;
  url?: string;
  format?: string;
  forced?: boolean;
  default?: boolean;
}
export interface Tracks {
  audio?: Track[];
  subtitles?: Track[];
  audioId?: string;
  subtitleId?: string | null;
}
/** Box 0.29.0: asked on the device (its remote or menu) that the player can't do itself: the app does it. */
export type RemoteAsk = "next" | "previous" | { audio: string } | { subtitle: string | null };

// ---------------------------------------------------------------- client → box

export interface HelloMsg {
  type: "hello";
  v: number;
  token: string;
  platform: string;
  model?: string;
  appVersion?: string;
  screens: Screen[];
  deliveries: Delivery[];
  /** Box 0.28.0: present when the client plays video links itself. */
  video?: VideoCaps;
  /**
   * Box 0.39.0: Wake-on-LAN. The MACs of the device's physical adapters (wired and Wi-Fi, not
   * virtual), lower-case "aa:bb:cc:dd:ee:ff", at most 8; remembered across runs so an Ethernet
   * port that's unplugged today is still listed. The box keeps the last list and sends the
   * magic packet to all of them when staff press Wake. Leave it out on devices that can't wake.
   */
  wake?: { macs: string[] };
  /**
   * Box 0.29.0: remote keys the client takes as "key" messages (the admin's remote for this
   * screen), from: Up Down Left Right Select Back Home Play Rev Fwd VolumeUp VolumeDown
   * VolumeMute. Play, Rev, Fwd and Back need no declaring while a video plays: the box turns
   * them into video ops itself.
   */
  keys?: string[];
  /**
   * Box 0.40.0: true when the client draws live captions ("caption" messages). Without it
   * the box reports the screen as "client too old" to the app showing captions.
   */
  captions?: boolean;
  /**
   * Box 0.47.0: true when the client draws the venue's announcement bar ("announcement"
   * messages). Without it, staff are told this screen can't show an announcement aimed at it.
   */
  announcements?: boolean;
  /**
   * Box 0.48.0: true when the client also draws that bar over a video it is playing (in a
   * layer above its player). Without it the box doesn't send an announcement to a screen
   * that's playing a video, and tells staff "video playing".
   */
  announcementsOverVideo?: boolean;
  /**
   * Box 0.56.0 (SDK 0.36.0 scenes): `sceneLevel` 2 = it draws level 2 scenes; `effects` =
   * rounded corners, blends and borders are drawn (Roku OS 16+ on a capable device);
   * `screensaver` = minutes until the TV's own screensaver starts, 0 = off (a still scene
   * would be covered; staff switch it off in the TV's settings and the box warns them).
   * Each may come again in a `state` message when it changes.
   */
  sceneLevel?: number;
  effects?: boolean;
  screensaver?: number;
}
/** A screen was plugged in or unplugged (desktop): the full current list. */
export interface ScreensMsg {
  type: "screens";
  screens: Screen[];
}
export interface StateMsg {
  type: "state";
  screen: string;
  /** What it's showing (the URL), or "" when off. */
  showing: string;
  status: "playing" | "loading" | "error" | "off";
  detail?: string;
  /** Box 0.56.0: as in hello, when one changed. */
  effects?: boolean;
  screensaver?: number;
}
export interface PreviewMsg {
  type: "preview";
  requestId: string;
  screen: string;
  /** Base64 JPEG, at most ~200 KB. */
  jpeg?: string;
  error?: string;
}
/** Box 0.28.0: the answer to a "video" message, same requestId. Never put the link in `message`. */
export interface VideoReplyMsg {
  type: "video-reply";
  requestId: string;
  ok: boolean;
  /** unsupported | not-allowed | error */
  reason?: string;
  message?: string;
  /** With op "status" (and allowed with any op): the player's state now. */
  state?: VideoState;
  position?: number;
  duration?: number;
  /** Box 0.29.0: the track ids on now (subtitle null: off). */
  audio?: string;
  subtitle?: string | null;
}
export type VideoState = "loading" | "playing" | "paused" | "stopped" | "error";
/** Box 0.28.0: the player changed by itself (started, ended, failed, staff used the TV's remote). Send at most every few seconds while playing. */
export interface VideoStateMsg {
  type: "video-state";
  screen: string;
  state: VideoState;
  position?: number;
  duration?: number;
  message?: string;
  /** Box 0.29.0: the track ids on now, also after a change made on the device. */
  audio?: string;
  subtitle?: string | null;
}
/** Box 0.29.0: someone asked on the device for something only the app can do (next episode, a track not in this stream). */
export interface VideoRemoteMsg {
  type: "video-remote";
  screen: string;
  action: RemoteAsk;
}
export type ClientMsg = HelloMsg | ScreensMsg | StateMsg | PreviewMsg | VideoReplyMsg | VideoStateMsg | VideoRemoteMsg;

// ---------------------------------------------------------------- box → client

export interface WelcomeMsg {
  type: "welcome";
  v: number;
  deviceId: string;
  /** The name staff gave the device. */
  name: string;
  /** Each screen and the name the box shows for it. */
  screens: { id: string; label: string }[];
}
export interface ShowMsg {
  type: "show";
  screen: string;
  url: string;
  kind: Delivery;
  title?: string;
  /**
   * Box 0.36.0: staff switched Touch on for this screen (TVs page): it's a kiosk people tap.
   * Let touch and taps through, keep it on the venue's own pages (no address bar, no
   * navigation off the box's site), and show the page's own keyboard. Absent/false: a TV
   * nobody touches (ignore input, as before).
   */
  touch?: boolean;
  /**
   * Box 0.36.0: set this cookie in the page's web view for `cookie.url` (the page's origin)
   * BEFORE loading `url`. It tells the venue's apps this is one of the box's screens
   * (bg.screen). Never log its value. A later "cookie" message replaces it.
   */
  cookie?: ScreenCookie;
}

/** Box 0.36.0: a cookie for the web view (Electron session.cookies.set / Android CookieManager). */
export interface ScreenCookie {
  url: string;
  name: string;
  value: string;
  path: string;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Lax";
  /** Unix seconds. */
  expires: number;
}
/**
 * Box 0.28.0: play a video link full screen over the page (play), or control it. The client
 * answers with a video-reply (same requestId) as soon as it has accepted the op: for play,
 * once the player is loading, not when the picture starts. When the video ends or is
 * stopped, the page it was showing comes back. `url` and `poster` carry the media server's
 * key: never log them, store them or report them in "state".showing.
 */
export type VideoMsg =
  | { type: "video"; screen: string; requestId: string; op: "play"; url: string; title: string; mime?: string; poster?: string; startAt?: number; tracks?: Tracks }
  | { type: "video"; screen: string; requestId: string; op: "pause" | "resume" | "stop" | "status" }
  | { type: "video"; screen: string; requestId: string; op: "audio"; id: string }
  | { type: "video"; screen: string; requestId: string; op: "subtitle"; id: string | null }
  | { type: "video"; screen: string; requestId: string; op: "seek"; position: number };
export type BoxMsg =
  | WelcomeMsg
  | ShowMsg
  | VideoMsg
  | { type: "key"; screen: string; key: string }
  /** Box 0.54.0: the scene this screen draws changed: fetch it now (at most once a second). */
  | { type: "scene"; screen: string; changed: true }
  /** Box 0.36.0: a fresh screen cookie for what's showing (set it; don't reload the page). */
  | { type: "cookie"; screen: string; cookie: ScreenCookie }
  | { type: "off"; screen: string }
  /**
   * Box 0.40.0: live captions for this screen (only to clients whose hello said captions).
   * Draw a bar over the bottom of the page: `lines` are finished (show the last 2, or the
   * last 1 plus `partial`, the line in progress, slightly dimmer); `clear` (or no lines and
   * no partial) removes it. Fade it 8 s after the last message. Large, high contrast, the
   * page still visible above it. Never log or store the text. Pages that place captions
   * themselves (<html data-bargames-captions="place">) get a window event
   * "bargames:caption" with { lines, partial?, clear?, at } instead of the bar.
   */
  /** Box 0.42.0: `style` is the venue's caption style (caps: ALL CAPS; size small/medium/large); clients may ignore it. */
  | { type: "caption"; screen: string; lines: string[]; partial?: string; clear?: boolean; style?: { caps?: boolean; size?: "small" | "medium" | "large" } }
  /**
   * Box 0.47.0: an announcement staff aimed at this screen (only to clients whose hello said
   * announcements). Draw a bar across the top (or the bottom when `position` is "bottom") of
   * the screen, over the page: `text` centred, bold, in the colours given (`background`,
   * `text`: hex), until a message with `clear: true`, or its time is up, whichever is first.
   * Box 0.47.1: `remaining` is the seconds left when the message was sent; prefer it to `until`
   * (ISO time), which needs the device's clock to be right. A new message replaces the bar. The
   * same message may arrive again: drawing it twice must change nothing. After every welcome
   * the box sends a clear for each screen nothing is aimed at. Captions sit above a bottom bar.
   */
  | { type: "announcement"; screen: string; text?: string; position?: "top" | "bottom"; until?: string; remaining?: number; colors?: { background?: string; text?: string }; clear?: boolean }
  | { type: "reload"; screen: string }
  | { type: "identify"; screen: string; label: string }
  | { type: "preview"; screen: string; requestId: string }
  | { type: "error"; code: "bad-hello" | "bad-token" | "revoked" | "version"; message: string };

/** WebSocket close codes the box uses. */
export const CLOSE = { badToken: 4401, revoked: 4403, protocol: 4400, replaced: 4409 } as const;

const NAMES = /^[a-z0-9][a-z0-9.+-]{0,23}$/;
const names = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()).filter((x) => NAMES.test(x)))].slice(0, 24) : []);
/** A hello's video abilities, cleaned up; undefined when it can't play anything. */
export function checkVideoCaps(v: unknown): VideoCaps | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const caps: VideoCaps = { containers: names(o.containers), video: names(o.video), audio: names(o.audio), seek: o.seek === true };
  if (!caps.containers.length || !caps.video.length) return undefined;
  const h = Number(o.maxHeight);
  if (Number.isInteger(h) && h >= 144 && h <= 4320) caps.maxHeight = h;
  const pass = names(o.passthrough);
  if (pass.length) caps.passthrough = pass;
  const ranges = names(o.ranges);
  if (ranges.length) caps.ranges = ranges;
  if (o.tracks === true) caps.tracks = true;
  return caps;
}

export const CLIENT_KEYS = ["Up", "Down", "Left", "Right", "Select", "Back", "Home", "Play", "Rev", "Fwd", "VolumeUp", "VolumeDown", "VolumeMute"];
export const checkKeys = (v: unknown): string[] => (Array.isArray(v) ? CLIENT_KEYS.filter((k) => v.includes(k)) : []);
const ID = /^[\w.:-]{1,64}$/;
/** A video-remote's action, or undefined. */
export function checkRemoteAsk(v: unknown): RemoteAsk | undefined {
  if (v === "next" || v === "previous") return v;
  const o = (v ?? {}) as Record<string, unknown>;
  if (typeof o.audio === "string" && ID.test(o.audio)) return { audio: o.audio };
  if (o.subtitle === null || (typeof o.subtitle === "string" && ID.test(o.subtitle))) return { subtitle: o.subtitle };
  return undefined;
}

export function checkScreens(v: unknown): Screen[] | undefined {
  if (!Array.isArray(v) || v.length === 0 || v.length > 16) return undefined;
  const out: Screen[] = [];
  for (const s of v as Record<string, unknown>[]) {
    if (!s || typeof s.id !== "string" || !/^[\w.:-]{1,64}$/.test(s.id)) return undefined;
    const w = Number(s.w);
    const h = Number(s.h);
    if (!(w > 0 && w <= 16384 && h > 0 && h <= 16384)) return undefined;
    const hz = s.hz === undefined ? undefined : Number(s.hz);
    out.push({ id: s.id, name: typeof s.name === "string" && s.name.trim() ? s.name.trim().slice(0, 60) : s.id, w, h, ...(hz && hz > 0 && hz <= 500 ? { hz } : {}), ...(s.touch === true ? { touch: true } : {}) });
  }
  return new Set(out.map((s) => s.id)).size === out.length ? out : undefined;
}
