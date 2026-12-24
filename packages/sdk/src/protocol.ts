// The contract between a game and the Bar Games box. Everything here is plain data,
// safe to import from browser code, Node code, and the box itself.

import type { DeviceSet } from "./devices.js";
import type { SpecialHours, VenueHours } from "./hours.js";

export const SDK_VERSION = "0.35.0";

/** SDK 0.35.0: an app says its scene changed ({ room? }); box 0.54.0. */
export const SCENE_CHANGED_PATH = "/internal/scene/changed";
/** Bumped only on breaking changes to VenueContext, events or commands. */
export const PROTOCOL_VERSION = 1;

/**
 * How deeply a game integrates (declared in bargames.json as sdk.level).
 * 0 hosted · 1 branded · 2 connected (events) · 3 controllable (commands)
 */
export type IntegrationLevel = 0 | 1 | 2 | 3;

/**
 * venue:   run by the venue (host / iPad / schedule), shown on the venue's TVs
 * patron:  started by a guest from the landing page; phones or a claimed TV
 * private: a booked party; assigned TVs
 */
export type SessionKind = "venue" | "patron" | "private";
export const SESSION_KINDS: readonly SessionKind[] = ["venue", "patron", "private"];

// ---------------------------------------------------------------- branding

export interface ThemeColors {
  background: string;
  surface: string;
  text: string;
  primary: string;
  accent: string;
  /** Text on the primary color (SDK 0.5.0+). Absent: pick #111 or #fff by contrast; themeCssVars does. */
  onPrimary?: string;
}

export interface VenueTheme {
  colors: ThemeColors;
  /** CSS font-family stack. */
  font?: string;
  /** Corner radius in px. */
  radius?: number;
  logoUrl?: string;
  /** Logo for dark backgrounds, if different. */
  logoDarkUrl?: string;
}

export interface WifiInfo {
  ssid: string;
  password?: string;
  security?: "WPA" | "WEP" | "nopass";
}

export interface VenueInfo {
  name: string;
  theme: VenueTheme;
  wifi?: WifiInfo;
  /** The venue's games list (landing page), e.g. https://play.example.com */
  playUrl?: string;
  /**
   * SDK 0.13.2 (box 0.15.6): short room links work: playUrl + "/" + a room code
   * (https://play.example.com/AB12) opens that room's join page, for rooms whose status has
   * a joinPath. Use joinDisplay(ctx, path, code).roomShort to print it.
   */
  roomLinks?: boolean;
  /** SDK 0.11.0: the box admin's address (e.g. https://play.example.com/admin), for a "Box admin" link on staff pages. */
  adminUrl?: string;
  /** Every game that's on tonight, this one included (SDK 0.4.0+ boxes). */
  games?: VenueGameLink[];
  /** A message from the staff for every game page ("Last call at 1:30"), if one is up. */
  announcement?: Announcement;
  /** Apps on the box (menus, signage…): not games, listed apart (SDK 0.6.0+). */
  apps?: VenueGameLink[];
  /** @deprecated SDK 0.5.0 name for `apps` (same list). */
  modules?: VenueGameLink[];
  /** Where the venue is, if the staff set it (weather, sunset times). SDK 0.5.0+. */
  location?: VenueLocation;
  /** The venue's IANA time zone, e.g. "America/New_York". SDK 0.5.0+. */
  timezone?: string;
  /** Units the venue prefers. SDK 0.5.0+. */
  units?: "imperial" | "metric";
  /** SDK 0.20.0: the venue's country, an ISO 3166-1 code like "US" (phone numbers, formats). */
  country?: string;
  /**
   * SDK 0.21.0: what the venue allows on its screens. "family": keep it clean (default or
   * lock your "no vulgar content" option); "adult": anything goes. Absent: the venue hasn't said.
   */
  contentLevel?: ContentLevel;
  /**
   * SDK 0.24.0: the venue's business hours (Venue settings), in `timezone`. Absent: not set.
   * Use venueOpen(ctx.venue) rather than reading them yourself.
   */
  hours?: VenueHours;
  /** SDK 0.24.0: dates that run differently (today onward). venueOpen() reads them. */
  specialHours?: SpecialHours[];
  /** SDK 0.24.0: true on boxes that keep business hours (box 0.35.0+), whether or not they're set. */
  hoursSupported?: boolean;
  /** A lobby countdown, if one is running (SDK 0.9.0). */
  countdown?: Countdown;
  /** Tonight's winners per game that reports results (SDK 0.9.0). */
  leaderboards?: LeaderboardSummary[];
}

export type ContentLevel = "family" | "adult";
export const CONTENT_LEVELS: readonly ContentLevel[] = ["family", "adult"];

export interface VenueLocation {
  latitude: number;
  longitude: number;
  /** "Asheville, NC" */
  label?: string;
}

/** One game on the venue's games list. */
export interface VenueGameLink {
  id: string;
  displayName: string;
  tagline?: string;
  iconUrl?: string;
  /** The game's public address. */
  url: string;
}

export interface Announcement {
  /** Changes with every new message, so a dismissed message stays dismissed. */
  id: string;
  text: string;
  /** ISO time it comes down on its own, if set. */
  until?: string;
  /**
   * SDK 0.11.0: where it shows. "everywhere" (default): phones and TVs; "phones": players'
   * own screens only; "tvs": shared screens (TV views, idle TVs) only.
   */
  show?: "everywhere" | "phones" | "tvs";
  /** SDK 0.11.0: "top" (default) or "bottom" of the page. */
  position?: "top" | "bottom";
}

/** What a venue may override per game (only slots the manifest marks brandable). */
export interface GameBranding {
  displayName?: string;
  tagline?: string;
  iconUrl?: string;
  /** Accent color override for this game only. */
  accent?: string;
}

/** Served to games at PATHS.venue and from the server SDK's venue(). */
export interface VenueContext {
  protocol: number;
  venue: VenueInfo;
  game: {
    id: string;
    displayName: string;
    tagline?: string;
    iconUrl?: string;
    /** This game's public address, e.g. https://bingo.example.com or https://venue.example.com/bingo */
    publicUrl?: string;
    /** SDK 0.10.0: the path prefix when the game is served under one ("/bingo"), else absent. */
    basePath?: string;
    /** Venue theme with the game's overrides applied. */
    theme: VenueTheme;
  };
  /** True when the game runs on its own, not on a Bar Games box. */
  standalone: boolean;
  generatedAt: string;
}

