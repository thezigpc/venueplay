// Node-only developer tools behind the `bargames` CLI: a pretend box for testing a
// game's integration without the platform. Not exported to browsers.
//
//   mock-box: fake core (venue context + event sink + two fake TVs) and a fake gateway
//             in front of the game (adds the x-bargames-* headers, proxies HTTP and WebSockets).
//   command / status: call the game the way the box's iPad does.
//   check:    automated conformance checks.

import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { connect } from "node:net";
import { isApp, isIntegration, MANIFEST_FILE, scenePath, tableUrl, validateManifest, type GameManifest } from "./manifest.js";
import { checkScene, SCENE_PICTURE_MAX, SCENE_QR_PATH, type SceneDocument } from "./scene.js";
import { SCENE_FONT_PATH, SCENE_PREVIEW_PATH, scenePreviewHtml } from "./scenePreview.js";
import { fileURLToPath } from "node:url";
import { cleanDevices, cleanDeviceSet, cleanDeviceState, type IntegrationDevice } from "./devices.js";
import { SCENE_CHANGED_PATH, AUDIO_PATHS, CAPTION_PATHS, LISTEN_PATHS, MEMBER_PATHS, GUEST_PATHS, HEADERS, INTEGRATION_PATHS, MATCH_PATHS, PATHS, PROTOCOL_VERSION, STANDARD_EVENTS, type AudioEndReason, type AudioInput, type AudioOutput, type AudioPlayOptions, type ListenSession, type MatchRecord, type MatchStart, type GuestLinkInfo, type GuestRole, type AudioSession, type BoxTvVideo, type VideoRemote, type VideoTracks, type IntegrationCatalog, type IntegrationMessage, type IntegrationReport, type CastDisplay, type CastTargets, type Countdown, type GameStatus, type GameResult, type ResultRecord, type MediaItem, type VenueContext, type VenueTheme } from "./protocol.js";
import { DEFAULT_THEME } from "./theme.js";
import { roomExtrasProblems } from "./status.js";
import { checkPin, hashPin, isMemberId, LookupLimiter, MemberBook, MemberError, memberView, visitTime, type Member } from "./members.js";
import { joinUrl, normalizeBasePath } from "./base.js";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

export const DEV_TOKEN = "dev-token";

/** A loud theme, so it's obvious on screen when branding is applied. */
export const TEST_THEME: VenueTheme = {
  ...DEFAULT_THEME,
  colors: { background: "#0b2a2a", surface: "#12403f", text: "#f2fffd", primary: "#ff4fa3", accent: "#ffd23f" },
  font: "Georgia, serif",
  radius: 18,
};

export function loadManifest(dirOrFile: string): GameManifest | undefined {
  const file = existsSync(dirOrFile) && !dirOrFile.endsWith(".json") ? path.join(dirOrFile, MANIFEST_FILE) : dirOrFile;
  if (!existsSync(file)) return undefined;
  const r = validateManifest(JSON.parse(readFileSync(file, "utf8")));
  return r.ok ? r.manifest : undefined;
}

/** The mock box's games list page, served by its fake gateway. */
export const MOCK_GAMES_PATH = "/__bargames/dev/games";
/** The mock gateway's staff cookie (open PATHS.staff to set it). */
export const MOCK_STAFF_COOKIE = "bg_staff_mock";
/**
 * SDK 0.16.0: the mock gateway's guest cookie. Open PATHS.guest to become a pretend guest:
 * /__bargames/guest?name=Dana (a guest host), ?as=cohost, ?off=1 to stop; the links
 * bg.guests.addCohost() returns work too.
 */
export const MOCK_GUEST_COOKIE = "bg_guest_mock";
/**
 * SDK 0.20.0: be one of the box's own screens (bg.screen). Open MOCK_SCREEN_PATH
 * (?name=Door&touch=1, ?off=1 to stop) and this browser's requests carry x-bargames-screen.
 * SDK 0.27.0: &view=counter pretends staff put that manifest view on the screen (bg.screen(req).view).
 */
export const MOCK_SCREEN_PATH = "/__bargames/dev/screen";
export const MOCK_SCREEN_COOKIE = "bg_screen_mock";
/**
 * SDK 0.22.0: be a member (bg.member). Open MOCK_MEMBER_PATH (?id=<member id>; none: the
 * first pretend member; ?off=1 to stop). MOCK_OFFSITE_PATH pretends you're not at the
 * venue (?off=1: back on site): bg.onSite(req) is false and an "onSite" app answers 403.
 * The mock box starts with two members: MOCK_MEMBERS (the second has PIN 1234).
 */
export const MOCK_MEMBER_PATH = "/__bargames/dev/member";
export const MOCK_MEMBER_COOKIE = "bg_member_mock";
export const MOCK_OFFSITE_PATH = "/__bargames/dev/off-site";
/** SDK 0.22.1: GET or POST: a pretend member checks in (?id=…), so a POS connector hears a "visit". */
export const MOCK_CHECKIN_PATH = "/__bargames/dev/check-in";
export const MOCK_OFFSITE_COOKIE = "bg_offsite_mock";
/** SDK 0.24.0: how this browser is on site (bg.onSiteVia): MOCK_OFFSITE_PATH?via=local|venue-ip|whitelist. Default venue-ip. */
export const MOCK_ONSITE_VIA_COOKIE = "bg_onsite_via_mock";
/**
 * SDK 0.24.0: the pretend venue's business hours, for the whole mock box: GET
 * MOCK_HOURS_PATH?state=open (open all day) | closed (closed every day) | none (not set: the
 * default) | closes&in=<minutes> (SDK 0.24.1: opened an hour ago, closes in N minutes, default 30). An "openHoursOnly" app answers "closed" while closed (staff still get in).
 */
export const MOCK_HOURS_PATH = "/__bargames/dev/hours";
export const MOCK_MEMBERS: Member[] = [
  { id: "00000000000000a1", phone: "+18285550142", firstName: "Sam", nickname: "Big Sam", handle: "sammy", firstSeen: "2026-01-05T23:00:00.000Z", lastSeen: new Date().toISOString(), visitCount: 12, consent: { sms: { status: "none", at: null }, email: { status: "none", at: null } }, points: 120, tags: ["regular"] },
  { id: "00000000000000b2", email: "riley@example.com", firstName: "Riley", firstSeen: "2026-03-01T23:00:00.000Z", lastSeen: "2026-03-01T23:00:00.000Z", visitCount: 1, consent: { sms: { status: "none", at: null }, email: { status: "none", at: null } }, points: 0 },
];
/** SDK 0.11.1: the pretend box admin page (venue.adminUrl on the mock box). */
export const MOCK_ADMIN_PATH = "/__bargames/dev/admin";
/**
 * SDK 0.13.1: controls for testing an integration on the mock box (fake gateway, no login):
 *   GET    …/integration                what the mock box holds (streams, last report, catalog)
 *   POST   …/integration/action/<id>    press one of your report's buttons (a stream "action")
 *   POST   …/integration/drop           drop every stream, as a core restart does
 *   PUT    …/integration/catalog        { scenes?, tvs?, games? }: replace those lists (sends "catalog")
 *   DELETE …/integration/catalog        back to the built-in pretend lists
 *   POST   …/integration/device/<id>    { on?, level? }: staff switch one of your devices (SDK 0.30.0)
 */
export const MOCK_INTEGRATION_PATH = "/__bargames/dev/integration";
/** SDK 0.13.2: end the playing sound session as replaced, disconnected, error or stopped. */
export const MOCK_AUDIO_END_PATH = "/__bargames/dev/audio/end";
/**
 * SDK 0.15.0: finish a pretend bracket match. POST …/matches/<matchId>/result { winner? }
 * (a player's name; default the first player) or { cancel: true }. The mock box then sends
 * your app "match_result", as the box does.
 */
export const MOCK_MATCHES_PATH = "/__bargames/dev/matches";
/** SDK 0.15.0: the mock box's pretend game that plays matches (for tournament apps). */
export const MOCK_MATCH_GAME = { id: "fake-pool", name: "Pool (fake)", players: { min: 2, max: 2 } } as const;

/** SDK 0.24.0: the pretend venue's hours (MOCK_HOURS_PATH). */
let mockHours: "none" | "open" | "closed" | "closes" = "none";
/** SDK 0.24.1: state=closes: the same day for every weekday, opened an hour ago, closing `in` minutes from when it was set. */
let mockDay: { open: string; close: string } | null = null;

export function mockContext(gameId: string, displayName: string, publicUrl: string, opts: { announcement?: string; announcementShow?: "everywhere" | "phones" | "tvs"; announcementPosition?: "top" | "bottom"; app?: boolean; /** @deprecated */ display?: boolean } = {}): VenueContext {
  const app = Boolean(opts.app ?? opts.display);
  const self = { id: gameId, displayName, tagline: "Branded by the mock box", url: publicUrl };
  return {
    protocol: PROTOCOL_VERSION,
    venue: {
      name: "Test Venue",
      theme: TEST_THEME,
      wifi: { ssid: "TestVenueGuest" },
      playUrl: new URL(MOCK_GAMES_PATH, publicUrl).toString(),
      games: [
        ...(app ? [] : [self]),
        // A pretend second game, so "Also playing" has something to show.
        { id: "other-game", displayName: "Other Game (fake)", url: new URL(`${MOCK_GAMES_PATH}#other-game`, publicUrl).toString() },
      ],
      // Apps (menus) are listed apart from games.
      apps: app ? [self] : [],
      modules: app ? [self] : [],
      location: { latitude: 40.7128, longitude: -74.006, label: "Test City" },
      timezone: "America/New_York",
      units: "imperial",
      country: "US",
      contentLevel: "family",
      hoursSupported: true,
      ...(opts.announcement ? { announcement: { id: "mock-1", text: opts.announcement, ...(opts.announcementShow ? { show: opts.announcementShow } : {}), ...(opts.announcementPosition ? { position: opts.announcementPosition } : {}) } } : {}),
      // SDK 0.11.1: a pretend box admin, so BoxAdminLink / boxAdminUrl() show up on the mock.
      adminUrl: new URL(MOCK_ADMIN_PATH, publicUrl).toString(),
    },
    game: { id: gameId, displayName, tagline: "Branded by the mock box", publicUrl, theme: TEST_THEME, ...(normalizeBasePath(new URL(publicUrl).pathname) ? { basePath: normalizeBasePath(new URL(publicUrl).pathname) } : {}) },
    standalone: false,
    generatedAt: new Date().toISOString(),
  };
}

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  ok: (s: string) => `\x1b[32m${s}\x1b[0m`,
  bad: (s: string) => `\x1b[31m${s}\x1b[0m`,
  warn: (s: string) => `\x1b[33m${s}\x1b[0m`,
  b: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

async function readBody(req: IncomingMessage): Promise<string> {
  let s = "";
  for await (const chunk of req) s += chunk;
  return s;
}

// ---------------------------------------------------------------- mock-box

export interface MockBoxOptions {
  gameId: string;
  displayName: string;
  /** Where the game server listens, e.g. http://127.0.0.1:3002 */
  gameUrl: string;
  corePort: number;
  gatewayPort: number;
  manifest?: GameManifest;
  /** Fake venue TV PIN for casting from the game. Empty: no PIN. */
  tvPin?: string;
  /** false: act like a venue that turned "casting from games" off. */
  castFromGames?: boolean;
  /** A pretend staff announcement, shown by announcementBanner(). */
  announcement?: string;
  /** SDK 0.11.1: where the pretend announcement shows, and top or bottom. */
  announcementShow?: "everywhere" | "phones" | "tvs";
  announcementPosition?: "top" | "bottom";
  /** The pretend box admin password bg.checkVenuePassword() accepts (default "box-password"). */
  venuePassword?: string;
  /** SDK 0.10.0: serve the game under this prefix ("/bingo"), like the box's path routing. */
  basePath?: string;
  /**
   * SDK 0.13.1: the venue address the game is told it has (venue.json game.publicUrl), e.g.
   * "https://play.example.net/bingo", to test long "Join at" addresses. The mock gateway
   * still answers on localhost; only what the game prints and puts in QR codes changes.
   */
  publicUrl?: string;
  /** SDK 0.14.0: the games list's address (venue.playUrl), e.g. "https://play.example.net", for long room links. */
  playUrl?: string;
  /** SDK 0.14.0: act like a box without short room links (venue.roomLinks off). */
  noRoomLinks?: boolean;
  /** SDK 0.28.0: a WAV file the pretend microphone plays, looping, in real time (bg.audio.listen). */
  micFile?: string;
}

/** The mock box's pretend venue TVs. */
export const FAKE_TVS: readonly { id: string; name: string; group: string; unpaired?: boolean }[] = [
  { id: "fake-bar", name: "Bar (fake TV)", group: "Main room" },
  { id: "fake-patio", name: "Patio (fake TV)", group: "Patio" },
  // Answers like a TV the venue hasn't paired yet, so games can test that message.
  { id: "fake-unpaired", name: "Lounge (fake TV, not paired)", group: "Main room", unpaired: true },
];

/** SDK 0.12.0: the mock box's pretend scenes, for integrations. */
export const MOCK_SCENES: readonly { id: string; name: string }[] = [
  { id: "bingo-night", name: "Bingo night" },
  { id: "last-call", name: "Last call" },
  { id: "all-tvs-off", name: "All TVs off" },
];
let fakePatioOnline = true;

/** What an integration sees on the mock box (permissions from its manifest). */
export function mockCatalog(perms: Set<string>, edits: Partial<Pick<IntegrationCatalog, "scenes" | "tvs" | "games">> = {}): IntegrationCatalog {
  const cat: IntegrationCatalog = { box: { id: "mock0000box00001", version: "dev", venue: "Test Venue" }, permissions: [...perms].sort() };
  if (perms.has("scenes")) cat.scenes = edits.scenes ?? MOCK_SCENES.map((s) => ({ ...s }));
  if (perms.has("tvs") || perms.has("status"))
    cat.tvs = edits.tvs ?? FAKE_TVS.map((t) => ({ id: t.id, name: t.name, group: t.group, online: t.id === "fake-patio" ? fakePatioOnline : !t.unpaired, power: !t.unpaired, ...(perms.has("status") && t.id === "fake-bar" ? { showing: "Bingo · TEST" } : {}) }));
  if (perms.has("status")) cat.games = edits.games ?? [{ id: "bingo", name: "Bingo", kind: "game", rooms: 1 }, { id: "menu", name: "Menu", kind: "app", rooms: 0 }];
  return cat;
}

/** SDK 0.13.0: the mock box's pretend sound outputs. */
export const MOCK_OUTPUTS: readonly AudioOutput[] = [
  { id: "box:0-0", name: "Box headphone jack (fake)", kind: "box", available: true, default: true, volume: 60 },
  { id: "bt:00:11:22:33:44:55", name: "Patio speaker (fake Bluetooth)", kind: "bluetooth", available: true, default: false, volume: 60 },
  { id: "tv:fake-bar", name: "Bar (fake TV, AirPlay)", kind: "tv", available: true, default: false, volume: 60, detail: "Over AirPlay. Stops anything the box is casting to this TV while it plays" },
];

/** SDK 0.28.0: the mock box's pretend input (the --mic-file WAV; silence without one). */
export const MOCK_INPUT: AudioInput = { id: "usb:mock", name: "USB audio (fake)", kind: "usb", available: true, default: true };

/** A WAV file as float channels (-1..1) at its own rate. PCM 8/16/24/32-bit and 32-bit float. */
export function readWav(buf: Buffer): { rate: number; channels: number; samples: Float32Array[] } {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a WAV file");
  let off = 12;
  let fmt: { format: number; channels: number; rate: number; bits: number } | undefined;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      let format = buf.readUInt16LE(body);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24);
      fmt = { format, channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    } else if (id === "data") {
      if (!fmt) throw new Error("WAV: data before fmt");
      const { format, channels, rate, bits } = fmt;
      if (!((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && bits === 32))) throw new Error(`WAV: only PCM or 32-bit float (this one is format ${format}, ${bits}-bit)`);
      const bytes = bits / 8;
      const end = Math.min(buf.length, body + size);
      const frames = Math.floor((end - body) / (bytes * channels));
      const samples = Array.from({ length: channels }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) {
        for (let ch = 0; ch < channels; ch++) {
          const at = body + (i * channels + ch) * bytes;
          samples[ch][i] =
            format === 3 ? buf.readFloatLE(at) : bits === 8 ? (buf[at] - 128) / 128 : bits === 16 ? buf.readInt16LE(at) / 32768 : bits === 24 ? buf.readIntLE(at, 3) / 8388608 : buf.readInt32LE(at) / 2147483648;
        }
      }
      return { rate, channels, samples };
    }
    off = body + size + (size & 1);
  }
  throw new Error("WAV: no data");
}

