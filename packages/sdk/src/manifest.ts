// bargames.json: the manifest every game package ships at its repo root.

import { SESSION_KINDS, STANDARD_COMMANDS, STANDARD_EVENTS, type IntegrationLevel, type SessionKind } from "./protocol.js";

export const MANIFEST_FILE = "bargames.json";

export const BRANDABLE_SLOTS = ["displayName", "tagline", "icon", "accent", "logo"] as const;
export type BrandableSlot = (typeof BRANDABLE_SLOTS)[number];

/**
 * SDK 0.21.0: a button on the box's Rooms page for one of your own commands ("x-skip-card").
 * The box sends the command with the room's code and no args.
 */
export interface RoomAction {
  /** One of your "commands", starting with "x-". */
  command: string;
  /** The button's text, e.g. "Skip card". */
  label: string;
  /** Ask staff this first ("Skip this card for everyone?"). */
  confirm?: string;
  /** Styled as a destructive button. */
  danger?: boolean;
}

/** SDK 0.27.0: a button in the box admin to one of your staff pages. */
export interface AdminLink {
  path: string;
  name: string;
  /** SDK 0.32.0: offered right after staff cast you; "{tv}" in the path is the TV's id. */
  onCast?: boolean;
  /**
   * SDK 0.33.0 (box 0.51.0): with `onCast`, the device that cast you to one TV goes straight to this
   * page (no tap). At most one link per app. Several TVs at once: the buttons, as before.
   */
  autoOpen?: boolean;
}

/** SDK 0.32.0: a step staff can add to a scene, sent as one of your own commands. */
export interface SceneAction {
  /** One of your "commands", starting with "x-". */
  command: string;
  /** 1-60 characters, shown in the scene editor. */
  label: string;
  /** true: staff choose TVs, one command per TV with args.displayId; "one": exactly one TV. */
  tv?: boolean | "one";
  /** At most 6. */
  args?: SceneActionArg[];
}
export type SceneActionArg =
  | { id: string; label: string; type: "number"; min: number; max: number; default: number }
  | { id: string; label: string; type: "boolean"; default: boolean }
  | { id: string; label: string; type: "text"; max: number; default?: string };

const SCENE_ARG_ID = /^[a-z][A-Za-z0-9]{0,23}$/;

function cleanSceneAction(a: unknown): SceneAction | string {
  if (!isObj(a) || !isStr(a.command) || !/^x-[a-z0-9-]+$/.test(a.command)) return 'each needs a "command" of your own, "x-…"';
  const at = a.command;
  if (!isStr(a.label) || a.label.trim().length > 60) return `${at}: "label", 1-60 characters`;
  if (a.tv !== undefined && typeof a.tv !== "boolean" && a.tv !== "one") return `${at}: "tv" is true or "one"`;
  const list = a.args === undefined ? [] : a.args;
  if (!Array.isArray(list) || list.length > 6) return `${at}: "args", at most 6`;
  const args: SceneActionArg[] = [];
  for (const x of list as unknown[]) {
    if (!isObj(x) || typeof x.id !== "string" || !SCENE_ARG_ID.test(x.id) || x.id === "displayId") return `${at}: arg ids like "seconds" (not "displayId")`;
    const id = x.id;
    if (args.some((y) => y.id === id)) return `${at}: arg "${id}" twice`;
    if (!isStr(x.label) || x.label.trim().length > 60) return `${at}.${id}: "label", 1-60 characters`;
    const label = x.label.trim();
    if (x.type === "number") {
      const { min, max, default: def } = x;
      if (![min, max, def].every((n) => typeof n === "number" && Number.isFinite(n)) || !((min as number) <= (def as number) && (def as number) <= (max as number))) return `${at}.${id}: numbers "min" <= "default" <= "max"`;
      args.push({ id, label, type: "number", min: min as number, max: max as number, default: def as number });
    } else if (x.type === "boolean") {
      if (typeof x.default !== "boolean") return `${at}.${id}: "default" true or false`;
      args.push({ id, label, type: "boolean", default: x.default });
    } else if (x.type === "text") {
      const max = x.max;
      if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 200) return `${at}.${id}: "max" 1-200`;
      if (x.default !== undefined && (typeof x.default !== "string" || x.default.length > max)) return `${at}.${id}: "default", text of at most ${max} characters`;
      args.push({ id, label, type: "text", max, ...(x.default !== undefined ? { default: x.default as string } : {}) });
    } else return `${at}.${id}: "type" is "number", "boolean" or "text"`;
  }
  return { command: at, label: a.label.trim(), ...(a.tv === true || a.tv === "one" ? { tv: a.tv } : {}), ...(args.length ? { args } : {}) };
}

/**
 * SDK 0.32.0: the args for one scene action: defaults filled in, nothing clamped. Answers an
 * error text for a wrong type or a value out of range. Args the action doesn't list are dropped.
 */
export function cleanSceneArgs(action: SceneAction, given: unknown): Record<string, number | boolean | string> | string {
  if (given !== undefined && given !== null && !isObj(given)) return `${action.label}: args must be an object`;
  const from = (given ?? {}) as Record<string, unknown>;
  const out: Record<string, number | boolean | string> = {};
  for (const a of action.args ?? []) {
    const v = from[a.id];
    if (v === undefined) out[a.id] = a.type === "text" ? (a.default ?? "") : a.default;
    else if (a.type === "number") {
      if (typeof v !== "number" || !Number.isFinite(v) || v < a.min || v > a.max) return `${a.label}: a number from ${a.min} to ${a.max}`;
      out[a.id] = v;
    } else if (a.type === "boolean") {
      if (typeof v !== "boolean") return `${a.label}: true or false`;
      out[a.id] = v;
    } else {
      if (typeof v !== "string" || v.length > a.max) return `${a.label}: text, at most ${a.max} characters`;
      out[a.id] = v;
    }
  }
  return out;
}