// ---------------------------------------------------------------- events

export const STANDARD_EVENTS = [
  "room_created",
  "room_closed",
  "players_changed",
  "round_started",
  "round_ended",
  "claim_pending",
  "winner",
  "game_over",
  /** SDK 0.9.0: data is a GameResult (bg.reportResults sends it). */
  "game_result",
  /** SDK 0.17.0, video apps: { tv: displayId, title }. Never the link. */
  "video_started",
  /** SDK 0.17.0: { tv: displayId }. */
  "video_stopped",
  /**
   * SDK 0.20.0, check-in apps: { visit: number, firstVisit: boolean }. A patron checked in;
   * never their phone or name. Tonight and Home Assistant count arrivals from it.
   */
  "checked_in",
  /** SDK 0.28.0: the box sends these itself when an app's live captions start and stop. Never any text. */
  "captions_on",
  "captions_off",
] as const;
export type StandardEventType = (typeof STANDARD_EVENTS)[number];

/** Custom events are allowed; prefix them with "x-" (e.g. "x-pool-break"). */
export type EventType = StandardEventType | `x-${string}`;

/** What a game sends. */
export interface GameEventInput<T = Record<string, unknown>> {
  type: EventType;
  roomCode?: string;
  sessionKind?: SessionKind;
  data?: T;
}

/** What the box stores and fans out (Home Assistant, admin UI, webhooks). */
export interface BarGamesEvent<T = Record<string, unknown>> extends GameEventInput<T> {
  gameId: string;
  at: string;
}

// ---------------------------------------------------------------- commands

export const STANDARD_COMMANDS = ["create_room", "start", "pause", "resume", "next_round", "end", "confirm_claim", "reject_claim", "media_list", "media_play", "media_stop", "host_link", "cohost_link", "remove_cohost", "match_result", "approve_item", "hide_item", "captions_switch"] as const;
export type StandardCommand = (typeof STANDARD_COMMANDS)[number];

/**
 * SDK 0.31.0 (box 0.49.0): args of "captions_switch", sent to apps with manifest
 * captions.switch when staff flip the box's Captions switch. `ok: false` with a message
 * means captioning couldn't start; staff see the message.
 */
export interface CaptionsSwitchArgs {
  on: boolean;
}

/**
 * SDK 0.14.0: hosting from the box (any room, not only the ones the box made).
 *
 * - "host_link" (staff take over): the game makes a **new** host token and answers its link.
 *   Whoever opens it becomes the host; the previous host's phone stays on as a **co-host**
 *   (told "staff took over hosting"), so nobody is stranded. The "first joiner hosts" offer
 *   (CreateRoomArgs.firstJoinerHosts) closes.
 * - "cohost_link" { minutes? }: a **single-use** co-host invite that expires (default 10
 *   minutes, at most 60). A co-host runs the game (start, next round, claims…) but can't end
 *   the room or remove the host or other co-hosts. A used or expired invite opens nothing.
 * - "remove_cohost" { memberId }: that co-host is a player again.
 *
 * GameKit 0.8.0's HostSeats keeps these rules for a game; wireBarGames({ seats }) answers
 * the commands. The box's Rooms page offers "Take over as host" and "Add a co-host" (QR)
 * for every room of a game that declares the commands.
 */
export interface HostLinkData {
  /** A path on the game's address ("/join/AB12?host=…") or a full URL. Holds a secret: staff only. */
  url: string;
}
export interface CohostLinkData {
  url: string;
  /** ISO time the invite stops working. */
  expiresAt: string;
}

export interface CommandRequest {
  command: string;
  roomCode?: string;
  args?: Record<string, unknown>;
}

export interface CommandResult {
  ok: boolean;
  message?: string;
  data?: unknown;
}

/**
 * args of the standard "create_room" command. The box sends it when staff put a game
 * on the TVs without an existing room ("Cast → New room"). The new room has no host
 * phone: the box runs it with commands, and staff can open `hostUrl` on the iPad.
 */
export interface CreateRoomArgs {
  /** "venue" when the box creates it. */
  kind: SessionKind;
  /**
   * SDK 0.21.0: one of the presets your manifest lists ("presets": [{ id, label }]), picked
   * by staff when they start the room. Absent: your default setup.
   */
  preset?: string;
  /** Why: "display" = its table view is about to be cast to TVs. */
  purpose?: "display";
  /** Optional title, e.g. "Friday Bingo". */
  title?: string;
  /**
   * SDK 0.7.0: staff put the room on a TV with nobody to host it yet. The first player who
   * joins (scanning the TV's QR code) should become the host. Games without a host role
   * can ignore it.
   *
   * The offer closes as soon as anyone attaches to the host seat, including staff opening
   * the `hostUrl` this command returned (box 0.15.5 shows it on the Rooms page at any time),
   * not only the first phone. Otherwise the next player to scan the QR code is handed the
   * same host seat.
   */
  firstJoinerHosts?: boolean;
  /**
   * SDK 0.15.0: a tournament (an app with "tournaments": true) started this room for one
   * bracket match. Seat or label these players, and report the result with this id:
   * bg.reportResults({ roomCode, matchId: match.id, results }). Games that declare
   * "matches" in bargames.json get it.
   */
  match?: MatchSpec;
}

// ---------------------------------------------------------------- matches (SDK 0.15.0)
// A tournament app (Tournament & Leaderboard) runs a bracket; a compatible game (one that
// declares "matches") plays each match. The app asks the box for a room; the game plays
// it and reports the result with the match id; the box tells the app ("match_result").

export interface MatchPlayer {
  name: string;
  /** The tournament's own id for this player or team. */
  id?: string;
}

/** create_room's args.match: who plays, and the id to report the result with. */
export interface MatchSpec {
  id: string;
  players: MatchPlayer[];
  /** "Quarter-final 2", for the game's screens. */
  title?: string;
  /** The tournament app's id. */
  by?: string;
}

/** A game the tournament can start matches in (GET MATCH_PATHS.games). */
export interface MatchGame {
  id: string;
  name: string;
  players: { min: number; max: number };
}