/** Resamples (linear) and mixes to the asked rate and channels; returns interleaved s16le. */
export function toPcm(wav: { rate: number; samples: Float32Array[] }, rate: number, channels: number): Buffer {
  const src = wav.samples;
  const n = src[0]?.length ?? 0;
  const frames = Math.floor((n * rate) / wav.rate);
  const out = Buffer.alloc(frames * channels * 2);
  const pick = (ch: number, i: number) => (channels === 1 ? src.reduce((a, x) => a + x[i], 0) / src.length : src[Math.min(ch, src.length - 1)][i]);
  for (let f = 0; f < frames; f++) {
    const pos = (f * wav.rate) / rate;
    const i = Math.floor(pos);
    const t = pos - i;
    for (let ch = 0; ch < channels; ch++) {
      const a = pick(ch, Math.min(i, n - 1));
      const b = pick(ch, Math.min(i + 1, n - 1));
      const v = Math.max(-1, Math.min(1, a + (b - a) * t));
      out.writeInt16LE(Math.round(v * 32767), (f * channels + ch) * 2);
    }
  }
  return out;
}

/** SDK 0.28.0: POST here to end the pretend listen session (?reason=disconnected|error|replaced|stopped). */
export const MOCK_LISTEN_END_PATH = "/__bargames/dev/listen/end";

type MockListen = ListenSession & { pcm: Buffer; pos: number; consumer?: (b: Buffer | null) => void };

/** The pretend microphone: one listener at a time, PCM in real time in 20 ms chunks. */
class MockMic {
  private wav?: { rate: number; channels: number; samples: Float32Array[] };
  private session?: MockListen;
  private ended = new Map<string, ListenSession>();
  constructor(private readonly file?: string) {
    if (file) this.wav = readWav(readFileSync(file));
  }
  inputs(): AudioInput[] {
    return [{ ...MOCK_INPUT, name: this.file ? `USB audio (fake: ${path.basename(this.file)})` : "USB audio (fake, silent: start mock-box with --mic-file a.wav)", ...(this.session ? { busy: true } : {}) }];
  }
  private view(s: MockListen): ListenSession {
    const { pcm: _p, pos: _q, consumer: _c, ...v } = s;
    return v;
  }
  private end(reason: NonNullable<ListenSession["endReason"]>, message: string) {
    const s = this.session;
    if (!s) return;
    this.session = undefined;
    this.ended.set(s.id, { ...this.view(s), state: "ended", endedAt: new Date().toISOString(), endReason: reason, message });
    s.consumer?.(null);
    console.log(`${c.ok("listen")} ${s.id} ended: ${reason}`);
  }
  async handle(req: IncomingMessage, res: ServerResponse, json: (status: number, body: unknown) => void) {
    const url = req.url?.split("?")[0] ?? "";
    if (url === LISTEN_PATHS.inputs && req.method === "GET") return json(200, this.inputs());
    if (url === LISTEN_PATHS.listen && req.method === "POST") {
      const b = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
      if (b.input !== undefined && b.input !== MOCK_INPUT.id) return json(404, { error: "That input isn't there." });
      const rate = b.sampleRate === undefined ? 16000 : Number(b.sampleRate);
      const channels = b.channels === undefined ? 1 : Number(b.channels);
      if (!Number.isInteger(rate) || rate < 8000 || rate > 48000) return json(400, { error: "sampleRate: 8000-48000" });
      if (channels !== 1 && channels !== 2) return json(400, { error: "channels: 1 or 2" });
      if (b.format !== undefined && b.format !== "s16le") return json(400, { error: 'format: "s16le"' });
      this.end("replaced", "Another listener took over this input.");
      const pcm = this.wav ? toPcm(this.wav, rate, channels) : Buffer.alloc(rate * channels * 2);
      const s: MockListen = { id: `listen-${Date.now().toString(36)}`, input: MOCK_INPUT.id, sampleRate: rate, channels, format: "s16le", state: "listening", startedAt: new Date().toISOString(), pcm, pos: 0 };
      this.session = s;
      console.log(`${c.ok("listen")} ${s.id}: ${this.file ? path.basename(this.file) : "silence"} at ${rate} Hz, ${channels} ch (POST ${MOCK_LISTEN_END_PATH}?reason=disconnected on the gateway port ends it)`);
      return json(200, this.view(s));
    }
    const m = /^\/internal\/audio\/listen\/([^/]+)(\/stream|\/stop)?$/.exec(url);
    if (!m) return json(404, { error: "no such audio call" });
    const id = decodeURIComponent(m[1]);
    const live = this.session?.id === id ? this.session : undefined;
    if (!m[2] && req.method === "GET") {
      if (live) return json(200, this.view(live));
      const e = this.ended.get(id);
      return e ? json(200, e) : json(404, { error: "no such session" });
    }
    if (m[2] === "/stop" && req.method === "POST") {
      if (live) this.end("stopped", "Stopped.");
      const e = this.ended.get(id);
      return e ? json(200, e) : json(404, { error: "no such session" });
    }
    if (m[2] === "/stream" && req.method === "GET") {
      if (!live) return json(404, { error: "no such session (it ended)" });
      if (live.consumer) return json(409, { error: "this session's stream is already open" });
      res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });
      const chunk = Math.round(live.sampleRate * 0.02) * live.channels * 2;
      const started = Date.now();
      let sent = 0;
      const timer = setInterval(() => {
        // Real time: send what the clock says is due (catches up after a slow tick).
        const due = Math.floor((Date.now() - started) / 20);
        while (sent < due && this.session === live) {
          let piece = live.pcm.subarray(live.pos, live.pos + chunk);
          live.pos += chunk;
          if (piece.length < chunk) {
            live.pos = chunk - piece.length;
            piece = Buffer.concat([piece, live.pcm.subarray(0, live.pos)]);
          }
          res.write(piece);
          sent++;
        }
      }, 20);
      live.consumer = (b) => {
        if (b === null) {
          clearInterval(timer);
          res.end();
        }
      };
      req.on("close", () => {
        clearInterval(timer);
        if (this.session === live) live.consumer = undefined;
      });
      return;
    }
    return json(404, { error: "no such audio call" });
  }
  endAs(reason: "replaced" | "disconnected" | "error" | "stopped"): ListenSession | undefined {
    const id = this.session?.id;
    if (!id) return undefined;
    this.end(reason, reason === "disconnected" ? "The input was unplugged (mock)." : reason === "error" ? "The input stopped working (mock)." : reason === "replaced" ? "Another listener took over this input." : "Stopped.");
    return this.ended.get(id);
  }
}

/** Pretend playback with the real box's rules: one session per output, the app's file fetched with its token. */
class MockAudio {
  private sessions: (AudioSession & { playedMs: number; resumedAt?: number })[] = [];
  private volumes = new Map<string, number>();
  constructor(private readonly gameUrl: string) {}

  private pos(s: (typeof this.sessions)[number]): number {
    return s.playedMs + (s.resumedAt ? Date.now() - s.resumedAt : 0);
  }
  private view(s: (typeof this.sessions)[number]): AudioSession {
    const { playedMs: _p, resumedAt: _r, ...v } = s;
    return { ...v, positionMs: Math.round(s.state === "ended" || s.state === "error" ? s.positionMs : this.pos(s)) };
  }
  private tick() {
    const now = Date.now();
    for (const s of this.sessions) {
      if ((s.state === "playing" || s.state === "starting") && this.pos(s) >= (s.durationMs ?? 30_000)) {
        s.positionMs = s.durationMs ?? 30_000;
        s.state = "ended";
        s.endReason = "finished";
        s.endedAt = new Date().toISOString();
        s.resumedAt = undefined;
        console.log(`${c.ok("audio")} ended: ${s.title ?? s.id}`);
      }
    }
    this.sessions = this.sessions.filter((s) => !s.endedAt || now - Date.parse(s.endedAt) < 60_000);
  }
  private live(id: string) {
    return this.sessions.find((s) => s.id === id && s.state !== "ended" && s.state !== "error");
  }
  private end(s: (typeof this.sessions)[number], state: "ended" | "error", message: string, reason: AudioEndReason) {
    s.positionMs = Math.round(this.pos(s));
    s.state = state;
    s.endReason = reason;
    s.message = message;
    s.endedAt = new Date().toISOString();
    s.resumedAt = undefined;
  }

  /** SDK 0.13.2: end a live session the way the real box can (dev control). */
  endAs(id: string | undefined, reason: "replaced" | "disconnected" | "error" | "stopped"): AudioSession | undefined {
    const s = id ? this.live(id) : this.sessions.find((x) => this.live(x.id));
    if (!s) return undefined;
    const message = { replaced: "Replaced by something else on that output.", disconnected: "The speaker disconnected.", error: "Couldn't keep playing (pretend error).", stopped: "Stopped by staff." }[reason];
    this.end(s, reason === "error" ? "error" : "ended", message, reason);
    console.log(`${c.warn("audio")} ${s.title ?? s.id} ended as "${reason}" (dev control)`);
    return this.view(s);
  }

  async handle(req: IncomingMessage, json: (status: number, body: unknown) => void): Promise<void> {
    this.tick();
    const url = (req.url ?? "").split("?")[0];
    const outputs = () => MOCK_OUTPUTS.map((x) => ({ ...x, volume: this.volumes.get(x.id) ?? x.volume }));
    if (url === AUDIO_PATHS.outputs && req.method === "GET") return json(200, outputs());
    if (url === AUDIO_PATHS.sessions && req.method === "GET") return json(200, this.sessions.map((s) => this.view(s)));
    if (url === AUDIO_PATHS.play && req.method === "POST") {
      const b = JSON.parse((await readBody(req)) || "{}") as Partial<AudioPlayOptions>;
      if (typeof b.path !== "string" || !b.path.startsWith("/") || b.path.startsWith("//")) return json(400, { error: "path: a path on your own server, like /tracks/12.mp3" });
      const out = b.output ? MOCK_OUTPUTS.find((x) => x.id === b.output) : MOCK_OUTPUTS[0];
      if (!out) return json(404, { error: "no such output" });
      const old = this.sessions.find((s) => s.output === out.id && this.live(s.id));
      if (old) this.end(old, "ended", `Replaced by something else on ${out.name}.`, "replaced");
      const s: (typeof this.sessions)[number] = {
        id: Math.random().toString(16).slice(2, 18),
        output: out.id,
        owner: "app:dev",
        state: "starting",
        positionMs: 0,
        startedAt: new Date().toISOString(),
        playedMs: 0,
        ...(b.title ? { title: String(b.title).slice(0, 120) } : {}),
        ...(b.artist ? { artist: String(b.artist).slice(0, 120) } : {}),
        ...(b.album ? { album: String(b.album).slice(0, 120) } : {}),
        ...(typeof b.durationMs === "number" && b.durationMs > 0 ? { durationMs: Math.round(b.durationMs) } : {}),
      };
      this.sessions.push(s);
      // Like the box: fetch the file from the app, with its token, and fail the session if it can't.
      const ctrl = new AbortController();
      fetch(new URL(b.path, this.gameUrl), { headers: { authorization: `Bearer ${DEV_TOKEN}`, "x-bargames-audio": "1", range: "bytes=0-" }, signal: ctrl.signal })
        .then((r) => {
          ctrl.abort();
          if (!r.ok) {
            console.log(c.bad(`✗ audio: GET ${b.path} answered ${r.status}; the box couldn't play it`));
            return this.end(s, "error", r.status === 404 ? "Couldn't play that audio: the app's audio file wasn't found." : "Couldn't play that audio: the app refused the box's request for its audio.", "error");
          }
          if (s.state === "starting") {
            s.state = "playing";
            s.resumedAt = Date.now();
          }
          console.log(`${c.ok("audio")} playing ${s.title ?? b.path} on ${out.name} (${r.headers.get("content-type") ?? "no content-type"}, pretend ${Math.round((s.durationMs ?? 30_000) / 1000)} s)`);
        })
        .catch(() => {
          console.log(c.bad(`✗ audio: couldn't reach ${b.path} on your app (${this.gameUrl})`));
          this.end(s, "error", "Couldn't play that audio: the app didn't answer.", "error");
        });
      return json(200, this.view(s));
    }
    const m = /^\/internal\/audio\/sessions\/([^/]+)\/(pause|resume|stop)$/.exec(url);
    if (m && req.method === "POST") {
      const s = this.sessions.find((x) => x.id === decodeURIComponent(m[1]));
      if (!s) return json(404, { error: "no such session" });
      if (!this.live(s.id)) return json(409, { error: "That has finished playing." });
      if (m[2] === "pause" && s.state !== "paused") {
        s.playedMs = this.pos(s);
        s.resumedAt = undefined;
        s.state = "paused";
      } else if (m[2] === "resume" && s.state === "paused") {
        s.resumedAt = Date.now();
        s.state = "playing";
      } else if (m[2] === "stop") this.end(s, "ended", "Stopped.", "stopped");
      console.log(`${c.ok("audio")} ${m[2]}: ${s.title ?? s.id}`);
      return json(200, this.view(s));
    }
    const v = /^\/internal\/audio\/outputs\/([^/]+)\/volume$/.exec(url);
    if (v && req.method === "PUT") {
      const id = decodeURIComponent(v[1]);
      const out = MOCK_OUTPUTS.find((x) => x.id === id);
      if (!out) return json(404, { error: "no such output" });
      if (!this.sessions.some((s) => s.output === id && this.live(s.id))) return json(403, { error: "Only the app playing on an output can change its volume." });
      const volume = Number(JSON.parse((await readBody(req)) || "{}").volume);
      if (!Number.isFinite(volume) || volume < 0 || volume > 100) return json(400, { error: "volume: 0-100" });
      this.volumes.set(id, Math.round(volume));
      console.log(`${c.ok("audio")} volume ${Math.round(volume)} on ${out.name}`);
      return json(200, outputs().find((x) => x.id === id));
    }
    return json(404, { error: `mock box: no ${req.method} ${url}` });
  }
}

