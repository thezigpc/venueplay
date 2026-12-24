// @bargames/sdk/server: what a game's Node server uses to talk to the box.
//
// Works the same on and off a box. Without BG_CORE_URL/BG_GAME_TOKEN the game is
// "standalone": venue() returns default branding, emit() is a no-op, and the
// middleware still serves /__bargames/venue.json so the client SDK works everywhere.

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basePathFromEnv, joinUrl } from "./base.js";
import { standaloneContext } from "./context.js";
import { sceneEtag, sceneForWire, type SceneDocument } from "./scene.js";
import { SCENE_CHANGED_PATH } from "./protocol.js";
import {
  ENV,
  HEADERS,
  PATHS,
  type AccessReason,
  type BarGamesEvent,
  type CommandRequest,
  type CommandResult,
  type CastResult,
  type CastTargets,
  type CreateRoomArgs,
  type CreatedRoom,
  type GameEventInput,
  type GameStatus,
  type VenueContext,
  type AttentionItem,
  type AudioOutput,
  type BoxTv,
  type BoxTvVideo,
  type VideoTrack,
  type VideoTracks,
  type VideoRemote,
  type Countdown,
  type GameResult,
  type ResultRecord,
  type ReviewArgs,
  type LaunchResult,
  type VideoAction,
  type VideoRequest,
  type VideoResult,
  type VideoStatus,
  type MediaItem,
  type MediaPlayArgs,
  type MediaPlayResult,
  type PlayerProfile,
  MATCH_PATHS,
  MEMBER_PATHS,
  GUEST_PATHS,
  type GuestCohostResult,
  type GuestInfo,
  type ScreenInfo,
  type GuestLinkInfo,
  type GuestRole,
  type MatchGame,
  type MatchRecord,
  type MatchStart,
} from "./protocol.js";
import { themeToCss } from "./theme.js";
import { venueOpen, type VenueOpenState } from "./hours.js";
import { isMemberId, MemberError, type MemberLookup, type MemberPatch, type MemberPublic, type MemberQuery, type MemberView } from "./members.js";
import { AudioError, createAudio, createCaptions, type Audio, type Captions } from "./audio.js";

export type CommandHandler = (req: CommandRequest) => CommandResult | Promise<CommandResult>;
type Next = (err?: unknown) => void;

export interface BarGamesOptions {
  /** Game id; defaults to BG_GAME_ID, then this value. */
  gameId?: string;
  /** Name used when standalone (e.g. your existing GAME_NAME). */
  defaultName?: string;
  coreUrl?: string;
  token?: string;
  /** How long venue context is cached (ms). Branding changes show up after this. */
  venueTtlMs?: number;
  fetch?: typeof fetch;
  log?: (msg: string, extra?: unknown) => void;
}

export interface GatewayInfo {
  /** Request came through the Bar Games gateway. */
  viaGateway: boolean;
  clientIp?: string;
  access?: AccessReason;
  /** Staff signed in to the box admin (SDK 0.7.0). Always false off a box. */
  staff: boolean;
  /** SDK 0.16.0: a guest staff gave this app's controls to. Never set off a box. */
  guest?: GuestInfo;
  /** SDK 0.20.0: one of the box's own screens (a screen plugged into the box). Never set off a box. */
  screen?: ScreenInfo;
  /** SDK 0.22.0: the id of the member whose browser this is. Never set off a box. */
  memberId?: string;
  /** SDK 0.22.0: the visitor is at the venue. Undefined off a box and on boxes before 0.33.0. */
  onSite?: boolean;
}

/** SDK 0.22.0: the venue's members, for an app with "members": { "manage": true } that the venue approved. */
export interface MembersApi {
  /**
   * What this app may do right now. Check `manage` before you rely on the rest.
   * `box` (SDK 0.23.0) says why both are false: "none" = not running on a box,
   * "unreachable" = the box didn't answer (try again; nothing for staff to change),
   * "ok" = the box answered, so `manage: false` means the venue hasn't allowed it.
   */
  access(): Promise<{ read: boolean; manage: boolean; /** SDK 0.26.0: may award points (declared and allowed by the venue). */ points: boolean; /** SDK 0.34.0: may look a member up by phone or email ("lookup" or "manage", allowed by the venue). False on an older box. */ lookup: boolean; box: "ok" | "none" | "unreachable" }>;
  /**
   * SDK 0.26.0: give a member points ("members": { "points": true }, allowed by the venue).
   * 1-10000 at a time; how many and what for is your app's choice (show it in your own
   * settings). Answers the new balance. MemberError 403: not allowed (or blocked), 404: no such member.
   */
  awardPoints(memberId: string, points: number, note?: string): Promise<{ memberId: string; points: number; added: number }>;
  /** SDK 0.26.0: a member's balance, for apps that award points. */
  pointsOf(memberId: string): Promise<number | undefined>;
  /**
   * SDK 0.34.0: the member with this phone (E.164) or email, for an app with
   * "members": { "lookup": true } the venue allowed (an app that manages members may call it
   * too). Answers a display name, never contact; undefined for nobody or a blocked member.
   * MemberError 403: not allowed, 429: too many lookups (wait a few minutes).
   */
  lookup(by: { phone?: string; email?: string }): Promise<MemberLookup | undefined>;
  find(by: { phone?: string; email?: string }): Promise<MemberView | undefined>;
  get(id: string): Promise<MemberView | undefined>;
  /** SDK 0.23.0: up to 500 members by id in one call, in the order asked. Ids nobody has are left out. */
  getMany(ids: string[]): Promise<MemberView[]>;
  /** A new member (a phone, an email, or both). The same number or email again answers who they already are. */
  create(input: { phone?: string; email?: string; firstName?: string; nickname?: string }): Promise<{ member: MemberView; created: boolean }>;
  update(id: string, patch: MemberPatch): Promise<MemberView>;
  /**
   * A check-in. A member with a PIN (member.hasPin) needs it: without one this throws
   * MemberError 401, with a wrong one 403, after too many 429. `override`: staff vouch for them.
   * `at` (SDK 0.23.0): when it really happened, for a check-in you took while the box was
   * unreachable and replay now (up to a week back; a member's last visit never moves back).
   */
  recordVisit(id: string, opts?: { pin?: string; override?: boolean; at?: string | number | Date }): Promise<{ member: MemberView; visit: number }>;
  search(query?: MemberQuery, limit?: number): Promise<{ total: number; members: MemberView[] }>;
  remove(id: string): Promise<boolean>;
  list(): Promise<MemberView[]>;
  count(): Promise<number>;
  /** Members you kept yourself before the box did. Safe to run again. */
  import(members: unknown[]): Promise<{ added: number; merged: number; skipped: number }>;
  /** Adds points, or takes them with a negative number (never below zero: MemberError 409). */
  award(id: string, points: number, note?: string): Promise<MemberView>;
  /** Sets or changes the member's PIN (4-8 digits). Changing one needs `currentPin`, or staff's `override`. */
  setPin(id: string, pin: string, opts?: { currentPin?: string; override?: boolean }): Promise<void>;
  clearPin(id: string, opts?: { currentPin?: string; override?: boolean }): Promise<void>;
  /** True when it's their PIN. The box limits guesses (MemberError 429 once locked). */
  checkPin(id: string, pin: string): Promise<boolean>;
  /**
   * A one-time link (10 minutes) that makes the browser that opens it this member's: show
   * it as a QR after a check-in. After that, bg.member(req) knows them in every app.
   */
  linkUrl(id: string, opts?: { next?: string }): Promise<{ url: string; expiresAt: string }>;
}

