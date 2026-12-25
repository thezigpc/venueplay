import QRCode from "qrcode";
import { bearer, GATEWAY_PROOF_HEADER, safeEqual, screenKey, signToken, STAFF_COOKIE, STAFF_LINK_TTL_MS, STAFF_TTL_MS, type Logger } from "@bargames/common";
import { PasswordLimiter } from "./limiter.js";
import { HostSampler } from "./systemStats.js";
import { createBackup, packBackup, resumePendingRestore, unpackBackup, writeCoreFiles } from "./backup.js";
import { cleanMatchStart, Matches } from "./matches.js";
import { activeGuests, cleanGuestRequest, closingTonight, DEFAULT_GUEST_HOURS, guestActive, MAX_COHOSTS, pruneGuests, type GuestLink } from "./guests.js";
import { cleanClosing, cleanScene, cleanSchedule, closingSchedules, closingTimeScene, dueNow, isTvStep, sceneRunsLong, MAX_SCENE_DEPTH, VOLUME_KEYS, WAKE_RETRY_MS, WAKE_TRIES, type HostMode, type Scene, type SceneStep, type Schedule, type TvCaps } from "./scenes.js";
import { cleanResult, board, Leaderboards, nightStart } from "./leaderboard.js";
import { rewardsHook } from "./rewards.js";
import { Members } from "./members.js";
import { cleanHours, CONTENT_LEVELS, hoursError, onPrimary, roomExtras, SCENE_CHANGED_PATH, specialHoursError } from "@bargames/sdk";
import {
  checkTheme,
  HEADERS,
  isHexColor,
  roomFromTableUrl,
  tableUrl,
  validateManifest,
  type CastDisplay,
  type CastTargets,
  type CommandRequest,
  type CommandResult,
  type CreatedRoom,
  type GameEventInput,
  type GameStatus,
  type Countdown,
  type Announcement,
  adminPath,
  compareVersions,
  PATHS,
  isApp,
  isIntegration,
  joinUrl,
  injectBasePath,
  normalizeBasePath,
} from "@bargames/sdk";
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isIP } from "node:net";
import { ADMIN_COOKIE, AdminAuth, readCookie, REMEMBER_MS } from "./auth.js";
/** Box 0.19.3: the admin session in a header, for browsers that drop the cookie. */
const ADMIN_SESSION_HEADER = "x-bargames-admin-session";
import type { CloudflareService } from "./cloudflare/service.js";
import { TlsError, type TlsService } from "./tls.js";
import type { EventBus } from "./events.js";
import { GameRegistry, HttpError } from "./games.js";
import { certificateWarning, checkPattern, hostFor } from "./hostnames.js";
import { idleScreenUrl } from "./idleScreen.js";
import { imageState, UpdateChecker } from "./updates.js";
import { IntegrationHub, type HubDisplay } from "./integrations.js";
import { AppAudio } from "./audio.js";
import { AppListen } from "./listen.js";
import { capabilitiesOf, type Capabilities } from "./capabilities.js";
import { checkStartupRule, StartupRunner, type StartupRule } from "./startup.js";
import { fetchManifest } from "./manifestSource.js";
import { RoomCache } from "./roomCache.js";
import { TvWatch } from "./tvWatch.js";
import { VideoWatch, type VideoDisplay } from "./videoWatch.js";
import { VideoAfter, type BrokerContent } from "./videoAfter.js";
import { hasScene, sceneFor } from "./sceneContent.js";
import type { GameRuntime } from "./runtime/types.js";
import { videoEndsOf, type AccessSettings, type CastSettings, type InstalledGame, type State, type VenueSettings, type VideoEnds } from "./state.js";
import { allHosts, buildContext, buildGatewayConfig, gameHost, gameTarget, liveAnnouncement, upcomingSpecial, venueInfo } from "./venue.js";

export interface AppDeps {
  state: State;
  games: GameRegistry;
  runtime: GameRuntime;
  bus: EventBus;
  auth: AdminAuth;
  cloudflare: CloudflareService;
  /** Box HTTPS (docs/HTTPS.md): the box's own certificate. Absent: /api/tls answers 501. */
  tls?: TlsService;
  log: Logger;
  config: {
    gatewayToken: string;
    brokerUrl: string;
    brokerToken: string;
    internalUrl: string;
    adminDist: string;
    boxVersion: string;
    /** Core's data folder (reboot requests, host helper marker). */
    dataDir?: string;
    /** How long a cast from inside a game waits before answering "starting" (default 6000). */
    castAnswerMs?: number;
    /** bgctl's token (ops endpoints). Absent: they're off. */
    opsToken?: string;
    /** Integrations: this box's stable id, who may run on the host network, catalog poll. */
    integrationBoxId?: string;
    trustedOwners?: string[];
    integrationPollMs?: number;
    /** Core's loopback address for host-network processes (the broker fetching app audio). */
    hostCoreUrl?: string;
    /** After a game update: how long to wait for it to be healthy before dropping the old image (tests shorten it). */
    oldImageWaitMs?: number;
    oldImagePollMs?: number;
    /** Box 0.50.0: how long after an app's video before the TV is returned (tests; default 8 s). */
    videoGraceMs?: number;
  };
  fetch?: typeof fetch;
}

const h =
  (fn: (req: Request, res: Response) => unknown): RequestHandler =>
  (req, res, next) =>
    Promise.resolve(fn(req, res)).catch(next);