/** POST MATCH_PATHS.start. */
export interface MatchStart {
  gameId: string;
  /** The tournament's id for this match (unique per app). */
  matchId: string;
  players: MatchPlayer[];
  title?: string;
  /** Also put the match's table view on these TVs. */
  displayIds?: string[];
}

export interface MatchRecord {
  matchId: string;
  appId: string;
  gameId: string;
  roomCode: string;
  players: MatchPlayer[];
  title?: string;
  /** "done": the game reported a result; "cancelled": its room closed without one. */
  status: "playing" | "done" | "cancelled";
  createdAt: string;
  endedAt?: string;
  result?: GameResult;
  /** Where players join, when the game gave a joinPath (absolute). */
  joinUrl?: string;
}

/** args of the standard "match_result" command the box sends the tournament app. */
export interface MatchResultArgs {
  match: MatchRecord;
}

// ---------------------------------------------------------------- guest staff (SDK 0.16.0)
// Staff hand a guest (a patron guest-hosting, a visiting KJ) a link to one app's controls.
// The app declares "guests" in its manifest and tells guests apart with bg.guest(req):
// guests run things; settings stay with staff (bg.isStaff). A guest host may add co-hosts
// when the app declares guests.cohosts and the venue turned that on for the app.

export type GuestRole = "host" | "cohost";

/** SDK 0.20.0: one of the box's own screens (bg.screen(req)). */
export interface ScreenInfo {
  /** The box's display id, e.g. "local:HDMI-A-1". Stable for that screen. */
  id: string;
  /** Its name in the box admin. */
  name: string;
  /** The venue marked it as a touch screen. */
  touch: boolean;
  /**
   * SDK 0.27.0: which of your manifest "views" staff put on this screen (its id), signed by
   * the box, so you can trust it (a counter screen without a staff password). Only your app
   * hears its own view; absent for routes.table and anything else.
   */
  view?: string;
}

/** Who a guest request is from (bg.guest(req)). */
export interface GuestInfo {
  /** The guest link's id (stable for that person until it ends). */
  id: string;
  role: GuestRole;
  /** As staff (or the guest host) typed it: "Dana – karaoke". */
  name: string;
}

/** A guest link as the box lists it (bg.guests.list()). */
export interface GuestLinkInfo {
  id: string;
  label: string;
  role: GuestRole;
  /** A co-host's guest host. */
  parentId?: string;
  createdAt: string;
  expiresAt: string;
}

/** bg.guests.addCohost(): the new co-host and the link to give them (it holds a secret: show it as a QR to the co-host only). */
export interface GuestCohostResult extends GuestLinkInfo {
  url: string;
}

export const GUEST_PATHS = {
  list: "/internal/guests",
  cohost: "/internal/guests/cohost",
  one: (id: string) => `/internal/guests/${encodeURIComponent(id)}`,
} as const;

export const MATCH_PATHS = {
  games: "/internal/matches/games",
  start: "/internal/matches",
  one: (matchId: string) => `/internal/matches/${encodeURIComponent(matchId)}`,
} as const;

/** `data` of a successful "create_room". */
export interface CreatedRoom {
  roomCode: string;
  /**
   * Where staff control the room, as a path on the game's origin ("/join/ABCD?key=…")
   * or a full URL. It may carry a host secret: the box only shows it to admins.
   */
  hostUrl?: string;
}

// ---------------------------------------------------------------- casting from a game

/** A venue TV a game host can cast to. */
export interface CastDisplay {
  id: string;
  /** The venue's name for it, e.g. "Bar left". */
  name: string;
  group?: string;
  /** Showing something right now. */
  busy: boolean;
  /** Showing a room of this game; `roomCode` says which. */
  showingThisGame: boolean;
  roomCode?: string;
}

/** What bg.displays() returns. Off a box, or when the venue turned it off: enabled false. */
export interface CastTargets {
  enabled: boolean;
  /** The venue requires its TV PIN for casting. */
  pinRequired: boolean;
  displays: CastDisplay[];
}

export interface CastResult {
  ok: boolean;
  message?: string;
  /** Per TV id. needsCode: the TV wants AirPlay pairing; staff do that in the box admin. */
  results?: Record<string, { ok: boolean; message?: string; needsCode?: boolean }>;
}

/**
 * A win/claim waiting for a human decision (e.g. a BINGO call). List it in the room's
 * status so staff can resolve it from the box's iPad with "confirm_claim" / "reject_claim".
 */
export interface PendingClaim {
  /** Stable id the game recognises in ClaimArgs. */
  id: string;
  /** Who claimed, as shown to staff. */
  player?: string;
  /** Short text for staff, e.g. "Line on row 3". */
  detail?: string;
  /** ISO time the claim was made. */
  at?: string;
}

/** args of the standard "confirm_claim" / "reject_claim" commands (roomCode is on the request). */
export interface ClaimArgs {
  /** Which claim. Omitted: the room's oldest pending claim. */
  claimId?: string;
  /** reject_claim: optional reason shown to the player. */
  reason?: string;
}

/**
 * SDK 0.21.0: something players wrote that staff may want to check before or while a TV
 * shows it (an answer, a caption, a photo's note). List the ones worth a look in the room's
 * status; staff resolve them from the box's Rooms page with "approve_item" / "hide_item"
 * (declare the ones you handle). Like PendingClaim, but for content.
 */
export interface ReviewItem {
  /** Stable id the game recognises in ReviewArgs. */
  id: string;
  /** What was written, as plain text (the box shows at most 200 characters). */
  text: string;
  /** Who wrote it, as shown to staff. */
  author?: string;
  /** ISO time it was sent. */
  at?: string;
}

/** args of the standard "approve_item" / "hide_item" commands (roomCode is on the request). */
export interface ReviewArgs {
  itemId: string;
}

