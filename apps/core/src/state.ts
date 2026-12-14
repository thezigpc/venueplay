import type { AuthRecord } from "./auth.js";
import { JsonStore, type GatewayAccess } from "@bargames/common";
import { DEFAULT_THEME, type Announcement, type Countdown, type GameBranding, type GameManifest, type IntegrationPermission, type VenueLocation, type VenueTheme, type WifiInfo } from "@bargames/sdk";
import path from "node:path";
import type { CloudflareSettings } from "./cloudflare/service.js";
import type { StartupRule } from "./startup.js";
import type { ResultEntry } from "./leaderboard.js";
import { DEFAULT_CLOSING, sceneOf, type ClosingSettings, type Scene, type Schedule } from "./scenes.js";
import type { HoursMargin, MatchRecord, Member, SpecialHours, VenueHours } from "@bargames/sdk";
import { DEFAULT_GUESTS, type GuestStore } from "./guests.js";

export interface VenueSettings {
  name: string;
  theme: VenueTheme;
  wifi?: WifiInfo;
  /** Cloudflare zone, e.g. example.com ("localhost" in development). */
  domain: string;
  /**
   * Hostname pattern. Tokens: {game} {venue} {domain}.
   * "{game}.{domain}" → pool.example.com; "{game}.internal.{domain}" → pool.internal.example.com
   */
  hostnamePattern: string;
  /** {game} value used for the landing page and the admin UI. */
  playLabel: string;
  adminLabel: string;
  /**
   * The admin on its own hostname (adminLabel, e.g. "pachakava-admin") instead of /admin on the
   * games list's hostname (the default). Recommended for security: on one hostname any game
   * page can act as signed-in staff (browsers isolate by hostname, not path).
   */
  adminOwnHost?: boolean;
  /** Short venue slug for the {venue} token. */
  slug: string;
  /**
   * Public scheme/port; https and none behind Cloudflare, http + 7080 in dev.
   * "No port" is null, not undefined: undefined is dropped from the JSON file, and the
   * default (7080) would come back on the next load.
   */
  publicScheme: "https" | "http";
  publicPort?: number | null;
  /** Where the venue is (weather on menus). null: not set. SDK 0.5.0. */
  location?: VenueLocation | null;
  /** IANA time zone, e.g. "America/New_York". */
  timezone?: string | null;
  units?: "imperial" | "metric" | null;
  /** Box 0.31.0: ISO 3166-1 alpha-2, e.g. "US" (SDK 0.20.0 ctx.venue.country). */
  country?: string | null;
  /** Box 0.32.0: what the venue allows on screens (SDK 0.21.0 ctx.venue.contentLevel). null: not said. */
  contentLevel?: "family" | "adult" | null;
  /** Box 0.35.0: business hours (SDK 0.24.0 ctx.venue.hours). null: not set. */
  hours?: VenueHours | null;
  /** Box 0.35.0: dates that run differently. Past ones are dropped on save. */
  specialHours?: SpecialHours[] | null;
  /** A display module (menu) idle TVs show instead of the box's idle screen. null: the box's. */
  idleModule?: string | null;
  /** The name at the top of the admin, its sign-in screen and browser tab. Empty: "Bar Games". */
  adminTitle?: string | null;
}

export type AccessSettings = GatewayAccess;

export interface InstalledGame {
  id: string;
  manifest: GameManifest;
  source: { kind: "market" | "url" | "local"; ref: string };
  /** Signed market package vs. unverified URL install. */
  verified: boolean;
  installedAt: string;
  updatedAt: string;
  enabled: boolean;
  branding: GameBranding;
  /** Replaces the {game} label in the hostname (e.g. "kavabingo"). */
  hostnameAlias?: string;
  /**
   * Path routing (SDK 0.10.0): games that support it live at <play host>/<alias or id>.
   * true keeps this one on its own hostname instead (one more DNS record and tunnel route).
   */
  ownHostname?: boolean;
  /** Per-game secret for events/commands. Never sent to browsers. */
  token: string;
  /** Development only: reach the game here instead of its container. */
  devTarget?: string;
  /**
   * Integrations (SDK 0.12.0): the permissions the venue approved. An update that asks for
   * more keeps running with these until the venue approves the new ones.
   */
  granted?: IntegrationPermission[];
  /** Box 0.33.0: the venue lets this app manage members (its manifest asks: members.manage). */
  membersApproved?: boolean;
  /** Box 0.37.0: the venue lets this app award points (its manifest asks: members.points). */
  pointsApproved?: boolean;
  /** Box 0.53.0: the venue lets this app find one member by phone or email (its manifest asks: members.lookup). */
  lookupApproved?: boolean;
  /** Box 0.40.0: the venue lets this app hear the box's microphone input (its manifest asks: audio.listen). */
  listenApproved?: boolean;
  /** Box 0.40.0: the venue lets this app show captions on the TVs (its manifest asks: captions.show). */
  captionsApproved?: boolean;
  /**
   * Box 0.33.0: the venue's choice for "only at the venue". Absent: what the manifest says
   * (onSite). false lifts a manifest's onSite; true adds it to an app that didn't ask.
   */
  onSite?: boolean;
  /** Box 0.35.0: the venue's choice for "only during business hours". Absent: the manifest's (openHoursOnly). */
  openHoursOnly?: boolean;
  /** Box 0.35.0: this app opens `before` minutes early and stays `after` minutes past closing. */
  hoursMargin?: HoursMargin;
}