/** SDK 0.21.0: a ready-made setup staff can pick when the box starts a room (create_room's args.preset). */
export interface RoomPreset {
  id: string;
  label: string;
}

export interface ContentPack {
  id: string;
  name: string;
  description?: string;
}

/**
 * "game" (default): rooms and players.
 * "app" (SDK 0.6.0): anything else the venue runs on the box (menus, signage, a jukebox):
 * no rooms, listed under Apps. "display" (SDK 0.5.0) is the old name for "app", still accepted.
 */
export const MODULE_KINDS = ["game", "app", "display", "integration"] as const;
export type ModuleKind = (typeof MODULE_KINDS)[number];

/**
 * SDK 0.12.0, integrations: connectors between the box and other systems (Matter,
 * Home Assistant, a POS). No pages and no rooms; they talk to the box's integration API
 * with what the venue approved:
 *   scenes  list the venue's scenes and run them
 *   tvs     list the TVs and switch them on or off
 *   status  read what's on: games, open rooms, what each TV shows
 *   events  receive game events and box changes as they happen
 *   members (SDK 0.22.0) see the venue's members (names, numbers, emails) and keep its own
 *           link on each: for POS connectors (Clover, Square) and the like
 *   lan     run on the venue network itself (the host's network), e.g. for Matter's
 *           discovery. Only granted to integrations from a source the box trusts.
 */
export const INTEGRATION_PERMISSIONS = ["scenes", "tvs", "status", "events", "lan", "members", "devices"] as const;
export type IntegrationPermission = (typeof INTEGRATION_PERMISSIONS)[number];

/** What the box admin says when it asks the venue to approve a permission. */
export const PERMISSION_TEXT: Record<IntegrationPermission, string> = {
  scenes: "See and run your scenes",
  tvs: "See your TVs and switch them on or off",
  status: "See which games are on, open rooms and what each TV shows",
  events: "Hear game events (rounds, winners) as they happen",
  lan: "Use the venue network directly (needed to be found by Alexa, Google or Apple Home)",
  members: "See your members' names, phone numbers and emails, link them to its own records, and change their points",
  devices: "Add its devices (lights, switches, speakers, sensors) to TVs and Devices, and let staff and scenes switch them",
};

/**
 * A setting the venue fills in on the box (Settings → Smart home), handed to the
 * integration as an environment variable. Secret ones are never shown again.
 */
export interface IntegrationSetting {
  /** The environment variable, e.g. "MQTT_URL". Capitals, digits and _, not BG_*. */
  name: string;
  label: string;
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
}

export interface IntegrationSpec {
  permissions: IntegrationPermission[];
  settings: IntegrationSetting[];
}

/** SDK 0.27.0: a page staff can put on the box's screens (manifest "views"). */
export interface ManifestView {
  /** "counter": what bg.screen(req).view says. */
  id: string;
  /** "Counter (staff)": what the box admin shows. */
  name: string;
  /** Your path, like "/counter". */
  path: string;
  /** Only for touch screens. */
  touch?: boolean;
  /** For staff eyes (a counter screen): never shown to patrons. */
  staff?: boolean;
  /** SDK 0.35.0: this view as a scene document, for TVs with no browser. */
  scene?: string;
}