export interface RoomSummary {
  code: string;
  kind: SessionKind;
  players: number;
  phase?: string;
  title?: string;
  hostConnected?: boolean;
  /** Claims waiting for a decision. Games with confirm_claim / reject_claim should list them. */
  pendingClaims?: PendingClaim[];
  /** ISO time the room opened (bird's-eye view: "Opened 20 min ago"). */
  createdAt?: string;
  /** ISO time of the last player or host action. */
  lastActivityAt?: string;
  /** Table/TV clients connected to the room right now. */
  tables?: number;
  /** The room's player cap, if it has one. */
  maxPlayers?: number;
  /** The host's display name, if the room has a host. */
  hostName?: string;
  /**
   * Where a new player joins this room, as a path on the game's address (e.g. "/join/KQ7P").
   * The venue's games list shows a "Join" link for venue and patron rooms that set it;
   * private rooms are never listed.
   */
  joinPath?: string;
  /**
   * SDK 0.21.0: what "next_round" does right now, as the button's label on the box's Rooms
   * page ("Reveal answers", "Next face-off", "End writing now"). Absent: "Next round".
   */
  next?: { label: string };
  /** SDK 0.21.0: people watching or voting who aren't players. `players` then counts players only. */
  spectators?: number;
  /** SDK 0.21.0: the round being played (1-based), and how many there are if that's fixed. */
  round?: number;
  rounds?: number;
  /** SDK 0.21.0: `phase` in words for staff ("Writing answers"). `phase` stays your own machine name. */
  phaseLabel?: string;
  /** SDK 0.21.0: content waiting for a staff look. Games with approve_item / hide_item list it. */
  review?: ReviewItem[];
}

export interface GameStatus {
  rooms: RoomSummary[];
  /** Media providers (SDK 0.9.0): the box TVs this app can play on. */
  media?: { targets: MediaTarget[] };
}

// ---------------------------------------------------------------- wiring

/** Environment variables the box sets on every game container. */
export const ENV = {
  gameId: "BG_GAME_ID",
  coreUrl: "BG_CORE_URL",
  token: "BG_GAME_TOKEN",
  publicUrl: "BG_PUBLIC_URL",
  dataDir: "BG_DATA_DIR",
  /** SDK 0.10.0: the path prefix the box serves the game under ("/bingo"), when it does. */
  basePath: "BG_BASE_PATH",
} as const;

/** Reserved paths on every game hostname. */
export const PATHS = {
  venue: "/__bargames/venue.json",
  themeCss: "/__bargames/theme.css",
  command: "/__bargames/command",
  status: "/__bargames/status",
  pin: "/__bargames/pin",
  /** Staff sign-in hand-off from the box admin (the gateway handles it; SDK 0.7.0). */
  staff: "/__bargames/staff",
  /** SDK 0.11.0: the announcement and countdown only, for idle screens (no PIN; CORS). */
  live: "/__bargames/live.json",
  /** SDK 0.16.0: a guest staff link (the gateway handles it: sets the guest cookie, then your `guests.path`). */
  guest: "/__bargames/guest",
  /**
   * SDK 0.22.0: a member's link (the gateway handles it: ?t=<one-time link> makes this
   * browser the member's, ?out=1 forgets it, neither: how to become a member). &next=/path.
   */
  member: "/__bargames/member",
} as const;

/** Headers the gateway adds to every proxied request. */
export const HEADERS = {
  via: "x-bargames-via",
  clientIp: "x-bargames-client-ip",
  access: "x-bargames-access",
  /** "1": the request comes from staff signed in to the box admin (SDK 0.7.0). */
  staff: "x-bargames-staff",
  /**
   * SDK 0.16.0: the request comes from a guest the staff gave your app's controls to (a
   * patron guest-hosting karaoke). The guest link's id; never staff. With guestRole and
   * guestName (URI-encoded).
   */
  guest: "x-bargames-guest",
  guestRole: "x-bargames-guest-role",
  guestName: "x-bargames-guest-name",
  /**
   * SDK 0.20.0 (box 0.31.0): the request comes from one of the box's own screens (a screen
   * plugged into the box). Its display id; with screenName (URI-encoded) and screenTouch
   * ("1" for a touch screen). Read them with bg.screen(req).
   */
  screen: "x-bargames-screen",
  screenName: "x-bargames-screen-name",
  screenTouch: "x-bargames-screen-touch",
  /** SDK 0.27.0: the id of your manifest view staff put on this screen (signed by the box). */
  screenView: "x-bargames-screen-view",
  /**
   * SDK 0.22.0 (box 0.33.0): the member whose browser this is (they opened their member
   * link here). Only the member's id; ask the box who that is with bg.member(req).
   */
  member: "x-bargames-member",
  /**
   * SDK 0.22.0: "1" when the visitor is at the venue (on its network, its public address or
   * a whitelisted one), "0" when the venue's open mode or PIN let them in from elsewhere.
   */
  onSite: "x-bargames-on-site",
} as const;

/** Why the gateway let a request in. */
/** "open": the venue lets anyone play (open mode); the player may be anywhere. */
export type AccessReason = "local" | "venue-ip" | "whitelist" | "pin" | "open";

// ---------------------------------------------------------------- SDK 0.9.0

/** Something staff should look at, shown on the box's Tonight page with a link into the game. */
export interface AttentionItem {
  level: "info" | "warn" | "error";
  message: string;
  /** A path on the game's own address, e.g. "/admin#google". */
  actionPath?: string;
  /** SDK 0.21.0: how many things wait ("3 photos to approve"): a number badge on Tonight and on the app's card. */
  count?: number;
}

/** SDK 0.21.0: one recorded result, as bg.results() returns it (manifest "results": { "read": true }). */
export interface ResultRecord extends GameResult {
  gameId: string;
  /** ISO time the game reported it. */
  at: string;
}

/** "Trivia starts in 5:00": one at a time per venue, on phones, the games list and idle TVs. */
export interface Countdown {
  id: string;
  label: string;
  /** ISO time it reaches zero. */
  endsAt: string;
  /** The game it's for, and where to join (when a room is waiting). */
  gameId?: string;
  joinUrl?: string;
}

/** One finished game: who placed or scored. */
export interface GameResult {
  roomCode?: string;
  /** SDK 0.15.0: the bracket match this room was made for (create_room's args.match.id). */
  matchId?: string;
  /**
   * SDK 0.16.0: player.team true when the "player" is a team (trivia), so boards can keep teams apart.
   * SDK 0.25.0: player.memberId: the venue member who played (from bg.member(req)), so a win
   * counts for them. Kept only from apps whose bargames.json declares "members" (read or
   * manage) and only for a member the box knows who isn't blocked; otherwise dropped.
   */
  results: { player: { name: string; profileId?: string; team?: boolean; memberId?: string }; place?: number; score?: number }[];
}

