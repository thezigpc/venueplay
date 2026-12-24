# Bar Games SDK (`@bargames/sdk`)

How to make a web game run on a Bar Games box: venue branding, events for Home
Assistant, and remote control from the venue's iPad. Every step is optional. A game
works on the box at level 0 with no code changes, and still runs **standalone**
(off a box) at every level.

## Integration levels

| Level | You add | The venue gets |
|---|---|---|
| **0: Hosted** | A `bargames.json` and a container image | Hosting, venue Wi-Fi gate, PIN, on/off, casting to TVs, a theme stylesheet injected into your HTML |
| **1: Branded** | Read the venue context and use the `--venue-*` CSS variables | The game in the venue's colors, logo and name |
| **2: Connected** | `bg.emit(...)` on game events | Home Assistant triggers, live events on the iPad, stats |
| **3: Controllable** | `bg.onCommand(...)` and a status provider | Start/pause/end from the iPad, schedules, Home Assistant actions |

`examples/hello-game` is a complete level-3 game in about 150 lines. **Retrofitting an
existing game?** Follow [integration/README.md](../integration/README.md). It's the
step-by-step guide, and it comes with the packaged SDK and snippets.

## 1. The manifest: `bargames.json`

```jsonc
{
  "id": "bingo",                       // slug; default hostname label (bingo.example.com)
  "name": "Bingo",
  "version": "1.4.0",                  // semver
  "image": "ghcr.io/you/bingo:1.4.0@sha256:…",   // pin by digest for releases
  "port": 3002,                        // your server's port inside the container
  "sdk": { "version": "0.1.0", "level": 3 },
  "routes": {
    "player": "/",
    "table": "/room/{code}?role=table",  // big-screen view; {code} = room code
    "host": "/?host=1"
  },
  "health": "/health",
  "events": ["room_created", "round_started", "claim_pending", "winner", "game_over"],
  "commands": ["start", "pause", "resume", "end"],
  "brandable": ["displayName", "tagline", "accent"],
  "sessionKinds": ["venue", "patron", "private"],
  "resources": { "memory": "512m", "cpus": 1 },
  "network": { "internet": false },      // false = no internet, no LAN (recommended)
  "env": { "GAME_NAME": "Bingo Night" }  // static, non-secret; BG_* is reserved
}
```

Check it with `bargames validate .` (the CLI ships with the SDK).

**Apps (SDK 0.6.0):** `"kind": "app"` marks an app (a menu, signage…) instead of a game:
no rooms, `sessionKinds` unused, level 1. `routes.table` (its TV view, no `{code}`) is
optional; with it the box casts the app without a room and can put it on idle TVs or start
it on a TV at boot. The box installs and updates apps on its Apps tab and lists them apart
from the games (`ctx.venue.apps`). `kind` defaults to `"game"`. SDK 0.5.0's
`"kind": "display"` is read as `"app"`; boxes older than 0.5.0 ignore `kind`.
Helpers: `isApp(manifest)` (`isDisplayModule` is its 0.5.0 alias).

**Sound (SDK 0.13.0, box 0.15.0):** `"audio": { "play": true }` lets an app or game play
its own audio on the box's speakers. These are the box's jack or HDMI, Bluetooth speakers
and AirPlay TVs, which the venue sets up under Settings → Connected devices. Use
`bg.audio` (or `@bargames/sdk/audio`) and `bg.fromBox(req)`. Guide: [AUDIO.md](AUDIO.md).

**Microphone and captions (SDK 0.28.0, box 0.40.0):** `"audio": { "listen": true }` lets an
app hear the box's microphone input (a USB audio card or mic the venue plugs in) through
`bg.audio.inputs()` / `bg.audio.listen()`: raw 16-bit PCM, never recorded by the box.
`"captions": { "show": true }` lets it put live captions on the venue's TVs with
`bg.captions.show({ text, final, tvs? })`; the box draws a caption bar over its TVs.
The venue allows both per app under Settings → Connected devices. Games that place
captions themselves declare `"captions": { "place": true }` and call `watchCaptions(fn)`
(client) on their TV page; the box then leaves its bar off that page. SDK 0.29.0 (box
0.42.0): the box decides which TVs get captions (the venue's caption TVs, and the room a host
chose); a game declares `"captions": { "follow": true }` and calls
`bg.captions.follow(roomCode)` / `unfollow(roomCode)` from its host controls. SDK 0.31.0
(box 0.49.0): a captioning app with `"captions": { "show": true, "switch": true }` is started
and stopped by the box's Captions switch, through `bg.onCommand("captions_switch", …)`. Guide:
[AUDIO.md](AUDIO.md) "Microphone input and captions".