export interface GameManifest {
  /** Unique slug; also the default hostname label (pool → pool.example.com). */
  id: string;
  name: string;
  /** What this package is ("display" is read as "app"). Boxes older than SDK 0.5.0 ignore it and treat everything as a game. */
  kind?: ModuleKind;
  /** Semver. */
  version: string;
  description?: string;
  author?: string;
  homepage?: string;
  license?: string;
  /** Container image. Pin by digest (…@sha256:…) for releases. */
  image: string;
  /** Port the game's HTTP server listens on inside the container. */
  port: number;
  sdk: { version: string; level: IntegrationLevel };
  routes: {
    /** Player landing page. */
    player: string;
    /** Big-screen view; "{code}" is replaced with the room code. */
    table?: string;
    /** Host / controller view. */
    host?: string;
    /** The game's own admin (settings) page, linked from the box with staff sign-in (SDK 0.7.0). */
    admin?: string;
    /**
     * SDK 0.35.0: the TV view as a scene document (JSON: pictures, text, boxes) for TVs with no
     * browser, such as the Venuebox Roku app. "{code}" as in `table`; a query is kept.
     */
    scene?: string;
  };
  /** Health endpoint returning 2xx when ready. */
  health: string;
  /** Events this game emits (level 2+). */
  events: string[];
  /** Commands this game accepts (level 3). */
  commands: string[];
  brandable: BrandableSlot[];
  contentPacks: ContentPack[];
  /** Session kinds this game supports (always empty for apps). */
  sessionKinds: SessionKind[];
  resources: { memory: string; cpus: number };
  /** internet: false keeps the game on an internal-only network. */
  network: { internet: boolean };
  /**
   * SDK 0.9.0, media providers: the TV apps this package may ask the box to start
   * (e.g. ["youtube"]). Declares it a media provider (media_list/media_play/media_stop).
   */
  media?: { launch: string[] };
  /**
   * SDK 0.10.0: basePath true = the game works under a path prefix (https://venue/<game>/):
   * it reads BG_BASE_PATH, injects it into its HTML and builds links with it. Without it the
   * box keeps the game on its own subdomain.
   */
  routing?: { basePath: boolean };
  /**
   * SDK 0.12.0: kind "integration" only. Integrations have no pages: port, routes and
   * health may be left out (port 0 = no web server; the box then skips the health check).
   */
  integration?: IntegrationSpec;
  /**
   * SDK 0.13.0: plays its own audio on the box's sound outputs (the box's jack/HDMI,
   * Bluetooth speakers, AirPlay TVs) through bg.audio. Apps and games; not integrations.
   */
  audio?: { play?: boolean; listen?: boolean };
  /**
   * SDK 0.28.0: live captions. `show`: put caption text on the venue's TVs
   * (bg.captions.show; the venue approves it per app). `place`: this app's pages show
   * captions themselves (client watchCaptions), so the box doesn't draw its bar over them.
   * `follow` (SDK 0.29.0): this game's hosts can have captions follow their room
   * (bg.captions.follow), e.g. a bingo caller. Needs no captioning of its own.
   * `switch` (SDK 0.31.0, needs `show`): the box's Captions switch starts and stops this
   * app's captioning (the "captions_switch" command, see CaptionsSwitchArgs).
   */
  captions?: { show?: boolean; place?: boolean; follow?: boolean; switch?: boolean };
  /**
   * SDK 0.17.0: hands venue TVs video links they play themselves (bg.playVideo): the Apple
   * TV over AirPlay, Rokus with their built-in player. The TV streams straight from the
   * link's server; the box never carries the video. Apps and games; not integrations.
   */
  video?: { play: boolean };
  /**
   * SDK 0.15.0: this game can play one bracket match per room (create_room's args.match),
   * for this many players or teams. Tournaments list it as a game they can start matches in.
   */
  matches?: { players: [number, number] };
  /** SDK 0.15.0: an app that runs tournaments: it may start matches in games that declare "matches". */
  tournaments?: boolean;
  /**
   * SDK 0.16.0: staff may give guests this module's controls (bg.guest). `path`: where a guest
   * link lands (default routes.host, else "/"). `cohosts`: the module lets a guest host add
   * co-hosts (bg.guests.addCohost); the venue still has to allow it per app.
   */
  guests?: { path?: string; cohosts?: boolean };
  /**
   * SDK 0.20.0: the TV view (routes.table) is a page people tap, such as a check-in kiosk.
   * The box offers it only for touch screens and never as what idle TVs show.
   */
  kiosk?: boolean;
  /**
   * SDK 0.27.0: more pages staff can put on the box's screens, besides routes.table (at most 8).
   * `touch`: only for touch screens. `staff`: a page for staff (a counter screen): never shown
   * to patrons. Views never go on idle TVs. bg.screen(req).view tells you which one a screen shows.
   */
  views?: ManifestView[];
  /**
   * SDK 0.27.0: more links to your pages in the box admin's entry for you, besides routes.admin (at most 6).
   * `onCast` (SDK 0.32.0): the admin also offers the link right after staff put you on a TV, one per TV;
   * "{tv}" in its path (only with `onCast`) becomes that TV's id. `autoOpen` (SDK 0.33.0, one link at most):
   * the device that cast you to a single TV opens that link by itself.
   */
  adminLinks?: AdminLink[];
  /** SDK 0.21.0: buttons for your own room commands on the box's Rooms page. */
  actions?: RoomAction[];
  /** SDK 0.32.0: steps staff can add to a scene, each sent as one of your own commands (at most 8). Needs sdk.level 3. */
  sceneActions?: SceneAction[];
  /** SDK 0.21.0: setups staff can pick for a new room ("Chaos", "Family night"). Needs create_room. */
  presets?: RoomPreset[];
  /**
   * SDK 0.21.0: may read every game's recorded results (bg.results), e.g. to build seasons.
   * Apps only. Results hold player names and scores, nothing else.
   */
  results?: { read: boolean };
  /**
   * SDK 0.22.0: venue members. `read`: bg.member(req) tells you the member behind a request
   * (a display name, never their contact). `manage` (apps; the venue approves it in the box
   * admin): the whole member list through bg.members, for a check-in app.
   * `points` (SDK 0.26.0): award points to members (bg.members.awardPoints) once the venue
   * allows it for this app (Settings → Members). How many, and what they mean, is the app's.
   * `lookup` (SDK 0.34.0, apps; the venue approves it): bg.members.lookup finds one member
   * by a phone number or email that staff typed, and answers a display name only. For an
   * app that puts something on a member's record without needing the member list.
   */
  members?: { read?: boolean; manage?: boolean; points?: boolean; lookup?: boolean };
  /**
   * SDK 0.22.0: only for people at the venue (on its network or public address, or a
   * whitelisted one), even when the venue lets everyone else play from anywhere. A check-in
   * kiosk declares it. The venue can lift it per app in the box admin.
   */
  onSite?: boolean;
  /**
   * SDK 0.24.0: only during the venue's business hours (Venue settings): the box answers
   * "closed" outside them (staff and guest hosts still get in). No hours set: always open.
   * The venue can lift it, or add it to any app, in the box admin.
   */
  openHoursOnly?: boolean;
  /** Static, non-secret environment. Keys starting with BG_ are reserved. */
  env: Record<string, string>;
  minBoxVersion?: string;
}

export type ManifestResult =
  | { ok: true; manifest: GameManifest; warnings: string[] }
  | { ok: false; errors: string[]; warnings: string[] };