/** A game's board on the venue's games list and idle screen. */
export interface LeaderboardSummary {
  gameId: string;
  displayName: string;
  /** Since the venue's day started (4 AM local). Most wins first. */
  tonight: { name: string; wins: number; best?: number }[];
}

/** SDK 0.22.0: where an app talks to the box about members (see members.ts for who may). */
export const MEMBER_PATHS = {
  /** GET: { manage, read } for this app. */
  access: "/internal/members/access",
  /** GET ?id=: MemberPublic for "read" apps (404: no such member, or blocked). */
  public: "/internal/members/public",
  /** POST { phone?, email? } → { member } (null when there's none). */
  find: "/internal/members/find",
  /** GET: { members } (everyone). POST { phone?, email?, firstName?, nickname? }: create. */
  list: "/internal/members",
  count: "/internal/members/count",
  /** SDK 0.23.0: POST { ids: [...] } (at most 500) → { members }: the ones that exist, in the order asked. */
  many: "/internal/members/many",
  /** POST { digits?, name?, tag?, limit? } → { total, members }. */
  search: "/internal/members/search",
  /** POST { members: [...] } → { added, merged, skipped }. */
  import: "/internal/members/import",
  /** GET, PATCH (a MemberPatch), DELETE. */
  one: (id: string) => `/internal/members/${encodeURIComponent(id)}`,
  /** POST { pin?, override?, at? } → { member, visit }. `at` (SDK 0.23.0): when it happened, for a check-in taken while the box was away. */
  visit: (id: string) => `/internal/members/${encodeURIComponent(id)}/visit`,
  /**
   * SDK 0.26.0, apps with "members": { "points": true } the venue allowed: POST { memberId,
   * points (1-10000), note? } → { memberId, points (the new balance), added }; GET ?id= → { memberId, points }.
   */
  award: "/internal/members/award",
  /**
   * SDK 0.34.0, apps with "members": { "lookup": true } the venue allowed (or "manage"):
   * POST { phone?, email? } → { member: MemberLookup | null }. 429 when asked too often.
   */
  lookup: "/internal/members/lookup",
  /** POST { points, note? } → { member }. */
  points: (id: string) => `/internal/members/${encodeURIComponent(id)}/points`,
  /** PUT { pin } sets it; DELETE removes it; POST { pin } → { ok } checks it. */
  pin: (id: string) => `/internal/members/${encodeURIComponent(id)}/pin`,
  /** POST { next? } → { url, expiresAt }: a one-time link that makes a browser this member's. */
  link: (id: string) => `/internal/members/${encodeURIComponent(id)}/link`,
} as const;

/** STUB (planned): a player's venue profile, shared across games on the box. */
export interface PlayerProfile {
  id: string;
  nickname: string;
  avatarUrl?: string;
  stats?: Record<string, number>;
}

// ---------------------------------------------------------------- audio (SDK 0.13.0)
// Apps and games that declare "audio": { "play": true } can play their own audio on the
// box's sound outputs, which the venue sets up under Settings → Connected devices: the
// box's own jack or HDMI, paired Bluetooth speakers, and TVs over AirPlay.
// Server helper: bg.audio (createBarGames), or createAudio() from "@bargames/sdk/audio".

/**
 * A place the box can play sound.
 *   box        the box's own headphone jack, or a screen plugged into its HDMI/DisplayPort
 *   bluetooth  a Bluetooth speaker the venue paired
 *   tv         a TV (or AirPlay speaker) over AirPlay; it stops whatever the box casts to that TV
 */
export interface AudioOutput {
  id: string;
  /** The venue's name for it. */
  name: string;
  kind: "box" | "bluetooth" | "tv";
  /** False when it can't play now (e.g. no screen plugged into that HDMI port). */
  available: boolean;
  /** The venue's default output (used when play() names none). */
  default: boolean;
  /** 0-100, set by the venue (and by the app while it plays there). */
  volume: number;
  /** Something else (another app) is playing on it now. */
  busy?: boolean;
  detail?: string;
}

export type AudioSessionState = "starting" | "playing" | "paused" | "ended" | "error";

/** One thing playing on one output. Ended sessions stay listed for about a minute. */
export interface AudioSession {
  id: string;
  output: string;
  /** "app:<your id>" for yours. */
  owner: string;
  state: AudioSessionState;
  /** How far it has played (ms), pauses excluded. */
  positionMs: number;
  title?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  startedAt: string;
  endedAt?: string;
  /** Why it ended early or failed, in plain words (show it to staff). */
  message?: string;
  /**
   * SDK 0.13.1 (box 0.15.4): why it ended, for code. "finished": played to the end;
   * "stopped": an app or staff stopped it (or the box restarted); "replaced": something
   * else started on that output; "disconnected": the speaker or TV went away; "error":
   * it couldn't play. A queue moves on after "finished", and usually after "error".
   * Absent on older boxes: fall back to `state`.
   */
  endReason?: AudioEndReason;
}

export type AudioEndReason = "finished" | "stopped" | "replaced" | "disconnected" | "error";

export interface AudioPlayOptions {
  /**
   * The audio, as a path on your own server: "/tracks/12.mp3". The box fetches it from
   * your container with `Authorization: Bearer <BG_GAME_TOKEN>` and `x-bargames-audio: 1`
   * (bg.fromBox(req) checks), so you can keep the route off the public internet. MP3,
   * AAC/M4A, FLAC, Ogg and WAV work; answer Range requests for M4A.
   */
  path: string;
  /** An output id from outputs(); absent: the venue's default. */
  output?: string;
  title?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
  /** Take the output over when another app is playing on it (it gets "Replaced…"). */
  replace?: boolean;
}

/** The box's audio API for apps, on BG_CORE_URL (game token). */
export const AUDIO_PATHS = {
  /** GET: AudioOutput[]. */
  outputs: "/internal/audio/outputs",
  /** POST AudioPlayOptions → AudioSession. */
  play: "/internal/audio/play",
  /** GET: your sessions (AudioSession[]). */
  sessions: "/internal/audio/sessions",
  /** POST: pause, resume or stop one of your sessions. */
  control: (id: string, action: "pause" | "resume" | "stop") => `/internal/audio/sessions/${encodeURIComponent(id)}/${action}`,
  /** PUT { volume }: while you play on that output. */
  volume: (outputId: string) => `/internal/audio/outputs/${encodeURIComponent(outputId)}/volume`,
} as const;