**Video on TVs (SDK 0.17.0, box 0.27.0):** `"video": { "play": true }` lets an app hand a
venue TV a video link that the TV plays itself, streaming straight from the link's server
(a media server such as Jellyfin). The box never carries the video:
- **Apple TVs** get it over AirPlay: full 4K and HDR, `startAt` and seek work.
  The Apple TV must be paired twice, with "Pair TV control" and then a second PIN for AirPlay.
  Without that, `reason: "needs-pairing"`.
- **Rokus** play it in their built-in player. A Roku can't seek or start part-way through.
- **Venuebox apps** (SDK 0.18.0, box 0.28.0; Android/Google TV and PC clients with a player)
  have `video.kind: "venuebox"` and `video.formats` (containers, video and audio codecs,
  `maxHeight`, `seek`, `passthrough`): what they play directly, so ask the media server for
  that or for a transcode. With `seek: true`, seek and `startAt` work.
- **Audio tracks and subtitles** (SDK 0.19.0, box 0.29.0): players with `video.formats.tracks`
  take `playVideo`'s `tracks` and switch by themselves (`videoControl(id, { audio })`,
  `{ subtitle }`), with no new stream. `videoStatus` reports `audio`, `subtitle` and `remote`
  (what was asked from the TV's own remote for you to do: `"next"`, `"previous"`, a track
  the player doesn't have). Details: integration/README.md.
- **Screens plugged into the box** (SDK 0.18.2, box 0.28.2) have `video.kind: "local"` and
  `formats` too (mpv on the box; SDR only). Treat them like Venuebox apps.

The calls:
- `bg.tvs()[].video` (`{ kind: "appletv" | "roku", model }`) says which TVs can take a link.
- `bg.playVideo(displayId, { url, mime?, title, poster?, startAt? })` hands the TV the link.
  `mime` picks the Roku's player format.
- `bg.videoControl(displayId, "pause" | "resume" | "stop" | { seek: seconds from the start })`.
- `bg.videoStatus(displayId)` returns `{ state, position?, duration?, message? }`. Poll it
  every few seconds while a video plays.

The box never logs or stores the link, since it may carry the server's key. Don't put it in
events either. The standard events are `video_started { tv, title }` and
`video_stopped { tv }`. In the mock box, fake-bar is a Roku 3930X and fake-patio is an
Apple TV 4K; a video "plays" for 90 s.

**When your video ends (box 0.50.0):** the venue chooses where the TV goes once your video
ends or you stop it: back to what the box showed before, nothing, the idle screen or an app's
TV page (TVs page, "When a video ends"). You pass nothing: keep stopping through
`bg.videoControl(displayId, "stop")`. The box waits a few seconds first, so playing the next
video keeps the TV, and it does nothing if something else has taken the TV meanwhile. A video
that finishes by itself counts once `videoStatus` has read stopped or error twice in a row.

**Admin links (SDK 0.27.0):** `"adminLinks": [{ "path": "/counter", "name": "Counter screen" }]`
(at most 6) adds buttons to your entry in the box admin that open those pages signed in as
staff. SDK 0.33.0 (box 0.51.0): `"autoOpen": true` on one `onCast` link makes the device that cast
you to a single TV open that page by itself. SDK 0.32.0 (box 0.50.0): with `"onCast": true` the admin also offers the link right
after staff put you on a TV, one button per TV, and `{tv}` in the path (only with `onCast`)
becomes that TV's id, URL-encoded: `{ "path": "/staff#tv={tv}", "name": "Remote", "onCast": true }`.
A link with `{tv}` isn't shown anywhere else.

**Scene steps (SDK 0.32.0, box 0.50.0):** staff can add your own steps to their scenes.
Each is one of your `x-` commands (needs `sdk.level` 3), at most 8:

```json
"commands": ["x-vote-open"],
"sceneActions": [{
  "command": "x-vote-open",
  "label": "Open the movie vote",
  "tv": "one",
  "args": [
    { "id": "minutes", "label": "Minutes", "type": "number", "min": 1, "max": 30, "default": 5 },
    { "id": "announce", "label": "Announce it", "type": "boolean", "default": true }
  ]
}]
```

`tv`: leave it out for no TVs, `"one"` for exactly one, `true` for any number (you get one
command per TV, in order, with `args.displayId`). Args are `number` (`min`, `max`,
`default`), `boolean` (`default`) or `text` (`max` 1-200, `default?`), at most 6. The box
checks them when the scene is saved (`cleanSceneArgs`). Answer `ok: false` with a message
if you can't do it; staff see it in the scene's result.

**More scene steps (box 0.50.0, nothing to do in your app):** staff scenes can also press
remote keys, step TV volume, set a speaker's volume, put an announcement on some TVs, run
another scene and end one game's rooms.

**Guest hosts (SDK 0.16.0, box 0.19.0):** an app that declares
`"guests": { "path"?: "/kj", "cohosts"?: true }` can be handed to a guest: staff make a guest
link in the box admin (Tonight → Guest hosts, or the app's details), and the gateway gives
that guest a cookie for this app only and tells the app `x-bargames-guest` (id),
`x-bargames-guest-role` (`host` | `cohost`) and `x-bargames-guest-name`. Read them with
`bg.guest(req)`; guests aren't staff. A guest host can add co-hosts with
`bg.guests.addCohost(req, label)` when the app declares `cohosts` and the venue allowed it;
`bg.guests.list()` and `revoke(id)` manage them. Links end at closing time (or after the
hours staff chose), on "Turn off", or when the admin password changes; a co-host ends with
their host. Results can mark teams: `results[].player.team: true`.

**Members (SDK 0.22.0, box 0.33.0):** the venue's members live in core (docs/MEMBERS.md).
`"members": { "read": true }` gives any module `bg.member(req)` (a display name, never
contact); `"members": { "lookup": true }` plus the venue's OK (SDK 0.34.0) gives an app
`bg.members.lookup({ phone })`: one member's id and display name, rate-limited, no list; `"members": { "manage": true }` plus the venue's OK gives a check-in app
`bg.members` (the list, check-ins, PINs, points, one-time member links); integrations with
the `members` permission (POS connectors) get contact, their own link per member and a
`member` message on the stream. `"onSite": true` keeps an app for people at the venue; the
gateway enforces it and sends every app `x-bargames-on-site` (`bg.onSite(req)`; SDK 0.24.0:
`bg.onSiteVia(req)` says whether that's the venue LAN, its public address or a whitelisted one).
SDK 0.24.0: `"openHoursOnly": true` closes an app outside the venue's business hours (box
0.35.0; the venue can override it per app and add an early/late margin). For a part of an
app, ask `venueOpen(ctx.venue)` or `bg.venueOpen()`: `{ known, open, opensAt?, closesAt?, why? }`.

**What staff see of a room (SDK 0.21.0, box 0.32.0):** a room's status may add `next: {
label }` (the Next button's text), `round` / `rounds`, `phaseLabel`, `spectators` and a
`review` list (`[{ id, text, author?, at? }]`) that staff resolve with the standard commands
`approve_item` / `hide_item` (`bg.onReview`). The manifest may add `actions` (buttons for
the game's own `x-` commands on the Rooms page), `presets` (setups staff pick for a new
room; `create_room`'s `args.preset`) and, for apps, `results: { read: true }`
(`bg.results()` reads what games reported). `roomExtras()` in `status.ts` says what's
well-formed; core runs it before the admin sees a room. Also: `ctx.venue.contentLevel`
("family" | "adult"), `--venue-surface-2` / `--venue-border` / `--venue-muted` in the
theme, and `AttentionItem.count`.

**The box's own screens (SDK 0.20.0, box 0.31.0):** `bg.screen(req)` returns
`{ id, name, touch }` when the request comes from a screen plugged into the box (and the
virtual test TV), else undefined. The broker sets a signed `bg_screen` cookie in its own
Chromium for the site it shows; the gateway checks it with a key core gives it (derived
from the broker token), strips it and sends `x-bargames-screen`, `-screen-name`
(URI-encoded) and `-screen-touch`. A kiosk page can trust such a screen with no setup step.
`"kiosk": true` in the manifest marks `routes.table` as a page people tap: the box offers it
only for touch screens and never for idle TVs. `checked_in` (`{ visit, firstVisit }`) is a
standard event, and `ctx.venue.country` is the venue's ISO 3166-1 code when staff set it.

**Bracket matches (SDK 0.15.0):** a game that declares `"matches": { "players": [min, max] }`
plays one tournament match per room: `create_room` gets `args.match` (`id`, `players`, `title`),
and the game reports `bg.reportResults({ roomCode, matchId, results })`. A tournament app
(`"tournaments": true`, command `"match_result"`) uses `bg.matches.games()`, `start()`,
`get()` and `onResult()`; the box makes the room, keeps the match record and tells the app
the result (or that the room closed without one: `cancelled`).

**Hosting from the box (SDK 0.14.0):** hosted games answer the standard commands
`host_link` (staff take over: a new host token; the old host stays on as a co-host),
`cohost_link` `{ minutes? }` (a single-use, expiring co-host invite: `{ url, expiresAt }`) and
`remove_cohost` `{ memberId }`. GameKit 0.8.0's `HostSeats` keeps the rules and
`wireBarGames({ seats })` answers them; the box's Rooms page offers "Take over as host" and
"Add a co-host" for every room. Co-hosts run the game but can't end it or remove anyone.

**"Join at" addresses (SDK 0.13.1):** the client's `joinDisplay(ctx, path)` returns
`{ url, short }`: `url` for the QR code, and `short` ("play.example.net/bingo") to print under
it. Venue addresses have no spaces, so break `short` after "." and "/" (`<wbr>`) and shrink
long ones; GameKit's `<JoinAddress>` does this. Test with
`bargames mock-box --public-url https://play.example.net/<id>`. Box 0.15.6 also answers
short room links, `play.<venue>/AB12` (SDK 0.13.2: `joinDisplay(ctx, path, code).roomShort`,
`roomLink(ctx, code)`), for rooms whose status has a `joinPath`.

## 2. What the box gives your container

| Env var | Meaning |
|---|---|
| `PORT` | The port from your manifest |
| `BG_GAME_ID` | Your game id |
| `BG_CORE_URL` | Where the SDK reaches the box (internal network) |
| `BG_GAME_TOKEN` | Secret for events/commands. **Never send it to browsers** |
| `BG_PUBLIC_URL` | Your public origin, e.g. `https://bingo.example.com` |
| `BG_DATA_DIR` | `/data`: your only writable, persistent directory |

**Sandbox rules:**
- The root filesystem is read-only, plus a 64 MB `/tmp`.
- The container runs non-privileged with no capabilities and memory/CPU limits.
- Its network is private, and only the box's gateway can reach it.

**Requests arrive through the gateway with:**
- `x-bargames-via: 1`
- `x-bargames-client-ip`
- `x-bargames-access`: `local`, `venue-ip`, `whitelist`, `pin` or `open` (the venue lets anyone play, so the player may be anywhere)
- `x-forwarded-proto`

WebSockets (socket.io) are proxied.

## 3. Server: `@bargames/sdk/server`

```ts
import { createBarGames } from "@bargames/sdk/server";

const bg = createBarGames({ gameId: "bingo", defaultName: process.env.GAME_NAME ?? "Bingo Night" });

app.use(bg.middleware());               // serves /__bargames/* (venue.json, theme.css, command, status)

// Level 2: events. Fire-and-forget; queued and retried briefly; no-op when standalone.
bg.emit({ type: "winner", roomCode: room.code, sessionKind: room.kind, data: { name: player.name } });

// Level 3: commands from the iPad / schedules / Home Assistant.
bg.onCommand("start", ({ roomCode }) => {
  const room = rooms.get(roomCode!);
  if (!room) return { ok: false, message: "no such room" };
  room.start();
  return { ok: true };
});
bg.setStatusProvider(() => ({
  rooms: [...rooms.values()].map((r) => ({ code: r.code, kind: r.kind, players: r.players.size, phase: r.phase })),
}));

// Venue branding on the server (e.g. for server-rendered pages or the GAME_NAME default).
const ctx = await bg.venue();           // cached 30 s; standalone defaults off a box

// Real player IP (rate limits, logs). On a box: from the gateway. Off a box:
// cf-connecting-ip, else the socket address. Works with socket.io's socket.request.
const ip = bg.clientIp(req);
```

Gateway headers (`x-bargames-*`) are trusted only when `bg.connected`, so nobody can
spoof them on a standalone deployment.

**Standard events:**
`room_created`, `room_closed`, `players_changed`, `round_started`, `round_ended`,
`claim_pending`, `winner`, `game_over`. Custom events must start with `x-`, for
example `x-pool-break`.

**Standard commands:**
`start`, `pause`, `resume`, `next_round`, `end`.

### Native scenes: your TV page on TVs with no browser (SDK 0.35.0, box 0.54.0)

A Roku running the Venuebox app has no browser. It can still show your TV page if you also
describe that page as a **scene**: JSON with pictures, text and boxes on a 1920x1080 layout,
which the TV draws itself. The full format is in `docs/NATIVE-CLIENTS.md` ("Native scenes").

```jsonc
// bargames.json
"routes": { "player": "/", "table": "/tv", "scene": "/tv.json" }
// a game: "table": "/room/{code}?role=table", "scene": "/room/{code}/scene.json"
```

```ts
import { sceneTable, sceneQr, type SceneDocument } from "@bargames/sdk";

app.get("/tv.json", (req, res) => {
  const doc: SceneDocument = {
    v: 1,
    background: "#101528",
    overlay: [sceneQr(joinLink, { x: 1660, y: 820, size: 200 })],
    slides: sceneTable({ title: "Standings", columns: [{ label: "#", width: 1 }, { label: "Name", width: 6 }, { label: "Pts", width: 2, align: "right" }], rows }),
  };
  bg.sendScene(req, res, doc); // ETag and 304; a countdown's endsAt goes out as seconds left
});

await bg.sceneChanged();              // a score changed: TVs fetch now, not at the next refresh
await bg.sceneChanged({ room: code }); // only that room's TVs
```

- **No sign-in on the scene link or its pictures.** The TV sends only the box's screen
  cookie, so `bg.screen(req)` works. Answer `200` directly: a redirect is refused.
- **Pictures:** PNG or JPEG, at most 1920x1080 and about 1 MB, no larger than drawn.
- **Text:** one font (Inter). A TV measures wider than a browser: leave 15% spare width.
- **Moving parts:** `countdown` and `progress` items; the TV animates them from the fetch.
- **SDK 0.36.0 (level 2):** up to 200 slides; slide `id`, `transition`, `overlay: false`,
  `every` (minutes) and `next`; items `clock` (`zone: ctx.venue.timezone`), `column` and
  `grid`; `radius`, `colorTo` and `border` on boxes; `image.required`; document `change`,
  `captions` (a box for captions and announcements) and `offline { maxAge }`. No emoji:
  `sceneText(s)`. The rules are in `docs/NATIVE-CLIENTS.md`, "Level 2".
- **Only apps under a path of the venue's hostname** (`"routing": { "basePath": true }`)
  get a scene on a TV: the TV asks the box by its IP address.
- **Check it:** `npx bargames check` validates the live scene; the mock box draws it at
  `/__bargames/scene-preview?url=/tv.json`.
- A TV with a browser (desktop, Android, AirPlay, plugged-in screens) keeps getting
  `routes.table`. Off a box nothing changes.

## 4. Browser: `@bargames/sdk/client`

```ts
import { getVenue, applyTheme, gameName, watchVenue } from "@bargames/sdk/client";

const venue = await getVenue();         // null when served without the SDK middleware
applyTheme(venue, { title: true });     // no-op when null or standalone: off a box nothing changes
document.querySelector("h1")!.textContent = gameName(venue, "Bingo Night");
```

`isOnBox(ctx)` tells you whether the game is running on a box. `watchVenue` only fires
on a box. If the page isn't served by the game server (a Vite dev server on another
port), pass `{ base: serverUrl }` to `getVenue` or `watchVenue`.