const ID = /^[a-z][a-z0-9-]{1,31}$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MEMORY = /^\d+(?:[kmg])$/i;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const strArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** Validates and fills defaults. Never throws. */
export function validateManifest(input: unknown): ManifestResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObj(input)) return { ok: false, errors: ["manifest must be a JSON object"], warnings };
  const m = input;

  if (!isStr(m.id) || !ID.test(m.id)) errors.push("id: 2-32 chars, lowercase letters, digits and dashes, starting with a letter");
  if (!isStr(m.name) || m.name.length > 40) errors.push("name: required, at most 40 characters");
  if (!isStr(m.version) || !SEMVER.test(m.version)) errors.push("version: must be semver, e.g. 1.2.0");
  if (!isStr(m.image) || /\s/.test(m.image)) errors.push("image: required container image reference");
  else if (!m.image.includes("@sha256:")) warnings.push("image: not pinned by digest; releases should use image@sha256:…");

  const kind = m.kind === undefined ? "game" : m.kind;
  if (!(MODULE_KINDS as readonly unknown[]).includes(kind)) errors.push(`kind: ${MODULE_KINDS.join(" or ")}`);
  const integration = kind === "integration";
  const display = kind === "app" || kind === "display" || integration;
  if (kind === "display") warnings.push('kind: "display" is now "app" (both work)');

  // Integrations may run no web server at all (port 0 or left out).
  const port = integration && m.port === undefined ? 0 : m.port;
  const portMin = integration ? 0 : 1;
  if (typeof port !== "number" || !Number.isInteger(port) || port < portMin || port > 65535) errors.push(`port: integer ${portMin}-65535`);

  let spec: IntegrationSpec | undefined;
  if (integration) spec = validateIntegration(m.integration, errors);
  else if (m.integration !== undefined) warnings.push('integration: only used with kind "integration"');

  // sdk
  let level: IntegrationLevel = 0;
  if (!isObj(m.sdk)) errors.push("sdk: required object { version, level }");
  else {
    if (!isStr(m.sdk.version)) errors.push("sdk.version: required");
    if (![0, 1, 2, 3].includes(m.sdk.level as number)) errors.push("sdk.level: 0, 1, 2 or 3");
    else level = m.sdk.level as IntegrationLevel;
  }

  // routes (an integration has no pages: "/" stands in)
  const routes = isObj(m.routes) ? m.routes : integration && m.routes === undefined ? { player: "/" } : undefined;
  if (!routes || !isStr(routes.player) || !routes.player.startsWith("/")) errors.push("routes.player: required path starting with /");
  for (const k of ["table", "host", "admin", "scene"] as const) {
    if (routes && routes[k] !== undefined && (!isStr(routes[k]) || !(routes[k] as string).startsWith("/") || (k === "scene" && (routes[k] as string).startsWith("//")))) {
      errors.push(`routes.${k}: must be a path starting with /`);
    }
  }
  if (routes && routes.table === undefined && !integration) {
    warnings.push(display ? "routes.table: no TV view; this app can't be cast to TVs or used on idle TVs" : "routes.table: no big-screen view; this game cannot be cast to TVs");
  }
  if (display && routes && isStr(routes.table) && routes.table.includes("{code}")) errors.push("routes.table: apps have no rooms, so no {code}");
  if (routes && isStr(routes.scene)) {
    if (integration) warnings.push("routes.scene: integrations have no TV pages; ignored");
    else if (!isStr(routes.table)) warnings.push("routes.scene: needs routes.table (the page other TVs get); ignored");
    else if (routes.scene.includes("{code}") !== routes.table.includes("{code}")) errors.push('routes.scene: "{code}" exactly when routes.table has it');
  }
  if (integration && routes && (routes.table !== undefined || routes.host !== undefined)) warnings.push("routes: integrations have no TV or host pages; only routes.admin is used");
  // SDK 0.13.1: an app that declares events uses level 2 (integrations hear them), so no warning.
  const declaresEvents = Array.isArray(m.events) && m.events.length > 0;
  if (!integration && display && level >= 2 && m.media === undefined && !declaresEvents) warnings.push("sdk.level: apps have no rooms; level 2+ room events and commands won't be used");

  const health = m.health === undefined ? (port === 0 ? "" : "/health") : m.health;
  if (port !== 0 && (!isStr(health) || !health.startsWith("/"))) errors.push("health: path starting with /");

  const events = m.events === undefined ? [] : m.events;
  if (!strArray(events)) errors.push("events: array of strings");
  const commands = m.commands === undefined ? [] : m.commands;
  if (!strArray(commands)) errors.push("commands: array of strings");
  // SDK 0.14.0: apps often emit nothing (a YouTube remote); only games are expected to.
  if (level >= 2 && strArray(events) && events.length === 0 && !display && !integration) warnings.push("events: level 2+ games should declare the events they emit");
  if (level === 3 && strArray(commands) && commands.length === 0) errors.push("commands: level 3 games must declare at least one command");
  if (level < 3 && strArray(commands) && commands.length > 0) warnings.push("commands: only used at sdk.level 3");
  if (strArray(events)) {
    for (const e of events) {
      if (!/^[a-z][a-z0-9_]*$/.test(e) && !/^x-[a-z0-9-]+$/.test(e)) errors.push(`events: "${e}" must be snake_case or x-custom`);
      // SDK 0.21.0: bg.emit's type only takes the standard names or x-…; say so here, not at runtime.
      else if (!e.startsWith("x-") && !(STANDARD_EVENTS as readonly string[]).includes(e)) warnings.push(`events: "${e}" isn't a standard event; name your own "x-${e.replace(/_/g, "-")}"`);
    }
  }

  const brandable = m.brandable === undefined ? (integration ? [] : level >= 1 ? ["displayName", "accent"] : ["displayName"]) : m.brandable;
  if (!strArray(brandable) || !brandable.every((s) => (BRANDABLE_SLOTS as readonly string[]).includes(s))) {
    errors.push(`brandable: subset of ${BRANDABLE_SLOTS.join(", ")}`);
  }

  const packs = m.contentPacks === undefined ? [] : m.contentPacks;
  if (!Array.isArray(packs) || !packs.every((p) => isObj(p) && isStr(p.id) && isStr(p.name))) {
    errors.push("contentPacks: array of { id, name, description? }");
  }

  const kinds = display ? [] : m.sessionKinds === undefined ? [...SESSION_KINDS] : m.sessionKinds;
  if (display && m.sessionKinds !== undefined) warnings.push("sessionKinds: ignored for apps");
  if (!display && (!strArray(kinds) || kinds.length === 0 || !kinds.every((k) => (SESSION_KINDS as readonly string[]).includes(k)))) {
    errors.push(`sessionKinds: non-empty subset of ${SESSION_KINDS.join(", ")}`);
  }

  const res = isObj(m.resources) ? m.resources : {};
  const memory = res.memory === undefined ? "512m" : res.memory;
  const cpus = res.cpus === undefined ? 1 : res.cpus;
  if (!isStr(memory) || !MEMORY.test(memory)) errors.push('resources.memory: like "512m" or "1g"');
  if (typeof cpus !== "number" || cpus < 0.1 || cpus > 8) errors.push("resources.cpus: 0.1-8");

  const net = isObj(m.network) ? m.network : {};
  const internet = net.internet === undefined ? false : net.internet;
  if (typeof internet !== "boolean") errors.push("network.internet: boolean");

  const env = m.env === undefined ? {} : m.env;
  if (!isObj(env) || !Object.values(env).every((v) => typeof v === "string")) errors.push("env: object of string values");
  else for (const k of Object.keys(env)) if (k.startsWith("BG_")) errors.push(`env.${k}: BG_ variables are reserved for the box`);

  let routing: { basePath: boolean } | undefined;
  if (m.routing !== undefined) {
    const bp = isObj(m.routing) ? m.routing.basePath : undefined;
    if (typeof bp !== "boolean") errors.push("routing.basePath: boolean");
    else routing = { basePath: bp };
  }

  if (m.minBoxVersion !== undefined && (!isStr(m.minBoxVersion) || !SEMVER.test(m.minBoxVersion))) errors.push("minBoxVersion: semver");
  let media: { launch: string[] } | undefined;
  if (m.media !== undefined) {
    const launch = isObj(m.media) ? m.media.launch : undefined;
    if (!strArray(launch) || !launch.every((a) => /^[a-z][a-z0-9-]{1,31}$/.test(a))) errors.push("media.launch: list of TV app names, e.g. [\"youtube\"]");
    else media = { launch };
    if (level < 3) warnings.push("media: media providers need sdk.level 3 (media_list / media_play / media_stop commands and a status provider)");
  }

  // SDK 0.28.0: "listen" (the box's microphone input) beside "play".
  let audio: { play?: boolean; listen?: boolean } | undefined;
  if (m.audio !== undefined) {
    const a = isObj(m.audio) ? m.audio : undefined;
    if (!a || (a.play !== undefined && typeof a.play !== "boolean") || (a.listen !== undefined && typeof a.listen !== "boolean") || (a.play === undefined && a.listen === undefined)) errors.push('audio: { "play"?: true, "listen"?: true }');
    else if (integration) warnings.push("audio: integrations can't play or hear sound (yet); ignored");
    else if (a.play === true || a.listen === true) audio = { ...(a.play === true ? { play: true } : {}), ...(a.listen === true ? { listen: true } : {}) };
  }

  let captions: { show?: boolean; place?: boolean; follow?: boolean; switch?: boolean } | undefined;
  if (m.captions !== undefined) {
    const c = isObj(m.captions) ? m.captions : undefined;
    if (!c || (["show", "place", "follow", "switch"] as const).some((k) => c[k] !== undefined && typeof c[k] !== "boolean")) errors.push('captions: { "show"?: true, "place"?: true, "follow"?: true, "switch"?: true }');
    else if (integration) warnings.push("captions: integrations can't show captions; ignored");
    else {
      if (c.switch === true && c.show !== true) warnings.push("captions.switch: needs captions.show; ignored");
      if (c.show === true || c.place === true || c.follow === true)
        captions = { ...(c.show === true ? { show: true } : {}), ...(c.place === true ? { place: true } : {}), ...(c.follow === true ? { follow: true } : {}), ...(c.switch === true && c.show === true ? { switch: true } : {}) };
    }
  }

  let video: { play: boolean } | undefined;
  if (m.video !== undefined) {
    const play = isObj(m.video) ? m.video.play : undefined;
    if (typeof play !== "boolean") errors.push('video: { "play": true }');
    else if (integration) warnings.push("video: integrations can't play video on TVs; ignored");
    else video = { play };
  }

  // SDK 0.15.0: bracket matches.
  let matches: { players: [number, number] } | undefined;
  if (m.matches !== undefined) {
    const p = isObj(m.matches) ? (m.matches.players as unknown) : undefined;
    const ok = Array.isArray(p) && p.length === 2 && p.every((n) => Number.isInteger(n) && (n as number) >= 2 && (n as number) <= 64) && (p[0] as number) <= (p[1] as number);
    if (!ok) errors.push('matches: { "players": [min, max] } (2-64)');
    else if (display) warnings.push("matches: only games play matches; ignored for apps");
    else {
      matches = { players: [p![0] as number, p![1] as number] };
      if (level < 3 || !(Array.isArray(m.commands) && (m.commands as unknown[]).includes("create_room"))) warnings.push("matches: needs sdk.level 3 and the create_room command");
    }
  }
  let tournaments: boolean | undefined;
  if (m.tournaments !== undefined) {
    if (typeof m.tournaments !== "boolean") errors.push("tournaments: true or false");
    else if (m.tournaments && !display) warnings.push("tournaments: only apps run tournaments; ignored for games");
    else if (m.tournaments && integration) warnings.push("tournaments: integrations can't run tournaments; ignored");
    else if (m.tournaments) tournaments = true;
  }

  // SDK 0.16.0: guest staff links.
  let guests: { path?: string; cohosts?: boolean } | undefined;
  if (m.guests !== undefined) {
    const g = m.guests === true ? {} : m.guests;
    if (!isObj(g)) errors.push('guests: { "path"?: "/host", "cohosts"?: true }');
    else if (g.path !== undefined && (typeof g.path !== "string" || !g.path.startsWith("/") || g.path.startsWith("//"))) errors.push('guests.path: a path like "/host"');
    else if (g.cohosts !== undefined && typeof g.cohosts !== "boolean") errors.push("guests.cohosts: true or false");
    else if (integration) warnings.push("guests: integrations have no pages; ignored");
    else guests = { ...(g.path ? { path: g.path as string } : {}), ...(g.cohosts ? { cohosts: true } : {}) };
  }

  // SDK 0.20.0: a touch-only TV view.
  let kiosk: boolean | undefined;
  if (m.kiosk !== undefined) {
    if (typeof m.kiosk !== "boolean") errors.push("kiosk: true or false");
    else if (m.kiosk && !(isObj(m.routes) && typeof m.routes.table === "string")) warnings.push("kiosk: needs routes.table (the page people tap); ignored");
    else if (m.kiosk) kiosk = true;
  }

  // SDK 0.27.0: more screen pages, more admin links.
  let views: ManifestView[] | undefined;
  if (m.views !== undefined) {
    if (!Array.isArray(m.views) || m.views.length > 8) errors.push("views: a list of at most 8 { id, name, path, touch?, staff? }");
    else {
      const out: ManifestView[] = [];
      for (const v of m.views as unknown[]) {
        const o = isObj(v) ? v : {};
        if (typeof o.id !== "string" || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(o.id)) { errors.push("views[].id: lower-case letters, digits and -, like \"counter\""); continue; }
        if (out.some((x) => x.id === o.id)) { errors.push(`views: "${o.id}" twice`); continue; }
        if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 60) { errors.push(`views.${o.id}.name: up to 60 characters`); continue; }
        if (typeof o.path !== "string" || !o.path.startsWith("/") || o.path.startsWith("//")) { errors.push(`views.${o.id}.path: a path like "/counter"`); continue; }
        if (o.scene !== undefined && (typeof o.scene !== "string" || !o.scene.startsWith("/") || o.scene.startsWith("//"))) { errors.push(`views.${o.id}.scene: a path like "/counter.json"`); continue; }
        if (o.scene !== undefined && o.touch === true) warnings.push(`views.${o.id}.scene: a touch-only page has no scene; ignored`);
        out.push({ id: o.id, name: o.name.trim(), path: o.path, ...(o.touch === true ? { touch: true } : {}), ...(o.staff === true ? { staff: true } : {}), ...(typeof o.scene === "string" && o.touch !== true ? { scene: o.scene } : {}) });
      }
      if (out.length) views = out;
    }
  }
  let adminLinks: AdminLink[] | undefined;
  if (m.adminLinks !== undefined) {
    if (!Array.isArray(m.adminLinks) || m.adminLinks.length > 6) errors.push("adminLinks: a list of at most 6 { path, name }");
    else {
      const out = (m.adminLinks as unknown[])
        .filter((l): l is AdminLink => isObj(l) && typeof l.path === "string" && l.path.startsWith("/") && !l.path.startsWith("//") && typeof l.name === "string" && Boolean(l.name.trim()) && l.name.length <= 60 && (l.onCast === undefined || typeof l.onCast === "boolean") && (l.autoOpen === undefined || typeof l.autoOpen === "boolean"))
        .map((l) => ({ path: l.path, name: l.name.trim(), ...(l.onCast ? { onCast: true } : {}), ...(l.autoOpen ? { autoOpen: true } : {}) }));
      if (out.length !== m.adminLinks.length) errors.push('adminLinks[]: { "path": "/counter", "name": "Counter screen", "onCast"?: true, "autoOpen"?: true }');
      else if (out.some((l) => l.path.includes("{tv}") && !l.onCast)) errors.push('adminLinks[]: {tv} needs "onCast": true');
      else if (out.some((l) => l.autoOpen && !l.onCast)) errors.push('adminLinks[]: "autoOpen" needs "onCast": true');
      else if (out.filter((l) => l.autoOpen).length > 1) errors.push('adminLinks[]: at most one link with "autoOpen"');
      else if (out.length) adminLinks = out;
    }
  }

  // SDK 0.21.0: buttons for the game's own commands, and room presets.
  let actions: RoomAction[] | undefined;
  if (m.actions !== undefined) {
    const list = Array.isArray(m.actions) ? (m.actions as unknown[]) : undefined;
    const ok = list !== undefined && list.length <= 8 && list.every((a) => isObj(a) && isStr(a.command) && /^x-[a-z0-9-]+$/.test(a.command) && isStr(a.label) && a.label.length <= 24 && (a.confirm === undefined || (isStr(a.confirm) && a.confirm.length <= 120)) && (a.danger === undefined || typeof a.danger === "boolean"));
    if (!ok) errors.push('actions: up to 8 of { "command": "x-…", "label" (at most 24 characters), "confirm"?, "danger"? }');
    else if (display) warnings.push("actions: apps have no rooms; ignored");
    else {
      const declared = strArray(commands) ? commands : [];
      for (const a of list as RoomAction[]) if (!declared.includes(a.command)) errors.push(`actions: "${a.command}" isn't in commands`);
      if (level < 3) warnings.push("actions: only used at sdk.level 3");
      actions = (list as RoomAction[]).map((a) => ({ command: a.command, label: a.label.trim(), ...(a.confirm ? { confirm: a.confirm.trim() } : {}), ...(a.danger ? { danger: true } : {}) }));
    }
  }
  let sceneActions: SceneAction[] | undefined;
  if (m.sceneActions !== undefined) {
    if (!Array.isArray(m.sceneActions) || m.sceneActions.length > 8) errors.push('sceneActions: a list of at most 8 { "command": "x-…", "label", "tv"?, "args"? }');
    else if (level < 3) warnings.push("sceneActions: needs sdk.level 3; ignored");
    else {
      const declared = strArray(commands) ? commands : [];
      const out: SceneAction[] = [];
      for (const raw of m.sceneActions as unknown[]) {
        const a = cleanSceneAction(raw);
        if (typeof a === "string") errors.push(`sceneActions: ${a}`);
        else if (!declared.includes(a.command)) errors.push(`sceneActions: "${a.command}" isn't in commands`);
        else if (out.some((x) => x.command === a.command)) errors.push(`sceneActions: "${a.command}" twice`);
        else out.push(a);
      }
      sceneActions = out;
    }
  }
  let presets: RoomPreset[] | undefined;
  if (m.presets !== undefined) {
    const list = Array.isArray(m.presets) ? (m.presets as unknown[]) : undefined;
    const ok = list !== undefined && list.length <= 12 && list.every((p) => isObj(p) && isStr(p.id) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(p.id) && isStr(p.label) && p.label.length <= 40);
    if (!ok) errors.push('presets: up to 12 of { "id" (letters, digits, - and _), "label" (at most 40 characters) }');
    else if (new Set((list as RoomPreset[]).map((p) => p.id)).size !== list!.length) errors.push("presets: ids must be different");
    else if (display) warnings.push("presets: apps have no rooms; ignored");
    else {
      if (level < 3 || !(strArray(commands) && commands.includes("create_room"))) warnings.push("presets: needs sdk.level 3 and the create_room command");
      presets = (list as RoomPreset[]).map((p) => ({ id: p.id, label: p.label.trim() }));
    }
  }
  let results: { read: boolean } | undefined;
  if (m.results !== undefined) {
    const read = isObj(m.results) ? m.results.read : undefined;
    if (typeof read !== "boolean") errors.push('results: { "read": true }');
    else if (read && (!display || integration)) warnings.push("results: only apps read results; ignored");
    else if (read) results = { read: true };
  }
  // SDK 0.22.0: members, and on-site only.
  let members: { read?: boolean; manage?: boolean; points?: boolean; lookup?: boolean } | undefined;
  if (m.members !== undefined) {
    const mm = isObj(m.members) ? m.members : undefined;
    if (!mm || (mm.read !== undefined && typeof mm.read !== "boolean") || (mm.manage !== undefined && typeof mm.manage !== "boolean") || (mm.points !== undefined && typeof mm.points !== "boolean") || (mm.lookup !== undefined && typeof mm.lookup !== "boolean")) errors.push('members: { "read"?: true, "manage"?: true, "points"?: true, "lookup"?: true }');
    else if (integration) warnings.push('members: integrations ask for the "members" permission instead; ignored');
    else {
      if (mm.manage && !display) warnings.push("members.manage: only apps manage members; a game gets read");
      const manage = mm.manage === true && display;
      // SDK 0.34.0: "lookup": find one member by a phone or email (apps; the venue allows it per app).
      if (mm.lookup && !display) warnings.push("members.lookup: only apps look members up; a game gets read");
      const lookup = mm.lookup === true && display;
      // SDK 0.26.0: "points": this game or app awards points (the venue allows it per app).
      if (mm.read === true || mm.manage === true || mm.points === true || mm.lookup === true) members = { read: true, ...(manage ? { manage: true } : {}), ...(mm.points === true ? { points: true } : {}), ...(lookup ? { lookup: true } : {}) };
    }
  }
  let openHoursOnly: boolean | undefined;
  if (m.openHoursOnly !== undefined) {
    if (typeof m.openHoursOnly !== "boolean") errors.push("openHoursOnly: true or false");
    else if (m.openHoursOnly && integration) warnings.push("openHoursOnly: integrations have no pages; ignored");
    else if (m.openHoursOnly) openHoursOnly = true;
  }
  let onSite: boolean | undefined;
  if (m.onSite !== undefined) {
    if (typeof m.onSite !== "boolean") errors.push("onSite: true or false");
    else if (m.onSite && integration) warnings.push("onSite: integrations have no pages; ignored");
    else if (m.onSite) onSite = true;
  }
  // A game's own commands must be x-…: a typo of a standard one would never be sent.
  if (strArray(commands)) {
    for (const c of commands) if (!c.startsWith("x-") && !(STANDARD_COMMANDS as readonly string[]).includes(c)) warnings.push(`commands: "${c}" isn't a standard command; name your own "x-…"`);
  }

  if (errors.length) return { ok: false, errors, warnings };

  const sdk = m.sdk as { version: string };
  const manifest: GameManifest = {
    id: m.id as string,
    name: m.name as string,
    kind: integration ? "integration" : display ? "app" : (kind as ModuleKind),
    version: m.version as string,
    description: m.description as string | undefined,
    author: m.author as string | undefined,
    homepage: m.homepage as string | undefined,
    license: m.license as string | undefined,
    image: m.image as string,
    port: port as number,
    sdk: { version: sdk.version, level },
    routes: {
      player: routes!.player as string,
      table: routes!.table as string | undefined,
      host: routes!.host as string | undefined,
      admin: routes!.admin as string | undefined,
      ...(!integration && isStr(routes!.scene) && isStr(routes!.table) ? { scene: routes!.scene as string } : {}),
    },
    health: health as string,
    events: events as string[],
    commands: commands as string[],
    brandable: brandable as BrandableSlot[],
    contentPacks: packs as ContentPack[],
    sessionKinds: kinds as SessionKind[],
    resources: { memory: memory as string, cpus: cpus as number },
    network: { internet: internet as boolean },
    env: env as Record<string, string>,
    minBoxVersion: m.minBoxVersion as string | undefined,
    ...(media ? { media } : {}),
    ...(routing ? { routing } : {}),
    ...(spec ? { integration: spec } : {}),
    ...(audio ? { audio } : {}),
    ...(captions ? { captions } : {}),
    ...(video?.play ? { video } : {}),
    ...(matches ? { matches } : {}),
    ...(tournaments ? { tournaments } : {}),
    ...(guests ? { guests } : {}),
    ...(kiosk ? { kiosk } : {}),
    ...(views ? { views } : {}),
    ...(adminLinks ? { adminLinks } : {}),
    ...(actions?.length ? { actions } : {}),
    ...(sceneActions?.length ? { sceneActions } : {}),
    ...(presets?.length ? { presets } : {}),
    ...(results ? { results } : {}),
    ...(members ? { members } : {}),
    ...(onSite ? { onSite } : {}),
    ...(openHoursOnly ? { openHoursOnly } : {}),
  };
  return { ok: true, manifest, warnings };
}