// SDK 0.28.0 (box 0.40.0): microphone input. The box captures, the app gets 16-bit PCM.

/** A place the box can hear: a USB audio card's line input, or a USB mic. */
export interface AudioInput {
  id: string;
  /** The venue's name for it. */
  name: string;
  /**
   * "usb": a USB audio card or mic. "bluetooth" (SDK 0.28.2, box 0.41.0): a Bluetooth
   * headset's mic, phone quality (8 or 16 kHz underneath; ask for 16000 and the box converts).
   * "phone" comes later (a phone's mic over the LAN).
   */
  kind: "usb" | "bluetooth" | "phone";
  /** False when it isn't plugged in now. */
  available: boolean;
  /** The venue's default input (used when listen() names none). */
  default: boolean;
  /** Another app is listening to it now. */
  busy?: boolean;
}

export interface ListenOptions {
  /** An input id from inputs(); absent: the venue's default. */
  input?: string;
  /** 8000-48000; default 16000 (what speech models want). */
  sampleRate?: number;
  /** 1 or 2; default 1. */
  channels?: 1 | 2;
  /** Only "s16le" (signed 16-bit little-endian, interleaved) for now. */
  format?: "s16le";
  /**
   * SDK 0.28.1: take the input from another app that's listening to it (that app's session
   * ends "replaced"). Without it, listen answers 409 "<App> is using <input>".
   */
  replace?: boolean;
}

/**
 * Why a listen session ended. "stopped": you (or staff) stopped it; "replaced": another
 * listen on that input took over; "disconnected": the input was unplugged or the box
 * restarted; "error": it couldn't capture.
 */
export type ListenEndReason = "stopped" | "replaced" | "disconnected" | "error";

/** A listen session as the box reports it. */
export interface ListenSession {
  id: string;
  input: string;
  sampleRate: number;
  channels: number;
  format: "s16le";
  state: "listening" | "ended";
  startedAt: string;
  endedAt?: string;
  endReason?: ListenEndReason;
  /** Plain words for staff when it ended early. */
  message?: string;
}

/** The box's microphone API for apps (manifest audio.listen; the venue approves it). */
export const LISTEN_PATHS = {
  /** GET: AudioInput[] (works before the venue approves, so staff can pick one). */
  inputs: "/internal/audio/inputs",
  /** POST ListenOptions → ListenSession. */
  listen: "/internal/audio/listen",
  /** GET: the session (state, endReason). */
  session: (id: string) => `/internal/audio/listen/${encodeURIComponent(id)}`,
  /** GET: the raw PCM, as a chunked response, until the session ends. */
  stream: (id: string) => `/internal/audio/listen/${encodeURIComponent(id)}/stream`,
  /** POST: stop it. */
  stop: (id: string) => `/internal/audio/listen/${encodeURIComponent(id)}/stop`,
} as const;

// SDK 0.28.0 (box 0.40.0): live captions on the venue's TVs (manifest captions.show).

export interface CaptionShowOptions {
  /** The words. A partial (final false) replaces the line in progress; final commits it. */
  text: string;
  final: boolean;
  /**
   * Display ids (bg.tvs()) to narrow it to. SDK 0.29.0 (box 0.42.0): the box decides where
   * captions go (the venue's always-on TVs and the room a host chose, CaptionTarget);
   * `tvs` only narrows that. Absent: all of them.
   */
  tvs?: string[];
}

/** What the box did with a caption. */
export interface CaptionResult {
  shown: string[];
  /** TVs it couldn't draw on, e.g. "video playing", "client too old", "off". */
  skipped: { tv: string; reason: string }[];
  /** SDK 0.29.0: why nothing was shown, e.g. no TV is set to show captions. */
  note?: string;
}

/** SDK 0.29.0 (box 0.42.0): how the box draws captions (the venue's setting). */
export interface CaptionStyle {
  /** ALL CAPS. */
  caps?: boolean;
  /** Default "medium". */
  size?: "small" | "medium" | "large";
}

/**
 * SDK 0.29.0 (box 0.42.0): where captions go. The venue's always-on TVs (Connected devices,
 * scenes) plus, while a host has asked for it, the TVs showing that host's room
 * (bg.captions.follow). Following ends when the room ends.
 */
export interface CaptionTarget {
  /** The room captions follow now. */
  following?: { gameId: string; room: string; since: string };
  /** Is that the caller's room (target(room), follow, unfollow)? */
  mine?: boolean;
  /** The TVs that get captions right now. */
  tvs: string[];
  /** SDK 0.29.2: those TVs' names, by id (bg.tvs() is for media apps only). */
  names?: Record<string, string>;
  /** An app is showing captions now (someone's speaking into a captioning app). */
  active: boolean;
  /**
   * SDK 0.29.3 (box 0.42.3): the box can caption: a captioning app is installed, on,
   * allowed by the venue, and has a microphone (box 0.43.0: and staff haven't switched
   * captions or the microphone off). False: hide your captions controls (a host's
   * "Captions on the TVs" switch would do nothing). Older boxes leave it out: treat as true.
   */
  available?: boolean;
  /** SDK 0.29.1: the venue's caption style, so an app's own caption views can match the TVs. */
  style?: CaptionStyle;
}

/**
 * What a page gets from watchCaptions (client): the bar's state after each update.
 * `lines`: the last finished lines (at most 2), `partial`: the line in progress.
 */
export interface CaptionFrame {
  lines: string[];
  partial?: string;
  /** True when captions were cleared (staff stopped them, or 8 s of silence). */
  clear?: boolean;
  at: number;
  /** SDK 0.29.0: the venue's caption style (pages that place captions may use it too). */
  style?: CaptionStyle;
}

export const CAPTION_PATHS = {
  /** POST CaptionShowOptions → CaptionResult. */
  show: "/internal/captions/show",
  /** POST { tvs? } → CaptionResult. */
  clear: "/internal/captions/clear",
  /** SDK 0.29.0: POST { room, on } → CaptionTarget (manifest captions.follow). */
  follow: "/internal/captions/follow",
  /** SDK 0.29.0: GET (?room=) → CaptionTarget. */
  target: "/internal/captions/target",
} as const;