/** Whether this module is only for people at the venue: the venue's choice, else the manifest's. */
export function onSiteOnly(g: InstalledGame): boolean {
  return g.onSite ?? Boolean(g.manifest.onSite);
}

/** Box 0.35.0: whether this module closes outside business hours: the venue's choice, else the manifest's. */
export function hoursOnly(g: InstalledGame): boolean {
  return g.openHoursOnly ?? Boolean(g.manifest.openHoursOnly);
}

export const DEFAULT_VENUE: VenueSettings = {
  name: "Bar Games",
  theme: DEFAULT_THEME,
  domain: "localhost",
  hostnamePattern: "{game}.{domain}",
  playLabel: "play",
  adminLabel: "admin",
  slug: "venue",
  publicScheme: "http",
  publicPort: 7080,
};

export const DEFAULT_ACCESS: AccessSettings = {
  pinEnabled: false,
  pin: "",
  whitelist: [],
  autoVenueIp: true,
  venueCidrs: [],
  adminRemote: false,
  open: false,
};

/** Whether game hosts may put their rooms on the venue's TVs (from inside the game). */
export interface CastSettings {
  fromGames: boolean;
  /** Optional TV PIN a game host must enter to cast; empty = none. */
  pin: string;
  /** Box 0.34.0: a video nobody touched for two hours: "off" = the box lets go of the TV (default), "idle" = the idle screen. */
  videoLeftOn?: "off" | "idle";
  /** Box 0.50.0: where a TV goes when an app's video ends or is stopped. Absent = "previous". */
  videoEnds?: VideoEnds;
  /** The same for single TVs (by display id), over the venue's. */
  videoEndsByTv?: Record<string, VideoEnds>;
}
/** "previous": what the box showed before the video; "off": the box lets go; "idle": the idle screen; { app }: its TV page. */
export type VideoEnds = "previous" | "off" | "idle" | { app: string };

/** A VideoEnds from a request, or undefined when it isn't one. */
export function videoEndsOf(v: unknown): VideoEnds | undefined {
  if (v === "previous" || v === "off" || v === "idle") return v;
  const app = typeof v === "object" && v !== null ? (v as { app?: unknown }).app : undefined;
  return typeof app === "string" && app.length > 0 && app.length <= 64 ? { app } : undefined;
}
export const DEFAULT_CAST: CastSettings = { fromGames: false, pin: "" };

/**
 * Box 0.42.0: where live captions go and how they look. `always`: TVs that show captions
 * whenever an app captions (Connected devices, scenes). `follow`: the room a host chose
 * (bg.captions.follow); its TVs get captions until the room ends.
 */
export interface CaptionSettings {
  always: string[];
  style: { caps?: boolean; size?: "small" | "medium" | "large" };
  follow?: { gameId: string; room: string; since: string };
  /** Box 0.43.0: staff switched captions off box-wide (TVs and Devices, or a scene). Kept across restarts. */
  off?: boolean;
}
export const DEFAULT_CAPTIONS: CaptionSettings = { always: [], style: {} };

/** A Wi-Fi network the box joins when it's in range (the cable stays preferred). */
export interface SavedWifi {
  ssid: string;
  /** WPA2/WPA3 passphrase (8-63 characters, or 64 hex); empty for an open network. */
  password?: string;
  /** The network doesn't broadcast its name. */
  hidden?: boolean;
  addedAt: string;
}
export interface WifiSettings {
  networks: SavedWifi[];
}

/** Box 0.16.0: a saved announcement staff post with one tap. */
export interface AnnouncementPreset {
  id: string;
  text: string;
  /** How long it stays up; absent: until staff take it down. */
  minutes?: number;
  show?: "everywhere" | "phones" | "tvs";
  position?: "top" | "bottom";
}
export const DEFAULT_ANNOUNCEMENT_PRESETS: AnnouncementPreset[] = [
  { id: "last-call", text: "Last call!", minutes: 15 },
  { id: "bingo-soon", text: "Bingo starts in 10 minutes. Grab a card!", minutes: 10 },
  { id: "next-round", text: "Next round starting soon.", minutes: 5 },
];