export function mockBox(o: MockBoxOptions) {
  let countdown: Countdown | undefined;
  /** What the fake Roku (fake-bar) shows: "home" until a launch. */
  let fakeRokuApp = "home";
  // SDK 0.17.0: pretend video TVs. fake-bar is a Roku 3930X (no seek, no start part-way),
  // fake-patio an Apple TV 4K. A video "plays" in real time for 90 s, then stops.
  const FAKE_VIDEO: Record<string, BoxTvVideo> = {
    "fake-bar": { kind: "roku", model: "3930X" },
    "fake-patio": { kind: "appletv", model: "Apple TV 4K (gen 3)" },
    // SDK 0.18.0: a Venuebox app on an Android TV stick, which plays video links itself.
    "fake-den": {
      kind: "venuebox",
      model: "android · Chromecast with Google TV (4K)",
      formats: { containers: ["mp4", "mkv", "mov", "webm", "ts", "hls"], video: ["h264", "hevc", "vp9", "av1"], audio: ["aac", "mp3", "ac3", "eac3", "opus", "flac"], maxHeight: 2160, seek: true, passthrough: ["ac3", "eac3"], ranges: ["sdr", "hdr10", "hlg", "dovi"], tracks: true },
    },
  };
  /** SDK 0.18.0: TVs only video apps see (a Venuebox app with a video player). */
  const VIDEO_ONLY_TVS = [{ id: "fake-den", name: "Den (fake Venuebox Android TV)", group: "Main room" }];
  const FAKE_VIDEO_SECONDS = 90;
  type FakeVideo = { title: string; base: number; since: number; paused: boolean; tracks?: VideoTracks; audio?: string; subtitle?: string | null; remote: VideoRemote[] };
  const videos = new Map<string, FakeVideo>();
  const videoPos = (v: { base: number; since: number; paused: boolean }) => Math.min(FAKE_VIDEO_SECONDS, v.base + (v.paused ? 0 : Math.floor((Date.now() - v.since) / 1000)));
  const base = normalizeBasePath(o.basePath);
  const origin = `http://localhost:${o.gatewayPort}`;
  /** What the game is told its address is (--public-url), else the mock gateway's. */
  /** The mock gateway's own address: every link that must open on this machine. */
  const localUrl = origin + base;
  const publicUrl = o.publicUrl ? o.publicUrl.replace(/\/+$/, "") : localUrl;
  const declared = new Set(o.manifest?.events ?? []);
  // SDK 0.13.1: integration test controls (MOCK_INTEGRATION_PATH).
  const perms = new Set<string>(o.manifest && isIntegration(o.manifest) ? (o.manifest.integration?.permissions ?? []) : []);
  let catalogEdits: Partial<Pick<IntegrationCatalog, "scenes" | "tvs" | "games">> = {};
  let lastReport: IntegrationReport | undefined;
  /** SDK 0.30.0: the devices the integration sent (permission "devices"). */
  let mockDevices: IntegrationDevice[] = [];
  /** SDK 0.13.2: /drop?for=N keeps the integration endpoints down until then. */
  let downUntil = 0;
  const streams = new Set<{ send: (m: IntegrationMessage) => void; drop: () => void }>();
  const catalog = () => mockCatalog(perms, catalogEdits);
  const broadcast = (m: IntegrationMessage) => {
    for (const st of streams) st.send(m);
  };
  /** fake TV id -> room code it shows. */
  const showing = new Map<string, string>();
  let pinFailures = 0;

  const gameRooms = async (): Promise<GameStatus> =>
    fetch(new URL(PATHS.status, o.gameUrl), { headers: { authorization: `Bearer ${DEV_TOKEN}` }, signal: AbortSignal.timeout(3000) })
      .then((r) => r.json() as Promise<GameStatus>)
      .catch(() => ({ rooms: [] }));

  /** Same rules as the real box: casting on, the PIN when set, 5 wrong PINs -> 429. */
  const castGate = (pin: unknown): [number, string] | undefined => {
    if (o.castFromGames === false) return [403, "casting from games is turned off at this venue"];
    if (!o.tvPin) return undefined;
    if (pinFailures >= 5) return [429, "too many wrong PINs, try again in a minute"];
    if (typeof pin !== "string" || !pin) return [403, "TV PIN required"];
    if (pin !== o.tvPin) {
      pinFailures++;
      return [403, "wrong TV PIN"];
    }
    pinFailures = 0;
    return undefined;
  };
  const pinReset = setInterval(() => (pinFailures = 0), 60_000);
  pinReset.unref();
  const mockAudio = new MockAudio(o.gameUrl);
  const mockMic = new MockMic(o.micFile);
  let captionsOnAt = 0;
  let captionFollow: { gameId: string; room: string; since: string } | undefined;
  let captionsTimer: NodeJS.Timeout | undefined;
  // SDK 0.16.0: pretend guest links (the venue's "guest hosts can add a co-host" is on here).
  const mockGuests = new Map<string, GuestLinkInfo & { revoked?: boolean }>();
  let guestSeq = 0;
  const guestLive = (id: string | undefined): (GuestLinkInfo & { revoked?: boolean }) | undefined => {
    const g = id ? mockGuests.get(id) : undefined;
    if (!g || g.revoked || Date.parse(g.expiresAt) <= Date.now()) return undefined;
    return g.parentId && !guestLive(g.parentId) ? undefined : g;
  };
  const newMockGuest = (label: string, role: GuestRole, parentId?: string): GuestLinkInfo => {
    const host = parentId ? mockGuests.get(parentId) : undefined;
    const g: GuestLinkInfo = { id: `guest${++guestSeq}`, label, role, ...(parentId ? { parentId } : {}), createdAt: new Date().toISOString(), expiresAt: host?.expiresAt ?? new Date(Date.now() + 6 * 3600e3).toISOString() };
    mockGuests.set(g.id, g);
    return g;
  };
  const guestUrl = (id: string) => `${origin}${base ?? ""}${PATHS.guest}?t=${encodeURIComponent(id)}`;
  // SDK 0.15.0: pretend bracket matches, for tournament apps.
  const mockMatches = new Map<string, MatchRecord>();
  const mockResults: ResultRecord[] = [];
  // SDK 0.22.0: pretend members, with the box's own rules (MemberBook).
  const mockMembers = new MemberBook({ members: structuredClone(MOCK_MEMBERS) }, (ch) => {
    const id = ch.type === "removed" ? ch.memberId : ch.member.id;
    console.log(`${c.ok("member")} ${ch.type} ${id}${ch.type === "visit" ? ` (visit ${ch.visit})` : ""}`);
    if (perms.has("members")) broadcast({ type: "member", change: ch.type, memberId: id, ...(ch.type === "visit" ? { visit: ch.visit } : {}), at: new Date().toISOString() });
  });
  void hashPin("1234").then((p) => mockMembers.setPin(MOCK_MEMBERS[1].id, p));
  const mockLinks = new Map<string, string>();
  const mockLookups = new LookupLimiter();
  /** The members API for an app: the same paths and answers as the box. */
  const membersApi = async (req: IncomingMessage, json: (status: number, body: unknown) => void): Promise<void> => {
    const url = new URL(req.url!, "http://x");
    const p = url.pathname;
    const decl = o.manifest?.members;
    if (p === MEMBER_PATHS.access) return json(200, { read: Boolean(decl?.read), manage: Boolean(decl?.manage), points: Boolean(decl?.points), lookup: Boolean(decl?.lookup || decl?.manage) });
    // SDK 0.34.0: one member by phone or email, for an app that declares "lookup" (or "manage").
    if (p === MEMBER_PATHS.lookup && req.method === "POST") {
      if (!decl?.lookup && !decl?.manage) {
        console.log(c.bad(`✗ members: bargames.json needs "members": { "lookup": true } (on a real box the venue also has to allow it)`));
        return json(403, { error: `this app's bargames.json doesn't declare "members": { "lookup": true }` });
      }
      const b = JSON.parse((await readBody(req)) || "{}") as { phone?: unknown; email?: unknown };
      try {
        mockLookups.ask(o.gameId);
      } catch (err) {
        console.log(c.bad("✗ members: too many lookups (30 a minute, 20 misses in 10 minutes), the same as on a box"));
        return json(429, { error: (err as Error).message });
      }
      const found = mockMembers.lookup({ phone: typeof b.phone === "string" ? b.phone : undefined, email: typeof b.email === "string" ? b.email : undefined }, new Date(Date.now() - 12 * 3600_000));
      if (!found) mockLookups.missed(o.gameId);
      console.log(`${c.ok("lookup")} ${o.gameId}: ${found ? found.memberId : "nobody"}`);
      return json(200, { member: found ?? null });
    }
    // SDK 0.26.0: points from an app that declares them (on a real box the venue also allows it).
    if (p === MEMBER_PATHS.award) {
      if (!decl?.points) {
        console.log(c.bad(`✗ members: bargames.json needs "members": { "points": true } (on a real box the venue also has to allow it)`));
        return json(403, { error: `this app's bargames.json doesn't declare "members": { "points": true }` });
      }
      if (req.method === "GET") {
        const m = mockMembers.get(url.searchParams.get("id") ?? "");
        return m && !m.blocked ? json(200, { memberId: m.id, points: m.points }) : json(404, { error: "no such member" });
      }
      const b = JSON.parse((await readBody(req)) || "{}") as { memberId?: string; points?: number; note?: string };
      const m = mockMembers.get(String(b.memberId ?? ""));
      if (!m || m.blocked) return json(404, { error: "no such member" });
      if (!Number.isInteger(b.points) || (b.points as number) < 1 || (b.points as number) > 10_000) return json(400, { error: "points: a whole number from 1 to 10000" });
      const after = mockMembers.award(m.id, { points: b.points as number, note: b.note }, o.gameId);
      console.log(`${c.ok("points")} ${o.gameId} gave ${m.id} ${b.points} (now ${after.points})`);
      return json(200, { memberId: m.id, points: after.points, added: b.points });
    }
    if (p === MEMBER_PATHS.public) {
      if (!decl?.read) return json(403, { error: `bargames.json doesn't declare "members": { "read": true }` });
      const m = mockMembers.get(url.searchParams.get("id") ?? "");
      const view = m && mockMembers.publicView(m, new Date(Date.now() - 12 * 3600_000));
      return view ? json(200, view) : json(404, { error: "no such member" });
    }
    if (!decl?.manage) {
      console.log(c.bad(`✗ members: bargames.json needs "members": { "manage": true } (on a real box the venue also has to allow it)`));
      return json(403, { error: `this app's bargames.json doesn't declare "members": { "manage": true }` });
    }
    const body = req.method === "GET" ? {} : (JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>);
    if (p === MEMBER_PATHS.find) {
      const m = mockMembers.find({ phone: body.phone as string | undefined, email: body.email as string | undefined });
      return json(200, { member: m ? memberView(m) : null });
    }
    if (p === MEMBER_PATHS.count) return json(200, { count: mockMembers.count() });
    if (p === MEMBER_PATHS.many && req.method === "POST") return json(200, { members: mockMembers.getMany(body.ids).map(memberView) });
    if (p === MEMBER_PATHS.search) {
      const r = mockMembers.search(body, Number(body.limit) || 50);
      return json(200, { total: r.total, members: r.members.map(memberView) });
    }
    if (p === MEMBER_PATHS.import) return json(200, mockMembers.import(Array.isArray(body.members) ? body.members : []));
    if (p === MEMBER_PATHS.list && req.method === "GET") return json(200, { members: mockMembers.list().map(memberView) });
    if (p === MEMBER_PATHS.list && req.method === "POST") {
      const before = mockMembers.count();
      const m = mockMembers.create(body as { phone?: string; email?: string });
      return json(200, { member: memberView(m), created: mockMembers.count() > before });
    }
    const one = /^\/internal\/members\/([^/]+)(?:\/(visit|points|pin|link))?$/.exec(p);
    const m = one && isMemberId(one[1]) ? mockMembers.get(one[1]) : undefined;
    if (!one || !m) return json(404, { error: "no such member" });
    const pinNeeded = async () => Boolean(m.pin) && body.override !== true && !(await checkPin(m.pin, body.currentPin ?? body.pin));
    if (!one[2]) {
      if (req.method === "GET") return json(200, { member: memberView(m) });
      if (req.method === "PATCH") return json(200, { member: memberView(mockMembers.update(m.id, body)) });
      if (req.method === "DELETE") return json(200, { ok: mockMembers.remove(m.id) });
    }
    if (one[2] === "visit" && req.method === "POST") {
      if (m.pin && body.override !== true && (body.pin === undefined || body.pin === "")) return json(401, { error: "This member has a PIN." });
      if (await pinNeeded()) return json(403, { error: "Wrong PIN." });
      const after = mockMembers.recordVisit(m.id, visitTime(body.at));
      return json(200, { member: memberView(after), visit: after.visitCount });
    }
    if (one[2] === "points" && req.method === "POST") return json(200, { member: memberView(mockMembers.award(m.id, body as { points: number; note?: string }, o.gameId)) });
    if (one[2] === "pin") {
      if (req.method === "POST") return json(200, { ok: await checkPin(m.pin, body.pin) });
      if (m.pin && body.override !== true && !(await checkPin(m.pin, body.currentPin))) return json(403, { error: "Wrong PIN." });
      mockMembers.setPin(m.id, req.method === "DELETE" ? null : await hashPin(String(body.pin ?? "")));
      return json(200, { ok: true });
    }
    if (one[2] === "link" && req.method === "POST") {
      const t = `mock-${m.id}-${Math.random().toString(36).slice(2, 10)}`;
      mockLinks.set(t, m.id);
      const next = typeof body.next === "string" && body.next.startsWith("/") && !body.next.startsWith("//") ? `&next=${encodeURIComponent(body.next)}` : "";
      return json(200, { url: `${origin}${base ?? ""}${PATHS.member}?t=${t}${next}`, expiresAt: new Date(Date.now() + 600_000).toISOString() });
    }
    return json(404, { error: "not found" });
  };
  const finishMatch = async (rec: MatchRecord) => {
    mockMatches.set(rec.matchId, rec);
    console.log(`${c.ok("match")} ${rec.matchId} ${rec.status}${rec.result ? `: ${rec.result.results.map((r) => `#${r.place} ${r.player.name}`).join(", ")}` : ""}`);
    if (!o.manifest?.commands.includes("match_result")) return console.log(c.dim('    (declare "match_result" in commands to be told; polling GET works too)'));
    const r = await callGame(o.gameUrl, PATHS.command, { command: "match_result", args: { match: rec } }).catch((err: Error) => ({ status: 0, body: err.message }));
    if (r.status !== 200) console.log(c.bad(`✗ match_result → ${r.status} ${JSON.stringify(r.body)}`));
  };

  // Fake core: what the SDK inside the game talks to (BG_CORE_URL).
  const core = createServer(async (req, res) => {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${DEV_TOKEN}`) {
      console.log(c.bad(`✗ core: ${req.method} ${req.url} with a wrong/missing token (expected BG_GAME_TOKEN=${DEV_TOKEN})`));
      return json(401, { error: "bad game token" });
    }
    if (req.url === "/internal/venue-password" && req.method === "POST") {
      const { password } = JSON.parse((await readBody(req)) || "{}") as { password?: string };
      const ok = password === (o.venuePassword ?? "box-password");
      console.log(`${ok ? c.ok("box password accepted") : c.warn("box password refused")} (bg.checkVenuePassword)`);
      return json(200, { ok });
    }
    // SDK 0.22.0: members.
    if (req.url?.startsWith("/internal/members")) {
      try {
        return await membersApi(req, json);
      } catch (err) {
        if (err instanceof MemberError) return json(err.status, { error: err.message });
        throw err;
      }
    }
    // SDK 0.9.0
    // SDK 0.35.0: an app says its scene changed.
    if (req.url === SCENE_CHANGED_PATH && req.method === "POST") {
      const { room } = JSON.parse((await readBody(req)) || "{}") as { room?: string };
      console.log(`${c.ok("scene")} changed${room ? ` (room ${room})` : ""}: TVs drawing it would fetch it now`);
      return json(200, { ok: true });
    }
    if (req.url === "/internal/attention" && req.method === "POST") {
      const { items } = JSON.parse((await readBody(req)) || "{}") as { items?: { level: string; message: string; count?: number }[] };
      console.log(`${c.warn("attention")} ${(items ?? []).length ? (items ?? []).map((i) => `[${i.level}] ${i.message}${i.count ? ` (${i.count})` : ""}`).join(" · ") : "(cleared)"}`);
      return json(200, { ok: true, count: (items ?? []).length });
    }
    if (req.url === "/internal/countdown" && req.method === "POST") {
      const b = JSON.parse((await readBody(req)) || "{}") as { label?: string; minutes?: number };
      if (!b.label || !(Number(b.minutes) > 0)) return json(400, { error: "label and minutes required" });
      countdown = { id: Date.now().toString(36), label: b.label, endsAt: new Date(Date.now() + Number(b.minutes) * 60_000).toISOString(), gameId: o.gameId, joinUrl: publicUrl };
      console.log(`${c.ok("countdown")} "${b.label}" ${b.minutes} min (in the venue context now)`);
      return json(200, countdown);
    }
    if (req.url === "/internal/countdown" && req.method === "DELETE") {
      countdown = undefined;
      return json(200, { ok: true });
    }
    if (req.url === "/internal/results" && req.method === "POST") {
      const r = JSON.parse((await readBody(req)) || "{}") as { results?: { player?: { name?: string }; place?: number; score?: number }[] };
      if (!Array.isArray(r.results) || !r.results.length || r.results.some((x) => !x?.player?.name)) {
        console.log(c.bad("✗ results: need results: [{ player: { name }, place?, score? }]"));
        return json(400, { error: "results: [{ player: { name }, place?, score? }]" });
      }
      console.log(`${c.ok("results")} ${r.results.map((x) => `${x.place ? `#${x.place} ` : ""}${x.player!.name}${x.score !== undefined ? ` (${x.score})` : ""}`).join(", ")}`);
      mockResults.push({ ...(r as GameResult), gameId: o.gameId, at: new Date().toISOString() });
      if (mockResults.length > 200) mockResults.shift();
      return json(200, { ok: true });
    }
    // SDK 0.21.0: bg.results(). What this game reported, plus two pretend games' results.
    if (req.url?.startsWith("/internal/results") && req.method === "GET") {
      if (!o.manifest?.results?.read) {
        console.log(c.bad(`✗ results: bargames.json needs "results": { "read": true }`));
        return json(403, { error: `bargames.json doesn't declare "results": { "read": true }` });
      }
      const q = new URL(req.url, "http://x").searchParams;
      const since = q.get("since") ? Date.parse(q.get("since")!) : 0;
      const hour = 3600_000;
      const fake: ResultRecord[] = [
        { gameId: "fake-trivia", at: new Date(Date.now() - 26 * hour).toISOString(), roomCode: "TRIV", results: [{ player: { name: "Quizzy Rascals", team: true }, place: 1, score: 42 }, { player: { name: "Les Quizerables", team: true }, place: 2, score: 37 }] },
        { gameId: "fake-bingo", at: new Date(Date.now() - 2 * hour).toISOString(), roomCode: "BING", results: [{ player: { name: "Sam" }, place: 1 }, { player: { name: "Riley" }, place: 1 }] },
      ];
      return json(200, { results: [...fake, ...mockResults].filter((e) => (!q.get("gameId") || e.gameId === q.get("gameId")) && (Number.isNaN(since) || Date.parse(e.at) >= since)) });
    }
    if (req.url === "/internal/tvs" && req.method === "GET") {
      if (!o.manifest?.media && !o.manifest?.video?.play) return json(403, { error: "declare media in bargames.json to use this" });
      const launch = o.manifest.media?.launch ?? [];
      const video = Boolean(o.manifest.video?.play);
      return json(200, {
        tvs: [
          ...FAKE_TVS.map((t, i) => ({
            id: t.id,
            name: t.name,
            group: t.group,
            kind: i === 0 ? "roku" : video && FAKE_VIDEO[t.id] ? FAKE_VIDEO[t.id].kind : "airplay",
            ...(video && FAKE_VIDEO[t.id] ? { video: FAKE_VIDEO[t.id] } : {}),
            online: !t.unpaired,
            canLaunch: i === 0 ? launch.filter((a) => a === "youtube") : [],
            ...(i === 0 && launch.includes("youtube") ? { youtubeScreenId: "fake-screen-id-bar" } : {}),
            // SDK 0.10.4: the fake Roku starts on its home screen; a launch puts the app up.
            ...(i === 0 ? { activeApp: fakeRokuApp } : {}),
          })),
          ...(video ? VIDEO_ONLY_TVS.map((t) => ({ ...t, kind: "venuebox", video: FAKE_VIDEO[t.id], online: true, canLaunch: [] })) : []),
        ],
      });
    }
    if (req.url === "/internal/launch-app" && req.method === "POST") {
      const b = JSON.parse((await readBody(req)) || "{}") as { displayId?: string; app?: string };
      if (!o.manifest?.media?.launch.includes(String(b.app))) return json(200, { ok: false, reason: "not-allowed", message: `${b.app} isn't in media.launch` });
      if (b.displayId !== FAKE_TVS[0].id) return json(200, { ok: false, reason: "unsupported", message: "only the fake Roku (fake-bar) can start apps" });
      console.log(`${c.ok("launch")} ${b.app} on ${b.displayId} (pretend)`);
      fakeRokuApp = String(b.app);
      return json(200, { ok: true });
    }
    // SDK 0.17.0: video links. The link is never printed (it may carry a server key).
    if (req.url?.startsWith("/internal/video/")) {
      if (!o.manifest?.video?.play) {
        console.log(c.bad(`✗ ${req.method} ${req.url}: add "video": { "play": true } to bargames.json`));
        return json(403, { error: `This app didn't ask to play video on TVs: add "video": { "play": true } to bargames.json.` });
      }
      const url = new URL(req.url, "http://mock");
      const body = req.method === "POST" ? (JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>) : {};
      const id = String(body.displayId ?? url.searchParams.get("displayId") ?? "");
      const tv = FAKE_VIDEO[id];
      const name = [...FAKE_TVS, ...VIDEO_ONLY_TVS].find((t) => t.id === id)?.name ?? id;
      if (url.pathname === "/internal/video/status") {
        const v = videos.get(id);
        if (!v) return json(200, { state: "stopped" });
        const position = videoPos(v);
        if (position >= FAKE_VIDEO_SECONDS) {
          videos.delete(id);
          return json(200, { state: "stopped", position, duration: FAKE_VIDEO_SECONDS });
        }
        // SDK 0.19.0: the tracks on now, and what was asked from the TV's remote (handed over once).
        const remote = v.remote.splice(0);
        return json(200, { state: v.paused ? "paused" : "playing", position, duration: FAKE_VIDEO_SECONDS, ...(v.audio !== undefined ? { audio: v.audio } : {}), ...(v.subtitle !== undefined ? { subtitle: v.subtitle } : {}), ...(remote.length ? { remote } : {}) });
      }
      if (!tv) return json(200, { ok: false, reason: "unsupported", message: `${name} can't be handed a video (fake video TVs: ${Object.keys(FAKE_VIDEO).join(", ")})` });
      if (url.pathname === "/internal/video/play") {
        const bad = typeof body.url !== "string" || !/^https?:\/\//.test(body.url) ? "url: an http or https link" : typeof body.title !== "string" || !body.title ? "title required" : undefined;
        if (bad) {
          console.log(c.bad(`✗ playVideo: ${bad}`));
          return json(200, { ok: false, reason: "error", message: bad });
        }
        const start = tv.kind !== "roku" && typeof body.startAt === "number" ? Math.max(0, Math.floor(body.startAt)) : 0;
        const tracks = tv.formats?.tracks && body.tracks && typeof body.tracks === "object" ? (body.tracks as VideoTracks) : undefined;
        videos.set(id, { title: String(body.title), base: start, since: Date.now(), paused: false, tracks, ...(tracks?.audioId ? { audio: tracks.audioId } : {}), ...(tracks?.subtitleId !== undefined ? { subtitle: tracks.subtitleId } : {}), remote: [] });
        console.log(`${c.ok("video")} "${body.title}" on ${name}${start ? ` from ${start} s` : ""} (pretend, ${FAKE_VIDEO_SECONDS} s; link not shown)`);
        return json(200, tv.kind === "roku" && body.startAt ? { ok: true, message: `${name} starts from the beginning (a Roku can't start part-way through)` } : { ok: true });
      }
      if (url.pathname === "/internal/video/control") {
        const v = videos.get(id);
        if (body.action === "stop") {
          videos.delete(id);
          console.log(`${c.ok("video")} stopped on ${name}`);
          return json(200, { ok: true });
        }
        if (!v) return json(200, { ok: false, reason: "error", message: "nothing is playing" });
        // SDK 0.19.0: a player with tracks switches to one that's in the stream (index) or a subtitle file (url).
        if (typeof body.audio === "string" || body.subtitle !== undefined) {
          const audio = typeof body.audio === "string";
          const t = audio ? v.tracks?.audio?.find((x) => x.id === body.audio) : v.tracks?.subtitles?.find((x) => x.id === body.subtitle);
          const can = audio ? t?.index !== undefined : body.subtitle === null ? Boolean(v.tracks) : t !== undefined && (t.index !== undefined || Boolean(t.url));
          if (!can) return json(200, { ok: false, reason: "unsupported", message: `${name} can't switch to that track by itself: start the video again with it` });
          if (audio) v.audio = body.audio as string;
          else v.subtitle = body.subtitle as string | null;
          console.log(`${c.ok("video")} ${audio ? "audio" : "subtitles"} on ${name}: ${t?.label ?? "off"}`);
          return json(200, { ok: true });
        }
        if (typeof body.seek === "number") {
          if (tv.kind === "roku") return json(200, { ok: false, reason: "unsupported", message: `${name} can't seek (a Roku's built-in player can't); use pause and resume` });
          Object.assign(v, { base: Math.max(0, Math.min(FAKE_VIDEO_SECONDS, Math.floor(body.seek))), since: Date.now() });
          return json(200, { ok: true });
        }
        if (body.action === "pause" && !v.paused) Object.assign(v, { base: videoPos(v), paused: true });
        else if (body.action === "resume" && v.paused) Object.assign(v, { since: Date.now(), paused: false });
        else if (body.action !== "pause" && body.action !== "resume") return json(400, { error: 'action: "pause" | "resume" | "stop", or seek' });
        return json(200, { ok: true });
      }
      return json(404, { error: "no such video call" });
    }
    // SDK 0.28.0: the microphone. Everything the manifest asks for counts as approved here.
    if (req.url?.startsWith("/internal/audio/inputs") || req.url?.startsWith("/internal/audio/listen")) {
      if (!o.manifest?.audio?.listen) {
        console.log(c.bad(`✗ ${req.method} ${req.url}: add "audio": { "listen": true } to bargames.json`));
        return json(403, { error: 'This app didn\'t ask for the microphone: add "audio": { "listen": true } to bargames.json.' });
      }
      return mockMic.handle(req, res, json);
    }
    // SDK 0.29.0: following a room. The mock box pretends the room is on the first TV.
    if (req.url === CAPTION_PATHS.follow || req.url?.startsWith(CAPTION_PATHS.target)) {
      // SDK 0.29.2: target() works with "show" or "follow" (as on a box); follow() needs "follow".
      const isTarget = req.url.startsWith(CAPTION_PATHS.target);
      if (!o.manifest?.captions?.follow && !(isTarget && o.manifest?.captions?.show)) {
        console.log(c.bad(`✗ ${req.method} ${req.url}: add "captions": { "follow": true } to bargames.json`));
        return json(403, { error: 'This game didn\'t ask for captions on its rooms: add "captions": { "follow": true } to bargames.json.' });
      }
      const first = FAKE_TVS.find((t) => !t.unpaired);
      const target = (room?: string) => ({
        ...(captionFollow ? { following: captionFollow, mine: !room || room.toUpperCase() === captionFollow.room } : {}),
        // Pretend: the followed room is on the first TV; with no room, captions go to every TV.
        tvs: captionFollow ? (first ? [first.id] : []) : FAKE_TVS.filter((t) => !t.unpaired).map((t) => t.id),
        names: Object.fromEntries(FAKE_TVS.filter((t) => !t.unpaired).map((t) => [t.id, t.name])),
        active: Boolean(captionsOnAt),
        // SDK 0.29.3: the pretend box can always caption (set BG_CAPTIONS=off to try "no captioning app").
        available: process.env.BG_CAPTIONS !== "off",
        style: {},
      });
      if (isTarget) {
        if (req.method !== "GET") return json(405, { error: "GET" });
        return json(200, target(new URL(req.url, "http://x").searchParams.get("room") ?? undefined));
      }
      if (req.method !== "POST") return json(405, { error: "POST" });
      const b = JSON.parse((await readBody(req)) || "{}") as { room?: unknown; on?: unknown };
      if (typeof b.room !== "string" || !b.room.trim() || typeof b.on !== "boolean") return json(400, { error: "room (string) and on (true/false)" });
      const room = b.room.trim().toUpperCase();
      if (b.on) captionFollow = { gameId: o.manifest.id, room, since: new Date().toISOString() };
      else if (captionFollow?.room === room) captionFollow = undefined;
      console.log(`${c.ok("captions")} ${b.on ? `follow room ${room}` : `stop following room ${room}`} ${c.dim("(a real box puts them on the TVs showing it)")}`);
      return json(200, target(room));
    }
    // SDK 0.28.0: captions. Printed here; a real box draws them on its TVs.
    if (req.url === CAPTION_PATHS.show || req.url === CAPTION_PATHS.clear) {
      if (req.method !== "POST") return json(405, { error: "POST" });
      if (!o.manifest?.captions?.show) {
        console.log(c.bad(`✗ ${req.method} ${req.url}: add "captions": { "show": true } to bargames.json`));
        return json(403, { error: 'This app didn\'t ask to show captions: add "captions": { "show": true } to bargames.json.' });
      }
      const b = JSON.parse((await readBody(req)) || "{}") as { text?: unknown; final?: unknown; tvs?: unknown };
      const known = FAKE_TVS.filter((t) => !t.unpaired).map((t) => t.id);
      if (b.tvs !== undefined && !(Array.isArray(b.tvs) && b.tvs.every((t) => typeof t === "string"))) return json(400, { error: "tvs: a list of TV ids" });
      const asked = (b.tvs as string[] | undefined) ?? known;
      const result = { shown: asked.filter((t) => known.includes(t)), skipped: asked.filter((t) => !known.includes(t)).map((tv) => ({ tv, reason: FAKE_TVS.some((x) => x.id === tv) ? "off" : "no such TV" })) };
      const off = () => {
        captionsOnAt = 0;
        clearTimeout(captionsTimer);
        console.log(`${c.ok("event")} captions_off (sent by the box)`);
      };
      if (req.url === CAPTION_PATHS.clear) {
        if (captionsOnAt) off();
        return json(200, result);
      }
      if (typeof b.text !== "string" || typeof b.final !== "boolean") return json(400, { error: "text (string) and final (true/false)" });
      const text = b.text.replace(/\s+/g, " ").trim().slice(0, 300);
      if (!text) return json(200, result);
      if (!captionsOnAt) console.log(`${c.ok("event")} captions_on (sent by the box)`);
      captionsOnAt = Date.now();
      clearTimeout(captionsTimer);
      captionsTimer = setTimeout(off, 60_000);
      captionsTimer.unref();
      if (b.final) console.log(`${c.ok("caption")} ${text} ${c.dim(`→ ${result.shown.join(", ") || "no TVs"}`)}`);
      return json(200, result);
    }
    // SDK 0.13.0: audio. Pretend outputs; "playing" runs in real time (durationMs, else 30 s).
    if (req.url?.startsWith("/internal/audio/")) {
      if (!o.manifest?.audio?.play) {
        console.log(c.bad(`✗ ${req.method} ${req.url}: add "audio": { "play": true } to bargames.json`));
        return json(403, { error: 'This app didn\'t ask to play sound: add "audio": { "play": true } to bargames.json.' });
      }
      return mockAudio.handle(req, json);
    }
    // SDK 0.12.0: integrations. Everything they declare counts as approved here.
    if (req.url?.startsWith("/internal/integration/")) {
      if (!o.manifest || !isIntegration(o.manifest)) return json(401, { error: 'not an integration (kind "integration" in bargames.json)' });
      const need = (p: string) => {
        if (perms.has(p)) return false;
        console.log(c.bad(`✗ ${req.method} ${req.url}: needs the "${p}" permission in integration.permissions`));
        json(403, { error: `the venue hasn't allowed "${p}" for this integration` });
        return true;
      };
      const url = req.url.split("?")[0];
      if (Date.now() < downUntil && url !== INTEGRATION_PATHS.stream) return json(503, { error: "the box is restarting (mock-box /drop?for=N)" });
      if (url === INTEGRATION_PATHS.catalog && req.method === "GET") return json(200, catalog());
      if (url === INTEGRATION_PATHS.stream && req.method === "GET") {
        if (Date.now() < downUntil) return json(503, { error: "the box is restarting (mock-box /drop?for=N)" });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        const send = (m: IntegrationMessage) => res.write(`data: ${JSON.stringify(m)}\n\n`);
        const st = { send, drop: () => res.end() };
        streams.add(st);
        send({ type: "hello", catalog: catalog() });
        console.log(`${c.ok("stream")} connected; a pretend game event every 30 s, a TV going on/offline every 60 s`);
        let n = 0;
        const t = setInterval(() => {
          n++;
          if (perms.has("events")) send({ type: "event", event: { type: n % 2 ? "round_started" : "winner", gameId: "bingo", roomCode: "TEST", data: n % 2 ? { round: n } : { name: "Sam" }, at: new Date().toISOString() } });
          if (n % 2 === 0) {
            fakePatioOnline = !fakePatioOnline;
            send({ type: "catalog", catalog: catalog() });
          }
        }, 30_000);
        req.on("close", () => {
          clearInterval(t);
          streams.delete(st);
        });
        return;
      }
      if (url === INTEGRATION_PATHS.report && req.method === "PUT") {
        const r = JSON.parse((await readBody(req)) || "{}") as IntegrationReport;
        if (!["setup", "ok", "warn", "error"].includes(r.state)) return json(400, { error: "state: setup, ok, warn or error" });
        if (r.pairing?.expiresAt !== undefined && !Number.isFinite(Date.parse(r.pairing.expiresAt))) console.log(c.bad(`✗ report: pairing.expiresAt "${r.pairing.expiresAt}" isn't an ISO time; the box ignores it`));
        lastReport = r;
        if (r.pairing?.expiresAt) console.log(`${c.dim(`    pairing code expires ${r.pairing.expiresAt}`)}`);
        if (r.actions?.length) console.log(c.dim(`    buttons: ${r.actions.map((a) => a.id).join(", ")} (press one: curl -X POST ${origin}${MOCK_INTEGRATION_PATH}/action/<id>)`));
        console.log(`${c.ok("report")} [${r.state}] ${r.message ?? ""}${r.pairing ? `\n    pairing: ${[r.pairing.qr, r.pairing.code].filter(Boolean).join(" · ")}` : ""}${(r.details ?? []).map((d) => `\n    ${d.label}: ${d.value}`).join("")}`);
        return json(200, { ok: true });
      }
      // SDK 0.30.0: devices for TVs and Devices.
      if (url === INTEGRATION_PATHS.devices && req.method === "PUT") {
        if (need("devices")) return;
        const list = cleanDevices((JSON.parse((await readBody(req)) || "{}") as { devices?: unknown }).devices);
        if (typeof list === "string") {
          console.log(c.bad(`✗ devices: ${list}`));
          return json(400, { error: list });
        }
        mockDevices = list;
        console.log(`${c.ok("devices")} ${list.length}: ${list.map((d) => `${d.name} (${d.kind}${d.controls?.onOff ? ", on/off" : ""}${d.controls?.level ? ", level" : ""})`).join(", ") || "none"}`);
        if (list.some((d) => d.controls)) console.log(c.dim(`    switch one as staff would: curl -X POST ${origin}${MOCK_INTEGRATION_PATH}/device/<id> -d '{"on":true}'`));
        return json(200, { ok: true, devices: list.length });
      }
      const devOne = /^\/internal\/integration\/devices\/([^/]+)$/.exec(url);
      if (devOne && req.method === "PATCH") {
        if (need("devices")) return;
        const dev = mockDevices.find((d) => d.id === decodeURIComponent(devOne[1]));
        if (!dev) return json(404, { error: `no device ${decodeURIComponent(devOne[1])} (send the list first: PUT ${INTEGRATION_PATHS.devices})` });
        const b = JSON.parse((await readBody(req)) || "{}") as { state?: unknown; online?: unknown };
        if (b.online !== undefined && typeof b.online !== "boolean") return json(400, { error: "online: true or false" });
        const state = cleanDeviceState(b.state);
        if (typeof state === "string") return json(400, { error: state });
        if (b.state !== undefined) dev.state = { ...dev.state, ...state };
        if (b.online === false) dev.online = false;
        else if (b.online === true) delete dev.online;
        console.log(`${c.ok("device")} ${dev.name}: ${JSON.stringify(dev.state ?? {})}${dev.online === false ? " (offline)" : ""}`);
        return json(200, { device: dev });
      }
      // SDK 0.22.0: members, for POS connectors.
      if (url.startsWith("/internal/integration/members")) {
        if (need("members")) return;
        try {
          const body = req.method === "GET" || req.method === "DELETE" ? {} : (JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>);
          if (url === INTEGRATION_PATHS.memberFind) {
            const m = (typeof body.externalId === "string" && body.externalId ? mockMembers.findByLink(o.gameId, body.externalId) : undefined) ?? mockMembers.find({ phone: body.phone as string | undefined, email: body.email as string | undefined });
            return json(200, { member: m ? memberView(m) : null });
          }
          const one = /^\/internal\/integration\/members\/([^/]+)(?:\/(link|points))?$/.exec(url);
          const m = one && mockMembers.get(one[1]);
          if (!one || !m) return json(404, { error: "no such member" });
          if (!one[2] && req.method === "GET") return json(200, { member: memberView(m) });
          if (one[2] === "link" && req.method === "PUT") return json(200, { member: memberView(mockMembers.setLink(m.id, o.gameId, { externalId: String(body.externalId ?? ""), note: body.note as string | undefined })) });
          if (one[2] === "link" && req.method === "DELETE") return json(200, { member: memberView(mockMembers.setLink(m.id, o.gameId, null)) });
          if (one[2] === "points" && req.method === "POST") return json(200, { member: memberView(mockMembers.award(m.id, body as { points: number; note?: string }, o.gameId)) });
          return json(404, { error: "not found" });
        } catch (err) {
          if (err instanceof MemberError) return json(err.status, { error: err.message });
          throw err;
        }
      }
      const scene = /^\/internal\/integration\/scenes\/([^/]+)\/run$/.exec(url);
      if (scene && req.method === "POST") {
        if (need("scenes")) return;
        const id = decodeURIComponent(scene[1]);
        if (!MOCK_SCENES.some((s) => s.id === id)) return json(404, { error: `no scene ${id}` });
        console.log(`${c.ok("scene")} ${id} ran (pretend)`);
        return json(200, { ok: true, steps: [{ step: `pretend scene ${id}`, ok: true }] });
      }
      const power = /^\/internal\/integration\/tvs\/([^/]+)\/power$/.exec(url);
      if (power && req.method === "POST") {
        if (need("tvs")) return;
        const id = decodeURIComponent(power[1]);
        const { on } = JSON.parse((await readBody(req)) || "{}") as { on?: unknown };
        if (typeof on !== "boolean") return json(400, { error: "on: true or false" });
        // SDK 0.13.2: from the catalog (edits included), with the real box's answers.
        const tv = catalog().tvs?.find((t) => t.id === id);
        if (!tv) return json(404, { error: `no TV ${id}` });
        if (!tv.power) return json(400, { error: `${tv.name} can't be switched on or off by the box` });
        if (!tv.online) {
          console.log(c.warn(`! TV power: ${id} is offline (pretend failure)`));
          return json(502, { error: `${tv.name} didn't answer` });
        }
        console.log(`${c.ok("TV power")} ${id} ${on ? "on" : "off"} (pretend)`);
        return json(200, { ok: true });
      }
      return json(404, { error: "not found" });
    }
    if (req.url?.startsWith("/internal/guests")) {
      if (!o.manifest?.guests) return json(403, { error: 'add "guests" to bargames.json' });
      const url = req.url.split("?")[0];
      if (url === GUEST_PATHS.list && req.method === "GET") return json(200, [...mockGuests.values()].filter((g) => guestLive(g.id)).map(({ revoked: _r, ...g }) => g));
      if (url === GUEST_PATHS.cohost && req.method === "POST") {
        if (!o.manifest.guests.cohosts) return json(403, { error: 'add "guests": { "cohosts": true } to bargames.json' });
        const b = JSON.parse((await readBody(req)) || "{}") as { guestId?: string; label?: string };
        const host = guestLive(b.guestId);
        if (!host) return json(404, { error: "no such guest (or their link ended)" });
        if (host.role !== "host") return json(403, { error: "only a guest host can add a co-host" });
        const label = typeof b.label === "string" ? b.label.trim().slice(0, 60) : "";
        if (!label) return json(400, { error: "label: who the co-host is" });
        const g = newMockGuest(label, "cohost", host.id);
        console.log(`${c.ok("guest")} ${host.label} added co-host ${label}: ${guestUrl(g.id)}`);
        return json(200, { ...g, url: guestUrl(g.id) });
      }
      const one = /^\/internal\/guests\/([^/]+)$/.exec(url);
      if (one && req.method === "DELETE") {
        const g = mockGuests.get(decodeURIComponent(one[1]));
        if (!g) return json(404, { error: "no such guest" });
        g.revoked = true;
        console.log(`${c.ok("guest")} ${g.label}'s link turned off`);
        return json(200, { ok: true });
      }
      return json(404, { error: "not found" });
    }
    if (req.url?.startsWith("/internal/matches")) {
      if (!o.manifest?.tournaments) return json(403, { error: 'add "tournaments": true to bargames.json' });
      const url = req.url.split("?")[0];
      if (url === MATCH_PATHS.games && req.method === "GET") return json(200, [MOCK_MATCH_GAME]);
      if (url === MATCH_PATHS.start && req.method === "POST") {
        const b = JSON.parse((await readBody(req)) || "{}") as Partial<MatchStart>;
        if (b.gameId !== MOCK_MATCH_GAME.id) return json(404, { error: `${b.gameId} can't play matches here (the mock box has ${MOCK_MATCH_GAME.id})` });
        if (typeof b.matchId !== "string" || !b.matchId || !Array.isArray(b.players) || b.players.length !== 2 || b.players.some((p) => !p?.name)) return json(400, { error: "matchId and 2 players with names" });
        const had = mockMatches.get(b.matchId);
        if (had?.status === "playing") return json(200, had);
        const rec: MatchRecord = { matchId: b.matchId, appId: o.gameId, gameId: MOCK_MATCH_GAME.id, roomCode: `M${(mockMatches.size + 1).toString().padStart(3, "0")}`, players: b.players, ...(b.title ? { title: b.title } : {}), status: "playing", createdAt: new Date().toISOString(), joinUrl: `${localUrl}/__bargames/dev/fake-pool/join/M` };
        mockMatches.set(rec.matchId, rec);
        console.log(`${c.ok("match")} ${rec.matchId} started in ${MOCK_MATCH_GAME.name}: ${rec.players.map((p) => p.name).join(" vs ")}${b.displayIds?.length ? ` on ${b.displayIds.join(", ")}` : ""}`);
        console.log(c.dim(`    finish it: curl -X POST ${origin}${MOCK_MATCHES_PATH}/${encodeURIComponent(rec.matchId)}/result -d '{"winner":"${rec.players[1].name}"}'`));
        return json(200, rec);
      }
      const one = /^\/internal\/matches\/([^/]+)$/.exec(url);
      if (one && req.method === "GET") {
        const rec = mockMatches.get(decodeURIComponent(one[1]));
        return rec ? json(200, rec) : json(404, { error: "no such match" });
      }
      return json(404, { error: "not found" });
    }
    if (req.url?.startsWith("/internal/profiles")) return json(501, { error: "player profiles aren't built yet" });
    if (req.url === "/internal/venue") {
      const ctx = mockContext(o.gameId, o.displayName, localUrl, { announcement: o.announcement, announcementShow: o.announcementShow, announcementPosition: o.announcementPosition, app: o.manifest ? isApp(o.manifest) : false });
      // --public-url: the game's own address is the pretend venue one; box links stay local.
      // SDK 0.13.2: short room links (the mock gateway answers them under --base).
      if (base && !o.noRoomLinks) ctx.venue.roomLinks = true;
      if (o.playUrl) ctx.venue.playUrl = o.playUrl;
      if (publicUrl !== localUrl) {
        ctx.game.publicUrl = publicUrl;
        for (const g of [...(ctx.venue.games ?? []), ...(ctx.venue.apps ?? []), ...(ctx.venue.modules ?? [])]) if (g.id === o.gameId) g.url = publicUrl;
      }
      if (countdown && Date.parse(countdown.endsAt) > Date.now()) ctx.venue.countdown = countdown;
      if (mockHours !== "none") {
        const day = mockHours === "open" ? { open: "00:00", close: "00:00" } : mockHours === "closes" ? mockDay : null;
        ctx.venue.hours = { sun: day, mon: day, tue: day, wed: day, thu: day, fri: day, sat: day };
      }
      return json(200, ctx);
    }
    if (req.url === "/internal/displays" && req.method === "GET") {
      if (o.castFromGames === false) return json(200, { enabled: false, pinRequired: false, displays: [] } satisfies CastTargets);
      const displays: CastDisplay[] = FAKE_TVS.map((t) => ({ id: t.id, name: t.name, group: t.group, busy: showing.has(t.id), showingThisGame: showing.has(t.id), roomCode: showing.get(t.id) }));
      return json(200, { enabled: true, pinRequired: Boolean(o.tvPin), displays } satisfies CastTargets);
    }
    if ((req.url === "/internal/cast" || req.url === "/internal/cast/stop") && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}") as { roomCode?: unknown; displayIds?: unknown; pin?: unknown };
      const gate = castGate(body.pin);
      if (gate) {
        console.log(c.warn(`! cast refused: ${gate[1]}`));
        return json(gate[0], { error: gate[1] });
      }
      const ids = Array.isArray(body.displayIds) ? body.displayIds.map(String) : [];
      if (!ids.length) return json(400, { error: "pick at least one TV" });
      const results: Record<string, { ok: boolean; message?: string }> = {};
      if (req.url === "/internal/cast/stop") {
        for (const id of ids) {
          if (showing.delete(id)) console.log(`${c.ok("TV off")} ${id}`);
          results[id] = { ok: true };
        }
        return json(200, { ok: true, results });
      }
      const room = body.roomCode;
      if (!o.manifest?.routes.table) return json(400, { error: "this game has no TV view (routes.table in bargames.json)" });
      const display = isApp(o.manifest);
      if (!display) {
        if (typeof room !== "string" || !room) return json(400, { error: "roomCode required" });
        if (!(await gameRooms()).rooms?.some((r) => r.code === room)) {
          console.log(c.bad(`✗ cast: room ${room} isn't in your status; the box only casts rooms the game lists`));
          return json(404, { error: `no room ${room}` });
        }
      }
      // Apps have no rooms: the box casts their TV view as is.
      const url = joinUrl(localUrl, display ? o.manifest.routes.table : tableUrl(o.manifest, room as string)!);
      for (const id of ids) {
        const tv = FAKE_TVS.find((t) => t.id === id);
        if (!tv) {
          results[id] = { ok: false, message: "no such TV" };
          continue;
        }
        if (tv.unpaired) {
          (results as Record<string, { ok: boolean; message?: string; needsCode?: boolean }>)[id] = { ok: false, needsCode: true, message: `${tv.name} is showing an AirPlay code. Enter it under TVs (needed once per TV).` };
          console.log(`${c.warn("TV needs pairing")} ${id} (what an unpaired TV answers)`);
          continue;
        }
        showing.set(id, typeof room === "string" && room ? room : o.gameId);
        results[id] = { ok: true };
        console.log(`${c.ok("TV cast")} ${id} → ${url}`);
      }
      const failed = Object.values(results).filter((r) => !r.ok).length;
      return json(200, { ok: failed === 0, message: failed ? `${failed} TV(s) didn't start` : undefined, results });
    }
    if (req.url === "/internal/events" && req.method === "POST") {
      const evt = JSON.parse((await readBody(req)) || "{}") as { type?: string; roomCode?: string; sessionKind?: string; data?: unknown };
      const problems: string[] = [];
      if (!evt.type || !(STANDARD_EVENTS as readonly string[]).includes(evt.type) && !/^x-[a-z0-9-]+$/.test(evt.type)) problems.push("type must be a standard event or start with x-");
      // game_result comes from bg.reportResults() itself, so it needn't be declared (SDK 0.11.4).
      if (evt.type && evt.type !== "game_result" && o.manifest && !declared.has(evt.type)) problems.push(`"${evt.type}" isn't listed in bargames.json "events"`);
      if (evt.roomCode !== undefined && typeof evt.roomCode !== "string") problems.push("roomCode must be a string");
      if (evt.sessionKind && !["venue", "patron", "private"].includes(evt.sessionKind)) problems.push("sessionKind must be venue|patron|private");
      const line = `${evt.type} ${c.dim(`room=${evt.roomCode ?? "-"} kind=${evt.sessionKind ?? "-"}`)} ${evt.data ? JSON.stringify(evt.data) : ""}`;
      console.log(problems.length ? c.bad(`✗ event ${line}\n    ${problems.join("\n    ")}`) : `${c.ok("● event")} ${line}`);
      return problems.length ? json(400, { error: problems.join("; ") }) : (res.writeHead(204), res.end());
    }
    json(404, { error: "not found" });
  });

  // Fake gateway: what a browser on the venue LAN goes through.
  const target = new URL(o.gameUrl);
  const forwardHeaders = (req: IncomingMessage): OutgoingHttpHeaders => {
    const h: OutgoingHttpHeaders = { ...req.headers };
    for (const k of Object.values(HEADERS)) delete h[k];
    delete h["cf-connecting-ip"];
    h[HEADERS.via] = "1";
    h[HEADERS.clientIp] = req.socket.remoteAddress ?? "";
    h[HEADERS.access] = "local";
    // Staff sign-in (SDK 0.7.0): the cookie from MOCK_STAFF_PATH becomes the staff header.
    const cookies = String(req.headers.cookie ?? "").split(";").map((c) => c.trim()).filter(Boolean);
    if (cookies.includes(`${MOCK_STAFF_COOKIE}=1`)) h[HEADERS.staff] = "1";
    // SDK 0.16.0: a pretend guest (only when the manifest declares "guests", as on a box).
    const guest = o.manifest?.guests ? guestLive(cookies.find((c) => c.startsWith(`${MOCK_GUEST_COOKIE}=`))?.slice(MOCK_GUEST_COOKIE.length + 1)) : undefined;
    if (guest) {
      h[HEADERS.guest] = guest.id;
      h[HEADERS.guestRole] = guest.role;
      h[HEADERS.guestName] = encodeURIComponent(guest.label);
    }
    // SDK 0.20.0: a pretend box screen.
    const screen = cookies.find((c) => c.startsWith(`${MOCK_SCREEN_COOKIE}=`))?.slice(MOCK_SCREEN_COOKIE.length + 1);
    if (screen) {
      const [name, touch, view] = decodeURIComponent(screen).split("|");
      h[HEADERS.screen] = "local:MOCK-1";
      h[HEADERS.screenName] = encodeURIComponent(name || "Box screen");
      h[HEADERS.screenTouch] = touch === "1" ? "1" : "0";
      // SDK 0.27.0: ?view=<one of your manifest views>, as if staff put that view on this screen.
      if (view) h[HEADERS.screenView] = view;
    }
    // SDK 0.22.0: a pretend member, and whether the visitor is at the venue.
    const member = cookies.find((c) => c.startsWith(`${MOCK_MEMBER_COOKIE}=`))?.slice(MOCK_MEMBER_COOKIE.length + 1);
    if (member && isMemberId(member)) h[HEADERS.member] = member;
    h[HEADERS.onSite] = cookies.includes(`${MOCK_OFFSITE_COOKIE}=1`) ? "0" : "1";
    if (h[HEADERS.onSite] === "0") h[HEADERS.access] = "open";
    else {
      const via = cookies.find((c) => c.startsWith(`${MOCK_ONSITE_VIA_COOKIE}=`))?.slice(MOCK_ONSITE_VIA_COOKIE.length + 1);
      h[HEADERS.access] = via === "local" || via === "whitelist" ? via : "venue-ip";
    }
    const rest = cookies.filter((c) => ![MOCK_STAFF_COOKIE, MOCK_GUEST_COOKIE, MOCK_SCREEN_COOKIE, MOCK_MEMBER_COOKIE, MOCK_OFFSITE_COOKIE, MOCK_ONSITE_VIA_COOKIE].some((n) => c.startsWith(`${n}=`))).join("; ");
    if (rest) h.cookie = rest;
    else delete h.cookie;
    h["x-forwarded-proto"] = "http";
    h["x-forwarded-for"] = req.socket.remoteAddress ?? "";
    h["x-forwarded-host"] = req.headers.host ?? "";
    return h;
  };
  /** Where a request goes under the prefix: the game's own path, a redirect, or nowhere. */
  const underBase = (url: string): { path?: string; redirect?: string } => {
    if (!base) return { path: url };
    const [p, q] = [url.split("?")[0], url.includes("?") ? url.slice(url.indexOf("?")) : ""];
    if (p === base) return { redirect: `${base}/${q}` };
    if (p === "/") return { redirect: `${base}/` };
    return p.startsWith(base + "/") ? { path: url.slice(base.length) } : {};
  };
  const gateway = createServer((req, res) => {
    // SDK 0.35.0: draws a scene document the way a TV app would: /__bargames/scene-preview?url=/tv.json
    if (req.method === "GET" && req.url?.split("?")[0] === SCENE_PREVIEW_PATH) {
      const q = new URL(req.url, "http://x").searchParams;
      const asked = q.get("url") || (o.manifest?.routes.scene && !o.manifest.routes.scene.includes("{code}") ? (base ?? "") + o.manifest.routes.scene : "");
      if (!asked) {
        res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
        return void res.end(`Add ?url=<your scene's path>, for example ${SCENE_PREVIEW_PATH}?url=/tv.json`);
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return void res.end(scenePreviewHtml(asked));
    }
    if (req.method === "GET" && req.url?.startsWith(SCENE_FONT_PATH)) {
      const name = req.url.slice(SCENE_FONT_PATH.length).split("?")[0];
      const file = /^Inter-(Regular|Bold)\.ttf$/.test(name) ? path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets", "fonts", name) : "";
      if (!file || !existsSync(file)) {
        res.writeHead(404);
        return void res.end();
      }
      res.writeHead(200, { "content-type": "font/ttf", "cache-control": "max-age=86400" });
      return void res.end(readFileSync(file));
    }
    // Pretend staff sign-in: what the box's "Settings" link does (no box login to check here).
    // /__bargames/staff?next=/admin signs you in; ?off=1 signs you out.
    const staffPath = req.url?.split("?")[0];
    if (staffPath === PATHS.staff || (base && staffPath === base + PATHS.staff)) {
      const q = new URL(req.url!, "http://x").searchParams;
      const asked = q.get("next")?.startsWith("/") && !q.get("next")!.startsWith("//") ? q.get("next")! : "/";
      // Like the box: a game path without the prefix gets it ("/admin" → "/menu/admin").
      const next = !base || asked === base || asked.startsWith(base + "/") ? asked : base + asked;
      const off = q.get("off") === "1";
      res.writeHead(303, { location: next, "set-cookie": `${MOCK_STAFF_COOKIE}=${off ? "" : "1"}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${off ? 0 : 43200}` });
      console.log(`${c.ok(off ? "staff signed out" : "staff signed in")} (requests now ${off ? "without" : "with"} ${HEADERS.staff}: 1)`);
      return void res.end();
    }
    // SDK 0.16.0: pretend guest link. ?name=Dana [&as=cohost] makes one; ?t=<id> opens one
    // (bg.guests.addCohost's url); ?off=1 stops being a guest.
    if (staffPath === PATHS.guest || (base && staffPath === base + PATHS.guest)) {
      const q = new URL(req.url!, "http://x").searchParams;
      if (!o.manifest?.guests) {
        res.writeHead(404, { "content-type": "text/plain" });
        return void res.end('Add "guests" to bargames.json first (then restart the mock box).');
      }
      if (q.get("off") === "1") {
        res.writeHead(303, { location: base ? `${base}/` : "/", "set-cookie": `${MOCK_GUEST_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
        console.log(c.ok("guest signed out"));
        return void res.end();
      }
      let g = q.get("t") ? guestLive(q.get("t")!) : undefined;
      if (q.get("t") && !g) {
        res.writeHead(403, { "content-type": "text/plain" });
        return void res.end("This guest link has ended or was turned off.");
      }
      if (!g) {
        const role: GuestRole = q.get("as") === "cohost" ? "cohost" : "host";
        const host = role === "cohost" ? ([...mockGuests.values()].find((x) => x.role === "host" && guestLive(x.id)) ?? newMockGuest("Guest host", "host")) : undefined;
        g = guestLive(newMockGuest(q.get("name")?.slice(0, 60) || (role === "host" ? "Guest host" : "Co-host"), role, host?.id).id)!;
      }
      const landing = o.manifest.guests.path ?? o.manifest.routes.host ?? "/";
      res.writeHead(303, { location: `${base ?? ""}${landing}`, "set-cookie": `${MOCK_GUEST_COOKIE}=${g.id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=21600` });
      console.log(`${c.ok("guest")} ${g.label} (${g.role}) signed in (requests now with ${HEADERS.guest}: ${g.id})`);
      return void res.end();
    }
    // SDK 0.20.0: pretend to be the box's own screen: ?name=Door&touch=1; ?off=1 to stop.
    if (staffPath === MOCK_SCREEN_PATH || (base && staffPath === base + MOCK_SCREEN_PATH)) {
      const q = new URL(req.url!, "http://x").searchParams;
      const off = q.get("off") === "1";
      const view = /^[a-z0-9][a-z0-9-]{0,31}$/.test(q.get("view") ?? "") ? (q.get("view") as string) : "";
      const value = encodeURIComponent(`${(q.get("name") || "Box screen").slice(0, 60)}|${q.get("touch") === "1" ? "1" : "0"}|${view}`);
      const table = o.manifest?.routes.table;
      const landing = table && !table.includes("{") ? table : "/";
      res.writeHead(303, { location: `${base ?? ""}${landing}`, "set-cookie": `${MOCK_SCREEN_COOKIE}=${off ? "" : value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${off ? 0 : 86400}` });
      console.log(c.ok(off ? "no longer a box screen" : `this browser is now a box screen (requests with ${HEADERS.screen}: local:MOCK-1)`));
      return void res.end();
    }
    // SDK 0.22.0: be a member (?id=…; ?off=1 to stop), or be somewhere else (off-site).
    if (staffPath === MOCK_MEMBER_PATH || (base && staffPath === base + MOCK_MEMBER_PATH) || staffPath === PATHS.member || (base && staffPath === base + PATHS.member)) {
      const q = new URL(req.url!, "http://x").searchParams;
      const dev = staffPath.endsWith(MOCK_MEMBER_PATH);
      const off = q.get("off") === "1" || q.get("out") === "1";
      const t = q.get("t");
      if (!dev && !off && !t) {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        return void res.end("Mock box: how to become a member. On a real box this page says: check in, then scan the code the check-in screen shows.");
      }
      const id = off ? "" : dev ? (q.get("id") ?? MOCK_MEMBERS[0].id) : (mockLinks.get(t!) ?? "");
      if (!off && !mockMembers.get(id)) {
        res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        return void res.end("This link has expired or was already used.");
      }
      if (t) mockLinks.delete(t);
      const next = q.get("next");
      res.writeHead(303, { location: `${base ?? ""}${next && next.startsWith("/") && !next.startsWith("//") ? next : "/"}`, "set-cookie": `${MOCK_MEMBER_COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${off ? 0 : 86400}` });
      console.log(c.ok(off ? "no longer a member" : `this browser is now member ${id} (requests with ${HEADERS.member})`));
      return void res.end();
    }
    // SDK 0.22.1: pretend a member just checked in (?id=…; none: the first pretend member).
    // A connector with the "members" permission hears it on its stream.
    if (staffPath === MOCK_CHECKIN_PATH || (base && staffPath === base + MOCK_CHECKIN_PATH)) {
      const id = new URL(req.url!, "http://x").searchParams.get("id") ?? MOCK_MEMBERS[0].id;
      res.writeHead(mockMembers.get(id) ? 200 : 404, { "content-type": "application/json" });
      if (!mockMembers.get(id)) return void res.end(JSON.stringify({ error: "no such member" }));
      const m = mockMembers.recordVisit(id);
      return void res.end(JSON.stringify({ ok: true, memberId: m.id, visit: m.visitCount }));
    }
    if (staffPath === MOCK_HOURS_PATH || (base && staffPath === base + MOCK_HOURS_PATH)) {
      const st = new URL(req.url!, "http://x").searchParams.get("state");
      mockHours = st === "open" || st === "closed" || st === "closes" ? st : "none";
      if (mockHours === "closes") {
        const mins = Math.min(Math.max(Number(new URL(req.url!, "http://x").searchParams.get("in")) || 30, 1), 600);
        const hhmm = (t: number) => new Intl.DateTimeFormat("en-GB", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(t));
        mockDay = { open: hhmm(Date.now() - 3600e3), close: hhmm(Date.now() + mins * 60e3) };
      }
      res.writeHead(200, { "content-type": "application/json" });
      console.log(c.ok(`the pretend venue's hours: ${mockHours === "none" ? "not set" : mockHours === "open" ? "open all day" : mockHours === "closes" ? `${mockDay!.open} to ${mockDay!.close} every day (closing soon)` : "closed every day"} (apps see it after their venue cache)`));
      return void res.end(JSON.stringify({ ok: true, hours: mockHours, ...(mockHours === "closes" ? { day: mockDay } : {}) }));
    }
    if (staffPath === MOCK_OFFSITE_PATH || (base && staffPath === base + MOCK_OFFSITE_PATH)) {
      const q = new URL(req.url!, "http://x").searchParams;
      const via = q.get("via");
      if (via === "local" || via === "venue-ip" || via === "whitelist") {
        res.writeHead(303, { location: `${base ?? ""}/`, "set-cookie": [`${MOCK_ONSITE_VIA_COOKIE}=${via}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400`, `${MOCK_OFFSITE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`] });
        console.log(c.ok(`this browser is at the venue, via ${via} (bg.onSiteVia)`));
        return void res.end();
      }
      const off = q.get("off") === "1";
      res.writeHead(303, { location: `${base ?? ""}/`, "set-cookie": `${MOCK_OFFSITE_COOKIE}=${off ? "" : "1"}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${off ? 0 : 86400}` });
      console.log(c.ok(off ? "back at the venue" : `this browser is now away from the venue (${HEADERS.onSite}: 0${o.manifest?.onSite ? '; this app is "onSite", so it answers 403' : ""})`));
      return void res.end();
    }
    // SDK 0.24.0: an "openHoursOnly" app while the pretend venue is closed.
    if (o.manifest?.openHoursOnly && mockHours === "closed" && !String(req.headers.cookie ?? "").includes(`${MOCK_STAFF_COOKIE}=1`)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      return void res.end("Closed: this app works during business hours. (Mock box: open /__bargames/dev/hours?state=open.)");
    }
    // SDK 0.22.0: an "onSite" app, asked for from somewhere else: refused, as on the box.
    if (o.manifest?.onSite && String(req.headers.cookie ?? "").includes(`${MOCK_OFFSITE_COOKIE}=1`) && !String(req.headers.cookie ?? "").includes(`${MOCK_STAFF_COOKIE}=1`)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
      return void res.end("Only at the venue. (Mock box: open /__bargames/dev/off-site?off=1 to be back on site.)");
    }
    if (req.url?.split("?")[0].startsWith(MOCK_INTEGRATION_PATH)) return void integrationControl(req, res);
    // SDK 0.19.0: POST /__bargames/dev/video-remote { displayId, action }: as if someone used the TV's own remote
    // ("next" | "previous" | { audio: id } | { subtitle: id | null }); your next videoStatus carries it in `remote`.
    if (req.url?.split("?")[0] === "/__bargames/dev/video-remote" && req.method === "POST") {
      return void readBody(req).then((raw) => {
        res.setHeader("content-type", "application/json");
        let b: { displayId?: string; action?: VideoRemote } = {};
        try {
          b = JSON.parse(raw || "{}");
        } catch {
          /* empty */
        }
        const v = videos.get(String(b.displayId ?? ""));
        if (!v) return void res.writeHead(404).end(JSON.stringify({ error: "nothing is playing on that TV" }));
        if (b.action === undefined) return void res.writeHead(400).end(JSON.stringify({ error: 'action: "next" | "previous" | { audio } | { subtitle }' }));
        v.remote.push(b.action);
        console.log(`${c.ok("video")} remote on ${b.displayId}: ${JSON.stringify(b.action)}`);
        res.end(JSON.stringify({ ok: true }));
      });
    }
    // SDK 0.15.0: POST /__bargames/dev/matches/<id>/result { winner? | cancel? }
    const mr = /^\/__bargames\/dev\/matches\/([^/]+)\/result$/.exec(req.url?.split("?")[0] ?? "");
    if (mr && req.method === "POST") {
      return void readBody(req).then(async (raw) => {
        res.setHeader("content-type", "application/json");
        const rec = mockMatches.get(decodeURIComponent(mr[1]));
        if (!rec || rec.status !== "playing") return void res.writeHead(404).end(JSON.stringify({ error: "no playing match with that id" }));
        const b = (() => {
          try {
            return JSON.parse(raw || "{}") as { winner?: string; cancel?: boolean };
          } catch {
            return {};
          }
        })();
        const at = new Date().toISOString();
        if (b.cancel) await finishMatch({ ...rec, status: "cancelled", endedAt: at });
        else {
          const win = rec.players.find((p) => p.name === b.winner) ?? rec.players[0];
          const results = [win, ...rec.players.filter((p) => p !== win)].map((p, i) => ({ player: { name: p.name }, place: i + 1 }));
          await finishMatch({ ...rec, status: "done", endedAt: at, result: { roomCode: rec.roomCode, matchId: rec.matchId, results } });
        }
        res.writeHead(200).end(JSON.stringify(mockMatches.get(rec.matchId)));
      });
    }
    // SDK 0.28.0: POST /__bargames/dev/listen/end?reason=disconnected|error|replaced|stopped
    if (req.url?.split("?")[0] === MOCK_LISTEN_END_PATH && req.method === "POST") {
      const reason = new URL(req.url, "http://x").searchParams.get("reason") ?? "";
      res.setHeader("content-type", "application/json");
      if (!["replaced", "disconnected", "error", "stopped"].includes(reason)) return void res.writeHead(400).end(JSON.stringify({ error: "reason: replaced, disconnected, error or stopped" }));
      const s = mockMic.endAs(reason as "replaced");
      return void (s ? res.writeHead(200).end(JSON.stringify(s)) : res.writeHead(404).end(JSON.stringify({ error: "nobody is listening" })));
    }
    // SDK 0.13.2: POST /__bargames/dev/audio/end?reason=replaced|disconnected|error|stopped[&session=<id>]
    if (req.url?.split("?")[0] === MOCK_AUDIO_END_PATH && req.method === "POST") {
      const q = new URL(req.url, "http://x").searchParams;
      const reason = q.get("reason") ?? "";
      res.setHeader("content-type", "application/json");
      if (!["replaced", "disconnected", "error", "stopped"].includes(reason)) return void res.writeHead(400).end(JSON.stringify({ error: "reason: replaced, disconnected, error or stopped" }));
      const s = mockAudio.endAs(q.get("session") ?? undefined, reason as "replaced");
      return void (s ? res.writeHead(200).end(JSON.stringify(s)) : res.writeHead(404).end(JSON.stringify({ error: "nothing is playing" })));
    }
    // SDK 0.13.2: short room links, like the box: /AB12 → the room's joinPath (only with --base,
    // where the root isn't the game).
    const askedPath = req.url?.split("?")[0] ?? "";
    // The game's own path (/pool) wins, as on the box.
    const shortCode = base && askedPath.replace(/\/$/, "") !== base ? /^\/([A-Za-z0-9]{3,8})\/?$/.exec(askedPath) : null;
    if (shortCode && req.method === "GET") {
      return void gameRooms().then((st) => {
        const r = (st.rooms ?? []).find((x) => x.code.toUpperCase() === shortCode[1].toUpperCase() && x.kind !== "private" && typeof x.joinPath === "string" && x.joinPath.startsWith("/"));
        if (r) {
          console.log(`${c.ok("room link")} ${shortCode[1]} → ${base}${r.joinPath}`);
          res.writeHead(302, { location: joinUrl(localUrl, r.joinPath!) });
          return void res.end();
        }
        console.log(c.warn(`! room link ${shortCode[1]}: no open room with a joinPath has that code`));
        res.writeHead(404, { "content-type": "text/plain" });
        res.end(`mock box: no open room ${shortCode[1].toUpperCase()} (the box only links rooms whose status has a joinPath)`);
      });
    }
    if (req.url?.split("?")[0] === MOCK_ADMIN_PATH) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return void res.end("<!doctype html><meta charset=utf-8><title>Box admin (mock)</title><h1>Box admin (mock)</h1><p>On a real box this is the venue's admin. Your BoxAdminLink works.</p>");
    }
    if (req.url?.split("?")[0] === MOCK_GAMES_PATH) return void mockGamesList(o, localUrl).then((html) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    });
    // Path routing (SDK 0.10.0): like the box, strip the prefix before the game sees the request.
    const routed = underBase(req.url ?? "/");
    if (routed.redirect) {
      res.writeHead(302, { location: routed.redirect });
      return void res.end();
    }
    if (routed.path === undefined) {
      res.writeHead(404, { "content-type": "text/plain" });
      return void res.end(`mock gateway: the game is served under ${base}/ (started with --base ${base})`);
    }
    const up = request({ host: target.hostname, port: target.port, method: req.method, path: routed.path, headers: forwardHeaders(req) }, (r) => {
      // The game's own redirects ("/admin") get the prefix back, as the box gateway does.
      const loc = r.headers.location;
      if (base && typeof loc === "string" && loc.startsWith("/") && !loc.startsWith("//") && !loc.startsWith(base + "/")) r.headers.location = base + loc;
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on("error", () => {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`mock gateway: can't reach the game at ${o.gameUrl}. Is it running?`);
    });
    req.pipe(up);
  });
  gateway.on("upgrade", (req, socket, head) => {
    const path = underBase(req.url ?? "/").path;
    if (path === undefined) return void socket.destroy();
    const up = connect(Number(target.port || 80), target.hostname, () => {
      const h = forwardHeaders(req);
      const lines = [`${req.method} ${path} HTTP/1.1`, ...Object.entries(h).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => `${k}: ${x}`) : v === undefined ? [] : [`${k}: ${v}`]))];
      up.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });

  /** SDK 0.13.1: MOCK_INTEGRATION_PATH, for testing an integration's reactions. */
  async function integrationControl(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!o.manifest || !isIntegration(o.manifest)) return json(400, { error: 'not an integration (kind "integration" in bargames.json)' });
    const sub = req.url!.split("?")[0].slice(MOCK_INTEGRATION_PATH.length);
    if ((sub === "" || sub === "/") && req.method === "GET") return json(200, { streams: streams.size, report: lastReport ?? null, catalog: catalog(), devices: mockDevices });
    const devSet = /^\/device\/([^/]+)$/.exec(sub);
    if (devSet && req.method === "POST") {
      const dev = mockDevices.find((d) => d.id === decodeURIComponent(devSet[1]));
      if (!dev) return json(404, { error: `no device "${decodeURIComponent(devSet[1])}" (yours: ${mockDevices.map((d) => d.id).join(", ") || "none"})` });
      let body: unknown;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return json(400, { error: "body: JSON { on?, level? }" });
      }
      const set = cleanDeviceSet(body, dev);
      if (typeof set === "string") return json(400, { error: set });
      if (!streams.size) return json(409, { error: "no stream connected; the switch would be lost (the box says the same)" });
      broadcast({ type: "device", deviceId: dev.id, set, by: "staff", at: new Date().toISOString() });
      dev.state = { ...dev.state, ...set };
      console.log(`${c.ok("device")} staff switched ${dev.name}: ${JSON.stringify(set)} (sent on ${streams.size} stream(s))`);
      return json(200, { device: dev });
    }
    const act = /^\/action\/([^/]+)$/.exec(sub);
    if (act && req.method === "POST") {
      const id = decodeURIComponent(act[1]);
      // Like the box: only buttons from the latest report can be pressed.
      if (!lastReport?.actions?.some((a) => a.id === id)) return json(404, { error: `no button "${id}" in your latest report (actions: ${(lastReport?.actions ?? []).map((a) => a.id).join(", ") || "none"})` });
      if (!streams.size) return json(409, { error: "no stream connected; the press would be lost" });
      broadcast({ type: "action", action: id, at: new Date().toISOString() });
      console.log(`${c.ok("action")} pressed "${id}" (sent on ${streams.size} stream(s))`);
      return json(200, { ok: true, streams: streams.size });
    }
    if (sub === "/drop" && req.method === "POST") {
      const n = streams.size;
      const secs = Math.min(600, Math.max(0, Number(new URL(req.url!, "http://x").searchParams.get("for")) || 0));
      downUntil = secs ? Date.now() + secs * 1000 : 0;
      for (const st of [...streams]) st.drop();
      streams.clear();
      console.log(`${c.warn("stream dropped")} ${n} stream(s) closed, as when the box restarts${secs ? `; the box stays down for ${secs} s` : ""}; your integration should reconnect`);
      return json(200, { ok: true, dropped: n, ...(secs ? { downForSeconds: secs } : {}) });
    }
    if (sub === "/catalog" && (req.method === "PUT" || req.method === "DELETE")) {
      if (req.method === "DELETE") catalogEdits = {};
      else {
        let b: Record<string, unknown>;
        try {
          b = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        } catch {
          return json(400, { error: "body: JSON { scenes?, tvs?, games? }" });
        }
        const next = { ...catalogEdits };
        for (const k of ["scenes", "tvs", "games"] as const) {
          if (b[k] === undefined) continue;
          if (!Array.isArray(b[k]) || (b[k] as unknown[]).some((x) => !x || typeof x !== "object" || typeof (x as { id?: unknown }).id !== "string" || typeof (x as { name?: unknown }).name !== "string")) {
            return json(400, { error: `${k}: an array of objects with id and name` });
          }
          (next as Record<string, unknown>)[k] = b[k];
        }
        catalogEdits = next;
      }
      broadcast({ type: "catalog", catalog: catalog() });
      console.log(`${c.ok("catalog")} ${req.method === "DELETE" ? "back to the pretend lists" : "edited"} (sent on ${streams.size} stream(s))`);
      return json(200, catalog());
    }
    json(404, { error: `mock box: no ${req.method} ${MOCK_INTEGRATION_PATH}${sub}` });
  }

  core.listen(o.corePort, "127.0.0.1");
  gateway.listen(o.gatewayPort);
  core.on("close", () => clearInterval(pinReset));
  return { core, gateway, publicUrl: localUrl, venueUrl: publicUrl, showing };
}

/** What the real games list shows for this game: its open rooms and their Join links. */
async function mockGamesList(o: MockBoxOptions, publicUrl: string): Promise<string> {
  if (o.manifest && isApp(o.manifest)) {
    const e = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
    return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Games (mock box)</title>
<body style="font-family:system-ui;max-width:520px;margin:24px auto;padding:0 16px"><h1>Test Venue (mock)</h1>
<p>The real box lists apps apart from the games, as a link.</p>
<p><a href="${e(publicUrl)}">${e(o.displayName)}</a></p>
<h2 id="other-game">Other Game (fake)</h2><p>A pretend game.</p></body>`;
  }
  const st = await fetch(new URL(PATHS.status, o.gameUrl), { headers: { authorization: `Bearer ${DEV_TOKEN}` }, signal: AbortSignal.timeout(3000) })
    .then((r) => r.json() as Promise<GameStatus>)
    .catch(() => ({ rooms: [] }) as GameStatus);
  const esc = (s: string) => s.replace(/[&<>"]/g, (ch) => `&#${ch.charCodeAt(0)};`);
  const rooms = (st.rooms ?? []).filter((r) => r.kind !== "private");
  const items = rooms
    .map((r) => `<li>${esc(r.code)} · ${r.players} player(s)${r.joinPath ? ` · <a href="${esc(joinUrl(publicUrl, r.joinPath))}">Join</a>` : " · <i>no joinPath, so no Join link</i>"}</li>`)
    .join("");
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Games (mock box)</title>
<body style="font-family:system-ui;max-width:520px;margin:24px auto;padding:0 16px"><h1>Test Venue: games (mock)</h1>
<p>The real box shows this list at the venue's play address. "← All games" links land here.</p>
<h2><a href="${esc(publicUrl)}">${esc(o.displayName)}</a></h2><ul>${items || "<li>No open rooms</li>"}</ul>
<h2 id="other-game">Other Game (fake)</h2><p>A pretend second game for "Also playing".</p></body>`;
}

// ---------------------------------------------------------------- command / status

export async function callGame(gameUrl: string, p: string, body?: unknown, token = DEV_TOKEN): Promise<{ status: number; body: unknown }> {
  const res = await fetch(new URL(p, gameUrl), {
    method: body ? "POST" : "GET",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { status: res.status, body: parsed };
}

// ---------------------------------------------------------------- check

/**
 * Conformance checks against a running game started with the mock-box env
 * (BG_CORE_URL, BG_GAME_TOKEN=dev-token). Returns false if any check failed.
 */
export async function check(manifest: GameManifest, gameUrl: string, opts: { room?: string; live?: boolean } = {}): Promise<boolean> {
  let onMock = false;
  let failed = 0;
  const pass = (m: string) => console.log(`${c.ok("✓")} ${m}`);
  const fail = (m: string, hint?: string) => {
    failed++;
    console.log(`${c.bad("✗")} ${m}${hint ? `\n    ${c.dim(hint)}` : ""}`);
  };
  const warn = (m: string) => console.log(`${c.warn("!")} ${m}`);
  const level = manifest.sdk.level;
  console.log(c.b(`${manifest.id}@${manifest.version} · level ${level} · ${gameUrl}`));

  const health = await callGame(gameUrl, manifest.health, undefined, "").catch((e: Error) => ({ status: 0, body: e.message }));
  if (health.status === 0) {
    fail(`game not reachable at ${gameUrl}`, `start it with the env printed by "bargames mock-box"`);
    return false;
  }
  health.status === 200 ? pass(`health ${manifest.health} → 200`) : fail(`health ${manifest.health} → ${health.status}`, "the box restarts games whose health check fails");

  if (level >= 1) {
    const v = await callGame(gameUrl, PATHS.venue, undefined, "");
    const ctx = v.body as VenueContext;
    if (v.status !== 200 || typeof ctx !== "object") fail(`${PATHS.venue} → ${v.status}`, "mount bg.middleware() before your routes (and before any SPA catch-all)");
    else if (ctx.standalone) fail(`${PATHS.venue} says standalone`, "start the game with BG_CORE_URL / BG_GAME_TOKEN from mock-box");
    else if (ctx.game.displayName.includes("(mock)")) {
      onMock = true;
      pass(`${PATHS.venue} returns the box's branding ("${ctx.game.displayName}")`);
    }
    else warn(`${PATHS.venue} returned "${ctx.game.displayName}" (expected the mock's name; is BG_CORE_URL pointing at mock-box?)`);
    const css = await callGame(gameUrl, PATHS.themeCss, undefined, "");
    css.status === 200 && String(css.body).includes("--venue-bg") ? pass(`${PATHS.themeCss} served`) : fail(`${PATHS.themeCss} → ${css.status}`);
  }

  // SDK 0.35.0: native scenes. A TV app fetches the link itself, so it has to answer 200 with
  // a valid scene directly: no redirect (the TV would follow it with its screen cookie).
  const checkSceneAt = async (p: string, what: string) => {
    const r = await fetch(gameUrl + p, { redirect: "manual", signal: AbortSignal.timeout(5000) }).catch(() => undefined);
    if (!r) return fail(`${what} ${p}: no answer`);
    if (r.status >= 300 && r.status < 400) return fail(`${what} ${p} → ${r.status}: a scene link must not redirect`);
    if (r.status !== 200) return fail(`${what} ${p} → ${r.status}`, "answer it without a sign-in: the TV sends only the box's screen cookie");
    const raw = await r.text();
    let doc: unknown;
    try {
      doc = JSON.parse(raw);
    } catch {
      return fail(`${what} ${p}: not JSON`, "answer with bg.sendScene(req, res, doc)");
    }
    const res = checkScene(doc, raw);
    for (const w of res.warnings.slice(0, 10)) warn(`${what}: ${w}`);
    if (!res.ok) return fail(`${what} ${p}: ${res.errors.slice(0, 5).join("; ")}`);
    r.headers.get("etag") ? pass(`${what} ${p} → a valid scene, with an ETag`) : warn(`${what} ${p} is a valid scene but has no ETag (bg.sendScene sets one, so TVs skip unchanged fetches)`);
    // SDK 0.36.0: the pictures as a TV fetches them (the first 20 on this server), and a
    // reminder for looks an older TV doesn't draw.
    const d = doc as SceneDocument;
    const all = [...(d.overlay ?? []), ...d.slides.flatMap((sl) => sl.items ?? [])];
    const links = [...new Set(all.flatMap((it) => (it && it.type === "image" && typeof it.url === "string" ? [it.url] : [])))];
    let looked = 0;
    for (const link of links) {
      if (looked >= 20) break;
      let u: URL;
      try {
        u = new URL(link, gameUrl + p);
      } catch {
        continue;
      }
      if (u.origin !== new URL(gameUrl).origin || u.pathname === SCENE_QR_PATH) continue;
      looked++;
      const pr = await fetch(u, { redirect: "manual", signal: AbortSignal.timeout(5000) }).catch(() => undefined);
      const short = link.length > 60 ? link.slice(0, 57) + "..." : link;
      if (!pr || pr.status !== 200) {
        warn(`${what}: picture ${short} → ${pr ? pr.status : "no answer"} (a TV sends only the screen cookie)`);
        continue;
      }
      const bytes = new Uint8Array(await pr.arrayBuffer());
      const size = pictureSize(bytes);
      if (!size) warn(`${what}: picture ${short} isn't a PNG or JPEG; a TV won't draw it`);
      else if (size.w > SCENE_PICTURE_MAX.width || size.h > SCENE_PICTURE_MAX.height) warn(`${what}: picture ${short} is ${size.w} x ${size.h}; at most ${SCENE_PICTURE_MAX.width} x ${SCENE_PICTURE_MAX.height}`);
      if (bytes.length > SCENE_PICTURE_MAX.bytes) warn(`${what}: picture ${short} is ${Math.ceil(bytes.length / 1024)} KB; keep pictures to about 1 MB`);
    }
    if (looked) pass(`${what}: ${looked} picture${looked === 1 ? "" : "s"} fetched`);
    if (all.some((it) => it && ((it.type === "rect" && (it.radius || it.colorTo)) || ((it.type === "image" || it.type === "grid") && it.radius)))) pass(`${what} uses rounded corners or blends: look at it with "Older TV" ticked in the preview (${SCENE_PREVIEW_PATH}?url=${p})`);
  };
  if (manifest.routes.scene) {
    if (!manifest.routes.scene.includes("{code}")) await checkSceneAt(manifest.routes.scene, "scene (routes.scene)");
    else if (opts.room) await checkSceneAt(scenePath(manifest, opts.room)!, `scene of room ${opts.room}`);
    else warn("routes.scene: pass --room CODE to check a room's scene");
  }
  for (const v of manifest.views ?? []) if (v.scene) await checkSceneAt(v.scene, `scene of view "${v.id}"`);

  if (isApp(manifest)) {
    // Apps: a phone page and (usually) a TV view, no rooms. Room checks don't apply.
    if (manifest.media && level >= 3) await checkMedia();
    for (const [what, p] of [["phone page (routes.player)", manifest.routes.player], ["TV view (routes.table)", manifest.routes.table]] as const) {
      if (!p) continue;
      const page = await callGame(gameUrl, p, undefined, "").catch(() => ({ status: 0, body: "" }));
      page.status === 200 ? pass(`${what} ${p} → 200`) : fail(`${what} ${p} → ${page.status}`);
    }
    if (manifest.sdk.level < 1) warn("apps should be level 1, so they get the venue's theme, location and time zone");
    console.log(failed ? c.bad(`\n${failed} check(s) failed`) : c.ok("\nall checks passed"));
    return failed === 0;
  }

  if (level >= 2 && manifest.events.length === 0) warn(`level ${level} but "events" is empty in bargames.json`);
  if (level >= 2 && manifest.routes.table) {
    manifest.events.includes("room_closed")
      ? pass(`"room_closed" declared (the box takes a closed room off the TVs at once)`)
      : fail(`"room_closed" isn't in bargames.json "events"`, "castable games must emit it when a room closes, so the box can clear its TVs right away");
  }

  if (level >= 3) {
    const anon = await callGame(gameUrl, PATHS.status, undefined, "");
    anon.status === 401 ? pass("status refuses requests without the game token") : fail(`status without token → ${anon.status} (must be 401)`);
    const st = await callGame(gameUrl, PATHS.status);
    const rooms = (st.body as { rooms?: unknown })?.rooms;
    if (st.status === 200 && Array.isArray(rooms)) {
      pass(`status → ${rooms.length} room(s)`);
      for (const r of rooms as Record<string, unknown>[]) {
        if (typeof r.code !== "string" || typeof r.players !== "number" || !["venue", "patron", "private"].includes(String(r.kind))) {
          fail(`room summary ${JSON.stringify(r)} needs code (string), kind (venue|patron|private), players (number)`);
          break;
        }
        if (r.joinPath !== undefined && (typeof r.joinPath !== "string" || !r.joinPath.startsWith("/") || r.joinPath.startsWith("//"))) {
          fail(`room ${String(r.code)}: joinPath must be a path on the game's address, like "/join/${String(r.code)}"`);
          break;
        }
        if (r.pendingClaims !== undefined && (!Array.isArray(r.pendingClaims) || r.pendingClaims.some((x) => typeof (x as { id?: unknown })?.id !== "string"))) {
          fail(`room ${String(r.code)}: pendingClaims must be an array of { id: string, player?, detail?, at? }`);
          break;
        }
        // SDK 0.21.0: the Next label, round, spectators and review list.
        const extra = roomExtrasProblems(r);
        if (extra.length) {
          fail(`room ${String(r.code)}: ${extra.join("; ")}`);
          break;
        }
      }
      const review = ["approve_item", "hide_item"].filter((x) => manifest.commands.includes(x));
      if ((rooms as Record<string, unknown>[]).some((r) => Array.isArray(r.review) && r.review.length) && !review.length) warn(`rooms list "review" items but bargames.json declares neither approve_item nor hide_item: staff can read them, not act`);
      const open = (rooms as Record<string, unknown>[]).filter((r) => r.kind !== "private");
      if (open.length && open.every((r) => r.joinPath === undefined)) warn(`no joinPath on your rooms: the venue's games list can't show "Join" links (SDK 0.4.0)`);
    } else fail(`status → ${st.status}`, "call bg.setStatusProvider(() => ({ rooms: [...] }))");
    const bogus = await callGame(gameUrl, PATHS.command, { command: "definitely-not-a-command" });
    bogus.status === 404 ? pass("unknown commands are rejected") : fail(`unknown command → ${bogus.status} (expected 404)`);
    if (!manifest.commands.length) fail("level 3 needs at least one command in bargames.json");
    const claims = ["confirm_claim", "reject_claim"].filter((x) => manifest.commands.includes(x));
    if (claims.length === 1) warn(`"${claims[0]}" without its partner: staff need both to resolve a claim`);
    if (claims.length && !manifest.events.includes("claim_pending")) warn(`claim commands but no "claim_pending" event: the box won't know a claim is waiting`);
    if (!manifest.commands.includes("create_room")) warn(`no "create_room" command: staff can't put this game on the TVs without a room code from a phone`);
    for (const cmd of manifest.commands) {
      if (cmd === "create_room") continue; // creates instead of refusing; checked below
      const r = await callGame(gameUrl, PATHS.command, { command: cmd, roomCode: "ZZZZ-NO-SUCH-ROOM" });
      const ok = r.status === 200 && (r.body as { ok?: boolean })?.ok === false;
      ok ? pass(`command "${cmd}" is wired (and refuses a missing room)`) : fail(`command "${cmd}" → ${r.status} ${JSON.stringify(r.body)}`, `bg.onCommand("${cmd}", …) must return { ok: false, message } for an unknown room`);
    }
  }

  // SDK 0.9.0: media providers (games and apps).
  async function checkMedia() {
    const st = await callGame(gameUrl, PATHS.status);
    const media = (st.body as { media?: { targets?: unknown } })?.media;
    if (media === undefined) warn("media provider: status has no media.targets yet (fine until a TV is mapped)");
    else if (!Array.isArray(media.targets)) fail("status.media.targets must be an array of { displayId, label, state }");
    else pass(`status.media.targets → ${media.targets.length} TV(s)`);
    const list = await callGame(gameUrl, PATHS.command, { command: "media_list" });
    const items = ((list.body as { data?: { items?: MediaItem[] } })?.data?.items ?? undefined) as MediaItem[] | undefined;
    if (list.status === 200 && Array.isArray(items) && items.every((i) => typeof i.id === "string" && (i.kind === "list" || i.kind === "plan"))) pass(`media_list → ${items.length} item(s)`);
    else fail(`media_list → ${list.status} ${JSON.stringify(list.body).slice(0, 120)}`, "bg.onMediaList(() => [{ id, name, kind: \"list\" | \"plan\" }])");
    for (const cmd of ["media_play", "media_stop"]) if (!manifest.commands.includes(cmd)) fail(`"${cmd}" isn't in bargames.json "commands"`);
  }
  if (manifest.media && level >= 3 && !isApp(manifest)) await checkMedia();

  // Creating rooms on a live game by mistake: only against the mock box's game unless --live.
  const roomsOk = onMock || opts.live === true;
  if (!roomsOk && level >= 3 && manifest.commands.includes("create_room")) {
    warn(`skipping create_room/end: ${gameUrl} isn't connected to the mock box (a live game?). Point --game at your mock-box game, or pass --live to run them anyway`);
  }
  if (roomsOk && level >= 3 && manifest.commands.includes("create_room")) {
    const r = await callGame(gameUrl, PATHS.command, { command: "create_room", args: { kind: "venue", purpose: "display" } });
    const res = r.body as { ok?: boolean; data?: { roomCode?: unknown; hostUrl?: unknown }; message?: string };
    const code = res?.data?.roomCode;
    if (r.status !== 200 || !res?.ok || typeof code !== "string" || !code) {
      fail(`create_room → ${r.status} ${JSON.stringify(r.body)}`, "bg.onCreateRoom(() => ({ roomCode })) must create a room and return its code");
    } else {
      pass(`create_room → room ${code}${typeof res.data?.hostUrl === "string" ? " (with hostUrl)" : ""}`);
      const st = await callGame(gameUrl, PATHS.status);
      const listed = ((st.body as { rooms?: { code: string; kind: string }[] })?.rooms ?? []).find((x) => x.code === code);
      if (!listed) fail(`room ${code} isn't in status`, "status must list rooms the box created");
      else listed.kind === "venue" ? pass(`status lists ${code} as a venue room`) : fail(`room ${code} has kind "${listed.kind}" (expected "venue")`);
      const table = tableUrl(manifest, code);
      if (table) {
        const page = await callGame(gameUrl, table, undefined, "").catch(() => ({ status: 0, body: "" }));
        page.status === 200 ? pass(`table view ${table} → 200`) : fail(`table view ${table} → ${page.status}`);
      }
      // SDK 0.14.0: hosting from the box.
      if (manifest.commands.includes("host_link")) {
        const a = await callGame(gameUrl, PATHS.command, { command: "host_link", roomCode: code });
        const b = await callGame(gameUrl, PATHS.command, { command: "host_link", roomCode: code });
        const ua = (a.body as { ok?: boolean; data?: { url?: unknown } })?.data?.url;
        const ub = (b.body as { ok?: boolean; data?: { url?: unknown } })?.data?.url;
        if (typeof ua !== "string" || typeof ub !== "string") fail(`host_link → ${JSON.stringify(a.body)}`, "answer { ok: true, data: { url } } (GameKit: wireBarGames({ seats }))");
        else ua !== ub ? pass("host_link answers a new host link each time (take-over)") : fail("host_link answered the same link twice", "a take-over must make a new host token; the old one stops working");
      }
      if (manifest.commands.includes("cohost_link")) {
        const a = (await callGame(gameUrl, PATHS.command, { command: "cohost_link", roomCode: code, args: { minutes: 5 } })).body as { data?: { url?: unknown; expiresAt?: unknown } };
        const b = (await callGame(gameUrl, PATHS.command, { command: "cohost_link", roomCode: code })).body as { data?: { url?: unknown } };
        const exp = typeof a?.data?.expiresAt === "string" ? Date.parse(a.data.expiresAt) : NaN;
        if (typeof a?.data?.url !== "string" || !Number.isFinite(exp)) fail(`cohost_link → ${JSON.stringify(a)}`, "answer { ok: true, data: { url, expiresAt } }");
        else if (a.data.url === b?.data?.url) fail("cohost_link answered the same invite twice", "each invite is single-use: make a new token each time");
        else exp - Date.now() <= 6 * 60_000 ? pass("cohost_link answers single-use invites that expire") : warn(`cohost_link ignored minutes: 5 (expires ${a.data.expiresAt})`);
      }
      if (manifest.commands.includes("end")) {
        const end = await callGame(gameUrl, PATHS.command, { command: "end", roomCode: code });
        (end.body as { ok?: boolean })?.ok ? pass(`end closes ${code}`) : fail(`end ${code} → ${JSON.stringify(end.body)}`);
        const after = await callGame(gameUrl, PATHS.status);
        const still = ((after.body as { rooms?: { code: string }[] })?.rooms ?? []).some((x) => x.code === code);
        still ? fail(`room ${code} is still in status after "end"`, "a closed room must leave status (and emit room_closed)") : pass(`${code} left status after "end"`);
      }
    }
  }

  if (opts.room) {
    const st = await callGame(gameUrl, PATHS.status);
    const r = ((st.body as { rooms?: Record<string, unknown>[] })?.rooms ?? []).find((x) => x.code === opts.room);
    if (!r) fail(`--room ${opts.room}: not in status`);
    else {
      pass(`--room ${opts.room}: ${JSON.stringify(r)}`);
      const claims = r.pendingClaims;
      if (claims === undefined) warn(`--room ${opts.room}: no pendingClaims (make a claim in that room first to test them)`);
      else if (Array.isArray(claims) && claims.every((x) => typeof (x as { id?: unknown })?.id === "string")) pass(`--room ${opts.room}: ${claims.length} pending claim(s), shape ok`);
      else fail(`--room ${opts.room}: pendingClaims must be [{ id: string, player?, detail?, at? }]`);
      for (const k of ["createdAt", "lastActivityAt"] as const) {
        if (r[k] !== undefined && Number.isNaN(Date.parse(String(r[k])))) fail(`--room ${opts.room}: ${k} must be an ISO time`);
      }
      const table = tableUrl(manifest, opts.room);
      if (table) {
        const page = await callGame(gameUrl, table, undefined, "").catch(() => ({ status: 0, body: "" }));
        page.status === 200 ? pass(`table view ${table} → 200`) : fail(`table view ${table} → ${page.status}`);
      }
    }
  }

  console.log(failed ? c.bad(`\n${failed} check(s) failed`) : c.ok("\nall checks passed"));
  return failed === 0;
}

/** A PNG's or JPEG's size from its first bytes; undefined for anything else. */
function pictureSize(b: Uint8Array): { w: number; h: number } | undefined {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { w: ((b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19]) >>> 0, h: ((b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23]) >>> 0 };
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  for (let i = 2; i + 9 < b.length; ) {
    if (b[i] !== 0xff) return undefined;
    const m = b[i + 1];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: (b[i + 7] << 8) | b[i + 8], h: (b[i + 5] << 8) | b[i + 6] };
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return { w: 0, h: 0 };
}