/** The window event a box TV page gets for each caption update (detail: CaptionFrame). */
export const CAPTION_EVENT = "bargames:caption";
/** On <html>: "place" while the page shows captions itself (watchCaptions); the box's bar stays off it. */
export const CAPTION_PLACE_ATTR = "data-bargames-captions";
/** The CSS variable on <html> holding the box's caption bar height ("0px" when none). */
export const CAPTION_BOTTOM_VAR = "--bargames-caption-bottom";

// Media providers (apps such as YouTube that put their own content on TVs).

export interface MediaItem {
  id: string;
  name: string;
  /** "list": plays on one TV. "plan": starts several TVs at once (no displayId). */
  kind: "list" | "plan";
  thumbnailUrl?: string;
  count?: number;
}

export type MediaTargetState = "linked" | "starting" | "playing" | "paused" | "local" | "unlinked" | "error";

/** One box TV the provider can play on (it mapped its own link to this display). */
export interface MediaTarget {
  displayId: string;
  label: string;
  state: MediaTargetState;
  nowPlaying?: { title: string; listName?: string };
  itemId?: string;
}

export interface MediaPlayArgs {
  /** Required for lists; ignored for plans. */
  displayId?: string;
  itemId: string;
  /** A staff pick: take the TV back from local control. */
  takeBack?: boolean;
}

export interface MediaPlayResult {
  ok: boolean;
  message?: string;
  /** The provider asked the box to start its TV app. */
  launched?: boolean;
  /** Still starting: watch status (the box polls every 3 s for up to 60 s). */
  pending?: boolean;
}

/** A venue TV as media providers see it (bg.tvs()). */
export interface BoxTv {
  id: string;
  name: string;
  group?: string;
  kind: string;
  online: boolean;
  /** TV apps the box can start on it for this provider, e.g. ["youtube"]. */
  canLaunch: string[];
  /** Only for providers declaring media.launch ["youtube"]: the TV's YouTube screen id, read over DIAL. */
  youtubeScreenId?: string;
  /**
   * SDK 0.10.4: what the TV shows now, asked of the TV itself (Roku): one of your
   * media.launch apps ("youtube"), "home", or "other". Absent when the TV can't say.
   * Trust it over a link's own idea of "open": a YouTube link can stay "connected" after
   * the app closed on the TV.
   */
  activeApp?: string;
  /**
   * SDK 0.17.0, apps with video.play: the TV can be handed a video link. `kind` "appletv"
   * (model: pyatv's name, e.g. "Apple TV 4K (gen 3)") or "roku" (model: the ECP model
   * number, e.g. "3930X"). Absent: the box can't hand this TV a video.
   */
  video?: BoxTvVideo;
}

/**
 * SDK 0.17.0: a TV that takes video links. SDK 0.18.0 adds kind "venuebox": a Venuebox app
 * (Android/Google TV, Windows/Mac/Linux PC) with its own player; `formats` says what it plays
 * directly, so ask your media server for that or a transcode. Lower-case names, as Jellyfin
 * uses them (containers "mp4" "mkv" "hls"…, video "h264" "hevc"…, audio "aac" "eac3"…).
 * `seek` false: no seek and no start part-way (like a Roku).
 * SDK 0.18.1: `ranges`, the picture ranges it shows correctly ("sdr" "hdr10" "hdr10plus"
 * "hlg" "dovi"). Absent: the client didn't say; assume SDR.
 * SDK 0.19.0: `tracks` true: it takes playVideo's `tracks` and switches them by itself.
 */
export interface BoxTvVideo {
  /** SDK 0.18.2: "local", a screen plugged into the box itself (has `formats` too). */
  kind: "appletv" | "roku" | "venuebox" | "local";
  model: string;
  formats?: { containers: string[]; video: string[]; audio: string[]; maxHeight?: number; seek: boolean; passthrough?: string[]; ranges?: string[]; tracks?: boolean };
}

/** SDK 0.17.0: a video link for a TV to play itself (bg.playVideo). The TV fetches `url` and `poster` straight from their server. */
export interface VideoRequest {
  url: string;
  /** application/vnd.apple.mpegurl (HLS), video/mp4, video/quicktime, video/x-matroska. A Roku needs it to pick its player's format. */
  mime?: string;
  title: string;
  poster?: string;
  /** Resume point in seconds. Not on a Roku (it starts from the beginning and says so in `message`). */
  startAt?: number;
  /**
   * SDK 0.19.0: the audio tracks and subtitles of this video, for players with
   * `video.formats.tracks` (Venuebox apps, screens on the box): they switch by themselves,
   * with no new stream, and the TV's own remote can offer them. Other TVs ignore it.
   */
  tracks?: VideoTracks;
}

/**
 * SDK 0.19.0: one audio track or subtitle. `index`: where it is inside the stream you're
 * sending, 0-based among tracks of its kind in container order; leave it out when the
 * stream doesn't carry it (a transcode with one audio track). A subtitle `url` is a side
 * file (`format` "vtt" | "srt" | "ass") the player loads; it's never logged, like the link.
 */
export interface VideoTrack {
  id: string;
  label: string;
  language?: string;
  index?: number;
  url?: string;
  format?: string;
  forced?: boolean;
  default?: boolean;
}
export interface VideoTracks {
  audio?: VideoTrack[];
  subtitles?: VideoTrack[];
  /** The ones on when it starts (subtitleId null: off). */
  audioId?: string;
  subtitleId?: string | null;
}

/**
 * pause, resume, stop, seek to a position in seconds from the start (not on a Roku), or
 * (SDK 0.19.0) another audio track / subtitle by id (subtitle null: off). A track switch
 * answers `reason: "unsupported"` when the player can't do it by itself (Apple TV, Roku, a
 * track with no index or url): start the video again with that track.
 */
export type VideoAction = "pause" | "resume" | "stop" | { seek: number } | { audio: string } | { subtitle: string | null };
/** SDK 0.19.0: asked from the TV's own remote, for you to do: the next or previous item, or a track the player couldn't switch to. */
export type VideoRemote = "next" | "previous" | { audio: string } | { subtitle: string | null };

export interface VideoResult {
  ok: boolean;
  /** offline | unsupported | not-allowed | needs-pairing (an Apple TV not paired for AirPlay) | error. Show `message` as is. */
  reason?: string;
  message?: string;
}