Then style with the variables. Always include a fallback, so the game still looks right
when it runs standalone:

```css
body { background: var(--venue-bg, #101528); color: var(--venue-text, #f4f6ff); font-family: var(--venue-font, system-ui); }
.ball { background: var(--venue-primary, #f2b33d); }
.accent { color: var(--venue-accent, #4cc9f0); }
```

The variables are:
- `--venue-bg`
- `--venue-surface`
- `--venue-text`
- `--venue-primary`
- `--venue-accent`
- `--venue-font`
- `--venue-radius`
- `--venue-logo` (a CSS `url()`)

**React hook** (the games use React 18):

```tsx
import { applyTheme, watchVenue, type VenueContext } from "@bargames/sdk/client";
import { useEffect, useState } from "react";

export function useVenue(): VenueContext | null {
  const [ctx, setCtx] = useState<VenueContext | null>(null);
  useEffect(() => watchVenue((c) => { applyTheme(c); setCtx(c); }), []);
  return ctx;
}
```

**The venue around the game (SDK 0.4.0).** All of these are empty / no-ops standalone:

```ts
import { gamesLink, announcementBanner, gamesListUrl, otherGames, activeAnnouncement } from "@bargames/sdk/client";

const link = gamesLink(venue, { container: landingEl }); // "← All games" + "Also playing: …", landing page only
const news = announcementBanner(venue);                   // staff announcement, sticky strip at the top (phone pages)
watchVenue((c) => { link.update(c); news.update(c); }, 30_000);
```