/** Box 0.26.0: scenes saved before steps read as steps (the file is rewritten at the next save). */
function upgradeScenes(store: JsonStore<{ scenes: Scene[] }>): JsonStore<{ scenes: Scene[] }> {
  const data = store.get();
  if (Array.isArray(data.scenes)) data.scenes = data.scenes.map(sceneOf);
  return store;
}

export function openState(dataDir: string) {
  return {
    venue: new JsonStore<VenueSettings>(path.join(dataDir, "venue.json"), DEFAULT_VENUE),
    // Owner-only: the venue PIN, and every game's token.
    access: new JsonStore<AccessSettings>(path.join(dataDir, "access.json"), DEFAULT_ACCESS, 0o600),
    games: new JsonStore<{ games: InstalledGame[] }>(path.join(dataDir, "games.json"), { games: [] }, 0o600),
    cast: new JsonStore<CastSettings>(path.join(dataDir, "cast.json"), DEFAULT_CAST),
    /** Box 0.42.0: caption TVs, the followed room, and the caption style. */
    captions: new JsonStore<CaptionSettings>(path.join(dataDir, "captions.json"), DEFAULT_CAPTIONS),
    /** The staff's current announcement (none: {}). */
    announcement: new JsonStore<Partial<Announcement & { tvs?: string[] }>>(path.join(dataDir, "announcement.json"), {}),
    /** The venue's lobby countdown (SDK 0.9.0; none: {}). */
    countdown: new JsonStore<Partial<Countdown>>(path.join(dataDir, "countdown.json"), {}),
    /** Saved scenes (SDK 0.9.0). */
    scenes: upgradeScenes(new JsonStore<{ scenes: Scene[] }>(path.join(dataDir, "scenes.json"), { scenes: [] })),
    /** Scheduled sessions, and when each last fired (id|kind → local date). */
    schedules: new JsonStore<{ schedules: Schedule[]; fired: Record<string, string> }>(path.join(dataDir, "schedules.json"), { schedules: [], fired: {} }),
    /** Game results for the leaderboards (last 30 days). */
    results: new JsonStore<{ entries: ResultEntry[] }>(path.join(dataDir, "results.json"), { entries: [] }),
    /** Per-app secret settings (game id → NAME → value), injected as container env. Owner-only. */
    appSecrets: new JsonStore<Record<string, Record<string, string>>>(path.join(dataDir, "app-secrets.json"), {}, 0o600),
    /** What each TV shows when the box boots (display id → rule; absent: what it showed last). */
    tvStartup: new JsonStore<Record<string, StartupRule>>(path.join(dataDir, "tv-startup.json"), {}),
    auth: new JsonStore<AuthRecord>(path.join(dataDir, "auth.json"), {}, 0o600),
    /** The box's saved Wi-Fi networks, with passwords: owner-only. The host helper reads this file. */
    wifi: new JsonStore<WifiSettings>(path.join(dataDir, "wifi.json"), { networks: [] }, 0o600),
    // Holds the Cloudflare API token and tunnel token: owner-only.
    cloudflare: new JsonStore<CloudflareSettings>(path.join(dataDir, "cloudflare.json"), {}, 0o600),
    /**
     * Box 0.15.5: host links of the rooms the box created ("gameId:CODE" → link), so staff can
     * take over hosting from the Rooms page later. They carry host secrets: owner-only.
     * Pruned when the room is gone.
     */
    hostLinks: new JsonStore<Record<string, { url: string; at: string }>>(path.join(dataDir, "host-links.json"), {}, 0o600),
    /** Box 0.16.0: closing time (a scene per night). */
    closing: new JsonStore<ClosingSettings>(path.join(dataDir, "closing.json"), DEFAULT_CLOSING),
    /** Box 0.18.0: bracket matches tournaments started in games (the last 500). */
    matches: new JsonStore<{ matches: MatchRecord[] }>(path.join(dataDir, "matches.json"), { matches: [] }),
    /** Box 0.19.0: guest staff links (one app's controls for a guest host) and who may add co-hosts. */
    guests: new JsonStore<GuestStore>(path.join(dataDir, "guests.json"), DEFAULT_GUESTS, 0o600),
    /** Box 0.33.0: the venue's members (names, numbers, emails, hashed PINs): owner-only. */
    members: new JsonStore<{ members: Member[] }>(path.join(dataDir, "members.json"), { members: [] }, 0o600),
    /** Box 0.16.0: one-tap announcement texts for staff. */
    announcementPresets: new JsonStore<{ presets: AnnouncementPreset[] }>(path.join(dataDir, "announcement-presets.json"), { presets: DEFAULT_ANNOUNCEMENT_PRESETS }),
  };
}
export type State = ReturnType<typeof openState>;