export interface VideoStatus {
  state: "playing" | "paused" | "stopped" | "error";
  /** Seconds. */
  position?: number;
  duration?: number;
  message?: string;
  /** SDK 0.19.0: the audio track and subtitle on now (ids from your `tracks`; null: subtitles off), also after a change from the TV's remote. */
  audio?: string;
  subtitle?: string | null;
  /** SDK 0.19.0: asked from the TV's remote since your last videoStatus. Handed over once: act on them (poll about every 2 s while playing). */
  remote?: VideoRemote[];
}

export type LaunchResult = { ok: true } | { ok: false; reason: "not-allowed" | "unsupported" | "offline" | "ecp-blocked" | "error"; message: string };

// ---------------------------------------------------------------- integrations (SDK 0.12.0)
// Connectors to other systems (Matter, Home Assistant, a POS). Node helper:
// "@bargames/sdk/integration". Each call carries the integration's BG_GAME_TOKEN and is
// limited to the permissions the venue approved (403 otherwise).

/** The box's integration API, on BG_CORE_URL. */
export const INTEGRATION_PATHS = {
  /** GET: what the integration may see (IntegrationCatalog). */
  catalog: "/internal/integration/catalog",
  /** GET: server-sent events, one IntegrationMessage per "data:" line. */
  stream: "/internal/integration/stream",
  /** PUT: the integration's own state for the box admin (IntegrationReport). */
  report: "/internal/integration/report",
  /** POST: run a scene. Permission "scenes". */
  scene: (id: string) => `/internal/integration/scenes/${encodeURIComponent(id)}/run`,
  /** POST { on: boolean }: switch a TV on or off. Permission "tvs". */
  tvPower: (id: string) => `/internal/integration/tvs/${encodeURIComponent(id)}/power`,
  /** SDK 0.22.0, permission "members". GET: one member (name and contact included). */
  member: (id: string) => `/internal/integration/members/${encodeURIComponent(id)}`,
  /** POST { phone?, email?, externalId? } → { member } (null when none; externalId: your own link). */
  memberFind: "/internal/integration/members/find",
  /** PUT { externalId, note? }: your link on the member. DELETE removes it. */
  memberLink: (id: string) => `/internal/integration/members/${encodeURIComponent(id)}/link`,
  /** POST { points, note? }: add or take points (a purchase earned them, a reward spent them). */
  memberPoints: (id: string) => `/internal/integration/members/${encodeURIComponent(id)}/points`,
  /** SDK 0.30.0, permission "devices". PUT { devices: IntegrationDevice[] }: your whole list (replaces the last). */
  devices: "/internal/integration/devices",
  /** PATCH { state?, online? }: one device changed (send it after doing a "device" message too). */
  device: (id: string) => `/internal/integration/devices/${encodeURIComponent(id)}`,
} as const;

export interface IntegrationScene {
  id: string;
  name: string;
}

export interface IntegrationTv {
  id: string;
  name: string;
  group?: string;
  online: boolean;
  /** The box can switch it on and off (paired for control where the TV needs it). */
  power: boolean;
  /** "Status" permission: what it shows now (a game's name, "Idle", an input). */
  showing?: string;
}

export interface IntegrationGame {
  id: string;
  name: string;
  kind: "game" | "app";
  rooms: number;
}

/** What an integration may see. Lists it has no permission for are left out. */
export interface IntegrationCatalog {
  box: {
    /** Stable for this box (a serial number for Matter, a unique id for Home Assistant). */
    id: string;
    version: string;
    venue: string;
  };
  /** What the venue approved. */
  permissions: string[];
  scenes?: IntegrationScene[];
  tvs?: IntegrationTv[];
  games?: IntegrationGame[];
}

/** One message on the integration stream. The first is always "hello". */
export type IntegrationMessage =
  | { type: "hello"; catalog: IntegrationCatalog }
  /** Scenes, TVs or games changed (renamed, added, removed, switched on or off). */
  | { type: "catalog"; catalog: IntegrationCatalog }
  /** A game event (permission "events"). */
  | { type: "event"; event: BarGamesEvent }
  /** A scene ran, from anywhere (the admin, a schedule, an integration). Permission "scenes". */
  | { type: "scene"; sceneId: string; ok: boolean; by: string; at: string }
  /**
   * SDK 0.22.0, permission "members": a member checked in, joined, changed, or was removed.
   * Only the id; ask for the member (INTEGRATION_PATHS.member) when you need more.
   */
  | { type: "member"; change: "created" | "updated" | "visit" | "points" | "removed"; memberId: string; visit?: number; at: string }
  /** Staff pressed one of the buttons from your report's `actions` on the Smart home page. */
  | { type: "action"; action: string; at: string }
  /**
   * SDK 0.30.0, permission "devices": staff (TVs and Devices) or a scene switched one of your
   * devices. Do it, then send the device's new state (INTEGRATION_PATHS.device).
   */
  | { type: "device"; deviceId: string; set: DeviceSet; by: "staff" | "scene"; at: string };

/** The integration's own state, shown on the box admin's Smart home page. */
export interface IntegrationReport {
  /** "setup": waiting for the venue (settings, pairing); "ok"; "warn"; "error". */
  state: "setup" | "ok" | "warn" | "error";
  /** One short sentence, e.g. "Connected to Home Assistant" or "Not paired yet". */
  message?: string;
  /**
   * A pairing code for the venue: the box shows `qr` (e.g. Matter's "MT:…" payload) as a
   * QR code and `code` (e.g. the 11-digit manual code) as text.
   */
  pairing?: {
    qr?: string;
    code?: string;
    note?: string;
    /**
     * SDK 0.13.1: when the code stops working (ISO time), e.g. a 15-minute commissioning
     * window. After it the box admin greys the code out and says it expired, even if the
     * integration never sends a new report.
     */
    expiresAt?: string;
  };
  /** A few label/value lines (e.g. "Paired with: Alexa"). At most 12. */
  details?: { label: string; value: string }[];
  /**
   * Buttons for the Smart home page (at most 4), e.g. { id: "reset", label: "Forget all
   * pairings", confirm: "Alexa and Google will lose the box." }. A press arrives on the
   * stream as { type: "action", action: id }. Ids: lowercase letters, digits and dashes.
   */
  actions?: { id: string; label: string; confirm?: string }[];
}