/** A game-supplied path or URL made absolute on its public origin; only http(s). */
function absoluteHttpUrl(value: unknown, base: string): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  try {
    // A path from the game is on the game's address, prefix included (path routing).
    const u = new URL(value.startsWith("/") && !value.startsWith("//") ? joinUrl(base, value) : value, base);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function createApp(d: AppDeps) {
  const app = express();
  const doFetch = d.fetch ?? fetch;
  app.disable("x-powered-by");
  app.use(express.json({ limit: "256kb" }));

  app.get("/health", (_req, res) => res.json({ ok: true, version: d.config.boxVersion }));

  // ------------------------------------------------------------ internal (games, gateway)
  // Never routed publicly: the gateway refuses /internal on every hostname.

  const gameAuth = (req: Request): InstalledGame => {
    const game = d.games.byToken(bearer(req.headers.authorization));
    // Integrations have their own API (integrations.ts), never the games'.
    if (!game || isIntegration(game.manifest)) throw new HttpError(401, "bad game token");
    return game;
  };

  // ---- integrations (SDK 0.12.0): Matter, Home Assistant… (see integrations.ts)
  const hub = new IntegrationHub({
    games: d.games,
    state: d.state,
    runtime: d.runtime,
    bus: d.bus,
    log: d.log,
    box: { id: d.config.integrationBoxId ?? "dev", version: d.config.boxVersion },
    trustedOwners: d.config.trustedOwners ?? ["thezigpc"],
    displays: async () => ((await brokerCall("GET", "/displays?health=1")) as HubDisplay[]) ?? [],
    gameRows: () => {
      const rooms = roomCache.snapshot();
      const venue = d.state.venue.get();
      return d.games
        .list()
        .filter((g) => g.enabled)
        .map((g) => ({ id: g.id, name: buildContext(venue, g).game.displayName, kind: isApp(g.manifest) ? ("app" as const) : ("game" as const), rooms: rooms[g.id]?.length ?? 0 }));
    },
    runScene: (scene, by) => applyScene(scene, by),
    tvPower: async (id, on) => void (await brokerCall("POST", `/displays/${encodeURIComponent(id)}/power`, { on })),
    pollMs: d.config.integrationPollMs,
  });
  app.locals.integrations = hub;
  hub.mountInternal(app);

  // ---- members (SDK 0.22.0): the venue's members, for check-in, patron apps and POS connectors (see members.ts)
  const members = new Members({
    store: d.state.members,
    gameAuth,
    integrationAuth: (req) => hub.authFor(req, "members"),
    notify: (change, memberId, visit) => hub.memberChanged(change, memberId, visit),
    daySince: () => nightStart(new Date(), d.state.venue.get().timezone ?? undefined),
    publicUrl: (game) => buildContext(d.state.venue.get(), game).game.publicUrl,
    gatewayToken: d.config.gatewayToken,
    log: d.log,
  });
  app.locals.members = members;
  members.mountInternal(app);

  // ---- audio (SDK 0.13.0): apps play on the box's outputs (see audio.ts)
  new AppAudio({
    games: d.games,
    brokerCall: (method, sub, body) => brokerCall(method, sub, body),
    sourceBase: d.config.hostCoreUrl ?? "http://127.0.0.1:7100",
    target: gameTarget,
    fetch: doFetch,
    log: d.log,
  }).mount(app, (req) => {
    const game = d.games.byToken(bearer(req.headers.authorization));
    if (!game) throw new HttpError(401, "bad game token");
    return game;
  });

  // ---- box 0.42.3: what the box can do (capabilities.ts), for the admin and bg.captions.target().
  let hwCache: { at: number; hw: { inputs?: number; outputs?: number; micMuted?: boolean } } | undefined;
  const capabilities = async (): Promise<Capabilities> => {
    if (!hwCache || Date.now() - hwCache.at > 5000) {
      const a = (await brokerCall("GET", "/audio").catch(() => undefined)) as { outputs?: unknown[]; inputs?: { available?: boolean }[]; micMuted?: boolean } | undefined;
      hwCache = { at: Date.now(), hw: a ? { inputs: (a.inputs ?? []).filter((i) => i.available).length, outputs: (a.outputs ?? []).length, micMuted: Boolean(a.micMuted) } : {} };
    }
    return capabilitiesOf(d.games.list(), hwCache.hw, Boolean(d.state.captions.get().off));
  };
  /** Box 0.43.0: the mic's mute changed (here or a scene): the next capabilities() asks the broker again. */
  const setMicMuted = async (muted: boolean) => {
    await brokerCall("PUT", "/audio/mic", { muted });
    hwCache = undefined;
  };

  // ---- box 0.40.0 (SDK 0.28.0): the microphone input and live captions (see listen.ts)
  const listen = new AppListen({
    games: d.games,
    brokerCall: (method, sub, body) => brokerCall(method, sub, body),
    broker: { url: d.config.brokerUrl, token: d.config.brokerToken },
    fetch: doFetch,
    publish: (evt) => d.bus.publish(evt),
    log: d.log,
    // Box 0.42.0: where captions go.
    settings: d.state.captions,
    casting: async () => {
      const games = d.games.list();
      const out: { id: string; gameId: string; room: string }[] = [];
      for (const disp of (await brokerCall("GET", "/displays")) as BrokerDisplay[]) {
        const url = disp.content?.kind === "url" ? disp.content.url : undefined;
        if (!url) continue;
        for (const game of games) {
          const room = roomOf(game, url);
          if (room !== undefined) {
            out.push({ id: disp.id, gameId: game.id, room });
            break;
          }
        }
      }
      return out;
    },
    status: (game) => gameStatusOf(game),
    command: (game, body) => gameCommand(game, body),
    available: async () => (await capabilities()).captions.on,
    names: async () => Object.fromEntries(((await brokerCall("GET", "/displays")) as { id: string; name: string; label?: string }[]).map((x) => [x.id, x.label || x.name])),
  });
  listen.startFollowCheck();
  listen.mount(app, (req) => {
    const game = d.games.byToken(bearer(req.headers.authorization));
    if (!game) throw new HttpError(401, "bad game token");
    return game;
  });

  app.post(
    "/internal/events",
    h((req, res) => {
      const game = gameAuth(req);
      const body = req.body as GameEventInput;
      if (typeof body?.type !== "string" || !/^(?:[a-z][a-z0-9_]*|x-[a-z0-9-]+)$/.test(body.type)) throw new HttpError(400, "bad event type");
      d.bus.publish({
        type: body.type,
        roomCode: typeof body.roomCode === "string" ? body.roomCode.slice(0, 32) : undefined,
        sessionKind: body.sessionKind,
        data: body.data && typeof body.data === "object" ? body.data : undefined,
        gameId: game.id,
        at: new Date().toISOString(),
      });
      if (["room_created", "room_closed", "players_changed", "round_started", "round_ended"].includes(body.type)) roomCache.touched(game.id);
      if (body.type === "room_closed" && typeof body.roomCode === "string") {
        void tvWatch.roomClosed(game.id, body.roomCode).catch((err) => d.log.warn("tvwatch", "room_closed handling failed", { err: String(err) }));
        // Box 0.42.0: captions following that room end with it.
        void listen.roomClosed(game.id, body.roomCode).catch(() => undefined);
        // Box 0.18.0: a match room closing without a result cancels the match (after a moment,
        // so a result sent just before the close still counts).
        const code = body.roomCode;
        setTimeout(() => void matches.roomClosed(game.id, code).catch(() => undefined), 3000).unref?.();
      }
      res.status(204).end();
    }),
  );

  // ---- casting from inside a game (bg.displays / bg.cast / bg.stopCast)

  /** A broker display; games only ever see the CastDisplay subset. */
  interface BrokerDisplay {
    id: string;
    name: string;
    label?: string;
    group?: string;
    content?: { kind: string; url?: string };
  }
  const castFailures = new Map<string, { n: number; until: number }>();
  const castGate = (game: InstalledGame, pin: unknown) => {
    const s = d.state.cast.get();
    if (!s.fromGames) throw new HttpError(403, "This venue doesn't allow casting from games.");
    if (!game.enabled) throw new HttpError(403, "This game is turned off.");
    if (!s.pin) return;
    const f = castFailures.get(game.id);
    if (f && f.n >= 5 && Date.now() < f.until) throw new HttpError(429, "Too many wrong TV PINs. Try again in a minute.");
    if (typeof pin !== "string" || !safeEqual(pin, s.pin)) {
      const n = f && Date.now() < f.until ? f.n + 1 : 1;
      castFailures.set(game.id, { n, until: Date.now() + 60_000 });
      throw new HttpError(403, "Wrong TV PIN.");
    }
    castFailures.delete(game.id);
  };
  /** The room a display shows for this game, or undefined when it shows something else. */
  const roomOf = (game: InstalledGame, url?: string): string | undefined => {
    if (!url) return undefined;
    try {
      const u = new URL(url);
      const base = new URL(buildContext(d.state.venue.get(), game).game.publicUrl!);
      const prefix = base.pathname.replace(/\/$/, "");
      if (u.origin !== base.origin || (prefix && !u.pathname.startsWith(`${prefix}/`))) return undefined;
      return roomFromTableUrl(game.manifest, u.pathname.slice(prefix.length) + u.search);
    } catch {
      return undefined;
    }
  };

  const gameStatusOf = async (game: InstalledGame): Promise<GameStatus | undefined> => {
    if (game.manifest.sdk.level < 2) return undefined;
    const r = await doFetch(`${gameTarget(game)}/__bargames/status`, { headers: { authorization: `Bearer ${game.token}` }, signal: AbortSignal.timeout(3000) });
    return r.ok ? ((await r.json()) as GameStatus) : undefined;
  };
  // ---------------------------------------------------------------- SDK 0.9.0 state
  const leaderboards = new Leaderboards(d.state.results, rewardsHook(d.log));
  const gameNames = () => Object.fromEntries(d.games.list().map((g) => [g.id, buildContext(d.state.venue.get(), g).game.displayName]));
  /** Everything games and pages hear about the venue right now. */
  const venueExtras = () => ({
    games: d.games.list(),
    announcement: d.state.announcement.get(),
    countdown: d.state.countdown.get(),
    leaderboards: leaderboards.tonight(gameNames(), d.state.venue.get().timezone ?? undefined),
  });
  /** Needs-attention items per source (a game id, or "_box"). In memory: sources re-send them. */
  const attention = new Map<string, { level: "info" | "warn" | "error"; message: string; actionPath?: string; count?: number }[]>();

  /** The display module idle TVs show, if the venue picked one and it's on. */
  const idleModuleOf = (): InstalledGame | undefined => {
    const id = d.state.venue.get().idleModule;
    const g = id ? d.games.get(id) : undefined;
    return g && g.enabled && isApp(g.manifest) && g.manifest.routes.table && !g.manifest.kiosk ? g : undefined;
  };
  const idleContent = async () => {
    const venue = d.state.venue.get();
    const mod = idleModuleOf();
    if (mod) {
      const ctx = buildContext(venue, mod);
      return { kind: "idle" as const, title: ctx.game.displayName, url: joinUrl(ctx.game.publicUrl!, mod.manifest.routes.table!) };
    }
    const names = d.games.list().filter((g) => g.enabled).map((g) => buildContext(venue, g).game.displayName);
    return { kind: "idle" as const, title: "Idle", url: await idleScreenUrl({ venue: venueInfo(venue, venueExtras()), games: names }) };
  };
  /**
   * Re-render the idle screen on TVs already showing it (after an announcement change).
   * A menu on idle TVs shows announcements itself, so it's only reloaded when `force`d
   * (the idle choice changed, or the menu went away).
   */
  const refreshIdleTvs = async (force = false) => {
    if (!force && idleModuleOf()) return;
    const list = ((await brokerCall("GET", "/displays").catch(() => [])) as BrokerDisplay[]) ?? [];
    const content = await idleContent();
    // Box 0.12.0: the idle page follows announcements and countdowns by itself, so its address
    // usually doesn't change; a TV already on it is left alone (no stream restart, no blink).
    const ids = list.filter((x) => x.content?.kind === "idle" && x.content.url !== content.url).map((x) => x.id);
    if (ids.length) await brokerCall("POST", "/show", { displayIds: ids, content });
  };
  /**
   * A display module was turned off or removed: TVs showing it (cast on purpose or as the
   * idle screen) go to the idle screen. Call after the change, with the module's address.
   */
  const moduleGone = async (origin: string | undefined) => {
    if (!origin) return;
    const list = ((await brokerCall("GET", "/displays").catch(() => [])) as BrokerDisplay[]) ?? [];
    const ids = list.filter((x) => typeof x.content?.url === "string" && x.content.url.startsWith(`${origin}/`)).map((x) => x.id);
    if (ids.length) await brokerCall("POST", "/show", { displayIds: ids, content: await idleContent() });
  };
  const originOf = (g: InstalledGame | undefined) => {
    try {
      // The app's address without a trailing slash (its origin, or origin + path prefix).
      return g && isApp(g.manifest) ? buildContext(d.state.venue.get(), g).game.publicUrl!.replace(/\/$/, "") : undefined;
    } catch {
      return undefined;
    }
  };
  const updates = new UpdateChecker({
    games: () => d.games.all(),
    fetchManifest: (ref) => fetchManifest(ref, doFetch),
    imageState: (image) => imageState(image, doFetch),
    boxVersion: d.config.boxVersion,
    log: d.log,
  });
  app.locals.updates = updates;

  /**
   * After an upgrade of a game that's on: start it on the new image. If that fails, put the
   * previous version back (and running), so a bad release never leaves the venue without it.
   */
  const restartUpgraded = async (prev: InstalledGame | undefined, game: InstalledGame) => {
    if (!prev || !game.enabled) return;
    try {
      await d.runtime.ensureRunning(game);
      dropOldImage(prev, game);
    } catch (e) {
      const msg = (e as Error).message;
      d.log.error("games", "upgrade failed to start, rolling back", { game: game.id, version: game.manifest.version, err: msg });
      await d.games.install({ manifest: prev.manifest, source: prev.source, verified: prev.verified, devTarget: prev.devTarget });
      await d.runtime.ensureRunning(prev).catch(() => undefined);
      throw new HttpError(502, `${game.manifest.name} ${game.manifest.version} didn't start, so it's back on ${prev.manifest.version}: ${msg}`);
    }
  };

  /**
   * Box 0.15.1: once an upgraded game is healthy on its new image, the old image goes, so
   * updates don't fill the disk. In the background, and never an error: if the new version
   * isn't healthy within 3 minutes, the old image is kept (a manual rollback needs it).
   */
  const dropOldImage = (prev: InstalledGame, game: InstalledGame) => {
    const old = prev.manifest.image;
    if (old === game.manifest.image || !d.runtime.removeImage || !d.runtime.health) return;
    void (async () => {
      const deadline = Date.now() + (d.config.oldImageWaitMs ?? 180_000);
      for (;;) {
        const h = await d.runtime.health!(game.id);
        if (h === "healthy" || h === "none") break;
        if (Date.now() > deadline || h === "missing") return d.log.info("games", "kept the previous image: the new version isn't healthy yet", { game: game.id, image: old });
        await new Promise((r) => setTimeout(r, d.config.oldImagePollMs ?? 5000));
      }
      const removed = await d.runtime.removeImage!(old);
      d.log.info("games", removed ? "removed the previous image" : "previous image still in use; kept", { game: game.id, image: old });
    })().catch((err) => d.log.warn("games", "couldn't remove the previous image", { game: game.id, image: old, err: String(err) }));
  };

  const roomCache = new RoomCache({
    games: () => d.games.list(),
    status: gameStatusOf,
    publicUrl: (g) => buildContext(d.state.venue.get(), g).game.publicUrl,
    log: d.log,
  });
  const tvWatch = new TvWatch({
    games: () => d.games.list(),
    roomOf,
    status: gameStatusOf,
    displays: async () => (await brokerCall("GET", "/displays")) as BrokerDisplay[],
    show: (displayIds, content) => brokerCall("POST", "/show", { displayIds, content }),
    idle: idleContent,
    log: d.log,
  });
  // Box 0.33.1: a video left paused or stopped for two hours ends. Box 0.34.0: the box then
  // lets go of the TV, or shows the idle screen if the venue chose that (TVs page).
  const videoWatch = new VideoWatch({
    displays: async () => (await brokerCall("GET", "/displays")) as VideoDisplay[],
    status: async (id) => (await brokerCall("GET", "/displays/" + encodeURIComponent(id) + "/video")) as { state: string; position?: number },
    stop: (id) => brokerCall("POST", "/displays/" + encodeURIComponent(id) + "/video/control", { action: "stop" }),
    show: (displayIds, content) => brokerCall("POST", "/show", { displayIds, content }),
    after: async () => (d.state.cast.get().videoLeftOn === "idle" ? await idleContent() : { kind: "off" }),
    log: d.log,
  });
  /** Box 0.50.0: an app's TV page as TV content; a game's needs a new room (see `videoAfter.show`). */
  const videoEndsPage = (id: string) => {
    const g = d.games.get(id);
    const table = g?.enabled ? g.manifest.routes.table : undefined;
    if (!g || !table) return undefined;
    if (table.includes("{code}")) return g.manifest.sdk.level >= 3 && g.manifest.commands.includes("create_room") ? { kind: "game" as const, gameId: g.id } : undefined;
    const ctx = buildContext(d.state.venue.get(), g);
    return ctx.game.publicUrl ? { kind: "url" as const, url: joinUrl(ctx.game.publicUrl, table), title: ctx.game.displayName } : undefined;
  };
  // Box 0.50.0: when an app's video ends or is stopped, the TV goes where the venue chose.
  const videoAfter = new VideoAfter({
    content: async (id) => ((await brokerCall("GET", "/displays")) as { id: string; content?: BrokerContent }[]).find((x) => x.id === id)?.content,
    status: async (id) => (await brokerCall("GET", "/displays/" + encodeURIComponent(id) + "/video")) as { state: string },
    show: async (displayIds, content) => {
      const game = content as { kind: string; gameId?: string };
      if (game.kind !== "game") return brokerCall("POST", "/show", { displayIds, content });
      return castGame(game.gameId!, { displayIds }, { firstJoinerHosts: true }).catch(async (err: Error) => {
        d.log.warn("video", "couldn't open a room after the video; idle screen instead", { game: game.gameId, err: err.message });
        return brokerCall("POST", "/show", { displayIds, content: await idleContent() });
      });
    },
    choice: async (id) => {
      const s: CastSettings = d.state.cast.get();
      const want: VideoEnds = s.videoEndsByTv?.[id] ?? s.videoEnds ?? "previous";
      if (want === "previous") return { kind: "previous" };
      if (want === "off") return { kind: "show", content: { kind: "off" }, to: "off" };
      const page = want === "idle" ? undefined : videoEndsPage(want.app);
      if (page && want !== "idle") return { kind: "show", content: page, to: `app:${want.app}` };
      return { kind: "show", content: await idleContent(), to: "idle" };
    },
    graceMs: d.config.videoGraceMs,
    log: d.log,
  });

  app.get(
    "/internal/displays",
    h(async (req, res) => {
      const game = gameAuth(req);
      const s: CastSettings = d.state.cast.get();
      if (!s.fromGames || !game.enabled) return void res.json({ enabled: false, pinRequired: false, displays: [] } satisfies CastTargets);
      const list = (await brokerCall("GET", "/displays")) as BrokerDisplay[];
      const displays: CastDisplay[] = list.map((x) => {
        const url = x.content?.kind === "url" ? x.content.url : undefined;
        const room = roomOf(game, url);
        return { id: x.id, name: x.label || x.name, group: x.group, busy: Boolean(url), showingThisGame: room !== undefined, roomCode: room };
      });
      res.json({ enabled: true, pinRequired: Boolean(s.pin), displays } satisfies CastTargets);
    }),
  );

  app.post(
    "/internal/cast",
    h(async (req, res) => {
      const game = gameAuth(req);
      const { roomCode, displayIds, pin } = (req.body ?? {}) as { roomCode?: string; displayIds?: string[]; pin?: string };
      castGate(game, pin);
      if (typeof roomCode !== "string" || !roomCode) throw new HttpError(400, "roomCode required");
      if (!Array.isArray(displayIds) || !displayIds.length) throw new HttpError(400, "pick at least one TV");
      if (!game.manifest.routes.table) throw new HttpError(400, "this game has no TV view");
      // Only rooms the game really has, so a host can't cast arbitrary pages.
      const st = await doFetch(`${gameTarget(game)}/__bargames/status`, { headers: { authorization: `Bearer ${game.token}` }, signal: AbortSignal.timeout(3000) })
        .then((r) => r.json() as Promise<GameStatus>)
        .catch(() => ({ rooms: [] }) as GameStatus);
      if (!st.rooms?.some((r) => r.code === roomCode)) throw new HttpError(404, `no room ${roomCode}`);
      const ctx = buildContext(d.state.venue.get(), game);
      const url = joinUrl(ctx.game.publicUrl!, tableUrl(game.manifest, roomCode)!);
      type Results = Record<string, { ok: boolean; message?: string; needsCode?: boolean }>;
      const ids = displayIds.map(String);
      const showing = (brokerCall("POST", "/show", { displayIds: ids, content: { kind: "url", url, title: `${ctx.game.displayName} · ${roomCode}` } }) as Promise<Results>).then((results) => {
        const failed = Object.values(results).filter((r) => !r.ok).length;
        d.log.info("cast", "cast from game", { game: game.id, room: roomCode, displays: Object.keys(results).length, failed });
        return results;
      });
      // Games call this from a phone, where the game kit gives up after 8 s, but an AirPlay
      // TV can take longer to connect. Answer within 6 s: "starting" if the TVs
      // are still connecting (the cast carries on; the game's TV list shows when they're on).
      const results = await Promise.race([showing, new Promise<undefined>((r) => setTimeout(() => r(undefined), d.config.castAnswerMs ?? 6000).unref?.())]);
      if (!results) {
        showing.catch((err) => d.log.warn("cast", "cast from game failed", { game: game.id, room: roomCode, err: String(err) }));
        return void res.json({ ok: true, message: "Starting the TVs; they can take a few seconds to come on.", results: Object.fromEntries(ids.map((id) => [id, { ok: true, message: "starting" }])) });
      }
      const failed = Object.values(results).filter((r) => !r.ok).length;
      res.json({ ok: failed === 0, message: failed ? `${failed} TV(s) didn't start` : undefined, results });
    }),
  );

  app.post(
    "/internal/cast/stop",
    h(async (req, res) => {
      const game = gameAuth(req);
      const { displayIds, pin } = (req.body ?? {}) as { displayIds?: string[]; pin?: string };
      castGate(game, pin);
      if (!Array.isArray(displayIds) || !displayIds.length) throw new HttpError(400, "pick at least one TV");
      const list = (await brokerCall("GET", "/displays")) as BrokerDisplay[];
      const mine = list.filter((x) => displayIds.includes(x.id) && roomOf(game, x.content?.url) !== undefined).map((x) => x.id);
      const results = mine.length ? ((await brokerCall("POST", "/show", { displayIds: mine, content: { kind: "off" } })) as Record<string, { ok: boolean }>) : {};
      res.json({ ok: true, message: mine.length < displayIds.length ? "TVs showing something else were left alone" : undefined, results });
    }),
  );

  app.get(
    "/internal/venue",
    h((req, res) => {
      res.json(buildContext(d.state.venue.get(), gameAuth(req), venueExtras()));
    }),
  );

  app.get(
    "/internal/gateway-config",
    h((req, res) => {
      if (!safeEqual(bearer(req.headers.authorization), d.config.gatewayToken)) throw new HttpError(401, "bad gateway token");
      // Holds the HTTPS key (when on): only for the gateway, never logged.
      const tls = d.tls?.gatewayTls();
      res.json({
        ...buildGatewayConfig({
          venue: d.state.venue.get(),
          access: d.state.access.get(),
          games: d.games.list(),
          coreUrl: d.config.internalUrl,
          boxVersion: d.config.boxVersion,
          setupRequired: !d.auth.isSetup(),
          staffNotBefore: d.auth.staffNotBefore(),
          announcement: d.state.announcement.get(),
          countdown: d.state.countdown.get(),
          leaderboards: venueExtras().leaderboards,
          rooms: roomCache.snapshot(),
          guests: gatewayGuests(),
          screenKey: screenKey(d.config.brokerToken),
        }),
        ...(tls ? { tls } : {}),
      });
    }),
  );

  // ------------------------------------------------------------ admin auth

  /**
   * First-run setup is only allowed from the venue LAN, so nobody can claim a fresh
   * box through the tunnel. Trusted: the gateway's "local" decision (proven with the
   * gateway token), or a direct loopback call (development, seed script).
   */
  const fromLan = (req: Request): boolean => {
    const proof = req.headers[GATEWAY_PROOF_HEADER];
    if (typeof proof === "string" && proof) return safeEqual(proof, d.config.gatewayToken) && req.headers[HEADERS.access] === "local";
    const ip = req.socket.remoteAddress ?? "";
    return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  };

  /**
   * Box 0.19.3: the admin session, from the cookie or, for a browser that won't keep it (an
   * iPad at the venue: right password, then signed out again), the same token sent by the
   * admin page in a header. Image URLs (previews, QR codes) can't send headers, so GETs also
   * take it as ?bg_session=.
   */
  const adminSession = (req: Request): string | undefined => {
    const header = req.headers[ADMIN_SESSION_HEADER];
    if (typeof header === "string" && header) return header;
    const q = req.method === "GET" ? req.query?.bg_session : undefined;
    if (typeof q === "string" && q) return q;
    return readCookie(req.headers.cookie, ADMIN_COOKIE);
  };

  app.get("/api/auth/status", (req, res) => {
    const loggedIn = d.auth.check(adminSession(req));
    // Box 0.29.3: the staff cookie lasts 12 hours but "keep me signed in" keeps the admin for 30
    // days, so apps asked for their password again. Each time the admin opens, renew it.
    if (loggedIn) setStaffCookie(req, res);
    // title: the venue's own name for this admin (shown on the sign-in screen too, so it's public).
    res.json({ setup: d.auth.isSetup(), loggedIn, canSetup: fromLan(req), title: d.state.venue.get().adminTitle || undefined });
  });

  /** The client's address: the gateway's word when it proves itself, else the socket. */
  const clientIpOf = (req: Request): string => {
    const proof = req.headers[GATEWAY_PROOF_HEADER];
    const viaGateway = typeof proof === "string" && proof && safeEqual(proof, d.config.gatewayToken);
    return (viaGateway ? String(req.headers[HEADERS.clientIp] ?? "") : "") || req.socket.remoteAddress || "unknown";
  };
  const passwords = new PasswordLimiter();

  /**
   * The venue domain for the staff cookie, when the admin is on it (admin.example.com).
   * From an IP or Tailscale address there's no shared domain: the Settings hand-off covers it.
   */
  const staffCookieDomain = (req: Request): string | undefined => {
    const domain = d.state.venue.get().domain;
    const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").split(":")[0].toLowerCase();
    return domain && domain !== "localhost" && host.endsWith(`.${domain}`) ? domain : undefined;
  };

  /** The admin's path prefix ("/admin" on the games list's hostname), from the gateway; "" at a hostname's root. */
  const adminPrefix = (req: Request) => normalizeBasePath(String(req.headers["x-forwarded-prefix"] ?? ""));

  const login = (req: Request, res: Response): string => {
    const secure = req.headers["x-forwarded-proto"] === "https";
    // Box 0.16.0: "keep me signed in" (30 days, e.g. the bar's iPad); "sign out everywhere" still ends it.
    const ttl = req.body?.remember === true ? REMEMBER_MS : 12 * 3600e3;
    // Under /admin the session cookie is scoped to it, so browsing games doesn't send it around.
    // Box 0.19.2: Lax, not Strict. iPad Safari withheld the Strict cookie on the admin's own
    // API calls when the page was opened from a link or the home screen, so a right password
    // went nowhere. Lax still keeps it off cross-site POSTs (every admin change is a JSON POST/PUT/DELETE).
    const session = d.auth.issue(Date.now(), ttl);
    res.cookie(ADMIN_COOKIE, session, { httpOnly: true, sameSite: "lax", secure, maxAge: ttl, path: `${adminPrefix(req)}/` });
    setStaffCookie(req, res);
    return session;
  };

  /**
   * Signed in here = signed in to every game's and app's own admin (SDK 0.7.0+): the gateway
   * checks this cookie and tells games "staff", never passing the cookie on. Only on the
   * venue's domain (admin.example.com); by IP the Settings hand-off covers it.
   */
  function setStaffCookie(req: Request, res: Response): void {
    const domain = staffCookieDomain(req);
    if (!domain) return;
    const token = signToken(d.config.gatewayToken, "staff", Date.now() + STAFF_TTL_MS, randomBytes(8).toString("base64url"));
    res.cookie(STAFF_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: req.headers["x-forwarded-proto"] === "https", maxAge: STAFF_TTL_MS, path: "/", domain, encode: String });
  }

  app.post(
    "/api/auth/setup",
    h(async (req, res) => {
      if (d.auth.isSetup()) throw new HttpError(409, "already set up");
      if (!fromLan(req)) throw new HttpError(403, "first-run setup is only allowed from the venue network");
      await d.auth.setPassword(String(req.body?.password ?? "")).catch((e: Error) => {
        throw new HttpError(400, e.message);
      });
      res.json({ ok: true, session: login(req, res) });
    }),
  );

  app.post("/api/auth/login", (req, res) => {
    const ip = clientIpOf(req);
    // From the venue LAN: only this IP's own limit, never the box-wide one (box 0.15.1).
    const scope = { lan: fromLan(req) };
    if (!passwords.allowed(ip, scope)) return void res.status(429).json({ error: "too many wrong passwords; try again in 15 minutes" });
    if (!d.auth.verify(String(req.body?.password ?? ""))) {
      passwords.failed(ip, scope);
      return void res.status(401).json({ error: "wrong password" });
    }
    passwords.succeeded(ip);
    res.json({ ok: true, session: login(req, res) });
  });

  app.post("/api/auth/logout", (req, res) => {
    res.clearCookie(ADMIN_COOKIE, { path: `${adminPrefix(req)}/` });
    res.clearCookie(ADMIN_COOKIE, { path: "/" });
    const domain = staffCookieDomain(req);
    if (domain) res.clearCookie(STAFF_COOKIE, { path: "/", domain });
    res.json({ ok: true });
  });

  /**
   * SDK 0.8.0: a game/app login form accepts the box admin password too. The game sends
   * what was typed (and who typed it); the box answers yes or no, with the same limits as
   * its own login, per game + client and box-wide.
   */
  app.post(
    "/internal/venue-password",
    h(async (req, res) => {
      const game = gameAuth(req);
      const { password, clientIp } = (req.body ?? {}) as { password?: unknown; clientIp?: unknown };
      const source = `${game.id}:${typeof clientIp === "string" ? clientIp.slice(0, 64) : "?"}`;
      // The client IP is the game's word: the game's own cap backs up the per-source one.
      const scope = { group: game.id };
      if (!passwords.allowed(source, scope)) return void res.json({ ok: false, reason: "blocked" });
      const ok = typeof password === "string" && password.length > 0 && password.length <= 256 && d.auth.verify(password);
      if (!ok) {
        passwords.failed(source, scope);
        return void res.json({ ok: false, reason: "wrong" });
      }
      passwords.succeeded(source);
      d.log.info("auth", "box password used in a game", { game: game.id, clientIp });
      res.json({ ok: true });
    }),
  );

  app.use("/api", (req, _res, next) => {
    if (!d.auth.check(adminSession(req))) return next(new HttpError(401, "login required"));
    next();
  });

  /**
   * Change the admin password: { current, next }. Every session ends, here and in games
   * (staff sign-ins), except this browser's, which is signed back in. Wrong "current"
   * passwords count against the same limits as the login.
   */
  app.post(
    "/api/auth/password",
    h(async (req, res) => {
      const ip = clientIpOf(req);
      const { current, next } = (req.body ?? {}) as { current?: unknown; next?: unknown };
      const scope = { lan: fromLan(req) };
      if (!passwords.allowed(ip, scope)) throw new HttpError(429, "too many wrong passwords; try again in 15 minutes");
      if (typeof current !== "string" || !d.auth.verify(current)) {
        passwords.failed(ip, scope);
        throw new HttpError(403, "The current password is wrong.");
      }
      passwords.succeeded(ip);
      if (typeof next !== "string") throw new HttpError(400, "next: the new password");
      if (next === current) throw new HttpError(400, "The new password is the same as the current one.");
      await d.auth.setPassword(next).catch((e: Error) => {
        throw new HttpError(400, e.message);
      });
      const session = login(req, res);
      d.log.info("auth", "admin password changed; all other sessions ended", { by: ip });
      res.json({ ok: true, session });
    }),
  );

  /** Ends every session but this one: other browsers, and staff sign-ins in games. */
  app.post(
    "/api/auth/logout-everywhere",
    h(async (req, res) => {
      await d.auth.revokeAll();
      const session = login(req, res);
      d.log.info("auth", "all other sessions ended", { by: clientIpOf(req) });
      res.json({ ok: true, session });
    }),
  );

  // Box 0.33.0: members for the box admin (Settings → Members).
  members.mountAdmin(app, () => d.games.list(), async (id, allow) => void (await d.games.patch(id, { membersApproved: allow })), async (id, allow) => void (await d.games.patch(id, { pointsApproved: allow })), async (id, allow) => void (await d.games.patch(id, { lookupApproved: allow })));

  // A change to TVs, scenes or games: integrations re-sync (only those whose view changed).
  app.use("/api", (req, res, next) => {
    if (req.method !== "GET" && /^\/(broker|scenes|games|integrations)\//.test(req.path)) {
      res.on("finish", () => {
        if (res.statusCode < 400) hub.changed();
      });
    }
    next();
  });
  hub.mountAdmin(app, {
    updateOf: (id) => updates.get(id),
    afterChange: async () => undefined,
  });

  // ------------------------------------------------------------ system

  app.get(
    "/api/system",
    h(async (_req, res) => {
      const broker = await doFetch(`${d.config.brokerUrl}/health`, { signal: AbortSignal.timeout(2000) })
        .then((r) => r.ok)
        .catch(() => false);
      res.json({ version: d.config.boxVersion, runtime: d.runtime.kind, broker });
    }),
  );

  // ------------------------------------------------------------ SDK 0.9.0: media providers

  const mediaApps = () => d.games.list().filter((g) => g.enabled && g.manifest.media && g.manifest.sdk.level >= 3 && g.manifest.commands.includes("media_play"));
  const mediaApp = (id: string) => {
    const g = mediaApps().find((x) => x.id === id);
    if (!g) throw new HttpError(404, "no media app " + id);
    return g;
  };
  const mediaProviderAuth = (req: Request) => {
    const game = gameAuth(req);
    // SDK 0.17.0: video apps list TVs too (to find the ones that take video links).
    if (!game.manifest.media && !game.manifest.video?.play) throw new HttpError(403, "declare media in bargames.json to use this");
    return game;
  };

  /** Every venue TV, for media providers (not gated by "casting from games"). */
  app.get(
    "/internal/tvs",
    h(async (req, res) => {
      const game = mediaProviderAuth(req);
      const allowed = game.manifest.media?.launch ?? [];
      const list = ((await brokerCall("GET", "/displays?health=1").catch(() => [])) as { id: string; name: string; label?: string; group?: string; driver: string; health?: { online?: boolean }; launchable?: string[]; video?: { kind: string; model: string; formats?: unknown } }[]) ?? [];
      const tvs = await Promise.all(
        list.map(async (x) => {
          const canLaunch = (x.launchable ?? []).filter((a) => allowed.includes(a));
          const tv: Record<string, unknown> = { id: x.id, name: x.label || x.name, ...(x.group ? { group: x.group } : {}), kind: x.driver, online: Boolean(x.health?.online), canLaunch };
          if (game.manifest.video?.play && x.video) tv.video = { kind: x.video.kind, model: x.video.model, ...(x.video.formats ? { formats: x.video.formats } : {}) };
          if (allowed.includes("youtube") && x.health?.online && x.driver === "roku") {
            const r = (await brokerCall("GET", "/displays/" + encodeURIComponent(x.id) + "/dial/youtube").catch(() => undefined)) as { screenId?: string } | undefined;
            if (r?.screenId) tv.youtubeScreenId = r.screenId;
          }
          // SDK 0.10.4: what's on screen, from the TV itself (a YouTube link can still say
          // "connected" after the app closed). Only the provider's own apps are named.
          if (x.health?.online && x.driver === "roku") {
            const a = (await brokerCall("GET", "/displays/" + encodeURIComponent(x.id) + "/active-app").catch(() => undefined)) as { app?: string; home?: boolean; id?: string } | undefined;
            if (a?.id) tv.activeApp = a.app && allowed.includes(a.app) ? a.app : a.home ? "home" : "other";
          }
          return tv;
        }),
      );
      res.json({ tvs });
    }),
  );

  /** { displayId, app }: only an app the provider declared, on a TV it reports as its target. */
  app.post(
    "/internal/launch-app",
    h(async (req, res) => {
      const game = mediaProviderAuth(req);
      const { displayId, app: tvApp } = (req.body ?? {}) as { displayId?: unknown; app?: unknown };
      if (typeof displayId !== "string" || typeof tvApp !== "string") throw new HttpError(400, "displayId and app required");
      const refuse = (message: string) => {
        d.log.warn("media", "launch app refused", { game: game.id, display: displayId, app: tvApp, message });
        res.json({ ok: false, reason: "not-allowed", message });
      };
      if (!(game.manifest.media?.launch ?? []).includes(tvApp)) return refuse(tvApp + " isn't in media.launch in bargames.json");
      await roomCache.refresh(game.id).catch(() => undefined);
      if (!roomCache.mediaTargets(game.id).some((t) => t.displayId === displayId)) return refuse("report this TV in status.media.targets first");
      const r = await brokerCall("POST", "/displays/" + encodeURIComponent(displayId) + "/launch", { app: tvApp, provider: game.id }).catch((err: Error) => ({ ok: false, reason: "error", message: err.message }));
      d.log.info("media", "launch app", { game: game.id, display: displayId, app: tvApp, ok: (r as { ok?: boolean }).ok });
      res.json(r);
    }),
  );

  // ---- SDK 0.17.0: video links a TV plays itself (manifest video.play)
  // The link and poster may carry the media server's key: never logged, never stored, never
  // put in an event. Only the app, the TV and the title go in the log.
  const videoAuth = (req: Request) => {
    const game = gameAuth(req);
    if (!game.manifest.video?.play) throw new HttpError(403, 'This app didn\'t ask to play video on TVs: add "video": { "play": true } to bargames.json.');
    return game;
  };
  const tvId = (v: unknown) => {
    if (typeof v !== "string" || !v) throw new HttpError(400, "displayId required");
    return v;
  };
  // Box 0.56.2: an Apple TV may take 40 s to start a video (after the box's cast to it is stopped),
  // so a play gets 50 s; the 30 s default answered "failed" for a TV that then played.
  const videoBroker = (displayId: string, method: "GET" | "POST", sub: string, body?: unknown) =>
    brokerCall(method, "/displays/" + encodeURIComponent(displayId) + "/video" + sub, body, method === "POST" && sub === "" ? 50_000 : 30_000).catch((err: Error & { status?: number }) =>
      err.status === 404
        ? { ok: false, reason: "unsupported", message: "no TV " + displayId }
        : err.status === 400
          ? { ok: false, reason: "error", message: err.message }
          : { ok: false, reason: "error", message: "the box couldn't reach its TV service" },
    );
  app.post(
    "/internal/video/play",
    h(async (req, res) => {
      const game = videoAuth(req);
      const { displayId, url, mime, title, poster, startAt, tracks } = (req.body ?? {}) as Record<string, unknown>;
      const id = tvId(displayId);
      // Box 0.56.2: said on arrival too, so a play that never finishes still shows in the log.
      d.log.info("video", "play asked", { game: game.id, display: id });
      // Box 0.50.0: what the TV shows now, for after the video.
      await videoAfter.started(id);
      const r = (await videoBroker(id, "POST", "", { url, mime, title, poster, startAt, tracks, provider: game.id })) as { ok?: boolean; reason?: string; message?: string };
      if (r.ok) {
        videoWatch.started(id);
        videoAfter.playing(id);
      } else videoAfter.failed(id);
      // The broker's message has its links redacted already: it says why a TV refused.
      d.log.info("video", "play", { game: game.id, display: id, title: typeof title === "string" ? title.slice(0, 80) : undefined, ok: r.ok, reason: r.reason, ...(r.ok ? {} : { message: typeof r.message === "string" ? r.message.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<link>").slice(0, 200) : undefined }) });
      res.json(r);
    }),
  );
  app.post(
    "/internal/video/control",
    h(async (req, res) => {
      const game = videoAuth(req);
      const { displayId, action, seek, audio, subtitle } = (req.body ?? {}) as Record<string, unknown>;
      const id = tvId(displayId);
      // Box 0.29.0: audio / subtitle switch a track (subtitle null: off).
      const body = typeof seek === "number" ? { seek } : typeof audio === "string" ? { audio } : subtitle !== undefined ? { subtitle } : { action };
      const r = (await videoBroker(id, "POST", "/control", body)) as { ok?: boolean };
      if (r.ok && "action" in body && body.action === "stop") videoAfter.stopped(id);
      d.log.info("video", "control", { game: game.id, display: id, action: typeof seek === "number" ? "seek" : typeof audio === "string" ? "audio" : subtitle !== undefined ? "subtitle" : action, ok: r.ok });
      res.json(r);
    }),
  );
  app.get(
    "/internal/video/status",
    h(async (req, res) => {
      videoAuth(req);
      const r = await brokerCall("GET", "/displays/" + encodeURIComponent(tvId(req.query.displayId)) + "/video").catch((err: Error) => ({ state: "error", message: err.message }));
      res.json(r);
    }),
  );

  /** Media apps and the TVs they play on (TVs page / Tonight page). */
  app.get("/api/media", (_req, res) => {
    res.json({
      providers: mediaApps().map((g) => ({
        gameId: g.id,
        displayName: buildContext(d.state.venue.get(), g).game.displayName,
        targets: roomCache.mediaTargets(g.id),
      })),
    });
  });
  app.get(
    "/api/media/:gameId/items",
    h(async (req, res) => {
      const r = await gameCommand(mediaApp(req.params.gameId), { command: "media_list" });
      if (!r.result.ok) throw new HttpError(502, r.result.message ?? "the app didn't answer");
      res.json({ items: ((r.result.data as { items?: unknown[] } | undefined)?.items ?? []).slice(0, 500) });
    }),
  );
  /** { displayId?, itemId }: a staff pick (takes the TV back from local control). */
  app.post(
    "/api/media/:gameId/play",
    h(async (req, res) => {
      const game = mediaApp(req.params.gameId);
      const { displayId, itemId } = (req.body ?? {}) as { displayId?: unknown; itemId?: unknown };
      if (typeof itemId !== "string" || !itemId) throw new HttpError(400, "itemId required");
      const args = { itemId, takeBack: true, ...(typeof displayId === "string" && displayId ? { displayId } : {}) };
      // Stop the box's own cast to that TV first: an AirPlay mirror (the idle screen) would
      // reconnect over the app while it opens. Put the idle screen back if the play fails.
      const onTv = typeof displayId === "string" && displayId ? displayId : undefined;
      // Box 0.50.0: so "back to what was showing" still knows what that was.
      if (onTv && game.manifest.video?.play) await videoAfter.keep(onTv);
      if (onTv) await brokerCall("POST", "/displays/" + encodeURIComponent(onTv) + "/external", { app: game.manifest.media!.launch[0] ?? game.id, provider: game.id }).catch(() => undefined);
      const backToIdle = async () => {
        if (onTv) await brokerCall("POST", "/show", { displayIds: [onTv], content: await idleContent() }).catch(() => undefined);
      };
      const r = await gameCommand(game, { command: "media_play", args }).catch(async (err: unknown) => {
        await backToIdle();
        throw err;
      });
      const data = (r.result.data ?? {}) as { pending?: boolean; launched?: boolean };
      if (!r.result.ok) await backToIdle();
      if (r.result.ok) roomCache.boost(game.id);
      else void roomCache.refresh(game.id).catch(() => undefined);
      d.log.info("media", "play", { game: game.id, display: displayId, item: itemId, ok: r.result.ok, pending: data.pending });
      res.json({ ok: r.result.ok, message: r.result.message, pending: data.pending === true, launched: data.launched === true });
    }),
  );
  /**
   * Box 0.15.2: "Detach from all TVs". Every cast and sound session on a TV stops (broker),
   * media apps stop what they play on TVs, and the startup choices still waiting are dropped.
   * Nothing is powered off and no input changes; TVs go back to their own home screens.
   */
  app.post(
    "/api/tvs/detach-all",
    h(async (req, res) => {
      startup.cancel();
      const media: { gameId: string; displayId: string; ok: boolean; message?: string }[] = [];
      for (const game of mediaApps()) {
        for (const t of roomCache.mediaTargets(game.id).filter((x) => ["playing", "paused", "starting"].includes(x.state))) {
          const r = await gameCommand(game, { command: "media_stop", args: { displayId: t.displayId } }).catch((err: Error) => ({ result: { ok: false, message: err.message } }));
          media.push({ gameId: game.id, displayId: t.displayId, ok: r.result.ok, message: r.result.message });
        }
        void roomCache.refresh(game.id).catch(() => undefined);
      }
      const r = (await brokerCall("POST", "/detach-all", {})) as { stopped: string[]; failed: Record<string, string>; audioStopped: number };
      d.log.info("displays", "staff detached the box from every TV", { by: clientIpOf(req), tvs: r.stopped.length, media: media.length });
      res.json({ ...r, media });
    }),
  );

  /** { displayId }: pause + clear on that TV, then the box's idle screen (never over local control). */
  app.post(
    "/api/media/:gameId/stop",
    h(async (req, res) => {
      const game = mediaApp(req.params.gameId);
      const displayId = (req.body ?? {}).displayId as unknown;
      if (typeof displayId !== "string" || !displayId) throw new HttpError(400, "displayId required");
      const r = await gameCommand(game, { command: "media_stop", args: { displayId } });
      const target = roomCache.mediaTargets(game.id).find((t) => t.displayId === displayId);
      // Box 0.50.0: a video the app handed the TV goes where the venue chose (videoAfter), not always to idle.
      if (r.result.ok && target?.state !== "local" && !videoAfter.tracking(displayId)) {
        await brokerCall("POST", "/show", { displayIds: [displayId], content: await idleContent() }).catch(() => undefined);
      }
      void roomCache.refresh(game.id).catch(() => undefined);
      res.json({ ok: r.result.ok, message: r.result.message });
    }),
  );

  // ------------------------------------------------------------ SDK 0.35.0: native scenes
  // An app says its scene changed: the TVs drawing it fetch it now. Bursts are collapsed to
  // one message a quarter second per app and room (the TV fetches at most once a second anyway).
  const sceneTimers = new Map<string, NodeJS.Timeout>();
  app.post(
    SCENE_CHANGED_PATH,
    h(async (req, res) => {
      const game = gameAuth(req);
      if (!hasScene(game.manifest)) throw new HttpError(403, 'This app has no scene: add "routes": { "scene": "/tv.json" } to bargames.json.');
      const room = typeof req.body?.room === "string" && req.body.room ? req.body.room.slice(0, 40) : undefined;
      const key = `${game.id}|${room ?? ""}`;
      if (!sceneTimers.has(key)) {
        const t = setTimeout(() => {
          sceneTimers.delete(key);
          void brokerCall("POST", "/scene-changed", { app: game.id, ...(room ? { room } : {}) }).catch(() => undefined);
        }, 250);
        t.unref?.();
        sceneTimers.set(key, t);
      }
      res.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------ SDK 0.9.0: attention

  const LEVELS = new Set(["info", "warn", "error"]);
  /** A game's needs-attention list (replaces its previous one; [] clears it). */
  app.post(
    "/internal/attention",
    h(async (req, res) => {
      const game = gameAuth(req);
      const items = Array.isArray(req.body?.items) ? (req.body.items as Record<string, unknown>[]) : [];
      const clean = items
        .filter((i) => i && LEVELS.has(String(i.level)) && typeof i.message === "string" && i.message.trim())
        .slice(0, 20)
        .map((i) => ({
          level: i.level as "info" | "warn" | "error",
          message: String(i.message).trim().slice(0, 200),
          ...(typeof i.actionPath === "string" && i.actionPath.startsWith("/") && !i.actionPath.startsWith("//") ? { actionPath: i.actionPath.slice(0, 200) } : {}),
          // SDK 0.21.0: "3 photos to approve" as a number badge.
          ...(typeof i.count === "number" && Number.isInteger(i.count) && i.count >= 1 && i.count <= 9999 ? { count: i.count } : {}),
        }));
      if (clean.length) attention.set(game.id, clean);
      else attention.delete(game.id);
      res.json({ ok: true, count: clean.length });
    }),
  );
  /** Everything that needs staff, for the Tonight page: games' items and the box's own. */
  app.get("/api/attention", (_req, res) => {
    const names = gameNames();
    const out = [...attention.entries()].flatMap(([source, items]) =>
      items.map((i) => ({ ...i, source, sourceName: source === "_box" ? "Box" : (names[source] ?? source) })),
    );
    res.json({ items: [...hostReadyItems().map((i) => ({ ...i, source: "_host", sourceName: "Scene" })), ...out] });
  });

  /** TV health: a TV offline for more than 10 minutes becomes a box attention item. */
  const offlineSince = new Map<string, number>();
  let tvItems: { level: "warn"; message: string }[] = [];
  /** The box's own items: TVs offline, and the HTTPS certificate (expiring, expired, renewal failed). */
  const refreshBoxAttention = () => {
    const items = [...tvItems, ...(d.tls?.attention() ?? [])];
    if (items.length) attention.set("_box", items);
    else attention.delete("_box");
  };
  app.locals.refreshBoxAttention = refreshBoxAttention;
  refreshBoxAttention();
  const boxAttentionTimer = setInterval(refreshBoxAttention, 3_600_000);
  boxAttentionTimer.unref();
  const sweepTvHealth = async (now = Date.now()) => {
    const list = (await brokerCall("GET", "/displays?health=1").catch(() => undefined)) as { id: string; name: string; label?: string; health?: { online?: boolean } }[] | undefined;
    if (!Array.isArray(list)) return;
    const seen = new Set<string>();
    const items: { level: "warn"; message: string }[] = [];
    for (const tv of list) {
      seen.add(tv.id);
      if (tv.health?.online) {
        offlineSince.delete(tv.id);
        continue;
      }
      const since = offlineSince.get(tv.id) ?? now;
      offlineSince.set(tv.id, since);
      const mins = Math.floor((now - since) / 60_000);
      if (mins >= 10) items.push({ level: "warn", message: (tv.label || tv.name) + " has been offline for " + (mins >= 120 ? Math.floor(mins / 60) + " hours" : mins + " minutes") + "." });
    }
    for (const id of offlineSince.keys()) if (!seen.has(id)) offlineSince.delete(id);
    tvItems = items;
    refreshBoxAttention();
  };
  const healthTimer = setInterval(() => void sweepTvHealth().catch(() => undefined), 60_000);
  healthTimer.unref();
  app.locals.sweepTvHealth = sweepTvHealth;

  // ------------------------------------------------------------ SDK 0.9.0: countdown

  let countdownTimer: ReturnType<typeof setTimeout> | undefined;
  /** Sets (or clears) the venue countdown; repaints idle TVs now and when it ends. */
  const setCountdown = async (c: Partial<Countdown>) => {
    await d.state.countdown.set(c);
    if (countdownTimer) clearTimeout(countdownTimer);
    const ms = c.endsAt ? Date.parse(c.endsAt) - Date.now() : NaN;
    if (ms > 0 && ms < 2 ** 31 - 1) {
      countdownTimer = setTimeout(() => void refreshIdleTvs().catch(() => undefined), ms + 1000);
      countdownTimer.unref?.();
    }
    void refreshIdleTvs().catch(() => undefined);
  };
  const newCountdown = (body: Record<string, unknown>, game?: InstalledGame): Countdown => {
    const label = typeof body.label === "string" ? body.label.trim().replace(/\s+/g, " ").slice(0, 60) : "";
    const minutes = Number(body.minutes);
    if (!label) throw new HttpError(400, 'label required, e.g. "Trivia starts in"');
    if (!(minutes >= 0.25 && minutes <= 180)) throw new HttpError(400, "minutes: 0.25-180");
    let joinUrl: string | undefined;
    if (game) {
      const room = typeof body.roomCode === "string" ? (roomCache.snapshot()[game.id] ?? []).find((r) => r.code === body.roomCode) : undefined;
      joinUrl = room?.joinUrl ?? buildContext(d.state.venue.get(), game).game.publicUrl;
    }
    return { id: Date.now().toString(36), label, endsAt: new Date(Date.now() + minutes * 60_000).toISOString(), ...(game ? { gameId: game.id } : {}), ...(joinUrl ? { joinUrl } : {}) };
  };
  app.post(
    "/internal/countdown",
    h(async (req, res) => {
      const game = gameAuth(req);
      const c = newCountdown(req.body ?? {}, game);
      await setCountdown(c);
      d.log.info("countdown", "started by a game", { game: game.id, label: c.label, endsAt: c.endsAt });
      res.json(c);
    }),
  );
  app.delete(
    "/internal/countdown",
    h(async (req, res) => {
      const game = gameAuth(req);
      if (d.state.countdown.get().gameId === game.id) await setCountdown({});
      res.json({ ok: true });
    }),
  );
  app.get("/api/countdown", (_req, res) => {
    const c = d.state.countdown.get();
    res.json(c.endsAt && Date.parse(c.endsAt) > Date.now() ? c : null);
  });
  /** Staff: { label, minutes, gameId? }. */
  app.put(
    "/api/countdown",
    h(async (req, res) => {
      const gameId = typeof req.body?.gameId === "string" ? req.body.gameId : undefined;
      const game = gameId ? d.games.get(gameId) : undefined;
      if (gameId && !game) throw new HttpError(404, "no such game");
      const c = newCountdown(req.body ?? {}, game);
      await setCountdown(c);
      res.json(c);
    }),
  );
  app.delete(
    "/api/countdown",
    h(async (_req, res) => {
      await setCountdown({});
      res.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------ SDK 0.9.0: results and leaderboards

  // ---- box 0.18.0 (SDK 0.15.0): bracket matches (tournament apps ↔ compatible games)
  const matches = new Matches({
    store: d.state.matches,
    games: () => d.games.all(),
    game: (id) => d.games.get(id),
    command: (game, body) => gameCommand(game, body),
    cast: (gameId, roomCode, displayIds) => castGame(gameId, { displayIds }, { roomCode }),
    joinUrl: async (game, roomCode) => {
      const st = await gameStatusOf(game).catch(() => undefined);
      const jp = st?.rooms?.find((r) => r.code === roomCode)?.joinPath;
      return typeof jp === "string" && jp.startsWith("/") ? joinUrl(buildContext(d.state.venue.get(), game).game.publicUrl!, jp) : undefined;
    },
    log: d.log,
  });
  app.get("/internal/matches/games", (req, res) => {
    const me = gameAuth(req);
    if (!me.manifest.tournaments) return void res.status(403).json({ error: 'add "tournaments": true to bargames.json' });
    res.json(matches.compatible());
  });
  app.post(
    "/internal/matches",
    h(async (req, res) => {
      const me = gameAuth(req);
      const m = cleanMatchStart(req.body);
      if (typeof m === "string") throw new HttpError(400, m);
      res.json(await matches.start(me, m));
    }),
  );
  app.get("/internal/matches/:matchId", (req, res) => {
    const me = gameAuth(req);
    const rec = matches.get(me.id, req.params.matchId);
    if (!rec) return void res.status(404).json({ error: "no such match" });
    res.json(rec);
  });

  app.post(
    "/internal/results",
    h(async (req, res) => {
      const game = gameAuth(req);
      const r = cleanResult(req.body);
      if (typeof r === "string") throw new HttpError(400, r);
      // SDK 0.25.0: a member id only from an app that declares members, for a member in good standing.
      const mayName = Boolean(game.manifest.members?.read || game.manifest.members?.manage);
      for (const e of r.results) {
        const id = e.player.memberId;
        if (id && (!mayName || !members.book.get(id) || members.book.get(id)!.blocked)) delete e.player.memberId;
      }
      await leaderboards.record(game.id, r);
      // Box 0.18.0: a bracket match's result goes back to its tournament.
      await matches.resultReported(game, r).catch((err: Error) => d.log.warn("matches", "result handling failed", { err: err.message }));
      res.json({ ok: true });
    }),
  );
  /**
   * SDK 0.21.0: apps with "results": { "read": true } read what games reported (seasons,
   * boards): ?gameId=&since=ISO. Oldest first; names and scores only, as the games sent them.
   */
  app.get(
    "/internal/results",
    h((req, res) => {
      const game = gameAuth(req);
      if (!game.manifest.results?.read) throw new HttpError(403, `this app's bargames.json doesn't declare "results": { "read": true }`);
      const gameId = typeof req.query.gameId === "string" && req.query.gameId ? req.query.gameId : undefined;
      const sinceMs = typeof req.query.since === "string" && req.query.since ? Date.parse(req.query.since) : NaN;
      if (typeof req.query.since === "string" && req.query.since && Number.isNaN(sinceMs)) throw new HttpError(400, "since: an ISO time");
      res.json({ results: leaderboards.entries(gameId, Number.isNaN(sinceMs) ? undefined : new Date(sinceMs)) });
    }),
  );
  /** Tonight and all time, per game (top 10). */
  app.get("/api/leaderboards", (_req, res) => {
    const names = gameNames();
    const since = nightStart(new Date(), d.state.venue.get().timezone ?? undefined);
    const ids = [...new Set(leaderboards.entries().map((e) => e.gameId))];
    res.json({
      tonightSince: since.toISOString(),
      games: ids.map((id) => ({
        gameId: id,
        displayName: names[id] ?? id,
        tonight: board(leaderboards.entries(id, since)).slice(0, 10),
        allTime: board(leaderboards.entries(id)).slice(0, 10),
      })),
    });
  });
  app.delete(
    "/api/leaderboards",
    h(async (req, res) => {
      await leaderboards.reset(typeof req.query.gameId === "string" ? req.query.gameId : undefined);
      res.json({ ok: true });
    }),
  );

  /** STUB (planned): player profiles. */
  app.all(/^\/internal\/profiles(\/.*)?$/, (_req, res) => res.status(501).json({ error: "player profiles aren't built yet" }));

  // ------------------------------------------------------------ SDK 0.9.0: scenes and schedules

  const displayIds = async () => (((await brokerCall("GET", "/displays").catch(() => [])) as { id: string }[]) ?? []).map((x) => x.id);

  /** A TV that's just been switched on can take a few seconds to answer: retry server-side failures. */
  const whileWaking = async <T,>(fn: () => Promise<T>): Promise<T> => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const status = (err as { status?: number }).status ?? 500;
        if (attempt >= WAKE_TRIES || status < 500) throw err;
        await new Promise((r) => setTimeout(r, WAKE_RETRY_MS));
      }
    }
  };

  /** Applies a scene: end rooms, announcement, countdown, then each TV. Returns what happened per step. */
  /** Box 0.16.0: sequences waiting for their next scene (scene id → when and what). */
  const pendingNext = new Map<string, { sceneId: string; at: string; timer: ReturnType<typeof setTimeout> }>();

  /**
   * Box 0.20.0: a scene being applied. Scenes with waits run in the background; the admin
   * polls the run for progress and for the host controls a game step hands it ("host").
   */
  interface SceneHost {
    gameId: string;
    name: string;
    code?: string;
    url: string;
    mode: HostMode;
  }
  interface SceneRun {
    /** Box 0.51.2: the game steps that worked, with the TVs they reached. */
    casts?: { gameId: string; tvs: string[] }[];
    id: string;
    sceneId: string;
    name: string;
    by: string;
    total: number;
    done: number;
    current?: string;
    startedAt: string;
    finishedAt?: string;
    cancelled?: boolean;
    steps: { step: string; ok: boolean; message?: string }[];
    host?: SceneHost;
    wake?: () => void;
  }
  const runs = new Map<string, SceneRun>();
  const newRun = (scene: Scene, by: string): SceneRun => {
    for (const [id, r] of runs) if (r.finishedAt && Date.now() - Date.parse(r.finishedAt) > 10 * 60_000) runs.delete(id);
    const run: SceneRun = { id: randomBytes(6).toString("hex"), sceneId: scene.id, name: scene.name, by, total: scene.steps.length, done: 0, startedAt: new Date().toISOString(), steps: [] };
    runs.set(run.id, run);
    return run;
  };
  const runView = ({ wake: _w, ...r }: SceneRun) => r;
  /** Waits that "Cancel" cuts short. */
  const pause = (run: SceneRun, seconds: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(done, seconds * 1000);
      t.unref?.();
      function done() {
        clearTimeout(t);
        run.wake = undefined;
        resolve();
      }
      run.wake = done;
    });
  /** Host controls a scene started with nobody holding the iPad (schedule, closing time, Home Assistant). */
  const hostsReady = new Map<string, SceneHost & { at: string }>();
  const hostReadyItems = () => {
    for (const [k, h] of hostsReady) if (Date.now() - Date.parse(h.at) > 2 * 3600e3) hostsReady.delete(k);
    return [...hostsReady.entries()].map(([key, h]) => ({ level: "info" as const, message: `${h.name}${h.code ? ` ${h.code}` : ""} is ready. Host it from here.`, hostUrl: h.url, hostKey: key, hostName: `${h.name}${h.code ? ` · ${h.code}` : ""}` }));
  };
  const applyScene = async (scene: Scene, by = "admin", depth = 0, run: SceneRun = newRun(scene, by)): Promise<{ step: string; ok: boolean; message?: string }[]> => {
    const steps = await runSceneSteps(scene, run).finally(() => {
      run.finishedAt = new Date().toISOString();
      run.current = undefined;
    });
    // A game step's host controls: the admin that applied it opens them; anyone else gets a Tonight item.
    if (run.host && by !== "admin") hostsReady.set(`${run.host.gameId}:${run.host.code ?? ""}`, { ...run.host, at: new Date().toISOString() });
    hub.sceneRan(scene.id, steps.every((s) => s.ok), by);
    d.log.info("scenes", "applied", { scene: scene.id, by, steps: steps.length, failed: steps.filter((s) => !s.ok).length });
    // A sequence: the next scene later. Re-applying a scene restarts its wait; 8 steps at most.
    if (scene.next && depth < 8) {
      const { sceneId, afterMinutes } = scene.next;
      clearTimeout(pendingNext.get(scene.id)?.timer);
      const timer = setTimeout(() => {
        pendingNext.delete(scene.id);
        const next = d.state.scenes.get().scenes.find((x) => x.id === sceneId);
        if (next) void applyScene(next, `sequence:${scene.id}`, depth + 1).catch((err) => d.log.warn("scenes", "sequence step failed", { scene: sceneId, err: (err as Error).message }));
      }, afterMinutes * 60_000);
      timer.unref?.();
      pendingNext.set(scene.id, { sceneId, at: new Date(Date.now() + afterMinutes * 60_000).toISOString(), timer });
      steps.push({ step: `next: ${sceneId} in ${afterMinutes} min`, ok: true });
    }
    return steps;
  };
  app.locals.pendingSequences = () => [...pendingNext.entries()].map(([from, p]) => ({ from, sceneId: p.sceneId, at: p.at }));
  /** What a running (or failed) step is called. */
  const stepName = (a: SceneStep) => (a.do === "appAction" ? (a.label ?? a.command) : isTvStep(a) ? `${a.tvs.join(", ")}: ${a.do}` : a.do);
  /**
   * Box 0.26.0: a scene's steps, top to bottom. A TV step runs on all its TVs at once; a
   * game step on several TVs is one room shown on all of them.
   */
  const runSceneSteps = async (
    scene: Scene,
    run: SceneRun,
    // Box 0.50.0: inside a "run another scene" step: how deep, and what its lines start with.
    depth = 0,
    prefix = "",
    /** TVs this run just switched on: their next step retries while they wake up. */
    waking = new Set<string>(),
  ): Promise<SceneRun["steps"]> => {
    const steps = { push: (...lines: SceneRun["steps"]) => void run.steps.push(...(prefix ? lines.map((l) => ({ ...l, step: prefix + l.step })) : lines)) };
    const idle = scene.steps.some((a) => a.do === "idle") ? await idleContent() : undefined;
    const endReason = scene.steps.find((a): a is Extract<SceneStep, { do: "announce" }> => a.do === "announce")?.text ?? "The venue closed this room.";
    for (const a of scene.steps) {
      if (run.cancelled) {
        if (!depth) steps.push({ step: "cancelled: the rest was skipped", ok: false });
        break;
      }
      if (!depth) run.done++;
      if (a.do === "wait") {
        run.current = `waiting ${a.seconds} s`;
        await pause(run, a.seconds);
        steps.push({ step: `waited ${a.seconds} s`, ok: true });
        continue;
      }
      run.current = stepName(a);
      try {
        if (a.do === "endRooms") {
          for (const g of d.games.list().filter((x) => x.enabled && x.manifest.sdk.level >= 3 && x.manifest.commands.includes("end") && (!a.gameId || x.id === a.gameId))) {
            const st = await gameStatusOf(g).catch(() => undefined);
            for (const room of st?.rooms ?? []) {
              const r = await gameCommand(g, { command: "end", roomCode: room.code, args: { reason: endReason } }).catch((err: Error) => ({ result: { ok: false, message: err.message } }));
              steps.push({ step: `end ${g.id} ${room.code}`, ok: r.result.ok, message: r.result.message });
            }
          }
        } else if (a.do === "announce") {
          await postAnnouncement(a.text, a.minutes, a.show, undefined, a.tvs);
          steps.push({ step: "announcement", ok: true });
        } else if (a.do === "countdown") {
          await setCountdown(newCountdown({ label: a.label, minutes: a.minutes }));
          steps.push({ step: "countdown", ok: true });
        } else if (a.do === "clearAnnouncement") {
          await d.state.announcement.set({});
          scheduleExpiry(undefined);
          void announcementChanged();
          steps.push({ step: "announcement cleared", ok: true });
        } else if (a.do === "clearCountdown") {
          await setCountdown({});
          steps.push({ step: "countdown cleared", ok: true });
        } else if (a.do === "stopSound") {
          const playing = (((await brokerCall("GET", "/audio/sessions").catch(() => [])) as { id: string; state: string }[]) ?? []).filter((x) => !["ended", "error"].includes(x.state));
          for (const x of playing) {
            const ok = await brokerCall("POST", `/audio/sessions/${encodeURIComponent(x.id)}/stop`, { by: "admin" }).then(() => true, () => false);
            steps.push({ step: `sound stopped (${x.id})`, ok });
          }
          if (!playing.length) steps.push({ step: "no sound playing", ok: true });
        } else if (a.do === "game") {
          // One room on every TV of the step.
          const r = await castGame(a.gameId, { displayIds: a.tvs }, { firstJoinerHosts: true, how: castHow(a.how, { displayIds: a.tvs }) });
          for (const tv of a.tvs) steps.push({ step: `${tv}: ${a.gameId}`, ok: r.results[tv]?.ok !== false, message: r.results[tv]?.message });
          // Box 0.51.2: which TVs it reached, so the admin that ran the scene can offer (or open) the app's cast links.
          const reached = a.tvs.filter((tv) => r.results[tv]?.ok === true);
          if (reached.length) (run.casts ??= []).push({ gameId: a.gameId, tvs: reached });
          if (a.host) {
            // Box 0.20.0: the room's host link (a new room is "first joiner hosts"); an app's host page.
            const game = d.games.get(a.gameId);
            const ctx = game ? buildContext(d.state.venue.get(), game) : undefined;
            const url = r.hostUrl ?? (game && ctx?.game.publicUrl && isApp(game.manifest) && game.manifest.routes.host ? joinUrl(ctx.game.publicUrl, game.manifest.routes.host) : undefined);
            if (url && ctx) run.host = { gameId: a.gameId, name: ctx.game.displayName, ...(r.roomCode ? { code: r.roomCode } : {}), url, mode: a.host };
            else steps.push({ step: `${a.gameId}: host controls`, ok: false, message: "this game has no host page to open" });
          }
        } else if (a.do === "scene") {
          const target = d.state.scenes.get().scenes.find((x) => x.id === a.sceneId);
          const name = target?.name ?? a.name ?? a.sceneId;
          if (!target) steps.push({ step: `${name}: that scene is gone`, ok: false });
          else if (depth >= MAX_SCENE_DEPTH) steps.push({ step: `${name}: would loop`, ok: false });
          else await runSceneSteps(target, run, depth + 1, `${prefix}${name}: `, waking);
        } else if (a.do === "speakerVolume") {
          const what = `${a.name ?? a.output}: volume ${a.volume}`;
          // The broker answers the output; just { ok } when it has no such one.
          const r = (await brokerCall("PATCH", `/audio/outputs/${encodeURIComponent(a.output)}`, { volume: a.volume })) as { id?: string };
          steps.push(r.id ? { step: what, ok: true } : { step: what, ok: false, message: "that speaker isn't there now" });
        } else if (a.do === "keys" || a.do === "tvVolume") {
          // Per TV all at once; each TV's presses in order. Its first failure ends its sequence.
          const keys = a.do === "keys" ? a.keys : Array<string>(a.change === "mute" ? 1 : (a.steps ?? 1)).fill(VOLUME_KEYS[a.change]);
          const gap = a.do === "keys" ? (a.gapMs ?? 600) : 300;
          const what = a.do === "keys" ? `remote ${a.keys.join(", ")}` : a.change === "mute" ? "mute / unmute" : `volume ${a.change} ×${keys.length}`;
          const results = await Promise.all(
            a.tvs.map(async (tvId): Promise<SceneRun["steps"][number]> => {
              try {
                for (const [i, key] of keys.entries()) {
                  if (i) await new Promise((r) => setTimeout(r, gap));
                  if (run.cancelled) return { step: `${tvId}: ${what}`, ok: false, message: "cancelled" };
                  const press = () => brokerCall("POST", `/displays/${encodeURIComponent(tvId)}/key`, { key });
                  await (!i && waking.has(tvId) ? whileWaking(press) : press());
                }
                return { step: `${tvId}: ${what}`, ok: true };
              } catch (err) {
                return { step: `${tvId}: ${what}`, ok: false, message: (err as Error).message };
              }
            }),
          );
          steps.push(...results);
        } else if (a.do === "appAction") {
          // Box 0.50.0: a step an app added: its command, once per TV (or once without TVs).
          const label = a.label ?? a.command;
          const game = d.games.get(a.gameId);
          for (const tv of a.tvs.length ? a.tvs : [undefined]) {
            const step = tv ? `${label} (${tv})` : label;
            if (!game?.enabled) {
              steps.push({ step, ok: false, message: `${game ? buildContext(d.state.venue.get(), game).game.displayName : a.gameId} is ${game ? "turned off" : "not installed"}` });
              continue;
            }
            const r = await gameCommand(game, { command: a.command, args: { ...a.args, ...(tv ? { displayId: tv } : {}) } }).catch((err: Error) => ({ result: { ok: false, message: err.message } }));
            steps.push({ step, ok: r.result.ok, message: r.result.message });
          }
        } else if (a.do === "device") {
          // Box 0.44.0: a device an integration added.
          const what = `${a.name ?? a.device}: ${a.on !== undefined ? (a.on ? "on" : "off") : ""}${a.level !== undefined ? `${a.on !== undefined ? ", " : ""}${a.level}%` : ""}`;
          try {
            hub.setDevice(a.integration, a.device, { ...(a.on !== undefined ? { on: a.on } : {}), ...(a.level !== undefined ? { level: a.level } : {}) }, "scene");
            steps.push({ step: what, ok: true });
          } catch (err) {
            steps.push({ step: what, ok: false, message: (err as Error).message });
          }
        } else if (a.do === "switch") {
          // Box 0.43.0: the microphone's hard mute, or captions box-wide.
          const what = `${a.what === "mic" ? "microphone" : "captions"} ${a.on ? "on" : "off"}`;
          try {
            let note: string | undefined;
            if (a.what === "mic") await setMicMuted(!a.on);
            else note = await listen.setOff(!a.on);
            steps.push({ step: what, ok: !note, ...(note ? { message: note } : {}) });
          } catch (err) {
            steps.push({ step: what, ok: false, message: (err as Error).message });
          }
        } else if (a.do === "captions") {
          await listen.setAlways(a.tvs, a.on);
          for (const tv of a.tvs) steps.push({ step: `${tv}: captions ${a.on ? "on" : "off"}`, ok: true });
        } else if (a.do === "idle" || a.do === "off") {
          const res = (await brokerCall("POST", "/show", { displayIds: a.tvs, content: a.do === "idle" ? idle : { kind: "off" } })) as Record<string, { ok: boolean; message?: string }>;
          for (const tv of a.tvs) steps.push({ step: `${tv}: ${a.do}`, ok: res?.[tv]?.ok !== false, message: res?.[tv]?.message });
        } else {
          // Per TV, all at once.
          const results = await Promise.all(
            a.tvs.map(async (tvId): Promise<{ step: string; ok: boolean; message?: string }> => {
              const tv = `/displays/${encodeURIComponent(tvId)}`;
              try {
                if (a.do === "power") {
                  await brokerCall("POST", `${tv}/power`, { on: a.on });
                  if (a.on) waking.add(tvId);
                  else waking.delete(tvId);
                  return { step: `${tvId}: power ${a.on ? "on" : "off"}`, ok: true };
                }
                if (a.do === "media") {
                  const r = await gameCommand(mediaApp(a.gameId), { command: "media_play", args: { displayId: tvId, itemId: a.itemId, takeBack: true } });
                  if (r.result.ok) roomCache.boost(a.gameId);
                  return { step: `${tvId}: ${a.gameId} list`, ok: r.result.ok, message: r.result.message };
                }
                const send = () =>
                  a.do === "input"
                    ? brokerCall("POST", `${tv}/input`, { input: a.input })
                    : a.do === "app"
                      ? brokerCall("POST", `${tv}/apps/${encodeURIComponent(a.appId)}/launch`)
                      : brokerCall("POST", `${tv}/channel`, { channel: a.channel });
                await (waking.has(tvId) ? whileWaking(send) : send());
                return { step: `${tvId}: ${a.do === "input" ? `input ${a.input}` : a.do === "app" ? `app ${a.appName ?? a.appId}` : `channel ${a.channel}`}`, ok: true };
              } catch (err) {
                return { step: `${tvId}: ${a.do}`, ok: false, message: (err as Error).message };
              }
            }),
          );
          steps.push(...results);
        }
      } catch (err) {
        steps.push({ step: stepName(a), ok: false, message: (err as Error).message });
      }
    }
    return run.steps;
  };

  app.get(
    "/api/scenes",
    h(async (_req, res) => res.json({ scenes: d.state.scenes.get().scenes, presets: [closingTimeScene(await displayIds())] })),
  );
  app.put(
    "/api/scenes/:id",
    h(async (req, res) => {
      const tvs = ((await brokerCall("GET", "/displays").catch(() => [])) as { id: string; capabilities?: TvCaps }[]) ?? [];
      const byId = new Map(tvs.map((t) => [t.id, t]));
      const scene = cleanScene({ ...(req.body ?? {}), id: req.params.id }, { game: (id) => Boolean(d.games.get(id)), display: (id) => byId.has(id), caps: (id) => byId.get(id)?.capabilities, scene: (id) => d.state.scenes.get().scenes.some((x) => x.id === id), sceneById: (id) => d.state.scenes.get().scenes.find((x) => x.id === id), sceneAction: (gameId, command) => d.games.get(gameId)?.manifest.sceneActions?.find((x) => x.command === command) });
      if (typeof scene === "string") throw new HttpError(400, scene);
      await d.state.scenes.update((s) => {
        s.scenes = [...s.scenes.filter((x) => x.id !== scene.id), scene];
      });
      res.json(scene);
    }),
  );
  app.delete(
    "/api/scenes/:id",
    h(async (req, res) => {
      await d.state.scenes.update((s) => {
        s.scenes = s.scenes.filter((x) => x.id !== req.params.id);
      });
      res.json({ ok: true });
    }),
  );
  /**
   * Box 0.20.0: answers when the scene is done, or after 10 s with the run to follow
   * (GET /api/scenes/runs/:id) when it's still waiting. `host`: host controls to open.
   */
  app.post(
    "/api/scenes/:id/apply",
    h(async (req, res) => {
      const scene = d.state.scenes.get().scenes.find((x) => x.id === req.params.id);
      if (!scene) throw new HttpError(404, "no such scene");
      const run = newRun(scene, "admin");
      const work = applyScene(scene, "admin", 0, run).catch((err: Error) => void run.steps.push({ step: "scene", ok: false, message: err.message }));
      // How long to hold the answer for a scene with waits (default 10 s; { waitMs } for scripts and tests).
      const hold = typeof req.body?.waitMs === "number" ? Math.max(0, Math.min(10_000, req.body.waitMs)) : 10_000;
      await Promise.race([work, new Promise((r) => setTimeout(r, sceneRunsLong(scene) ? hold : 120_000).unref?.())]);
      res.json({ ...runView(run), finished: Boolean(run.finishedAt) });
    }),
  );
  app.get("/api/scenes/runs", (_req, res) => res.json({ runs: [...runs.values()].filter((r) => !r.finishedAt).map(runView) }));
  app.get("/api/scenes/runs/:id", (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) return void res.status(404).json({ error: "no such run (finished more than 10 minutes ago?)" });
    res.json({ ...runView(run), finished: Boolean(run.finishedAt) });
  });
  app.post("/api/scenes/runs/:id/cancel", (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) return void res.status(404).json({ error: "no such run" });
    if (!run.finishedAt) {
      run.cancelled = true;
      run.wake?.();
      d.log.info("scenes", "cancelled", { scene: run.sceneId });
    }
    res.json({ ok: true });
  });
  /** A "Host it" item was used (or dismissed). */
  app.delete("/api/scenes/hosts/:key", (req, res) => {
    hostsReady.delete(req.params.key);
    res.json({ ok: true });
  });

  app.get("/api/schedules", (_req, res) => res.json({ schedules: d.state.schedules.get().schedules, sequences: app.locals.pendingSequences() }));

  /**
   * Box 0.16.0: the admin's status bar. Short items, worst first; an empty list means all
   * good. Each has a page to open ("tvs", "games", "system", "smart-home", "tonight", "scenes").
   */
  app.get(
    "/api/status",
    h(async (_req, res) => {
      type Item = { level: "error" | "warn" | "info"; text: string; page: string };
      const items: Item[] = [];
      const tvs = ((await brokerCall("GET", "/displays?health=1").catch(() => undefined)) as { name: string; label?: string; health?: { online?: boolean; closed?: boolean } }[] | undefined) ?? undefined;
      if (!tvs) items.push({ level: "error", text: "Can't reach the TV service (broker)", page: "system" });
      else {
        // Box 0.56.0: a Venuebox app that simply isn't open on its device isn't a TV gone missing.
        const off = tvs.filter((t) => !t.health?.online && !t.health?.closed).map((t) => t.label || t.name);
        if (off.length) items.push({ level: "warn", text: off.length === 1 ? `${off[0]} is offline` : `${off.length} TVs offline: ${off.slice(0, 3).join(", ")}${off.length > 3 ? "…" : ""}`, page: "tvs" });
      }
      const on = d.games.all().filter((g) => g.enabled);
      const states = await Promise.all(on.map(async (g) => ({ g, state: await d.runtime.state(g.id).catch(() => "unknown") })));
      const down = states.filter((x) => x.state !== "running").map((x) => buildContext(d.state.venue.get(), x.g).game.displayName);
      if (down.length) items.push({ level: "error", text: `Not running: ${down.join(", ")}`, page: "games" });
      for (const g of on.filter((x) => isIntegration(x.manifest))) {
        const r = hub.reportOf(g.id);
        if (r && (r.state === "error" || r.state === "warn")) items.push({ level: r.state === "error" ? "error" : "warn", text: `${g.manifest.name}: ${r.message ?? r.state}`, page: "smart-home" });
      }
      const claims = [...attention.values()].reduce((n, list) => n + list.length, 0);
      if (claims) items.push({ level: "warn", text: `${claims} thing${claims === 1 ? "" : "s"} need${claims === 1 ? "s" : ""} staff`, page: "tonight" });
      const ups = updates.list().filter((u) => u.available).length;
      const latest = await latestVersion().catch(() => undefined);
      if (latest && compareVersions(latest, d.config.boxVersion) > 0) items.push({ level: "info", text: `Box ${latest} is available`, page: "system" });
      if (ups) items.push({ level: "info", text: `${ups} game/app update${ups === 1 ? "" : "s"} available`, page: "games" });
      for (const r of runs.values()) if (!r.finishedAt) items.push({ level: "info", text: `${r.name}: step ${r.done} of ${r.total}${r.current?.startsWith("waiting") ? ` (${r.current})` : ""}`, page: "tonight" });
      for (const p of app.locals.pendingSequences() as { sceneId: string; at: string }[]) {
        const name = d.state.scenes.get().scenes.find((s) => s.id === p.sceneId)?.name ?? p.sceneId;
        items.push({ level: "info", text: `${name} in ${Math.max(1, Math.ceil((Date.parse(p.at) - Date.now()) / 60_000))} min`, page: "scenes" });
      }
      const order = { error: 0, warn: 1, info: 2 };
      items.sort((a, b) => order[a.level] - order[b.level]);
      res.json({ at: new Date().toISOString(), items });
    }),
  );

  // Box 0.16.0: closing time, a scene per night.
  app.get("/api/closing", (_req, res) => res.json(d.state.closing.get()));
  app.put(
    "/api/closing",
    h(async (req, res) => {
      const c = cleanClosing(req.body, (id) => d.state.scenes.get().scenes.some((s) => s.id === id));
      if (typeof c === "string") throw new HttpError(400, c);
      await d.state.closing.set(c);
      res.json(c);
    }),
  );
  app.put(
    "/api/schedules/:id",
    h(async (req, res) => {
      const sch = cleanSchedule({ ...(req.body ?? {}), id: req.params.id }, { game: (id) => Boolean(d.games.get(id)), scene: (id) => d.state.scenes.get().scenes.some((s) => s.id === id) });
      if (typeof sch === "string") throw new HttpError(400, sch);
      await d.state.schedules.update((s) => {
        s.schedules = [...s.schedules.filter((x) => x.id !== sch.id), sch];
      });
      res.json(sch);
    }),
  );
  app.delete(
    "/api/schedules/:id",
    h(async (req, res) => {
      await d.state.schedules.update((s) => {
        s.schedules = s.schedules.filter((x) => x.id !== req.params.id);
      });
      res.json({ ok: true });
    }),
  );

  /** Runs due schedules (venue time). Exposed for tests as app.locals.runSchedules(now). */
  const runSchedules = async (now = new Date()) => {
    const { schedules, fired } = d.state.schedules.get();
    const tz = d.state.venue.get().timezone ?? undefined;
    const due = dueNow([...schedules, ...closingSchedules(d.state.closing.get())], now, tz, fired);
    if (!due.start.length && !due.countdown.length) return;
    const date = new Intl.DateTimeFormat("en-CA", { timeZone: tz ?? "UTC" }).format(now);
    const mark: Record<string, string> = {};
    for (const s of due.countdown) {
      mark[`${s.id}|countdown`] = date;
      const game = s.gameId ? d.games.get(s.gameId) : undefined;
      if (!game?.enabled) continue;
      const label = `${s.title ?? buildContext(d.state.venue.get(), game).game.displayName} starts in`;
      await setCountdown(newCountdown({ label, minutes: s.countdownMinutes }, game)).catch(() => undefined);
    }
    for (const s of due.start) {
      mark[`${s.id}|start`] = date;
      try {
        if (s.kind === "scene") {
          const scene = d.state.scenes.get().scenes.find((x) => x.id === s.sceneId);
          if (scene) await applyScene(scene, "schedule");
        } else if (s.gameId) {
          const target = s.displayIds?.length ? { displayIds: s.displayIds } : { group: s.group };
          await castGame(s.gameId, target, { title: s.title, firstJoinerHosts: true });
        }
        d.log.info("schedules", "started", { schedule: s.id, kind: s.kind });
      } catch (err) {
        d.log.warn("schedules", "failed", { schedule: s.id, err: (err as Error).message });
      }
    }
    await d.state.schedules.update((st) => {
      st.fired = { ...st.fired, ...mark };
    });
  };
  const scheduleTimer = setInterval(() => void runSchedules().catch(() => undefined), 20_000);
  scheduleTimer.unref();
  app.locals.runSchedules = runSchedules;

  // ------------------------------------------------------------ system stats and reboot

  const sampler = new HostSampler({ diskPath: d.config.dataDir });
  const coreStarted = Date.now();
  /** The host helper (deploy/host/install.sh) leaves this marker; without it the box can't reboot itself. */
  const hostHooks = (): { reboot?: boolean; shutdown?: boolean; update?: boolean; wifi?: boolean; installedAt?: string } => {
    if (!d.config.dataDir) return {};
    try {
      return JSON.parse(readFileSync(path.join(d.config.dataDir, "host-hooks.json"), "utf8"));
    } catch {
      return {};
    }
  };
  const rebootFile = () => (d.config.dataDir ? path.join(d.config.dataDir, "reboot.request") : undefined);
  const dataFile = (name: string) => (d.config.dataDir ? path.join(d.config.dataDir, name) : undefined);
  const readText = (name: string) => {
    const f = dataFile(name);
    try {
      return f ? readFileSync(f, "utf8") : undefined;
    } catch {
      return undefined;
    }
  };

  /** The latest released box version (repo VERSION on main), checked at most hourly. */
  let latestCache: { at: number; version?: string } = { at: 0 };
  const latestVersion = async (): Promise<string | undefined> => {
    if (Date.now() - latestCache.at < 3600_000) return latestCache.version;
    latestCache = { at: Date.now(), version: latestCache.version };
    const repo = process.env.BARGAMES_REPO ?? "thezigpc/venueplay";
    const tries = [
      () => doFetch(`https://api.github.com/repos/${repo}/contents/VERSION?ref=main`, { headers: { accept: "application/vnd.github.raw+json", "user-agent": "bargames-box" }, signal: AbortSignal.timeout(8000) }),
      () => doFetch(`https://raw.githubusercontent.com/${repo}/main/VERSION`, { signal: AbortSignal.timeout(8000) }),
    ];
    for (const t of tries) {
      try {
        const r = await t();
        const v = r.ok ? (await r.text()).trim() : "";
        if (/^\d+\.\d+\.\d+$/.test(v)) return (latestCache = { at: Date.now(), version: v }).version;
      } catch {
        /* next */
      }
    }
    return latestCache.version;
  };
  const updateStatus = () => {
    const running = Boolean(readText("update.request") !== undefined || readText("update.state") !== undefined);
    const exit = readText("update.exit")?.trim();
    const log = readText("update.log");
    return {
      available: Boolean(hostHooks().update),
      running,
      ...(exit !== undefined ? { lastExit: Number(exit) } : {}),
      ...(log ? { logTail: log.split("\n").filter(Boolean).slice(-12) } : {}),
    };
  };

  app.get(
    "/api/system/stats",
    h(async (_req, res) => {
      const [containers, broker] = await Promise.all([
        d.runtime.containerStats?.().catch(() => undefined),
        brokerCall("GET", "/system").catch(() => undefined) as Promise<{ network?: unknown; casting?: unknown } | undefined>,
      ]);
      const rooms = Object.values(roomCache.snapshot()).reduce((n, r) => n + r.length, 0);
      const pending = rebootFile();
      res.json({
        at: new Date().toISOString(),
        host: sampler.read(),
        containers,
        network: broker?.network,
        casting: broker?.casting,
        box: { version: d.config.boxVersion, latest: await latestVersion(), coreUptimeSec: Math.round((Date.now() - coreStarted) / 1000), games: d.games.list().filter((g) => g.enabled).length, openRooms: rooms },
        update: updateStatus(),
        reboot: { available: Boolean(hostHooks().reboot), pending: Boolean(pending && existsSync(pending)) },
        shutdown: { available: Boolean(hostHooks().shutdown) },
      });
    }),
  );

  /** { version? }: updates Bar Games itself (host helper runs bgctl self-update; it snapshots and rolls back on failure). */
  app.post(
    "/api/system/update",
    h(async (req, res) => {
      const file = dataFile("update.request");
      if (!file || !hostHooks().update) throw new HttpError(409, "This box can't update itself yet: run deploy/host/install.sh on it once (sudo).");
      if (updateStatus().running) throw new HttpError(409, "An update is already running.");
      const v = typeof req.body?.version === "string" ? req.body.version.trim() : "";
      if (v && !/^\d+\.\d+\.\d+$/.test(v)) throw new HttpError(400, "version: x.y.z");
      writeFileSync(file, v);
      d.log.warn("system", "update requested from the admin", { to: v || "latest", by: clientIpOf(req) });
      res.json({ ok: true, message: "Updating. The box restarts its services; this page reconnects by itself." });
    }),
  );

  /** { confirm: "reboot" }: restarts the whole machine (host helper required). TV startup choices run after. */
  app.post(
    "/api/system/reboot",
    h(async (req, res) => {
      if ((req.body ?? {}).confirm !== "reboot") throw new HttpError(400, 'send { confirm: "reboot" }');
      const file = rebootFile();
      if (!file || !hostHooks().reboot) throw new HttpError(409, "This box can't reboot itself yet: run deploy/host/install.sh on it once (sudo).");
      writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), by: clientIpOf(req) }));
      d.log.warn("system", "reboot requested from the admin", { by: clientIpOf(req) });
      res.json({ ok: true, message: "Rebooting. The box is back in a minute or two; this page reconnects by itself." });
    }),
  );

  /** { confirm: "shutdown" }: switches the machine off (host helper required). Someone has to switch it back on. */
  app.post(
    "/api/system/shutdown",
    h(async (req, res) => {
      if ((req.body ?? {}).confirm !== "shutdown") throw new HttpError(400, 'send { confirm: "shutdown" }');
      const file = dataFile("shutdown.request");
      if (!file || !hostHooks().shutdown) throw new HttpError(409, "This box can't shut itself down yet: update it from this page, or run deploy/host/install.sh on it once (sudo).");
      writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), by: clientIpOf(req) }));
      d.log.warn("system", "shutdown requested from the admin", { by: clientIpOf(req) });
      res.json({ ok: true, message: "Shutting down. Wait until the box's power light goes off before you unplug it. To start it again, press its power button." });
    }),
  );

  // ------------------------------------------------------------ box Wi-Fi (host helper)

  /** Asks the host helper (deploy/host/bargames-wifi) for "apply", "scan" and/or "status". */
  const wifiReady = () => {
    const file = dataFile("wifi.request");
    if (!file || !hostHooks().wifi) throw new HttpError(409, "This box can't manage Wi-Fi yet: run deploy/host/install.sh on it once (sudo), or update the box from the System page.");
    return file;
  };
  const requestWifi = (...ops: string[]) => {
    const file = wifiReady();
    const have = (readText("wifi.request") ?? "").split(/\s+/).filter(Boolean);
    writeFileSync(file, [...new Set([...have, ...ops])].join(" "));
  };
  const wifiView = () => {
    let status: Record<string, unknown> | undefined;
    try {
      status = JSON.parse(readText("wifi-status.json") ?? "");
    } catch {
      status = undefined;
    }
    return {
      available: Boolean(hostHooks().wifi),
      pending: readText("wifi.request") !== undefined,
      networks: d.state.wifi.get().networks.map((n) => ({ ssid: n.ssid, hidden: Boolean(n.hidden), secured: Boolean(n.password), addedAt: n.addedAt })),
      status,
    };
  };
  const wifiSsid = (v: unknown) => {
    if (typeof v !== "string" || !v.length || Buffer.byteLength(v, "utf8") > 32 || /[\x00-\x1f]/.test(v)) throw new HttpError(400, "Network name: 1 to 32 characters");
    return v;
  };

  app.get(
    "/api/wifi",
    h(async (_req, res) => {
      const view = wifiView();
      // Refresh what the host sees when it's older than 20 s (the page polls this).
      const at = Date.parse(String(view.status?.at ?? ""));
      if (view.available && !view.pending && !(at > Date.now() - 20_000)) {
        requestWifi("status");
        view.pending = true;
      }
      res.json(view);
    }),
  );

  /** { ssid, password?, hidden? }: save a network (replaces one with the same name) and join it when in range. */
  app.post(
    "/api/wifi/networks",
    h(async (req, res) => {
      const b = (req.body ?? {}) as { ssid?: unknown; password?: unknown; hidden?: unknown };
      const ssid = wifiSsid(b.ssid);
      const password = typeof b.password === "string" ? b.password : "";
      if (password && !(/^[\x20-\x7e]{8,63}$/.test(password) || /^[0-9a-fA-F]{64}$/.test(password))) {
        throw new HttpError(400, "Wi-Fi password: 8 to 63 characters (or leave it empty for an open network)");
      }
      wifiReady();
      await d.state.wifi.update((w) => {
        w.networks = [...w.networks.filter((n) => n.ssid !== ssid), { ssid, ...(password ? { password } : {}), ...(b.hidden === true ? { hidden: true } : {}), addedAt: new Date().toISOString() }];
      });
      requestWifi("apply", "status"); // after the save: the host helper reads wifi.json right away
      d.log.info("wifi", "Wi-Fi network saved", { ssid, by: clientIpOf(req) });
      res.json(wifiView());
    }),
  );

  app.delete(
    "/api/wifi/networks/:ssid",
    h(async (req, res) => {
      const ssid = wifiSsid(req.params.ssid);
      if (!d.state.wifi.get().networks.some((n) => n.ssid === ssid)) throw new HttpError(404, "No saved network by that name");
      wifiReady();
      await d.state.wifi.update((w) => {
        w.networks = w.networks.filter((n) => n.ssid !== ssid);
      });
      requestWifi("apply", "status");
      d.log.info("wifi", "Wi-Fi network removed", { ssid, by: clientIpOf(req) });
      res.json(wifiView());
    }),
  );

  /** Look for networks in range (results arrive in GET /api/wifi's status.scan a few seconds later). */
  app.post(
    "/api/wifi/scan",
    h(async (_req, res) => {
      requestWifi("scan", "status");
      res.json(wifiView());
    }),
  );

  /**
   * STUB (planned): Tailscale from the venue's side, for the Internet page: status of the
   * operator's remote-support link, pausing it, a venue's own Tailscale plan for remote
   * Venuebox screens. Tailscale runs on the host; nothing reads it yet.
   */
  app.get("/api/tailscale", (_req, res) => res.json({ built: false }));

  // ------------------------------------------------------------ HTTPS on the box (docs/HTTPS.md)

  /** The box's own IPv4 LAN addresses, from what the Wi-Fi page shows (host helper's status). */
  const lanAddresses = (): string[] => {
    const st = wifiView().status as { adapters?: { addresses?: unknown }[]; cables?: { addresses?: unknown }[] } | undefined;
    const all = [...(st?.cables ?? []), ...(st?.adapters ?? [])].flatMap((x) => (Array.isArray(x?.addresses) ? x.addresses : []));
    return [...new Set(all.filter((a): a is string => typeof a === "string" && isIP(a) === 4))];
  };
  const tlsService = (): TlsService => {
    if (!d.tls) throw new HttpError(501, "HTTPS isn't available on this core");
    return d.tls;
  };
  const tlsCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof TlsError) throw new HttpError(e.status, e.message);
      throw e;
    }
  };
  const tlsView = () => tlsService().view(lanAddresses());
  app.get("/api/tls", h((_req, res) => res.json(tlsView())));
  /** { cert, key }: the venue's own certificate (PEM). The key is never sent back. */
  app.put(
    "/api/tls",
    h(async (req, res) => {
      await tlsCall(() => tlsService().upload(req.body?.cert, req.body?.key));
      refreshBoxAttention();
      res.json(tlsView());
    }),
  );
  /** { email?, agree: true }: Let's Encrypt, in the background (GET shows how it went). */
  app.post(
    "/api/tls/letsencrypt",
    h(async (req, res) => {
      await tlsCall(() => tlsService().letsEncrypt({ email: req.body?.email, agree: req.body?.agree }));
      res.status(202).json(tlsView());
    }),
  );
  app.post(
    "/api/tls/renew",
    h(async (_req, res) => {
      await tlsCall(() => tlsService().letsEncrypt({ renew: true }));
      res.status(202).json(tlsView());
    }),
  );
  app.delete(
    "/api/tls",
    h(async (_req, res) => {
      await tlsService().off();
      refreshBoxAttention();
      res.json(tlsView());
    }),
  );
  /** Split DNS: where each of the box's names points from here. */
  app.get("/api/tls/check", h(async (_req, res) => res.json(await tlsService().check(lanAddresses()))));

  // ------------------------------------------------------------ venue

  const venueView = (v: VenueSettings) => {
    const hosts = { play: hostFor(v, v.playLabel), admin: v.adminOwnHost ? hostFor(v, v.adminLabel) : `${hostFor(v, v.playLabel)}/admin` };
    const warnings = [...checkTheme(v.theme)];
    for (const host of [hosts.play, ...(v.adminOwnHost ? [hosts.admin] : []), ...d.games.list().map((g) => gameHost(v, g))]) {
      const w = certificateWarning(host, v.domain);
      if (w) warnings.push(w);
    }
    return { venue: v, hosts, warnings: [...new Set(warnings)] };
  };

  /**
   * Box 0.16.2: the broker shows the venue's name to Venuebox apps and on the LAN (mDNS).
   * Sent now, after every venue save, and each minute (the broker may have restarted).
   */
  const syncBoxName = () => brokerCall("PUT", "/box", { name: d.state.venue.get().name || "Bar Games box" }).catch(() => undefined);
  void syncBoxName();
  const boxNameTimer = setInterval(() => void syncBoxName(), 60_000);
  boxNameTimer.unref?.();

  app.get("/api/venue", (_req, res) => res.json(venueView(d.state.venue.get())));

  app.put(
    "/api/venue",
    h(async (req, res) => {
      const cur = d.state.venue.get();
      const b = req.body as Partial<VenueSettings>;
      const next: VenueSettings = {
        ...cur,
        ...pick(b, ["name", "theme", "wifi", "domain", "hostnamePattern", "playLabel", "adminLabel", "adminOwnHost", "slug", "publicScheme", "publicPort", "location", "timezone", "units", "country", "contentLevel", "hours", "specialHours", "idleModule", "adminTitle"]),
        ...(typeof b.adminTitle === "string" ? { adminTitle: b.adminTitle.trim().replace(/\s+/g, " ").slice(0, 24) || null } : {}),
      };
      const venueProblem = checkVenueExtras(next, (id) => d.games.get(id));
      if (venueProblem) throw new HttpError(400, venueProblem);
      // Box 0.35.0: stored clean; past special dates go.
      if (next.hours != null) next.hours = cleanHours(next.hours) ?? null;
      if (next.specialHours != null) next.specialHours = upcomingSpecial(next);
      const problems = checkPattern(next.hostnamePattern);
      if (problems.length) throw new HttpError(400, problems.join("; "));
      if (!Object.values(next.theme?.colors ?? {}).every(isHexColor)) throw new HttpError(400, "theme colors must be hex");
      try {
        hostFor(next, "test");
      } catch (e) {
        throw new HttpError(400, (e as Error).message);
      }
      await d.state.venue.set(next);
      void syncBoxName();
      if ((cur.idleModule ?? null) !== (next.idleModule ?? null)) void refreshIdleTvs(true).catch(() => undefined);
      res.json(venueView(next));
    }),
  );

  // ------------------------------------------------------------ announcement

  let announcementTimer: ReturnType<typeof setTimeout> | undefined;
  /** Repaint idle TVs when a timed announcement comes down. */
  const scheduleExpiry = (until?: string) => {
    if (announcementTimer) clearTimeout(announcementTimer);
    announcementTimer = undefined;
    const ms = until ? Date.parse(until) - Date.now() : NaN;
    if (ms > 0 && ms < 2 ** 31 - 1) {
      announcementTimer = setTimeout(() => void refreshIdleTvs().catch(() => undefined), ms + 1000);
      announcementTimer.unref?.();
    }
  };
  scheduleExpiry(liveAnnouncement(d.state.announcement.get())?.until);

  app.get("/api/announcement", (_req, res) => {
    const a = liveAnnouncement(d.state.announcement.get());
    res.json(a ? { ...a, ...(a.tvs?.length && tvSkipped.length ? { skipped: tvSkipped } : {}) } : null);
  });
  /**
   * Box 0.46.0: an announcement for some TVs is drawn by the broker on those TVs (pages only
   * show it on phones). Sent on every change, and again every 30 s while one is up, so a
   * broker restart gets it back.
   */
  let tvAnnounced = false;
  /** Box 0.47.0: chosen TVs the announcement isn't on, and why (the broker's last answer), for the admin. */
  let tvSkipped: { tv: string; reason: string }[] = [];
  const syncTvAnnouncement = async () => {
    const a = liveAnnouncement(d.state.announcement.get());
    if (!a?.tvs?.length) tvSkipped = [];
    if (!a?.tvs?.length && !tvAnnounced) return;
    const c = d.state.venue.get().theme?.colors;
    const r = (await brokerCall(
      "PUT",
      "/tv-announcement",
      a?.tvs?.length ? { text: a.text, tvs: a.tvs, ...(a.position ? { position: a.position } : {}), ...(a.until ? { until: a.until } : {}), colors: { background: c?.primary, text: c ? onPrimary(c) : undefined } } : {},
    )) as { skipped?: { tv: string; reason: string }[] };
    tvSkipped = a?.tvs?.length && Array.isArray(r.skipped) ? r.skipped : [];
    tvAnnounced = Boolean(a?.tvs?.length);
  };
  setInterval(() => void syncTvAnnouncement().catch(() => undefined), 30_000).unref?.();
  setTimeout(() => void syncTvAnnouncement().catch(() => undefined), 5000).unref?.();
  const announcementChanged = async () => {
    await refreshIdleTvs().catch(() => undefined);
    await syncTvAnnouncement().catch((err: Error) => d.log.warn("announcement", "couldn't send it to the TVs", { err: err.message }));
  };
  const postAnnouncement = async (text: string, minutes?: number, show?: Announcement["show"], position?: Announcement["position"], tvs?: string[]) => {
    const a = {
      id: Date.now().toString(36),
      text,
      ...(minutes ? { until: new Date(Date.now() + minutes * 60_000).toISOString() } : {}),
      ...(show && show !== "everywhere" ? { show } : {}),
      ...(position === "bottom" ? { position } : {}),
      ...(tvs?.length && show !== "phones" ? { tvs } : {}),
    };
    await d.state.announcement.set(a);
    scheduleExpiry(a.until);
    d.log.info("announcement", "posted", { minutes: minutes ?? null, tvs: tvs?.length ?? "all" });
    tvAnnounced ||= Boolean(a.tvs);
    await announcementChanged();
    return a;
  };
  /** { text, minutes? }: shown on every game page (SDK 0.4.0), the games list and idle TVs. */
  app.put(
    "/api/announcement",
    h(async (req, res) => {
      const { text, minutes, show, position, tvs } = (req.body ?? {}) as { text?: unknown; minutes?: unknown; show?: unknown; position?: unknown; tvs?: unknown };
      if (tvs !== undefined && tvs !== null && !(Array.isArray(tvs) && tvs.length <= 100 && tvs.every((t) => typeof t === "string" && t.length > 0 && t.length <= 200)))
        throw new HttpError(400, "tvs: a list of TV ids (none: every TV)");
      if (show !== undefined && !["everywhere", "phones", "tvs"].includes(String(show))) throw new HttpError(400, "show: everywhere, phones or tvs");
      if (position !== undefined && !["top", "bottom"].includes(String(position))) throw new HttpError(400, "position: top or bottom");
      const t = typeof text === "string" ? text.trim().replace(/\s+/g, " ") : "";
      if (!t) throw new HttpError(400, "text required");
      if (t.length > 200) throw new HttpError(400, "keep it under 200 characters");
      const mins = minutes === undefined || minutes === null || minutes === "" ? undefined : Number(minutes);
      if (mins !== undefined && !(Number.isFinite(mins) && mins > 0 && mins <= 24 * 60)) throw new HttpError(400, "minutes must be between 1 and 1440");
      const chosen = Array.isArray(tvs) && tvs.length ? [...new Set(tvs as string[])] : undefined;
      res.json(await postAnnouncement(t, mins, show as Announcement["show"], position as Announcement["position"], chosen));
    }),
  );
  app.delete(
    "/api/announcement",
    h(async (_req, res) => {
      await d.state.announcement.set({});
      scheduleExpiry(undefined);
      await announcementChanged();
      res.json(null);
    }),
  );

  // Box 0.16.0: one-tap announcement presets ("Last call!").
  app.get("/api/announcement-presets", (_req, res) => res.json(d.state.announcementPresets.get()));
  app.put(
    "/api/announcement-presets",
    h(async (req, res) => {
      const list = (req.body ?? {}).presets;
      if (!Array.isArray(list) || list.length > 12) throw new HttpError(400, "presets: up to 12");
      const presets = list.map((p: Record<string, unknown>, i: number) => {
        const text = typeof p?.text === "string" ? p.text.trim().replace(/\s+/g, " ") : "";
        if (!text || text.length > 200) throw new HttpError(400, `preset ${i + 1}: text, up to 200 characters`);
        const minutes = p.minutes === undefined || p.minutes === null || p.minutes === "" ? undefined : Number(p.minutes);
        if (minutes !== undefined && !(Number.isFinite(minutes) && minutes > 0 && minutes <= 1440)) throw new HttpError(400, `preset ${i + 1}: minutes 1-1440`);
        const show = ["everywhere", "phones", "tvs"].includes(p.show as string) ? (p.show as "everywhere") : undefined;
        const position = ["top", "bottom"].includes(p.position as string) ? (p.position as "top") : undefined;
        const id = typeof p.id === "string" && /^[a-z0-9-]{1,40}$/.test(p.id) ? p.id : `preset-${i + 1}`;
        return { id, text, ...(minutes ? { minutes } : {}), ...(show ? { show } : {}), ...(position ? { position } : {}) };
      });
      await d.state.announcementPresets.set({ presets });
      res.json({ presets });
    }),
  );

  // ------------------------------------------------------------ casting settings

  app.get("/api/cast-settings", (_req, res) => res.json(d.state.cast.get()));
  // Box 0.42.0: caption TVs, the followed room, and the caption style.
  listen.mountAdmin(app);
  app.get("/api/capabilities", h(async (_req, res) => res.json(await capabilities())));
  /** Box 0.43.0: { muted }, the microphone's hard mute (TVs and Devices). */
  app.put(
    "/api/mic",
    h(async (req, res) => {
      if (typeof req.body?.muted !== "boolean") throw new HttpError(400, "muted: true or false");
      await setMicMuted(req.body.muted);
      res.json({ muted: req.body.muted });
    }),
  );
  /** Box 0.45.0 (test): the broker's read-only network scan for smart-home devices (Connected devices). */
  app.get("/api/devices/scan", h(async (_req, res) => res.json(await brokerCall("GET", "/scan"))));
  app.post("/api/devices/scan", h(async (_req, res) => res.json(await brokerCall("POST", "/scan"))));
  app.put(
    "/api/cast-settings",
    h(async (req, res) => {
      const b = (req.body ?? {}) as Partial<CastSettings>;
      const next: CastSettings = { ...d.state.cast.get(), ...pick(b, ["fromGames", "pin", "videoLeftOn", "videoEnds", "videoEndsByTv"]) };
      next.fromGames = Boolean(next.fromGames);
      if (next.videoLeftOn !== "idle") delete next.videoLeftOn;
      // Box 0.50.0: where a TV goes after an app's video.
      const WANT = 'videoEnds: "previous", "off", "idle" or { app }';
      if (next.videoEnds !== undefined) {
        const v = videoEndsOf(next.videoEnds);
        if (!v) throw new HttpError(400, WANT);
        if (v === "previous") delete next.videoEnds;
        else next.videoEnds = v;
      }
      if (next.videoEndsByTv !== undefined) {
        const m = next.videoEndsByTv as unknown;
        if (typeof m !== "object" || m === null || Array.isArray(m) || Object.keys(m).length > 100) throw new HttpError(400, "videoEndsByTv: { display id: choice }, 100 TVs at most");
        const out: [string, VideoEnds][] = Object.entries(m).map(([id, raw]) => {
          const v = videoEndsOf(raw);
          if (!id || id.length > 200 || !v) throw new HttpError(400, `videoEndsByTv: ${WANT} per display id`);
          return [id, v];
        });
        if (out.length) next.videoEndsByTv = Object.fromEntries(out);
        else delete next.videoEndsByTv;
      }
      next.pin = String(next.pin ?? "").trim();
      if (next.pin && !/^\d{4,8}$/.test(next.pin)) throw new HttpError(400, "TV PIN must be 4-8 digits (or empty for none)");
      await d.state.cast.set(next);
      res.json(next);
    }),
  );

  // ------------------------------------------------------------ access

  app.get("/api/access", (_req, res) => res.json(d.state.access.get()));

  app.put(
    "/api/access",
    h(async (req, res) => {
      const b = req.body as Partial<AccessSettings>;
      const next = { ...d.state.access.get(), ...pick(b, ["pinEnabled", "pin", "whitelist", "autoVenueIp", "venueCidrs", "adminRemote", "open"]) };
      next.open = Boolean(next.open);
      if (next.pinEnabled && !/^\d{4,8}$/.test(next.pin)) throw new HttpError(400, "PIN must be 4-8 digits");
      // An IP ("203.0.113.7", "2001:db8::1") or a range ("203.0.113.0/24"); anything else would be silently ignored.
      const range = (s: unknown) => {
        if (typeof s !== "string") return false;
        const [ip, bits, extra] = s.trim().split("/");
        const v = isIP(ip);
        return Boolean(v) && extra === undefined && (bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (v === 4 ? 32 : 128)));
      };
      const bad = [...(next.venueCidrs ?? []), ...(next.whitelist ?? []).map((w) => w?.cidr)].filter((c) => !range(c));
      if (bad.length) throw new HttpError(400, `not an IP address or range: ${bad.join(", ")}`);
      next.venueCidrs = [...new Set(next.venueCidrs.map((c) => c.trim()))];
      await d.state.access.set(next);
      res.json(next);
    }),
  );

  // ------------------------------------------------------------ Cloudflare (setup wizard)

  app.get("/api/cloudflare", h(async (_req, res) => res.json(await d.cloudflare.status())));

  app.post(
    "/api/cloudflare/token",
    h(async (req, res) => {
      const zones = await d.cloudflare.saveToken(String(req.body?.token ?? "")).catch(cfError);
      res.json({ zones });
    }),
  );

  app.get("/api/cloudflare/zones", h(async (_req, res) => res.json(await d.cloudflare.zones().catch(cfError))));

  /** The venue settings a connect would produce: the zone becomes the domain, https, no port. */
  const venueFor = (zoneName: string, b: { hostnamePattern?: string }): VenueSettings => {
    const next: VenueSettings = { ...d.state.venue.get(), domain: zoneName, publicScheme: "https", publicPort: null };
    if (b.hostnamePattern) next.hostnamePattern = b.hostnamePattern;
    const problems = checkPattern(next.hostnamePattern);
    if (problems.length) throw new HttpError(400, problems.join("; "));
    try {
      hostFor(next, "test");
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    return next;
  };
  const zoneById = async (zoneId: unknown) => {
    const zone = (await d.cloudflare.zones().catch(cfError)).find((z) => z.id === zoneId);
    if (!zone) throw new HttpError(400, "pick one of your domains");
    return zone;
  };

  app.post(
    "/api/cloudflare/plan",
    h(async (req, res) => {
      const zone = await zoneById(req.body?.zoneId);
      const v = venueFor(zone.name, req.body ?? {});
      const hosts = await d.cloudflare.plan(zone.id, allHosts(v, d.games.list())).catch(cfError);
      const warnings = [...new Set(hosts.map((h) => certificateWarning(h.host, zone.name)).filter((w): w is string => Boolean(w)))];
      if (zone.status !== "active") warnings.unshift(`${zone.name} isn't active in Cloudflare yet (status: ${zone.status}). Finish changing the nameservers at your registrar first.`);
      res.json({ zone, hosts, warnings });
    }),
  );

  app.post(
    "/api/cloudflare/connect",
    h(async (req, res) => {
      const zone = await zoneById(req.body?.zoneId);
      const before = d.state.venue.get();
      await d.state.venue.set(venueFor(zone.name, req.body ?? {}));
      if (typeof req.body?.adminRemote === "boolean") await d.state.access.update((a) => void (a.adminRemote = req.body.adminRemote));
      try {
        res.json(await d.cloudflare.connect(zone.id));
      } catch (e) {
        await d.state.venue.set(before);
        cfError(e as Error);
      }
    }),
  );

  app.post("/api/cloudflare/sync", h(async (_req, res) => res.json(await d.cloudflare.sync().catch(cfError))));

  app.delete(
    "/api/cloudflare",
    h(async (_req, res) => {
      const r = await d.cloudflare.disconnect();
      // Back to LAN-only addresses.
      await d.state.venue.update((v) => Object.assign(v, { domain: "localhost", publicScheme: "http", publicPort: 7080 }));
      res.json(r);
    }),
  );

  // ------------------------------------------------------------ games

  /** Calls a game's /__bargames/command with its token. */
  async function gameCommand(game: InstalledGame, body: CommandRequest): Promise<{ status: number; result: CommandResult }> {
    const r = await doFetch(`${gameTarget(game)}/__bargames/command`, {
      method: "POST",
      headers: { authorization: `Bearer ${game.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      throw new HttpError(502, `${game.id} isn't answering (is it running?)`);
    });
    return { status: r.status, result: (await r.json().catch(() => ({ ok: false, message: `HTTP ${r.status}` }))) as CommandResult };
  }

  const gameView = async (g: InstalledGame) => {
    const v = d.state.venue.get();
    const { token: _secret, ...rest } = g;
    return { ...rest, host: gameHost(v, g), context: buildContext(v, g), state: await d.runtime.state(g.id) };
  };

  app.get(
    "/api/games",
    h(async (_req, res) => res.json(await Promise.all(d.games.list().map(gameView)))),
  );

  app.post(
    "/api/games/install",
    h(async (req, res) => {
      const { url, manifest, devTarget, hostnameAlias } = req.body as { url?: string; manifest?: unknown; devTarget?: string; hostnameAlias?: string };
      let installed;
      let warnings: string[] = [];
      let prev: InstalledGame | undefined;
      if (url) {
        const fetched = await fetchManifest(url, doFetch).catch((e: Error) => {
          throw new HttpError(400, e.message);
        });
        warnings = fetched.warnings;
        prev = d.games.get(fetched.manifest.id);
        installed = await d.games.install({ manifest: fetched.manifest, source: { kind: "url", ref: fetched.url }, verified: false });
      } else if (manifest) {
        const r = validateManifest(manifest);
        if (!r.ok) throw new HttpError(400, r.errors.join("; "));
        warnings = r.warnings;
        prev = d.games.get(r.manifest.id);
        installed = await d.games.install({ manifest: r.manifest, source: { kind: "local", ref: "upload" }, verified: false, devTarget });
      } else throw new HttpError(400, "send { url } or { manifest }");
      // Optional subdomain chosen at install. A clash or bad label keeps the default and says why.
      if (typeof hostnameAlias === "string" && hostnameAlias.trim() && hostnameAlias.trim().toLowerCase() !== (installed.game.hostnameAlias ?? installed.game.id)) {
        try {
          installed = { ...installed, game: await d.games.patch(installed.game.id, { hostnameAlias }) };
        } catch (e) {
          warnings = [...warnings, `Subdomain not set: ${(e as Error).message}`];
        }
      }
      await restartUpgraded(prev, installed.game);
      d.log.info("games", installed.upgraded ? "upgraded" : "installed", { game: installed.game.id, version: installed.game.manifest.version });
      res.json({ game: await gameView(installed.game), upgraded: installed.upgraded, warnings });
    }),
  );

  /** Update checks: what the Games tab shows ("Update available: 1.1.0 → 1.2.0"). */
  app.get("/api/games/updates", (_req, res) => res.json({ lastRun: updates.lastRun, games: updates.list() }));
  app.post(
    "/api/games/updates/check",
    h(async (_req, res) => {
      await updates.checkAll();
      res.json({ lastRun: updates.lastRun, games: updates.list() });
    }),
  );

  /** Installs the newer version from where the game came from, and restarts it if it's on. */
  /** Installs the newer version from the game's source and restarts it if it's on (admin and bgctl). */
  const performUpdate = async (id: string, by: string, force = false) => {
    const prev = d.games.get(id);
    if (!prev) throw new HttpError(404, `no game "${id}" on this box`);
    if (prev.source.kind !== "url") throw new HttpError(400, "this game wasn't installed from a URL; install the new version by hand");
    // Box 0.19.0: an update restarts the game, and most games keep rooms in memory (a quiz's
    // scores, a bingo card). Refuse while a room has players unless asked to go ahead anyway.
    const playing = prev.enabled ? (roomCache.snapshot()[prev.id] ?? []).filter((r) => r.players > 0) : [];
    if (playing.length && !force) {
      const which = playing.map((r) => `${r.title ? `${r.title} ` : ""}(${r.code}, ${r.players} playing)`).join(", ");
      throw new HttpError(409, `being played: ${which}. Updating restarts it and ends ${playing.length === 1 ? "that room" : "those rooms"}; try after, or update anyway`);
    }
    const fetched = await fetchManifest(prev.source.ref, doFetch).catch((e: Error) => {
      throw new HttpError(502, e.message);
    });
    if (fetched.manifest.id !== prev.id) throw new HttpError(409, `the source now describes "${fetched.manifest.id}", not ${prev.id}`);
    if (compareVersions(fetched.manifest.version, prev.manifest.version) <= 0) throw new HttpError(409, `already on ${prev.manifest.version}`);
    const installed = await d.games.install({ manifest: fetched.manifest, source: prev.source, verified: prev.verified });
    await restartUpgraded(prev, installed.game);
    void updates.check(installed.game).catch(() => undefined);
    d.log.info("games", "updated", { game: prev.id, from: prev.manifest.version, to: fetched.manifest.version, by });
    return { game: installed.game, from: prev.manifest.version, warnings: fetched.warnings };
  };

  app.post(
    "/api/games/:id/update",
    h(async (req, res) => {
      const r = await performUpdate(req.params.id, "admin", req.body?.force === true);
      res.json({ game: await gameView(r.game), from: r.from, warnings: r.warnings });
    }),
  );

  // ------------------------------------------------------------ ops (bgctl on the box host)
  // Only with the ops token, which lives in core's data folder: whoever can read it can
  // already run Docker on the box. Games can reach core but never see this token.
  const opsToken = d.config.opsToken;
  const opsAuth: RequestHandler = (req, _res, next) => {
    const given = Buffer.from(String(req.headers.authorization ?? "").replace(/^Bearer /, ""));
    const want = Buffer.from(opsToken ?? "");
    if (!opsToken || given.length !== want.length || !timingSafeEqual(given, want)) return next(new HttpError(401, "ops token required"));
    next();
  };
  const opsRow = async (g: InstalledGame) => ({
    id: g.id,
    name: buildContext(d.state.venue.get(), g).game.displayName,
    version: g.manifest.version,
    kind: isIntegration(g.manifest) ? "integration" : isApp(g.manifest) ? "app" : "game",
    enabled: g.enabled,
    state: await d.runtime.state(g.id).catch(() => "unknown"),
    source: g.source.kind === "url" ? g.source.ref : g.source.kind,
    update: updates.get(g.id),
  });
  app.get(
    "/internal/ops/games",
    opsAuth,
    h(async (_req, res) => res.json({ box: d.config.boxVersion, lastCheck: updates.lastRun, games: await Promise.all(d.games.all().map(opsRow)) })),
  );
  // ------------------------------------------------------------ box 0.16.0: settings backup
  const backupDeps = () => {
    if (!d.config.dataDir) throw new HttpError(501, "this core has no data folder");
    return {
      dataDir: d.config.dataDir,
      boxVersion: d.config.boxVersion,
      venueName: () => d.state.venue.get().name,
      gameIds: () => d.games.all().map((g) => g.id),
      brokerFiles: async () => ((await brokerCall("GET", "/backup")) as { files: Record<string, string> }).files,
      exportData: d.runtime.exportData?.bind(d.runtime),
    };
  };
  const backupName = () => `bargames-settings-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.bgbackup`;
  const passphraseOf = (req: Request) => {
    const p = decodeURIComponent(String(req.headers["x-backup-passphrase"] ?? ""));
    if (p && p.length < 8) throw new HttpError(400, "the passphrase needs at least 8 characters");
    return p || undefined;
  };
  const sendBackup = async (req: Request, res: Response, by: string) => {
    // The HTTPS key goes only into a backup with a passphrase.
    const b = await createBackup({ ...backupDeps(), encrypted: Boolean(passphraseOf(req)) });
    const file = packBackup(b, passphraseOf(req));
    d.log.info("backup", "settings backup made", { by, bytes: file.length, encrypted: Boolean(passphraseOf(req)), skipped: b.skipped.length });
    res.set({ "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${backupName()}"`, "cache-control": "no-store", "x-backup-skipped": encodeURIComponent(JSON.stringify(b.skipped)) });
    res.send(file);
  };
  /** Downloads a backup. Header x-backup-passphrase (URI-encoded, 8+ characters) encrypts it. */
  app.post("/api/backup", h(async (req, res) => sendBackup(req, res, "admin")));
  /** bgctl backup (box host, ops token): the same file, e.g. onto the USB drive. */
  app.post("/internal/ops/backup", opsAuth, h(async (req, res) => sendBackup(req, res, "bgctl")));
  /**
   * Restores a backup (the file as the body). Core's and the broker's settings are written
   * now and both restart; each game's data goes back once the game is up again.
   */
  app.post(
    "/api/backup/restore",
    express.raw({ type: () => true, limit: "512mb" }),
    h(async (req, res) => {
      const buf = req.body as Buffer;
      if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, "send the backup file as the body");
      let b;
      try {
        b = unpackBackup(buf, passphraseOf(req));
      } catch (err) {
        throw new HttpError(400, (err as Error).message);
      }
      const deps = backupDeps();
      const brokerOk = Object.keys(b.broker).length ? await brokerCall("POST", "/backup/restore", { files: b.broker }).then(() => true, () => false) : true;
      const written = writeCoreFiles(deps.dataDir, b);
      d.log.warn("backup", "settings restored; restarting", { from: b.createdAt, venue: b.venue, coreFiles: written.length, brokerOk, games: Object.keys(b.games).length });
      res.json({ ok: true, from: b.createdAt, venue: b.venue, box: b.box, core: written.length, broker: brokerOk, games: Object.keys(b.games), skipped: b.skipped });
      // Compose (restart: unless-stopped) starts core again with the restored files.
      setTimeout(() => process.exit(0), 1000).unref?.();
    }),
  );
  if (d.config.dataDir) {
    const dataDir = d.config.dataDir;
    const t = setTimeout(
      () =>
        void resumePendingRestore({
          dataDir,
          state: (id) => d.runtime.state(id),
          importData: d.runtime.importData?.bind(d.runtime),
          restart: async (id) => {
            const g = d.games.get(id);
            if (!g?.enabled) return;
            await d.runtime.stop(id);
            await d.runtime.ensureRunning(g);
          },
          log: d.log,
        }).catch((err) => d.log.warn("backup", "pending restore failed", { err: (err as Error).message })),
      5000,
    );
    t.unref?.();
  }

  /** { gameId? }: re-check now (one game, or all). */
  app.post(
    "/internal/ops/check",
    opsAuth,
    h(async (req, res) => {
      const id = (req.body ?? {}).gameId as string | undefined;
      if (id) {
        const g = d.games.get(String(id));
        if (!g) throw new HttpError(404, `no game "${id}" on this box`);
        await updates.check(g);
      } else await updates.checkAll();
      res.json({ box: d.config.boxVersion, lastCheck: updates.lastRun, games: await Promise.all(d.games.all().map(opsRow)) });
    }),
  );
  /**
   * { url, enable? }: install a game from its repo (or upgrade it). Refuses with "image not
   * available yet" while its image can't be pulled, so bgctl can wait for a build.
   */
  app.post(
    "/internal/ops/install",
    opsAuth,
    h(async (req, res) => {
      const { url, enable } = (req.body ?? {}) as { url?: unknown; enable?: unknown };
      if (typeof url !== "string" || !url.trim()) throw new HttpError(400, "url required (the game's GitHub repo)");
      const fetched = await fetchManifest(url, doFetch).catch((e: Error) => {
        throw new HttpError(400, e.message);
      });
      const m = fetched.manifest;
      const img = await imageState(m.image, doFetch).catch(() => "unknown" as const);
      if (img === "missing" || img === "private") {
        throw new HttpError(409, `image not available yet: ${m.image} can't be downloaded (its build may still be running, or the package is private)`);
      }
      const prev = d.games.get(m.id);
      const installed = await d.games.install({ manifest: m, source: { kind: "url", ref: fetched.url }, verified: false });
      await restartUpgraded(prev, installed.game);
      let game = installed.game;
      // An integration is turned on in the admin, where the venue approves what it asks for.
      if (enable === true && !game.enabled && !isIntegration(game.manifest)) {
        game = await d.games.patch(game.id, { enabled: true });
        await d.runtime.ensureRunning(game);
      }
      void updates.check(game).catch(() => undefined);
      d.log.info("games", installed.upgraded ? "upgraded" : "installed", { game: game.id, version: m.version, by: "bgctl" });
      res.json({ id: game.id, version: m.version, upgraded: installed.upgraded, enabled: game.enabled, warnings: fetched.warnings, game: await opsRow(game) });
    }),
  );

  /** Applies the TV startup choices now (bgctl startup). */
  app.post(
    "/internal/ops/startup",
    opsAuth,
    h(async (_req, res) => {
      startup.start();
      await startup.tick();
      res.json({ waiting: startup.waiting, rules: d.state.tvStartup.get() });
    }),
  );

  app.post(
    "/internal/ops/update/:id",
    opsAuth,
    h(async (req, res) => {
      const r = await performUpdate(req.params.id, "bgctl", req.body?.force === true);
      res.json({ id: r.game.id, from: r.from, to: r.game.manifest.version, warnings: r.warnings, game: await opsRow(r.game) });
    }),
  );

  app.patch(
    "/api/games/:id",
    h(async (req, res) => {
      const before = d.games.get(req.params.id);
      if (before && isIntegration(before.manifest) && req.body?.enabled !== undefined) throw new HttpError(400, "turn integrations on and off under Settings → Smart home");
      const game = await d.games.patch(req.params.id, req.body ?? {});
      // Box 0.40.0: the microphone or captions taken away: stop them now.
      if (req.body?.enabled === false || req.body?.listenApproved === false || req.body?.captionsApproved === false) await listen.appGone(game.id).catch(() => undefined);
      if (req.body?.enabled === true) await d.runtime.ensureRunning(game);
      if (req.body?.enabled === false) {
        await tvWatch.gameGone(game.id).catch(() => undefined);
        await moduleGone(originOf(game)).catch(() => undefined);
        await d.runtime.stop(game.id);
      }
      res.json(await gameView(game));
    }),
  );

  app.delete(
    "/api/games/:id",
    h(async (req, res) => {
      const keepData = req.query.keepData !== "false";
      const origin = originOf(d.games.get(req.params.id));
      hub.disconnect(req.params.id);
      await tvWatch.gameGone(req.params.id).catch(() => undefined);
      await d.runtime.remove(req.params.id, { keepData });
      const removed = await d.games.remove(req.params.id);
      await moduleGone(origin).catch(() => undefined);
      res.json({ removed });
    }),
  );

  app.post(
    "/api/games/:id/command",
    h(async (req, res) => {
      const game = d.games.get(req.params.id);
      if (!game) throw new HttpError(404, "no such game");
      if (game.manifest.sdk.level < 3) throw new HttpError(400, `${game.id} does not accept commands (sdk level ${game.manifest.sdk.level})`);
      if (!game.manifest.commands.includes(req.body?.command)) throw new HttpError(400, `unknown command ${req.body?.command}`);
      const r = await gameCommand(game, req.body);
      res.status(r.status).json(r.result);
    }),
  );

  /**
   * Puts a game's table view on TVs: { gameId, roomCode?, title?, displayIds? | group? }.
   * Without a roomCode the game creates a venue room first (standard "create_room").
   */
  /**
   * Puts a game's (or menu's) TV view on TVs. A game without a roomCode creates a venue
   * room first (standard "create_room"). Used by the admin and by TV startup rules.
   */
  /**
   * Box 0.56.0: this cast's choice for TVs that have a Venuebox app (a Roku TV): "app" (the TV
   * draws the page's scene itself) or "stream". One word for every TV, or a map by TV.
   */
  const castHow = (v: unknown, target: { displayIds?: string[] }): Record<string, "app" | "stream"> | undefined => {
    const out: Record<string, "app" | "stream"> = {};
    if (v === "app" || v === "stream") for (const id of target.displayIds ?? []) out[id] = v;
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (x === "app" || x === "stream") out[k] = x;
    return Object.keys(out).length ? out : undefined;
  };
  const castGame = async (gameId: string, target: { displayIds?: string[]; group?: string }, opts: { roomCode?: string; title?: string; firstJoinerHosts?: boolean; preset?: string; how?: Record<string, "app" | "stream"> } = {}) => {
    const game = d.games.get(gameId);
    if (!game) throw new HttpError(404, "no such game");
    const ctx = buildContext(d.state.venue.get(), game);
    const name = ctx.game.displayName;
    if (!game.enabled) throw new HttpError(400, `${name} is turned off`);
    if (!game.manifest.routes.table) throw new HttpError(400, `${name} has no TV view`);
    const publicUrl = ctx.game.publicUrl!;
    type Results = Record<string, { ok: boolean; message?: string; needsCode?: boolean }>;

    // Apps (menus…): no rooms, their TV view as is.
    if (isApp(game.manifest)) {
      const url = joinUrl(publicUrl, game.manifest.routes.table);
      const results = (await brokerCall("POST", "/show", { ...target, content: { kind: "url", url, title: name }, ...(opts.how ? { how: opts.how } : {}) })) as Results;
      d.log.info("cast", "shown", { game: game.id, displays: Object.keys(results).length, failed: Object.values(results).filter((x) => !x.ok).length });
      return { url, results } as { url: string; results: Results; roomCode?: string; created?: boolean; hostUrl?: string };
    }

    const { roomCode, title } = opts;
    let code = typeof roomCode === "string" && roomCode.trim() ? roomCode.trim().toUpperCase() : undefined;
    let hostUrl: string | undefined;
    if (!code) {
      if (game.manifest.sdk.level < 3 || !game.manifest.commands.includes("create_room")) {
        throw new HttpError(400, `${name} can't create rooms from the box yet. Start a room on a phone and enter its code.`);
      }
      // SDK 0.21.0: only a preset the game's manifest lists.
      const preset = typeof opts.preset === "string" && opts.preset ? opts.preset : undefined;
      if (preset && !game.manifest.presets?.some((p) => p.id === preset)) throw new HttpError(400, `${name} has no "${preset}" setup`);
      const r = await gameCommand(game, {
        command: "create_room",
        args: { kind: "venue", purpose: "display", title: typeof title === "string" ? title : undefined, ...(opts.firstJoinerHosts ? { firstJoinerHosts: true } : {}), ...(preset ? { preset } : {}) },
      });
      const created = r.result.data as CreatedRoom | undefined;
      if (!r.result.ok || typeof created?.roomCode !== "string" || !created.roomCode) {
        throw new HttpError(502, `${name} didn't create a room: ${r.result.message ?? `HTTP ${r.status}`}`);
      }
      code = created.roomCode;
      hostUrl = absoluteHttpUrl(created.hostUrl, publicUrl);
      // Box 0.15.5: kept so staff can open the host controls later (Rooms page), not just now.
      if (hostUrl) {
        const link = hostUrl;
        await d.state.hostLinks.update((s) => void (s[`${game.id}:${code}`] = { url: link, at: new Date().toISOString() }));
      }
      d.log.info("cast", "room created", { game: game.id, room: code });
    }

    const url = joinUrl(publicUrl, tableUrl(game.manifest, code)!);
    const results = (await brokerCall("POST", "/show", { ...target, content: { kind: "url", url, title: `${name} · ${code}` }, ...(opts.how ? { how: opts.how } : {}) })) as Results;
    d.log.info("cast", "shown", { game: game.id, room: code, displays: Object.keys(results).length, failed: Object.values(results).filter((x) => !x.ok).length });
    return { roomCode: code, created: !roomCode, hostUrl, url, results };
  };

  // ------------------------------------------------------------ per-app secret settings

  /**
   * Secret settings for a game or app (API keys, OAuth clients): set in the box admin,
   * stored owner-only in core's data folder, injected as container env at start. Values are
   * write-only here: the admin only ever sees names. Never logged.
   */
  const SECRET_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
  app.get(
    "/api/games/:id/secrets",
    h(async (req, res) => {
      if (!d.games.get(req.params.id)) throw new HttpError(404, "no such game");
      const mine = d.state.appSecrets.get()[req.params.id] ?? {};
      res.json({ secrets: Object.keys(mine).sort().map((name) => ({ name, length: mine[name].length })) });
    }),
  );
  /** { value } sets it; { value: null } (or DELETE) removes it. Restarts the app if it's on. */
  const setSecret = async (id: string, name: string, value: string | null) => {
    const game = d.games.get(id);
    if (!game) throw new HttpError(404, "no such game");
    if (!SECRET_NAME.test(name) || name.startsWith("BG_") || name === "PORT") throw new HttpError(400, "name: CAPITALS_AND_UNDERSCORES, not BG_* or PORT");
    if (value !== null && (typeof value !== "string" || !value.length || value.length > 4096)) throw new HttpError(400, "value: 1-4096 characters");
    await d.state.appSecrets.update((s) => {
      const mine = { ...(s[id] ?? {}) };
      if (value === null) delete mine[name];
      else mine[name] = value;
      if (Object.keys(mine).length) s[id] = mine;
      else delete s[id];
    });
    d.log.info("games", value === null ? "secret setting removed" : "secret setting saved", { game: id, name });
    if (game.enabled) await d.runtime.ensureRunning(game);
  };
  app.put(
    "/api/games/:id/secrets/:name",
    h(async (req, res) => {
      const v = (req.body ?? {}).value as unknown;
      await setSecret(req.params.id, req.params.name, v === null ? null : (v as string));
      res.json({ ok: true });
    }),
  );
  app.delete(
    "/api/games/:id/secrets/:name",
    h(async (req, res) => {
      await setSecret(req.params.id, req.params.name, null);
      res.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------ staff sign-in to games

  /**
   * A one-time link that signs this admin in to a game's or app's own admin pages: the
   * gateway checks it (same secret), sets a 12-hour staff cookie for the venue's domain, and
   * games on SDK 0.7.0 trust it (bg.isStaff). { gameId, path? } → { url }.
   */
  app.get(
    "/api/staff-link",
    h(async (req, res) => {
      const game = d.games.get(String(req.query.gameId ?? ""));
      if (!game) throw new HttpError(404, "no such game");
      const raw = typeof req.query.path === "string" ? req.query.path : (adminPath(game.manifest) ?? "/");
      const next = raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
      const base = buildContext(d.state.venue.get(), game).game.publicUrl!;
      const t = signToken(d.config.gatewayToken, "staff-link", Date.now() + STAFF_LINK_TTL_MS, randomBytes(9).toString("base64url"));
      const url = new URL(joinUrl(base, PATHS.staff));
      url.searchParams.set("t", t);
      url.searchParams.set("next", next);
      res.json({ url: url.toString(), staffAware: compareVersions(game.manifest.sdk.version, "0.7.0") >= 0 });
    }),
  );

  // ------------------------------------------------------------ guest staff links (box 0.19.0)

  /**
   * Staff give a guest (a patron guest-hosting, a visiting KJ) one app's controls: the gateway
   * turns the link into a cookie for that app only and tells the app x-bargames-guest. Apps
   * opt in with manifest "guests". A guest host may add co-hosts when the app supports it and
   * the venue switched it on for the app. Links end at closing time (or after N hours), on
   * revoke, or when staff sign everyone out.
   */
  const guestsOn = (g: InstalledGame | undefined): g is InstalledGame => Boolean(g?.manifest.guests) && !isIntegration(g!.manifest);
  const guestUrl = (game: InstalledGame, l: GuestLink) => {
    const t = signToken(d.config.gatewayToken, "guest", new Date(l.expiresAt).getTime(), l.id);
    const url = new URL(joinUrl(buildContext(d.state.venue.get(), game).game.publicUrl!, PATHS.guest));
    url.searchParams.set("t", t);
    return url.toString();
  };
  const guestView = (l: GuestLink) => ({ id: l.id, label: l.label, role: l.role, ...(l.parentId ? { parentId: l.parentId } : {}), createdAt: l.createdAt, expiresAt: l.expiresAt });
  const notBefore = () => d.auth.staffNotBefore();
  function gatewayGuests() {
    const s = d.state.guests.get();
    return activeGuests(s, undefined, Date.now(), notBefore()).flatMap((l) => {
      const game = d.games.get(l.gameId);
      if (!guestsOn(game) || !game.enabled) return [];
      const landing = game.manifest.guests!.path ?? game.manifest.routes.host ?? "/";
      return [{ id: l.id, gameId: l.gameId, role: l.role, label: l.label, expiresAt: new Date(l.expiresAt).getTime(), landing }];
    });
  }
  const newGuest = async (link: Omit<GuestLink, "id" | "createdAt">): Promise<GuestLink> => {
    const l: GuestLink = { id: randomBytes(9).toString("base64url"), createdAt: new Date().toISOString(), ...link };
    await d.state.guests.update((s) => {
      s.links = [...pruneGuests(s), l];
    });
    return l;
  };
  const revokeGuest = (id: string) =>
    d.state.guests.update((s) => {
      const l = s.links.find((x) => x.id === id);
      if (l && !l.revokedAt) l.revokedAt = new Date().toISOString();
    });
  const qr = (url: string) => QRCode.toString(url, { type: "svg", margin: 2, errorCorrectionLevel: "M" });

  /** The apps that take guests, their links (still good, or ended in the last day) and the co-host switch. */
  app.get("/api/guests", (_req, res) => {
    const s = d.state.guests.get();
    const now = Date.now();
    const apps = d.games
      .list()
      .filter(guestsOn)
      .map((g) => ({
        gameId: g.id,
        name: buildContext(d.state.venue.get(), g).game.displayName,
        enabled: g.enabled,
        cohostsSupported: Boolean(g.manifest.guests!.cohosts),
        cohosts: Boolean(s.cohosts[g.id]),
      }));
    const links = pruneGuests(s, now)
      .filter((l) => apps.some((a) => a.gameId === l.gameId))
      .map((l) => ({ ...guestView(l), gameId: l.gameId, active: guestActive(s, l, now, notBefore()), ...(l.revokedAt ? { revokedAt: l.revokedAt } : {}) }));
    const closing = closingTonight(d.state.closing.get(), new Date(), d.state.venue.get().timezone ?? undefined);
    res.json({ apps, links, ...(closing ? { closingAt: closing.toISOString() } : {}), defaultHours: DEFAULT_GUEST_HOURS });
  });

  /** A new guest host link: { gameId, label, hours? } (no hours: until closing time, else 6 h). */
  app.post(
    "/api/guests",
    h(async (req, res) => {
      const game = d.games.get(String(req.body?.gameId ?? ""));
      if (!guestsOn(game)) throw new HttpError(400, "that app doesn't take guest hosts");
      if (!game.enabled) throw new HttpError(409, "turn the app on first");
      const r = cleanGuestRequest(req.body);
      if (typeof r === "string") throw new HttpError(400, r);
      const now = new Date();
      const closing = closingTonight(d.state.closing.get(), now, d.state.venue.get().timezone ?? undefined);
      const end = r.hours !== undefined ? new Date(now.getTime() + r.hours * 3600e3) : (closing ?? new Date(now.getTime() + DEFAULT_GUEST_HOURS * 3600e3));
      const l = await newGuest({ gameId: game.id, label: r.label, role: "host", expiresAt: end.toISOString() });
      const url = guestUrl(game, l);
      d.log.info("guests", "guest host link made", { game: game.id, until: l.expiresAt });
      res.json({ ...guestView(l), gameId: game.id, url, qrSvg: await qr(url) });
    }),
  );

  /** A link's QR again (staff only; the link holds the secret). */
  app.get(
    "/api/guests/:id/link",
    h(async (req, res) => {
      const s = d.state.guests.get();
      const l = s.links.find((x) => x.id === req.params.id);
      const game = l ? d.games.get(l.gameId) : undefined;
      if (!l || !guestsOn(game) || !guestActive(s, l, Date.now(), notBefore())) throw new HttpError(404, "no such guest link (or it ended)");
      const url = guestUrl(game, l);
      res.json({ url, qrSvg: await qr(url) });
    }),
  );

  app.delete(
    "/api/guests/:id",
    h(async (req, res) => {
      if (!d.state.guests.get().links.some((x) => x.id === req.params.id)) throw new HttpError(404, "no such guest link");
      await revokeGuest(req.params.id);
      d.log.info("guests", "guest link turned off by staff", {});
      res.json({ ok: true });
    }),
  );

  /** The venue's switch: may this app's guest hosts add co-hosts? { cohosts: boolean } */
  app.put(
    "/api/guests/settings/:gameId",
    h(async (req, res) => {
      const game = d.games.get(req.params.gameId);
      if (!guestsOn(game)) throw new HttpError(404, "that app doesn't take guest hosts");
      const on = req.body?.cohosts === true;
      if (on && !game.manifest.guests!.cohosts) throw new HttpError(400, `${game.manifest.name} doesn't support co-hosts`);
      await d.state.guests.update((s) => void (s.cohosts = { ...s.cohosts, [game.id]: on }));
      res.json({ ok: true, cohosts: on });
    }),
  );

  // Apps: their own guest links (bg.guests).
  app.get("/internal/guests", (req, res) => {
    const me = gameAuth(req);
    if (!me.manifest.guests) return void res.status(403).json({ error: 'add "guests" to bargames.json' });
    res.json(activeGuests(d.state.guests.get(), me.id, Date.now(), notBefore()).map(guestView));
  });
  app.post(
    "/internal/guests/cohost",
    h(async (req, res) => {
      const me = gameAuth(req);
      if (!me.manifest.guests?.cohosts) throw new HttpError(403, 'add "guests": { "cohosts": true } to bargames.json');
      const s = d.state.guests.get();
      if (!s.cohosts[me.id]) throw new HttpError(403, "the venue hasn't allowed guest co-hosts for this app (box admin: Guest hosts)");
      const host = s.links.find((x) => x.id === req.body?.guestId);
      if (!host || host.gameId !== me.id || !guestActive(s, host, Date.now(), notBefore())) throw new HttpError(404, "no such guest (or their link ended)");
      if (host.role !== "host") throw new HttpError(403, "only a guest host can add a co-host");
      if (activeGuests(s, me.id, Date.now(), notBefore()).filter((x) => x.parentId === host.id).length >= MAX_COHOSTS) throw new HttpError(409, `${MAX_COHOSTS} co-hosts at most`);
      const label = typeof req.body?.label === "string" ? req.body.label.trim().slice(0, 60) : "";
      if (!label) throw new HttpError(400, "label: who the co-host is");
      const l = await newGuest({ gameId: me.id, label, role: "cohost", parentId: host.id, expiresAt: host.expiresAt });
      d.log.info("guests", "guest co-host added", { game: me.id });
      res.json({ ...guestView(l), url: guestUrl(me, l) });
    }),
  );
  app.delete(
    "/internal/guests/:id",
    h(async (req, res) => {
      const me = gameAuth(req);
      const l = d.state.guests.get().links.find((x) => x.id === req.params.id);
      if (!l || l.gameId !== me.id) throw new HttpError(404, "no such guest");
      await revokeGuest(l.id);
      res.json({ ok: true });
    }),
  );

  // ------------------------------------------------------------ TV startup rules

  const applyStartup = async (displayId: string, rule: StartupRule) => {
    const target = { displayIds: [displayId] };
    let results: Record<string, { ok: boolean; message?: string }>;
    if (rule.mode === "game") results = (await castGame(rule.gameId, target)).results;
    else if (rule.mode === "idle") results = (await brokerCall("POST", "/show", { ...target, content: await idleContent() })) as typeof results;
    else if (rule.mode === "off") results = (await brokerCall("POST", "/show", { ...target, content: { kind: "off" } })) as typeof results;
    else if (rule.mode === "media") {
      const r = await gameCommand(mediaApp(rule.gameId), { command: "media_play", args: { displayId, itemId: rule.itemId, takeBack: true } });
      if (!r.result.ok) throw new Error(r.result.message ?? "the media app refused");
      roomCache.boost(rule.gameId);
      return;
    }
    else return;
    const r = results[displayId];
    if (r && !r.ok) throw new Error(r.message ?? "the TV didn't start");
  };
  const startup = new StartupRunner({
    rules: () => d.state.tvStartup.get(),
    displays: async () => ((await brokerCall("GET", "/displays?health=1&all=1")) as { id: string; ignored?: boolean; health?: { online?: boolean } }[]).map((x) => ({ id: x.id, online: Boolean(x.health?.online), ignored: x.ignored })),
    apply: applyStartup,
    log: d.log,
  });
  app.locals.startup = startup;

  app.get("/api/tv-startup", (_req, res) => res.json(d.state.tvStartup.get()));
  /** { rule } for one TV; { mode: "last" } removes its rule. */
  app.put(
    "/api/tv-startup/:displayId",
    h(async (req, res) => {
      const rule = req.body as StartupRule;
      const problem = checkStartupRule(rule, (id) => Boolean(d.games.get(id)));
      if (problem) throw new HttpError(400, problem);
      const id = req.params.displayId;
      await d.state.tvStartup.update((s) => {
        if (rule.mode === "last") delete s[id];
        else if (rule.mode === "game") s[id] = { mode: "game", gameId: rule.gameId };
        else if (rule.mode === "media") s[id] = { mode: "media", gameId: rule.gameId, itemId: rule.itemId };
        else s[id] = { mode: rule.mode };
      });
      res.json(d.state.tvStartup.get());
    }),
  );
  /** Runs the startup choices now (what a reboot would do), for trying them out. */
  app.post(
    "/api/tv-startup/run",
    h(async (_req, res) => {
      startup.start();
      res.json({ waiting: startup.waiting });
    }),
  );

  /**
   * Box 0.24.0: a players' page on a TV, for touch screens used as kiosks or host screens.
   * { page: "players" } the games list (play.<venue>); { page: "game", gameId } a game's own
   * start page (join, "Host on this screen"). No room is created; people pick on the screen.
   */
  /**
   * Box 0.38.2: where to download the Venuebox apps (TVs page → Venuebox apps): each app's
   * latest GitHub release (public repos), looked up at most once an hour. { windows?, android? }.
   */
  let appDownloads: { at: number; body: Record<string, { version: string; url: string; size: number; file: string }> } | undefined;
  app.get(
    "/api/venuebox/downloads",
    h(async (_req, res) => {
      if (!appDownloads || Date.now() - appDownloads.at > 3600_000) {
        const body: Record<string, { version: string; url: string; size: number; file: string }> = {};
        const repos = [
          { key: "windows", repo: "thezigpc/VenueboxDesktopClient", ext: /\.exe$/i },
          { key: "android", repo: "thezigpc/VenueboxAndroidClient", ext: /\.apk$/i },
        ];
        await Promise.all(
          repos.map(async (r) => {
            try {
              const rel = (await (await fetch(`https://api.github.com/repos/${r.repo}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "bargames-box" }, signal: AbortSignal.timeout(8000) })).json()) as { tag_name?: string; assets?: { name: string; size: number; browser_download_url: string }[] };
              const a = rel.assets?.find((x) => r.ext.test(x.name));
              if (a && /^https:\/\/github\.com\//.test(a.browser_download_url)) body[r.key] = { version: String(rel.tag_name ?? "").replace(/^v/, ""), url: a.browser_download_url, size: a.size, file: a.name };
            } catch {
              /* offline: no button for that app */
            }
          }),
        );
        appDownloads = { at: Object.keys(body).length ? Date.now() : Date.now() - 3300_000, body };
      }
      res.json(appDownloads.body);
    }),
  );

  app.post(
    "/api/cast/page",
    h(async (req, res) => {
      const { page, gameId, displayIds, group } = (req.body ?? {}) as { page?: string; gameId?: string; displayIds?: string[]; group?: string };
      const target = Array.isArray(displayIds) && displayIds.length ? { displayIds: displayIds.map(String) } : typeof group === "string" && group ? { group } : undefined;
      if (!target) throw new HttpError(400, "pick the TVs (displayIds or group)");
      let url: string | undefined;
      let title: string;
      if (page === "players") {
        url = venueInfo(d.state.venue.get()).playUrl;
        title = "Players' page";
        if (!url) throw new HttpError(400, "set the venue's web address first (Settings → Venue)");
      } else if (page === "game") {
        const game = d.games.get(String(gameId ?? ""));
        if (!game) throw new HttpError(404, "no such game");
        if (!game.enabled) throw new HttpError(400, "that game is turned off");
        const ctx = buildContext(d.state.venue.get(), game);
        url = ctx.game.publicUrl ? joinUrl(ctx.game.publicUrl, game.manifest.routes.player ?? "/") : undefined;
        title = ctx.game.displayName;
        if (!url) throw new HttpError(400, "the game has no public address yet");
      } else if (page === "view") {
        // Box 0.38.0: one of an app's manifest views (a counter screen…). The broker signs which one.
        const game = d.games.get(String(gameId ?? ""));
        if (!game) throw new HttpError(404, "no such app");
        if (!game.enabled) throw new HttpError(400, "that app is turned off");
        const v = game.manifest.views?.find((x) => x.id === String((req.body ?? {}).view ?? ""));
        if (!v) throw new HttpError(404, "that app has no such screen page");
        if (v.touch) {
          const ids = "displayIds" in target ? target.displayIds : undefined;
          if (!ids) throw new HttpError(400, `${v.name} only goes on touch screens: pick the screens one by one`);
          // Box 0.38.3: the broker answers a plain list (0.38.0 read `.displays`, so every screen looked non-touch).
          const got = (await brokerCall("GET", "/displays?all=1")) as { id: string; touch?: boolean }[] | { displays?: { id: string; touch?: boolean }[] };
          const all = (Array.isArray(got) ? got : got.displays) ?? [];
          const notTouch = ids.map((id) => all.find((x) => x.id === id)).filter((x) => !x?.touch);
          if (notTouch.length) throw new HttpError(400, `${v.name} only goes on touch screens (switch Touch on under the TV's Setup first)`);
        }
        const ctx = buildContext(d.state.venue.get(), game);
        url = ctx.game.publicUrl ? joinUrl(ctx.game.publicUrl, v.path) : undefined;
        title = `${ctx.game.displayName}: ${v.name}`;
        if (!url) throw new HttpError(400, "the app has no public address yet");
        const how = castHow((req.body ?? {}).how, target);
        const results = (await brokerCall("POST", "/show", { ...target, content: { kind: "url", url, title, view: { app: game.id, id: v.id } }, ...(how ? { how } : {}) })) as Record<string, { ok: boolean; message?: string }>;
        d.log.info("cast", "app view shown", { app: game.id, view: v.id, displays: Object.keys(results).length });
        return void res.json({ url, results });
      } else throw new HttpError(400, 'page: "players", "game" or "view"');
      const results = (await brokerCall("POST", "/show", { ...target, content: { kind: "url", url, title } })) as Record<string, { ok: boolean; message?: string }>;
      d.log.info("cast", "page shown", { page, game: gameId, displays: Object.keys(results).length });
      res.json({ url, results });
    }),
  );

  app.post(
    "/api/cast",
    h(async (req, res) => {
      const { gameId, roomCode, title, displayIds, group, firstJoinerHosts, preset, how } = (req.body ?? {}) as {
        how?: unknown;
        preset?: string;
        gameId?: string;
        roomCode?: string;
        title?: string;
        displayIds?: string[];
        group?: string;
        firstJoinerHosts?: boolean;
      };
      const target = Array.isArray(displayIds) && displayIds.length ? { displayIds: displayIds.map(String) } : typeof group === "string" && group ? { group } : undefined;
      if (!d.games.get(String(gameId ?? ""))) throw new HttpError(404, "no such game");
      if (!target) throw new HttpError(400, "pick the TVs (displayIds or group)");
      res.json(await castGame(String(gameId), target, { roomCode, title, firstJoinerHosts: firstJoinerHosts === true, ...(typeof preset === "string" ? { preset } : {}), how: castHow(how, target) }));
    }),
  );

  app.get(
    "/api/games/:id/status",
    h(async (req, res) => {
      const game = d.games.get(req.params.id);
      if (!game) throw new HttpError(404, "no such game");
      if (game.manifest.sdk.level < 2) return void res.json({ rooms: [] });
      const r = await doFetch(`${gameTarget(game)}/__bargames/status`, { headers: { authorization: `Bearer ${game.token}` }, signal: AbortSignal.timeout(3000) });
      res.status(r.status).json(await r.json().catch(() => ({ rooms: [] })));
    }),
  );

  // ------------------------------------------------------------ events

  app.get("/api/events/recent", (req, res) => res.json(d.bus.latest(Number(req.query.limit) || 50, req.query.game as string | undefined)));

  app.get("/api/events/stream", (req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write(": connected\n\n");
    const off = d.bus.subscribe((evt) => res.write(`event: game\ndata: ${JSON.stringify(evt)}\n\n`));
    const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
    req.on("close", () => {
      off();
      clearInterval(ping);
    });
  });

  // ------------------------------------------------------------ broker (displays) passthrough

  /** Box 0.54.0: what's shown, plus where it is as a native scene (for TV apps with no browser). */
  const withScene = (body: unknown): unknown => {
    const b = body as { content?: Record<string, unknown> } | undefined;
    if (!b?.content || typeof b.content !== "object" || "scene" in b.content) return body;
    const venue = d.state.venue.get();
    const games = d.games.list().map((g) => ({ id: g.id, enabled: g.enabled, manifest: g.manifest, publicUrl: buildContext(venue, g).game.publicUrl }));
    const scene = sceneFor(b.content, games, venueInfo(venue, venueExtras()).playUrl);
    return scene ? { ...b, content: { ...b.content, scene } } : body;
  };

  async function brokerCall(method: string, sub: string, body?: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (method === "POST" && sub === "/show") body = withScene(body);
    const r = await doFetch(`${d.config.brokerUrl}${sub}`, {
      method,
      headers: { authorization: `Bearer ${d.config.brokerToken}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    }).catch(() => {
      throw new HttpError(502, "broker unreachable");
    });
    const json = (await r.json().catch(() => ({}))) as { error?: string };
    if (!r.ok) throw new HttpError(r.status, json.error ?? `broker: HTTP ${r.status}`);
    return json;
  }

  /**
   * Bird's-eye view: every room of every game that's on, with the TVs showing it.
   * A game whose status can't be read is listed with its error instead of rooms.
   */
  app.get(
    "/api/rooms",
    h(async (_req, res) => {
      const venue = d.state.venue.get();
      const games = d.games.list().filter((g) => g.enabled && g.manifest.sdk.level >= 2);
      const displays = ((await brokerCall("GET", "/displays").catch(() => [])) as BrokerDisplay[]) ?? [];
      const out = await Promise.all(
        games.map(async (game) => {
          const ctx = buildContext(venue, game);
          const l3 = game.manifest.sdk.level >= 3;
          const base = { id: game.id, name: ctx.game.displayName, publicUrl: ctx.game.publicUrl, commands: l3 ? game.manifest.commands : [], actions: l3 ? (game.manifest.actions ?? []) : [] };
          try {
            const st = await gameStatusOf(game);
            if (!st) return { ...base, rooms: [], error: "status unavailable" };
            const links = d.state.hostLinks.get();
            const rooms = (st.rooms ?? []).map(({ next: _n, spectators: _s, round: _r, rounds: _rs, phaseLabel: _p, review: _v, ...r }) => ({
              ...r,
              // SDK 0.21.0: the Next label, round, spectators and review list, only when well-formed.
              ...roomExtras({ next: _n, spectators: _s, round: _r, rounds: _rs, phaseLabel: _p, review: _v }),
              tvs: displays.filter((x) => x.content?.kind === "url" && roomOf(game, x.content.url) === r.code).map((x) => ({ id: x.id, name: x.label || x.name })),
              // Box 0.15.5: rooms the box created keep their host link (admins only see this page).
              ...(links[`${game.id}:${r.code}`] ? { hostUrl: links[`${game.id}:${r.code}`]!.url } : {}),
            }));
            // Forget links of rooms this game no longer has.
            const live = new Set(rooms.map((r) => `${game.id}:${r.code}`));
            const stale = Object.keys(links).filter((k) => k.startsWith(`${game.id}:`) && !live.has(k));
            if (stale.length) await d.state.hostLinks.update((s) => void stale.forEach((k) => delete s[k]));
            return { ...base, rooms };
          } catch (err) {
            return { ...base, rooms: [], error: err instanceof Error ? err.message : String(err) };
          }
        }),
      );
      res.json({ games: out, at: new Date().toISOString() });
    }),
  );

  /**
   * Box 0.17.0 (SDK 0.14.0): hosting any room from the Rooms page. { kind: "host" } runs the
   * game's "host_link" (staff take over; the previous host stays on as a co-host), { kind:
   * "cohost", minutes? } its "cohost_link" (a single-use invite). Answers the absolute link
   * and a QR code of it. Admin only: the links carry secrets.
   */
  app.post(
    "/api/rooms/:gameId/:code/link",
    h(async (req, res) => {
      const game = d.games.get(req.params.gameId);
      if (!game || !game.enabled) throw new HttpError(404, "no such game");
      const kind = req.body?.kind === "cohost" ? "cohost" : "host";
      const command = kind === "host" ? "host_link" : "cohost_link";
      if (game.manifest.sdk.level < 3 || !game.manifest.commands.includes(command)) throw new HttpError(400, `${game.manifest.name} can't ${kind === "host" ? "hand over hosting" : "add co-hosts"} yet (needs "${command}")`);
      const code = String(req.params.code).toUpperCase();
      const minutes = Number(req.body?.minutes);
      const r = await gameCommand(game, { command, roomCode: code, args: kind === "cohost" && minutes > 0 ? { minutes } : {} });
      if (!r.result.ok) throw new HttpError(409, r.result.message ?? `${game.manifest.name} refused`);
      const data = (r.result.data ?? {}) as { url?: unknown; expiresAt?: unknown };
      const url = absoluteHttpUrl(data.url, buildContext(d.state.venue.get(), game).game.publicUrl!);
      if (!url) throw new HttpError(502, `${game.manifest.name} didn't answer a link`);
      // The new host link replaces the one the box kept (box 0.15.5), so "Host on a phone" stays right.
      if (kind === "host") await d.state.hostLinks.update((s) => void (s[`${game.id}:${code}`] = { url, at: new Date().toISOString() }));
      const qrSvg = await QRCode.toString(url, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
      d.log.info("rooms", kind === "host" ? "host taken over from the admin" : "co-host invite made", { game: game.id, room: code });
      res.json({ url, ...(typeof data.expiresAt === "string" ? { expiresAt: data.expiresAt } : {}), message: r.result.message, qrSvg });
    }),
  );

  /**
   * Box 0.15.5: a room's host link as a QR code, so staff can take over hosting on a phone
   * (scan from the iPad's Rooms page). Admin only, like the link itself.
   */
  app.get(
    "/api/rooms/:gameId/:code/host.svg",
    h(async (req, res) => {
      const link = d.state.hostLinks.get()[`${req.params.gameId}:${String(req.params.code).toUpperCase()}`];
      if (!link) throw new HttpError(404, "no host link for that room");
      const svg = await QRCode.toString(link.url, { type: "svg", margin: 2, errorCorrectionLevel: "M" });
      res.type("image/svg+xml").set("cache-control", "no-store").send(svg);
    }),
  );

  /** Puts TVs on the venue idle screen: { displayIds?, group? } (none: every TV). */
  app.post(
    "/api/tvs/idle",
    h(async (req, res) => {
      const { displayIds, group } = (req.body ?? {}) as { displayIds?: string[]; group?: string };
      const ids = displayIds?.length || group ? displayIds : ((await brokerCall("GET", "/displays")) as { id: string }[]).map((x) => x.id);
      res.json(await brokerCall("POST", "/show", { displayIds: ids, group, content: await idleContent() }));
    }),
  );

  /** A TV saved as plain AirPlay that a native driver now handles (a Vizio) gets a new id: its startup choice follows it. */
  const moveStartup = async (replaced: unknown) => {
    const moves = Object.entries((replaced ?? {}) as Record<string, string>).filter(([from, to]) => typeof to === "string" && d.state.tvStartup.get()[from]);
    if (!moves.length) return;
    await d.state.tvStartup.update((s) => {
      for (const [from, to] of moves) {
        s[to] = s[from]!;
        delete s[from];
      }
    });
  };
  app.post(
    "/api/broker/discover",
    h(async (req, res) => {
      const r = (await brokerCall("POST", "/discover", req.body ?? {})) as { replaced?: Record<string, string> };
      await moveStartup(r.replaced);
      res.json(r);
    }),
  );
  app.post(
    "/api/broker/displays/:kind(vizio|appletv)",
    h(async (req, res) => {
      const r = (await brokerCall("POST", `/displays/${req.params.kind}`, req.body ?? {})) as { replaced?: Record<string, string> };
      await moveStartup(r.replaced);
      res.json(r);
    }),
  );

  /** Forget a TV: the broker drops it, and its "when the box starts" choice goes with it. */
  app.delete(
    "/api/broker/displays/:id",
    h(async (req, res) => {
      const id = req.params.id;
      await brokerCall("DELETE", `/displays/${encodeURIComponent(id)}`);
      if (d.state.tvStartup.get()[id]) {
        await d.state.tvStartup.update((s) => {
          delete s[id];
        });
      }
      d.log.info("displays", "TV forgotten", { id, by: clientIpOf(req) });
      res.json({ ok: true });
    }),
  );

  app.all(
    "/api/broker/*",
    h(async (req, res) => {
      const sub = req.originalUrl.replace(/^\/api\/broker/, "");
      // Box 0.40.0: microphone sessions are for apps (through /internal/audio/listen); staff stop them.
      if (/^\/audio\/listen(\/|\?|$)/.test(sub) && !(req.method === "GET" && /^\/audio\/listen(\?|$)/.test(sub)) && !(req.method === "POST" && /^\/audio\/listen\/[^/]+\/stop$/.test(sub))) throw new HttpError(403, "Only apps open microphone sessions; staff can list and stop them.");
      const r = await doFetch(`${d.config.brokerUrl}${sub}`, {
        method: req.method,
        headers: { authorization: `Bearer ${d.config.brokerToken}`, "content-type": "application/json" },
        body: ["GET", "HEAD"].includes(req.method) ? undefined : JSON.stringify(req.body ?? {}),
        signal: AbortSignal.timeout(/\/roku-app\/install$/.test(sub) ? 120_000 : 15_000) /* box 0.55.0: installing the Roku app fetches and uploads it */,
      }).catch(() => {
        throw new HttpError(502, "broker unreachable");
      });
      // JSON, or a TV preview (image/jpeg); 204 when there's no picture.
      res.status(r.status);
      if (r.status === 204) return void res.end();
      res.set("cache-control", "no-store").type(r.headers.get("content-type") ?? "application/json").send(Buffer.from(await r.arrayBuffer()));
    }),
  );

  // ------------------------------------------------------------ admin UI (SPA)

  if (existsSync(d.config.adminDist)) {
    app.use(express.static(d.config.adminDist, { index: false }));
    // The page carries its prefix ("/admin" on the games list's hostname) so its relative
    // assets and API calls resolve under it. A missing asset is a 404, never the page.
    const indexFile = path.join(d.config.adminDist, "index.html");
    app.get(/^\/(?!api\/|internal\/).*/, (req, res, next) => {
      if (req.path.startsWith("/assets/")) return next();
      res.set("cache-control", "no-cache").type("html").send(injectBasePath(readFileSync(indexFile, "utf8"), adminPrefix(req)));
    });
  }

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) d.log.error("http", "request failed", { err: String(err) });
    res.status(status).json({ error: err instanceof Error ? err.message : "error" });
  });

  app.locals.tvWatch = tvWatch;
  app.locals.videoWatch = videoWatch;
  app.locals.videoAfter = videoAfter;
  app.locals.roomCache = roomCache;
  return app;
}

function pick<T extends object, K extends keyof T>(obj: T | undefined, keys: K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  if (!obj) return out;
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

/** Cloudflare failures are the user's to fix (token, permissions, DNS): 400 with the message. */
function cfError(e: Error): never {
  throw e instanceof HttpError ? e : new HttpError(400, e.message);
}

/** Venue location, time zone, units and idle module (SDK 0.5.0). Returns a problem, or undefined. */
export function checkVenueExtras(v: VenueSettings, gameOf: (id: string) => InstalledGame | undefined): string | undefined {
  const loc = v.location;
  if (loc != null) {
    if (typeof loc !== "object") return "location: { latitude, longitude, label? }";
    const { latitude, longitude, label } = loc;
    if (typeof latitude !== "number" || !(latitude >= -90 && latitude <= 90)) return "location.latitude: -90 to 90";
    if (typeof longitude !== "number" || !(longitude >= -180 && longitude <= 180)) return "location.longitude: -180 to 180";
    if (label !== undefined && (typeof label !== "string" || label.length > 60)) return "location.label: at most 60 characters";
  }
  if (v.timezone != null) {
    if (typeof v.timezone !== "string") return "timezone: an IANA name like America/New_York";
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: v.timezone });
    } catch {
      return `timezone: "${v.timezone}" isn't a time zone (try America/New_York)`;
    }
  }
  if (v.units != null && v.units !== "imperial" && v.units !== "metric") return "units: imperial or metric";
  if (v.country != null && v.country !== "" && (typeof v.country !== "string" || !/^[A-Z]{2}$/.test(v.country))) return 'country: a two-letter code like "US"';
  if (v.contentLevel != null && !(CONTENT_LEVELS as readonly unknown[]).includes(v.contentLevel)) return "contentLevel: family or adult";
  if (v.hours != null) {
    const e = hoursError(v.hours);
    if (e) return e;
  }
  if (v.specialHours != null) {
    const e = specialHoursError(v.specialHours);
    if (e) return e;
  }
  if (v.idleModule != null && v.idleModule !== "") {
    const g = gameOf(String(v.idleModule));
    if (!g || !isApp(g.manifest)) return "idleModule: pick an installed app with a TV view (a menu)";
    if (g.manifest.kiosk) return `idleModule: ${g.manifest.name} is a page people tap; it only goes on touch screens`;
  }
  return undefined;
}