- `gamesListUrl(ctx)`: the venue's games list (`ctx.venue.playUrl`).
- `otherGames(ctx)`: the other games on tonight (`ctx.venue.games`, this one left out).
- `activeAnnouncement(ctx)`: `{ id, text, until? }` unless expired.
- `gamesLinkHtml(ctx)` / `GAMES_LINK_CSS`: the link's escaped HTML and CSS, for your own
  rendering. The box's gateway adds the same link to the landing page of games without
  the SDK (level 0).
- In status, `joinPath` on a room (e.g. `/join/KQ7P`) puts a **Join** button for it on
  the venue's games list (venue and patron rooms only).

**SDK 0.8.0 additions:**
- `bg.checkVenuePassword(password, clientIp?)` (server): true when it's the venue box's admin
  password, so the game's admin login accepts it too (the box limits guesses). Kit 0.5.0:
  `createAdminAuth({ venuePassword: (pw, ip) => bg.checkVenuePassword(pw, ip) })`.
- Box admin login sets the venue-wide staff cookie, so `bg.isStaff` holds on direct visits.

**SDK 0.7.0 additions:**
- `bg.isStaff(req)` (server): true for staff signed in to the box admin (the gateway's
  `x-bargames-staff: 1`, trusted only on a box). With the game kit:
  `adminRouter({ ..., trusted: (req) => bg.isStaff(req) })` and `staffSignIn()` on the
  client. Manifest `routes.admin`: the page the box links to.