const SETTING_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

function validateIntegration(v: unknown, errors: string[]): IntegrationSpec | undefined {
  if (!isObj(v)) {
    errors.push("integration: required object { permissions, settings? } for kind integration");
    return undefined;
  }
  const perms = v.permissions === undefined ? [] : v.permissions;
  if (!strArray(perms) || !perms.every((p) => (INTEGRATION_PERMISSIONS as readonly string[]).includes(p))) {
    errors.push(`integration.permissions: subset of ${INTEGRATION_PERMISSIONS.join(", ")}`);
    return undefined;
  }
  const settings = v.settings === undefined ? [] : v.settings;
  const out: IntegrationSetting[] = [];
  if (!Array.isArray(settings)) errors.push("integration.settings: array of { name, label, secret?, required?, placeholder?, help? }");
  else {
    const seen = new Set<string>();
    for (const s of settings) {
      if (!isObj(s) || !isStr(s.name) || !isStr(s.label)) {
        errors.push("integration.settings: each needs a name and a label");
        continue;
      }
      if (!SETTING_NAME.test(s.name) || s.name.startsWith("BG_") || s.name === "PORT") errors.push(`integration.settings: "${s.name}" must be CAPITALS_AND_UNDERSCORES, not BG_* or PORT`);
      if (seen.has(s.name)) errors.push(`integration.settings: "${s.name}" is listed twice`);
      seen.add(s.name);
      out.push({
        name: s.name,
        label: s.label.slice(0, 60),
        ...(s.secret === true ? { secret: true } : {}),
        ...(s.required === true ? { required: true } : {}),
        ...(isStr(s.placeholder) ? { placeholder: s.placeholder.slice(0, 100) } : {}),
        ...(isStr(s.help) ? { help: s.help.slice(0, 300) } : {}),
      });
    }
  }
  return { permissions: [...new Set(perms)] as IntegrationPermission[], settings: out };
}