export interface BarGames {
  readonly gameId: string;
  /** True on a box (core URL and token present). Off a box every call is a no-op. */
  readonly connected: boolean;
  /**
   * SDK 0.10.0: the path prefix this game is served under ("/bingo"), from BG_BASE_PATH (the box)
   * or BASE_PATH (self-hosted behind your own proxy). "" at the root. The proxy strips it, so your
   * routes stay "/api", "/socket.io"…; put it in the HTML you serve with injectBasePath().
   */
  readonly basePath: string;
  venue(): Promise<VenueContext>;
  /**
   * SDK 0.24.0: is the venue open (its business hours, Venue settings) at `at` (default now)?
   * `known: false` off a box, on older boxes, or when the venue hasn't set hours.
   */
  venueOpen(at?: Date | number): Promise<VenueOpenState>;
  /**
   * An absolute link on the venue's address for this game, e.g. publicUrl(`/join/${code}`)
   * for a room QR. On a box it follows the venue's subdomain (also after a rename).
   * Off a box: undefined, so keep building the link the way the game always has.
   */
  publicUrl(path: string): Promise<string | undefined>;
  /** Fire-and-forget; queued and retried briefly if the box is busy. */
  emit<T extends Record<string, unknown>>(event: GameEventInput<T>): void;
  onCommand(name: string, handler: CommandHandler): void;
  /**
   * Handles the standard "create_room" command: create a room with no host phone
   * (kind "venue"), return its code (and optionally a host URL). Throw an Error to
   * refuse; its message is shown to staff. Same as onCommand("create_room", …) with
   * the result wrapped for you.
   */
  onCreateRoom(handler: (args: CreateRoomArgs) => CreatedRoom | Promise<CreatedRoom>): void;
  setStatusProvider(fn: () => GameStatus | Promise<GameStatus>): void;
  /**
   * Casting from the game: the venue TVs a host may put this game on. Off a box, or when
   * the venue hasn't allowed it, `enabled` is false: hide the casting UI.
   */
  displays(): Promise<CastTargets>;
  /**
   * Puts a room's table view on venue TVs. Only call it for a room's host (your own
   * check). The room must be listed by your status provider. `pin`: the venue's TV PIN
   * when `pinRequired`.
   */
  cast(roomCode: string, displayIds: string[], opts?: { pin?: string }): Promise<CastResult>;
  /** Clears TVs that show this game (TVs showing anything else are left alone). */
  stopCast(displayIds: string[], opts?: { pin?: string }): Promise<CastResult>;
  /** Connect/Express-style middleware for the reserved /__bargames/* paths. */
  middleware(): (req: IncomingMessage, res: ServerResponse, next?: Next) => void;
  gateway(req: IncomingMessage): GatewayInfo;
  /**
   * The real player IP, for rate limits and logs. On a box: the gateway's
   * x-bargames-client-ip (LAN players otherwise all share the gateway's address).
   * Off a box: cf-connecting-ip, else the socket address (what the games did before).
   * Works with Express requests and socket.io's socket.request.
   */
  clientIp(req: IncomingMessage): string;
  /**
   * True when the request comes from staff signed in to the venue box's admin (SDK 0.7.0):
   * the box vouches for them, so the game can skip its own admin password. Use it with the
   * game kit: adminRouter({ ..., trusted: (req) => bg.isStaff(req) }). Always false off a box.
   */
  isStaff(req: IncomingMessage): boolean;
  /**
   * True when `password` is the venue box's admin password (SDK 0.8.0), so the game's admin
   * login can accept it too. The box limits wrong guesses itself (per game + client and
   * box-wide); pass the client's IP (bg.clientIp(req)). Always false off a box.
   */
  checkVenuePassword(password: string, clientIp?: string): Promise<boolean>;

  // ---------------------------------------------------------------- SDK 0.35.0: native scenes
  /**
   * Answers a scene request (manifest routes.scene): JSON with an ETag, or 304 when the TV
   * already has this one. Countdowns given as `endsAt` go out as the seconds left now, and
   * don't change the tag while they run. Works off a box too.
   */
  sendScene(req: IncomingMessage, res: ServerResponse, doc: SceneDocument): void;
  /**
   * The scene changed (a score, a buzz, a new slide): TVs showing it fetch it now instead of
   * at their next refresh. `room`: only that room's TVs. Cheap to call often; no-op off a box.
   */
  sceneChanged(o?: { room?: string }): Promise<void>;