- `CreateRoomArgs.firstJoinerHosts`: the box put the room on a TV with no host; the first
  player to join becomes the host. **The offer closes as soon as anyone attaches to the host
  seat**, including staff opening the returned `hostUrl` (box 0.15.5's Rooms page shows it at
  any time). Otherwise the next player to scan the QR code gets the same host seat.

**SDK 0.5.0 additions:**
- `ctx.venue.location` (`{ latitude, longitude, label? }`), `ctx.venue.timezone` (IANA),
  `ctx.venue.units` (`"imperial" | "metric"`), `ctx.venue.modules` (display modules;
  never in `ctx.venue.games`).
- `--venue-on-primary` / `theme.colors.onPrimary?`: text on the primary color. Absent,
  `onPrimary(colors)` picks #111111 or #ffffff by contrast.
- `markSharedScreen(on?)` / `isSharedScreen()`: mark a page as a TV/shared screen
  (`<html data-bargames-screen="shared">`). `tableMode` does it for you. The announcement
  banner hides there; `ANNOUNCEMENT_HIDE_CSS` does the same for your own markup with
  class `bargames-announcement`.
- `tableMode` keeps the screen awake; a game needs no wake-lock code of its own while
  it's on.

**Big-screen (`table`) views:**
- Design for 1080p, seen from across a room: text 3vh or larger, no hover, and safe margins of about 4–5%.
- The broker loads the table view in Chromium and casts it. Keep animations light: a static board at 10–15 fps is cheaper than 30 fps motion.