/** The game's own admin page: routes.admin, or for an app its routes.host (where 0.6.0 apps put it). */
export const adminPath = (m: Pick<GameManifest, "kind" | "routes">): string | undefined => m.routes.admin ?? (isApp(m) ? m.routes.host : undefined);

/** True for apps (menus, signage…), including SDK 0.5.0's "display". No kind: a game. */
export const isApp = (m: Pick<GameManifest, "kind">): boolean => m.kind === "app" || m.kind === "display";

/** True for integrations (SDK 0.12.0): connectors with no pages, listed under Smart home. */
export const isIntegration = (m: Pick<GameManifest, "kind">): boolean => m.kind === "integration";

/** @deprecated SDK 0.5.0 name; use isApp. */
export const isDisplayModule = isApp;

/** Fills a table route template with a room code. */
export function tableUrl(manifest: Pick<GameManifest, "routes">, roomCode: string): string | undefined {
  return manifest.routes.table?.replace("{code}", encodeURIComponent(roomCode));
}

/** SDK 0.35.0: the scene document's path for a room ("{code}" filled in), or for an app as it is. */
export function scenePath(manifest: Pick<GameManifest, "routes">, roomCode?: string): string | undefined {
  const s = manifest.routes.scene;
  if (!s) return undefined;
  if (!s.includes("{code}")) return s;
  return roomCode ? s.replace("{code}", encodeURIComponent(roomCode)) : undefined;
}

/**
 * The reverse of tableUrl: the room code in a table URL (path + query, origin
 * removed), or undefined when the URL isn't this game's table route.
 */
export function roomFromTableUrl(manifest: Pick<GameManifest, "routes">, pathAndQuery: string): string | undefined {
  const t = manifest.routes.table;
  if (!t || !t.includes("{code}")) return undefined;
  const [pre, post] = t.split("{code}");
  if (!pathAndQuery.startsWith(pre) || !pathAndQuery.endsWith(post) || pathAndQuery.length < pre.length + post.length + 1) return undefined;
  const raw = pathAndQuery.slice(pre.length, pathAndQuery.length - post.length);
  if (/[/?&#]/.test(raw)) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/** Compares semver strings (pre-release tags ignored). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[-+]/)[0].split(".").map(Number);
  const pb = b.split(/[-+]/)[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}