  // ---------------------------------------------------------------- SDK 0.9.0
  /** Staff should look at these (shown on the box's Tonight page). Pass [] to clear. No-op off a box. */
  setAttention(items: AttentionItem[]): Promise<void>;
  /** "Trivia starts in 5:00" on phones, the games list and idle TVs. One per venue; a new one replaces it. */
  startCountdown(c: { label: string; minutes: number; roomCode?: string }): Promise<Countdown | undefined>;
  /** Ends this game's countdown early. */
  clearCountdown(): Promise<void>;
  /** A finished game's results: feeds the venue's leaderboards (and, later, rewards). Also emits "game_result". */
  reportResults(r: GameResult): Promise<void>;
  /**
   * SDK 0.21.0 (apps with "results": { "read": true } in bargames.json): the results games
   * reported, oldest first: every game's, or one game's; since a time (default: the last 30
   * days, all the box keeps). Player names and scores only. [] off a box or without the manifest's OK.
   */
  results(opts?: { gameId?: string; since?: Date | string }): Promise<ResultRecord[]>;
  /**
   * SDK 0.21.0: handles "approve_item" and "hide_item" for the review list in your status
   * (RoomSummary.review). `approve` false = hide it. Throw an Error to refuse; staff see its
   * message. Declare both commands in bargames.json.
   */
  onReview(handler: (roomCode: string, itemId: string, approve: boolean) => void | Promise<void>): void;
  /** STUB (planned): the venue profile of the player behind this request. Always undefined for now. */
  profile(req: IncomingMessage): Promise<PlayerProfile | undefined>;
  /**
   * SDK 0.13.0: the box's sound outputs (needs "audio": { "play": true } in bargames.json).
   * [] off a box or without it. Same as bg.audio.outputs(), without the errors.
   */
  audioOutputs(): Promise<AudioOutput[]>;
  /**
   * SDK 0.13.0: plays a sound from your own server (`sound` is its path, "/sounds/ding.mp3")
   * on an output (default: the venue's default). Never throws: { ok: false, reason } off a
   * box ("standalone"), without the manifest's audio.play ("not-allowed"), or when the box
   * can't ("busy", "error"). For music and anything you need to follow, use bg.audio.
   */
  playSound(sound: string, opts?: { outputId?: string }): Promise<{ ok: boolean; reason?: string; message?: string; sessionId?: string }>;
  /** SDK 0.13.0: play, pause and follow audio on the box's outputs (see "@bargames/sdk/audio"). */
  audio: Audio;
  /** SDK 0.28.0: live captions on the venue's TVs (manifest captions.show; see "@bargames/sdk/audio"). */
  captions: Captions;
  /**
   * SDK 0.15.0: tournaments (apps with "tournaments": true in bargames.json). Start a bracket
   * match in a compatible game and hear its result. Off a box: games() is [], the rest throws.
   */
  matches: {
    /** Games that can play matches (they declare "matches"), with how many players. */
    games(): Promise<MatchGame[]>;
    /** Asks the game for a room for this match (and puts it on TVs when displayIds is set). */
    start(m: MatchStart): Promise<MatchRecord>;
    /** The match as the box knows it (playing, done with its result, or cancelled). */
    get(matchId: string): Promise<MatchRecord | undefined>;
    /**
     * Called when a match ends (done, or cancelled: its room closed without a result). The box
     * sends the standard "match_result" command; this registers the handler. Declare
     * "match_result" in bargames.json "commands".
     */
    onResult(fn: (match: MatchRecord) => void | Promise<void>): void;
  };
  /**
   * SDK 0.16.0: the guest (host or co-host) behind this request, when staff gave them your
   * app's controls with a guest link (declare "guests" in bargames.json). Guests aren't
   * staff: let them run things, keep settings for bg.isStaff. Undefined off a box.
   */
  guest(req: IncomingMessage): GuestInfo | undefined;
  /**
   * SDK 0.20.0 (box 0.31.0): the box's own screen behind this request (a screen plugged into
   * the box, showing your page), so a kiosk page can trust it without a setup step. The
   * box's browser carries a signed cookie the gateway checks; anyone else's request has no
   * screen. Undefined off a box, and on boxes before 0.31.0.
   */
  screen(req: IncomingMessage): ScreenInfo | undefined;
  /**
   * SDK 0.22.0 (box 0.33.0, manifest "members": { "read": true }): the member whose browser
   * this is, or undefined (not a member, a blocked one, off a box, an older box). Members
   * are optional: a visitor with none plays as before. You get what's meant to be shown: a
   * display name (their nickname, else handle, else first name), handle, avatar, and
   * whether they checked in today. Never a number or an email. Cached for 30 s.
   */
  member(req: IncomingMessage): Promise<MemberPublic | undefined>;
  /** The same lookup by id (a member you stored earlier: a league entry). */
  describeMember(memberId: string): Promise<MemberPublic | undefined>;
  /**
   * SDK 0.22.0: where a visitor who isn't a member yet finds out how to become one (a page
   * on the venue's address; today: "check in, then scan the code"). `next`: a path in your
   * app to come back to. Undefined off a box.
   */
  memberSignInUrl(next?: string): Promise<string | undefined>;
  /**
   * SDK 0.22.0: true when the visitor is at the venue (its network, its public address, a
   * whitelisted one); false when open mode or the PIN let them in from elsewhere. Undefined
   * off a box and on older boxes. An app that's only for people there declares
   * "onSite": true instead and the box enforces it.
   */
  onSite(req: IncomingMessage): boolean | undefined;
  /**
   * SDK 0.24.0: how the box knows the visitor is at the venue: "local" (a private address:
   * the venue LAN), "venue-ip" (the venue's public address: its Wi-Fi through the tunnel) or
   * "whitelist" (an address staff let in, which may not be the venue). Undefined when
   * onSite(req) isn't true. Strict check-in: accept "local" and "venue-ip" only.
   */
  onSiteVia(req: IncomingMessage): "local" | "venue-ip" | "whitelist" | undefined;
  /** SDK 0.22.0: the venue's members (manifest "members": { "manage": true }, approved by the venue). */
  members: MembersApi;
  /** SDK 0.16.0: your app's guest links. Off a box: list() is [], the rest throws. */
  guests: {
    /** Guest hosts and co-hosts whose links are still good. */
    list(): Promise<GuestLinkInfo[]>;
    /**
     * A guest host adds a co-host (the request's guest must be a host). Needs manifest
     * guests.cohosts and the venue's OK for your app (box admin → the app → Guest hosts).
     * Show the returned url as a QR to the co-host only. It ends with the host's link.
     */
    addCohost(req: IncomingMessage, label: string): Promise<GuestCohostResult>;
    /** End a guest's link now (a host removing a co-host; "I'm done"). */
    revoke(id: string): Promise<void>;
  };
  /**
   * SDK 0.13.0: true when this request comes from the box itself (it carries your
   * BG_GAME_TOKEN), e.g. the box fetching the audio you asked it to play. Always false off a box.
   */
  fromBox(req: IncomingMessage): boolean;
  /** Media providers: every venue TV (not gated by "casting from games"). [] off a box or without manifest media. */
  tvs(): Promise<BoxTv[]>;
  /** Media providers: start a TV app (one of manifest media.launch) on one of your target displays. Returns once accepted. */
  launchApp(displayId: string, app: string): Promise<LaunchResult>;
  /**
   * SDK 0.17.0 (manifest "video": { "play": true }): hands a TV a video link that it plays
   * itself, streaming straight from the link's server. TVs that can: bg.tvs() entries with
   * `video`. The box never logs or stores the link. Off a box: { ok: false, reason: "unsupported" }.
   */
  playVideo(displayId: string, video: VideoRequest): Promise<VideoResult>;
  videoControl(displayId: string, action: VideoAction): Promise<VideoResult>;
  /** What the TV's player is doing. Poll it (every few seconds) while a video plays. */
  videoStatus(displayId: string): Promise<VideoStatus>;
  /** media_list: your lists and plans. */
  onMediaList(fn: () => MediaItem[] | Promise<MediaItem[]>): void;
  /** media_play: answer within ~3 s; return pending: true while a TV app starts. */
  onMediaPlay(fn: (args: MediaPlayArgs) => MediaPlayResult | Promise<MediaPlayResult>): void;
  /** media_stop: pause and clear the queue on one TV. */
  onMediaStop(fn: (args: { displayId: string }) => { ok: boolean; message?: string } | Promise<{ ok: boolean; message?: string }>): void;
  /** Flush queued events (call on shutdown). */
  flush(): Promise<void>;
}