## 5. Session kinds

Rooms are `venue` (run by staff, shown on the venue TVs), `patron` (started by a guest
from the landing page) or `private` (a booking). Pass the kind in events. Typical uses:
- Only the host gets controls in `venue` rooms.
- In `patron` rooms, the first player becomes host.

## 6. Retrofitting an existing game (e.g. Bingo)

See [integration/README.md](../integration/README.md).

## 7. Testing without a box

The `bargames` CLI ships with a pretend box:

| Command | What it does |
|---|---|
| `bargames mock-box [dir]` | Fake core on :7199 (venue context in loud test colors, prints and validates your events) and a fake gateway on :7080 in front of your game (adds the `x-bargames-*` headers, proxies WebSockets) |
| `bargames check [dir]` | Conformance checks: health, venue.json, theme.css, status auth and shape, every declared command wired |
| `bargames status` | Room status, as the box's iPad sees it |
| `bargames command <name> --room CODE` | Sends a command |

## Versioning

- `PROTOCOL_VERSION` changes only on breaking changes. The box supports the current and previous major version.
- New SDK versions only add optional fields, helpers and commands. The box never checks
  `sdk.version`: it goes by `sdk.level` and the declared events and commands, so a game
  on an older SDK keeps working and just doesn't use the newer features.
- Manifests declare `sdk.version`.
- `minBoxVersion` keeps a game off boxes that are too old for it.