export function createBarGames(opts: BarGamesOptions = {}): BarGames {
  const gameId = process.env[ENV.gameId] || opts.gameId || "game";
  const defaultName = opts.defaultName ?? gameId;
  const coreUrl = (opts.coreUrl ?? process.env[ENV.coreUrl] ?? "").replace(/\/$/, "");
  const token = opts.token ?? process.env[ENV.token] ?? "";
  const connected = Boolean(coreUrl && token);
  const doFetch = opts.fetch ?? fetch;
  const ttl = opts.venueTtlMs ?? 30_000;
  const log = opts.log ?? ((msg: string, extra?: unknown) => console.warn(`[bargames] ${msg}`, extra ?? ""));

  const commands = new Map<string, CommandHandler>();
  let statusProvider: (() => GameStatus | Promise<GameStatus>) | undefined;
  let cached: { ctx: VenueContext; at: number } | undefined;
  let inflight: Promise<VenueContext> | undefined;

  const auth = { authorization: `Bearer ${token}` };
  const audio = createAudio({ coreUrl, token, fetch: doFetch });
  const captions = createCaptions({ coreUrl, token, fetch: doFetch });
  const basePath = basePathFromEnv();
  const rawBase = process.env[ENV.basePath] || process.env.BASE_PATH;
  // Git Bash turns "/bingo" into "C:/Program Files/Git/bingo"; say so instead of running at the root.
  if (rawBase && rawBase !== "/" && !basePath) log(`ignoring base path "${rawBase}" (not like "/my-game"; in Git Bash set MSYS_NO_PATHCONV=1). Serving at the root.`);

  async function venue(): Promise<VenueContext> {
    if (!connected) return standaloneContext(gameId, defaultName);
    if (cached && Date.now() - cached.at < ttl) return cached.ctx;
    inflight ??= (async () => {
      try {
        const res = await doFetch(`${coreUrl}/internal/venue`, { headers: auth });
        if (!res.ok) throw new Error(`venue ${res.status}`);
        const ctx = (await res.json()) as VenueContext;
        cached = { ctx, at: Date.now() };
        return ctx;
      } catch (err) {
        log("venue fetch failed; using last known or defaults", String(err));
        return cached?.ctx ?? standaloneContext(gameId, defaultName);
      } finally {
        inflight = undefined;
      }
    })();
    return inflight;
  }

  // Bounded queue so a down core never grows memory.
  const queue: BarGamesEvent[] = [];
  const MAX_QUEUE = 200;
  let draining: Promise<void> | undefined;

  async function drain(): Promise<void> {
    while (queue.length) {
      const evt = queue[0];
      let attempt = 0;
      for (;;) {
        try {
          const res = await doFetch(`${coreUrl}/internal/events`, {
            method: "POST",
            headers: { ...auth, "content-type": "application/json" },
            body: JSON.stringify(evt),
          });
          if (res.ok || (res.status >= 400 && res.status < 500)) break; // 4xx: drop, retrying won't help
          throw new Error(`events ${res.status}`);
        } catch (err) {
          if (++attempt >= 3) {
            log("dropping event after retries", { type: evt.type, err: String(err) });
            break;
          }
          await new Promise((r) => setTimeout(r, 250 * attempt));
        }
      }
      queue.shift();
    }
  }

  function emit<T extends Record<string, unknown>>(event: GameEventInput<T>): void {
    if (!connected) return;
    const evt = { ...event, gameId, at: new Date().toISOString() } as BarGamesEvent;
    // SDK 0.21.0: a burst of players_changed for one room (a lobby filling up) collapses to
    // the newest while it waits behind the event being sent. Order with other events is kept:
    // only the last one in line is replaced.
    const last = queue.length > (draining ? 1 : 0) ? queue[queue.length - 1] : undefined;
    if (evt.type === "players_changed" && last?.type === "players_changed" && last.roomCode === evt.roomCode) queue[queue.length - 1] = evt;
    else {
      if (queue.length >= MAX_QUEUE) queue.shift();
      queue.push(evt);
    }
    draining ??= drain().finally(() => (draining = undefined));
  }

  // ---- SDK 0.22.0: members
  const memberCache = new Map<string, { at: number; value: MemberPublic | undefined }>();
  async function describeMember(memberId: string): Promise<MemberPublic | undefined> {
    if (!connected || !isMemberId(memberId)) return undefined;
    const hit = memberCache.get(memberId);
    if (hit && Date.now() - hit.at < 30_000) return hit.value;
    const r = await core("GET", `${MEMBER_PATHS.public}?id=${memberId}`).catch(() => undefined);
    // Unknown (the box didn't answer): don't cache, and don't call them a member.
    if (!r || (!r.ok && r.status !== 404)) return undefined;
    const value = r.ok ? ((await r.json()) as MemberPublic) : undefined;
    if (memberCache.size > 2000) memberCache.clear();
    memberCache.set(memberId, { at: Date.now(), value });
    return value;
  }
  /** A members call: the body on success, a MemberError with the box's status and words otherwise. */
  async function mcall<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (!connected) throw new MemberError(503, "not running on a Bar Games box");
    const r = await core(method, path, body);
    const data = (await r.json().catch(() => ({}))) as T & { error?: string };
    if (!r.ok) throw new MemberError(r.status, data.error ?? `HTTP ${r.status}`);
    return data;
  }
  const forget = (id: string) => memberCache.delete(id);
  const members: MembersApi = {
    async access() {
      if (!connected) return { read: false, manage: false, points: false, lookup: false, box: "none" };
      const r = await core("GET", MEMBER_PATHS.access).catch(() => undefined);
      const a = r?.ok ? ((await r.json().catch(() => undefined)) as { read?: boolean; manage?: boolean; points?: boolean; lookup?: boolean } | undefined) : undefined;
      return a ? { read: Boolean(a.read), manage: Boolean(a.manage), points: Boolean(a.points), lookup: Boolean(a.lookup), box: "ok" } : { read: false, manage: false, points: false, lookup: false, box: "unreachable" };
    },
    awardPoints: (memberId, points, note) => (forget(memberId), mcall<{ memberId: string; points: number; added: number }>("POST", MEMBER_PATHS.award, { memberId, points, ...(note ? { note } : {}) })),
    lookup: async (by) => (await mcall<{ member: MemberLookup | null }>("POST", MEMBER_PATHS.lookup, by)).member ?? undefined,
    async pointsOf(memberId) {
      try {
        return (await mcall<{ points: number }>("GET", `${MEMBER_PATHS.award}?id=${encodeURIComponent(memberId)}`)).points;
      } catch (err) {
        if (err instanceof MemberError && err.status === 404) return undefined;
        throw err;
      }
    },
    find: async (by) => (await mcall<{ member: MemberView | null }>("POST", MEMBER_PATHS.find, by)).member ?? undefined,
    async get(id) {
      try {
        return (await mcall<{ member: MemberView }>("GET", MEMBER_PATHS.one(id))).member;
      } catch (err) {
        if (err instanceof MemberError && err.status === 404) return undefined;
        throw err;
      }
    },
    create: (input) => mcall<{ member: MemberView; created: boolean }>("POST", MEMBER_PATHS.list, input),
    update: async (id, patch) => (forget(id), (await mcall<{ member: MemberView }>("PATCH", MEMBER_PATHS.one(id), patch)).member),
    getMany: async (ids) => (ids.length ? (await mcall<{ members: MemberView[] }>("POST", MEMBER_PATHS.many, { ids })).members : []),
    recordVisit: (id, o = {}) => (forget(id), mcall<{ member: MemberView; visit: number }>("POST", MEMBER_PATHS.visit(id), { ...o, ...(o.at instanceof Date ? { at: o.at.toISOString() } : {}) })),
    search: (query = {}, limit = 50) => mcall<{ total: number; members: MemberView[] }>("POST", MEMBER_PATHS.search, { ...query, limit }),
    remove: async (id) => (forget(id), (await mcall<{ ok: boolean }>("DELETE", MEMBER_PATHS.one(id))).ok),
    list: async () => (await mcall<{ members: MemberView[] }>("GET", MEMBER_PATHS.list)).members,
    count: async () => (await mcall<{ count: number }>("GET", MEMBER_PATHS.count)).count,
    import: (list) => mcall<{ added: number; merged: number; skipped: number }>("POST", MEMBER_PATHS.import, { members: list }),
    award: async (id, points, note) => (await mcall<{ member: MemberView }>("POST", MEMBER_PATHS.points(id), { points, note })).member,
    setPin: async (id, pin, o = {}) => void (await mcall("PUT", MEMBER_PATHS.pin(id), { pin, ...o })),
    clearPin: async (id, o = {}) => void (await mcall("DELETE", MEMBER_PATHS.pin(id), o)),
    checkPin: async (id, pin) => (await mcall<{ ok: boolean }>("POST", MEMBER_PATHS.pin(id), { pin })).ok,
    linkUrl: (id, o = {}) => mcall<{ url: string; expiresAt: string }>("POST", MEMBER_PATHS.link(id), o),
  };

  function authorized(req: IncomingMessage): boolean {
    if (!connected) return false;
    const got = Buffer.from(String(req.headers.authorization ?? ""));
    const want = Buffer.from(`Bearer ${token}`);
    return got.length === want.length && timingSafeEqual(got, want);
  }

  function send(res: ServerResponse, status: number, body: unknown, type = "application/json", cors = false): void {
    const payload = type === "application/json" ? JSON.stringify(body) : String(body);
    res.writeHead(status, {
      "content-type": `${type}; charset=utf-8`,
      "cache-control": "no-store",
      // venue.json / theme.css are public branding; CORS lets a dev client on another port read them.
      ...(cors ? { "access-control-allow-origin": "*" } : {}),
    });
    res.end(payload);
  }

  async function readJson(req: IncomingMessage): Promise<unknown> {
    // Express' json() may have parsed it already.
    const pre = (req as IncomingMessage & { body?: unknown }).body;
    if (pre !== undefined && typeof pre === "object") return pre;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > 64 * 1024) throw new Error("body too large");
      chunks.push(c as Buffer);
    }
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
  }

  function middleware() {
    return (req: IncomingMessage, res: ServerResponse, next?: Next) => {
      const path = (req.url ?? "/").split("?")[0];
      if (!path.startsWith("/__bargames/")) return next ? next() : send(res, 404, { error: "not found" });
      void (async () => {
        try {
          if (path === PATHS.venue && req.method === "GET") return send(res, 200, await venue(), "application/json", true);
          if (path === PATHS.themeCss && req.method === "GET") return send(res, 200, themeToCss((await venue()).game.theme), "text/css", true);
          if (path === PATHS.status && req.method === "GET") {
            if (!authorized(req)) return send(res, 401, { error: "unauthorized" });
            return send(res, 200, statusProvider ? await statusProvider() : { rooms: [] });
          }
          if (path === PATHS.command && req.method === "POST") {
            if (!authorized(req)) return send(res, 401, { error: "unauthorized" });
            const body = (await readJson(req)) as CommandRequest;
            const handler = typeof body?.command === "string" ? commands.get(body.command) : undefined;
            if (!handler) return send(res, 404, { ok: false, message: `unknown command: ${String(body?.command)}` });
            return send(res, 200, await handler(body));
          }
          return send(res, 404, { error: "not found" });
        } catch (err) {
          log("middleware error", String(err));
          if (!res.headersSent) send(res, 500, { ok: false, message: "internal error" });
        }
      })();
    };
  }

  function gateway(req: IncomingMessage): GatewayInfo {
    const h = req.headers;
    // Only trust gateway headers on a box; standalone, anyone could send them.
    const viaGateway = connected && h[HEADERS.via] === "1";
    const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
    return {
      viaGateway,
      clientIp: viaGateway ? first(h[HEADERS.clientIp]) : (first(h["cf-connecting-ip"]) ?? req.socket?.remoteAddress),
      access: viaGateway ? (first(h[HEADERS.access]) as AccessReason | undefined) : undefined,
      staff: viaGateway && first(h[HEADERS.staff]) === "1",
      ...(viaGateway && guestOf(first(h[HEADERS.guest]), first(h[HEADERS.guestRole]), first(h[HEADERS.guestName]))),
      ...(viaGateway && screenOf(first(h[HEADERS.screen]), first(h[HEADERS.screenName]), first(h[HEADERS.screenTouch]), first(h[HEADERS.screenView]))),
      ...(viaGateway && isMemberId(first(h[HEADERS.member])) ? { memberId: first(h[HEADERS.member]) } : {}),
      ...(viaGateway && first(h[HEADERS.onSite]) !== undefined ? { onSite: first(h[HEADERS.onSite]) === "1" } : {}),
    };
  }

  function screenOf(id: string | undefined, name: string | undefined, touch: string | undefined, view?: string): { screen?: ScreenInfo } {
    if (!id) return {};
    let decoded = "";
    try {
      decoded = decodeURIComponent(name ?? "");
    } catch {
      decoded = name ?? "";
    }
    return { screen: { id, name: decoded || id, touch: touch === "1", ...(view && /^[a-z0-9][a-z0-9-]{0,31}$/.test(view) ? { view } : {}) } };
  }

  function guestOf(id: string | undefined, role: string | undefined, name: string | undefined): { guest?: GuestInfo } {
    if (!id || (role !== "host" && role !== "cohost")) return {};
    let decoded = "";
    try {
      decoded = decodeURIComponent(name ?? "");
    } catch {
      decoded = name ?? "";
    }
    return { guest: { id, role: role as GuestRole, name: decoded || "Guest" } };
  }

  function core(method: string, p: string, body?: unknown): Promise<Response> {
    return doFetch(`${coreUrl}${p}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
  }

  async function castCall(p: string, body: unknown): Promise<CastResult> {
    if (!connected) return { ok: false, message: "not running on a Bar Games box" };
    try {
      const r = await core("POST", p, body);
      const json = (await r.json().catch(() => ({}))) as CastResult & { error?: string };
      return r.ok ? json : { ok: false, message: json.message ?? json.error ?? `HTTP ${r.status}` };
    } catch (err) {
      return { ok: false, message: `box unreachable: ${String(err)}` };
    }
  }

  return {
    gameId,
    connected,
    basePath,
    venue,
    publicUrl: async (path) => {
      if (!connected) return undefined;
      const base = (await venue()).game.publicUrl;
      return base ? joinUrl(base, path) : undefined;
    },
    emit,
    onCommand: (name, handler) => void commands.set(name, handler),
    displays: async () => {
      const off: CastTargets = { enabled: false, pinRequired: false, displays: [] };
      if (!connected) return off;
      const r = await core("GET", "/internal/displays").catch(() => undefined);
      return r?.ok ? ((await r.json()) as CastTargets) : off;
    },
    cast: (roomCode, displayIds, opts) => castCall("/internal/cast", { roomCode, displayIds, pin: opts?.pin }),
    stopCast: (displayIds, opts) => castCall("/internal/cast/stop", { displayIds, pin: opts?.pin }),
    onCreateRoom: (handler) =>
      void commands.set("create_room", async ({ args }) => {
        const a = (args ?? {}) as Partial<CreateRoomArgs>;
        try {
          const room = await handler({
            kind: a.kind ?? "venue",
            purpose: a.purpose,
            title: typeof a.title === "string" ? a.title : undefined,
            ...(a.firstJoinerHosts === true ? { firstJoinerHosts: true } : {}),
            // SDK 0.23.1: these two were dropped here (0.15.0 and 0.21.0), so a game using
            // onCreateRoom never saw the preset staff picked or the bracket match.
            ...(typeof a.preset === "string" && a.preset ? { preset: a.preset } : {}),
            ...(a.match && typeof a.match === "object" ? { match: a.match } : {}),
          });
          if (!room || typeof room.roomCode !== "string" || !room.roomCode) return { ok: false, message: "create_room handler returned no roomCode" };
          return { ok: true, data: room };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      }),
    setStatusProvider: (fn) => void (statusProvider = fn),
    middleware,
    gateway,
    clientIp: (req) => gateway(req).clientIp ?? "unknown",
    isStaff: (req) => gateway(req).staff,
    async checkVenuePassword(password, clientIp) {
      if (!connected || typeof password !== "string" || !password) return false;
      try {
        const r = await core("POST", "/internal/venue-password", { password, clientIp });
        return r.ok && ((await r.json()) as { ok?: boolean }).ok === true;
      } catch {
        return false;
      }
    },
    sendScene(_req, res, doc) {
      const tag = sceneEtag(doc);
      res.setHeader("ETag", tag);
      res.setHeader("Cache-Control", "no-cache");
      const had = _req.headers["if-none-match"];
      if (typeof had === "string" && had.split(",").some((t) => t.trim().replace(/^W\//, "") === tag)) {
        res.statusCode = 304;
        return void res.end();
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify(sceneForWire(doc)));
    },
    async sceneChanged(o) {
      if (!connected) return;
      await core("POST", SCENE_CHANGED_PATH, o?.room ? { room: String(o.room).slice(0, 40) } : {}).catch(() => undefined);
    },
    async setAttention(items) {
      if (!connected) return;
      const clean = (Array.isArray(items) ? items : []).slice(0, 20).map((i) => ({ level: i.level, message: String(i.message).slice(0, 200), ...(i.actionPath ? { actionPath: i.actionPath } : {}), ...(typeof i.count === "number" && Number.isInteger(i.count) && i.count >= 1 && i.count <= 9999 ? { count: i.count } : {}) }));
      await core("POST", "/internal/attention", { items: clean }).catch(() => undefined);
    },
    async startCountdown(c) {
      if (!connected) return undefined;
      const r = await core("POST", "/internal/countdown", c).catch(() => undefined);
      return r?.ok ? ((await r.json()) as Countdown) : undefined;
    },
    async clearCountdown() {
      if (connected) await core("DELETE", "/internal/countdown").catch(() => undefined);
    },
    async reportResults(r) {
      if (!connected) return;
      emit({ type: "game_result", roomCode: r.roomCode, data: r as unknown as Record<string, unknown> });
      await core("POST", "/internal/results", r).catch(() => undefined);
    },
    async results(o = {}) {
      if (!connected) return [];
      const q = new URLSearchParams();
      if (o.gameId) q.set("gameId", o.gameId);
      if (o.since) q.set("since", o.since instanceof Date ? o.since.toISOString() : o.since);
      const r = await core("GET", `/internal/results${q.size ? `?${q}` : ""}`).catch(() => undefined);
      return r?.ok ? (((await r.json()) as { results?: ResultRecord[] }).results ?? []) : [];
    },
    onReview(handler) {
      for (const [name, approve] of [["approve_item", true], ["hide_item", false]] as const) {
        commands.set(name, async ({ roomCode, args }) => {
          const itemId = (args as Partial<ReviewArgs> | undefined)?.itemId;
          if (!roomCode || typeof itemId !== "string" || !itemId) return { ok: false, message: `${name} needs roomCode and args.itemId` };
          try {
            await handler(roomCode, itemId, approve);
            return { ok: true };
          } catch (err) {
            return { ok: false, message: err instanceof Error ? err.message : String(err) };
          }
        });
      }
    },
    profile: async () => undefined,
    audio,
    captions,
    matches: {
      async games() {
        if (!connected) return [];
        const r = await core("GET", MATCH_PATHS.games).catch(() => undefined);
        return r?.ok ? ((await r.json()) as MatchGame[]) : [];
      },
      async start(m) {
        if (!connected) throw new Error("not running on a Bar Games box");
        const r = await core("POST", MATCH_PATHS.start, m);
        const body = (await r.json().catch(() => ({}))) as MatchRecord & { error?: string };
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        return body;
      },
      async get(matchId) {
        if (!connected) return undefined;
        const r = await core("GET", MATCH_PATHS.one(matchId)).catch(() => undefined);
        return r?.ok ? ((await r.json()) as MatchRecord) : undefined;
      },
      onResult(fn) {
        commands.set("match_result", async ({ args }) => {
          const match = (args as { match?: MatchRecord } | undefined)?.match;
          if (!match?.matchId) return { ok: false, message: "match_result needs args.match" };
          await fn(match);
          return { ok: true };
        });
      },
    },
    guest: (req) => gateway(req).guest,
    screen: (req) => gateway(req).screen,
    member: async (req) => {
      const id = gateway(req).memberId;
      return id ? describeMember(id) : undefined;
    },
    describeMember,
    async memberSignInUrl(next) {
      if (!connected) return undefined;
      const base = (await venue()).game.publicUrl;
      if (!base) return undefined;
      const to = typeof next === "string" && next.startsWith("/") && !next.startsWith("//") ? `?next=${encodeURIComponent(next)}` : "";
      return `${base.replace(/\/$/, "")}${PATHS.member}${to}`;
    },
    onSite: (req) => gateway(req).onSite,
    onSiteVia: (req) => {
      const g = gateway(req);
      return g.onSite && (g.access === "local" || g.access === "venue-ip" || g.access === "whitelist") ? g.access : undefined;
    },
    venueOpen: async (at) => {
      const ctx = await venue();
      return ctx.standalone ? { known: false, open: false } : venueOpen(ctx.venue, at);
    },
    members,
    guests: {
      async list() {
        if (!connected) return [];
        const r = await core("GET", GUEST_PATHS.list).catch(() => undefined);
        return r?.ok ? ((await r.json()) as GuestLinkInfo[]) : [];
      },
      async addCohost(req, label) {
        if (!connected) throw new Error("not running on a Bar Games box");
        const g = gateway(req).guest;
        if (!g) throw new Error("only a guest host can add a co-host");
        const r = await core("POST", GUEST_PATHS.cohost, { guestId: g.id, label });
        const body = (await r.json().catch(() => ({}))) as GuestCohostResult & { error?: string };
        if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
        return body;
      },
      async revoke(id) {
        if (!connected) throw new Error("not running on a Bar Games box");
        const r = await core("DELETE", GUEST_PATHS.one(id));
        if (!r.ok && r.status !== 404) throw new Error(`HTTP ${r.status}`);
      },
    },
    fromBox: (req) => authorized(req),
    audioOutputs: async () => (connected ? audio.outputs().catch(() => []) : []),
    async playSound(sound, o) {
      if (!connected) return { ok: false, reason: "standalone" };
      try {
        const s = await audio.play({ path: sound, output: o?.outputId });
        return { ok: true, sessionId: s.id };
      } catch (err) {
        const status = err instanceof AudioError ? err.status : 0;
        return { ok: false, reason: status === 403 ? "not-allowed" : status === 409 ? "busy" : "error", message: (err as Error).message };
      }
    },
    async tvs() {
      if (!connected) return [];
      const r = await core("GET", "/internal/tvs").catch(() => undefined);
      return r?.ok ? ((await r.json()) as { tvs: BoxTv[] }).tvs : [];
    },
    async launchApp(displayId, app) {
      if (!connected) return { ok: false, reason: "unsupported", message: "not running on a Bar Games box" };
      try {
        const r = await core("POST", "/internal/launch-app", { displayId, app });
        return (await r.json()) as LaunchResult;
      } catch (err) {
        return { ok: false, reason: "error", message: String(err) };
      }
    },
    async playVideo(displayId, video) {
      if (!connected) return { ok: false, reason: "unsupported", message: "not running on a Bar Games box" };
      try {
        const r = await core("POST", "/internal/video/play", { displayId, ...video });
        return (await r.json()) as VideoResult;
      } catch (err) {
        return { ok: false, reason: "error", message: String(err) };
      }
    },
    async videoControl(displayId, action) {
      if (!connected) return { ok: false, reason: "unsupported", message: "not running on a Bar Games box" };
      try {
        const r = await core("POST", "/internal/video/control", { displayId, ...(typeof action === "object" ? action : { action }) });
        return (await r.json()) as VideoResult;
      } catch (err) {
        return { ok: false, reason: "error", message: String(err) };
      }
    },
    async videoStatus(displayId) {
      if (!connected) return { state: "stopped" };
      try {
        const r = await core("GET", "/internal/video/status?displayId=" + encodeURIComponent(displayId));
        return (await r.json()) as VideoStatus;
      } catch (err) {
        return { state: "error", message: String(err) };
      }
    },
    onMediaList: (fn) => void commands.set("media_list", async () => ({ ok: true, data: { items: await fn() } })),
    onMediaPlay: (fn) =>
      void commands.set("media_play", async ({ args }) => {
        const a = (args ?? {}) as Partial<MediaPlayArgs>;
        if (typeof a.itemId !== "string" || !a.itemId) return { ok: false, message: "itemId required" };
        const r = await fn({ itemId: a.itemId, displayId: typeof a.displayId === "string" ? a.displayId : undefined, takeBack: a.takeBack === true });
        return { ok: r.ok, message: r.message, data: r };
      }),
    onMediaStop: (fn) =>
      void commands.set("media_stop", async ({ args }) => {
        const displayId = (args as { displayId?: unknown } | undefined)?.displayId;
        if (typeof displayId !== "string" || !displayId) return { ok: false, message: "displayId required" };
        return fn({ displayId });
      }),
    flush: async () => {
      await draining;
    },
  };
}

export type {
  AttentionItem,
  AudioOutput,
  BoxTv,
  BoxTvVideo,
  VideoTrack,
  VideoTracks,
  VideoRemote,
  CastDisplay,
  CastResult,
  CastTargets,
  ClaimArgs,
  CommandRequest,
  CommandResult,
  Countdown,
  CreateRoomArgs,
  CreatedRoom,
  GameEventInput,
  GameResult,
  GameStatus,
  LaunchResult,
  VideoAction,
  VideoRequest,
  VideoResult,
  VideoStatus,
  MediaItem,
  MediaPlayArgs,
  MediaPlayResult,
  MediaTarget,
  PendingClaim,
  PlayerProfile,
  RoomSummary,
  VenueContext,
} from "./protocol.js";

// SDK 0.13.0: audio on the box's outputs.
export { AudioError, AudioUnavailable, createAudio, createCaptions, type Audio, type Captions, type Listen, type ListenEnd } from "./audio.js";
export type { AudioEndReason, AudioInput, AudioPlayOptions, AudioSession, AudioSessionState, CaptionFrame, CaptionResult, CaptionShowOptions, CaptionStyle, CaptionsSwitchArgs, CaptionTarget, ListenEndReason, ListenOptions, ListenSession } from "./protocol.js";

// SDK 0.10.0: running under a path prefix (see base.ts).
export { BASE_META, basePathFromEnv, injectBasePath, joinUrl, normalizeBasePath, shortAddress } from "./base.js";
