# Native clients: apps on the TV that pair with the box

Status: **planning.** Nothing built yet. Client projects (scaffolding only):
`C:\CodeProjects\VenueboxRokuClient`, `VenueboxAndroidClient`, `VenueboxiOSClient`,
`VenueboxDesktopClient` (Windows and macOS, plus Linux for child boxes).
This file is the shared contract: the box side and every client follow it.

## Why

Today the box drives TVs with nothing installed on them. It renders each game's TV page in
its own Chromium, encodes it (QuickSync) and mirrors it over AirPlay. That works with any
AirPlay TV, but every TV page costs the box an encoder and adds 1–2 s of delay.

A small app on the TV (or on a PC driving it), paired once with the box, can do better:

| Client | How it shows a game | Box cost | Delay |
|---|---|---|---|
| Windows / macOS / Linux PC (`VenueboxDesktopClient`) | Its own Chromium (Electron), **one window per attached screen** | none | ~0 |
| Android / Google TV (`VenueboxAndroidClient`) | Opens the TV page itself in a WebView (Chromium): **no encoding** | none | ~0 |
| iPad / iPhone (`VenueboxiOSClient`, iOS) | WKWebView, same as Android | none | ~0 |
| Apple TV (`VenueboxiOSClient`, tvOS target) | tvOS has **no web view**: plays the box's HLS stream (AVPlayer) | one encode, shared | 2–6 s |
| Roku (`VenueboxRokuClient`) | Roku has **no browser**: plays the box's HLS stream (SceneGraph Video) | one encode, shared | 2–6 s |

So PCs, Android/Google TV and iPads get the biggest win: they render the game themselves.
Roku and Apple TV still need the box to encode, but **HLS is encoded once per page and
fanned out to any number of TVs**, with no AirPlay pairing quirks, and the app can show the
box's status, reconnect on its own, and start at power-on.

**Child boxes.** A venue's cheap PC or mini PC running the desktop client is a "child box":
one device, several TVs (one per HDMI/DisplayPort output), paired once, each output listed
as its own TV on the box's TVs page. A Linux mini PC with the client is the cheapest way to
add 2–3 wired TVs with no encoding on the main box.

## Delivery methods (broker)

The broker already has the slots (`apps/broker/src/types.ts`, `DeliveryMethod`):
- `native-url`: the client opens a URL itself (desktop, Android, iOS).
- `roku-hls`: the box renders + encodes HLS; the client plays it. Apple TV uses it too
  (rename to `hls` when it's built). Today `hlsUrl()` throws "not built".
- `airplay`: unchanged, for TVs without our app.
- `scene` (box 0.54.0): the client draws the page itself from a scene document. See "Native scenes" below.

Each paired screen is a **display** like any other (a `venuebox` driver), so casting, idle
screens, startup choices, previews and the TVs page all work unchanged.

## Pairing (once per device)

Pairing is per **device**; a device reports one or more **screens**, and each screen is a
display on the box (id `<device id>:<screen id>`).

1. **Discovery.** The box advertises `_venuebox._tcp` over mDNS (address, box id, name).
   Clients list boxes found on the LAN; "enter the box address" is the fallback (other
   VLAN, mDNS blocked). Clients reach the box over the **venue's own network only**.
   Tailscale is for our management and remote support, not for clients; connecting
   remote clients over Tailscale would be an option only for a venue that pays for its
   own Tailscale plan (not planned for v1).
2. **Code.** The client asks the box to pair (`POST /pair/start` with its device info:
   platform, model, screens, app version) and gets a **6-digit code**, which it shows on
   screen. Staff type the code on the box's TVs page (like AirPlay pairing today).
3. **Credentials.** The box answers the client's poll with a device id and a long-lived
   **device token**, stored on the device (OS credential store: Windows Credential
   Manager / DPAPI, macOS and iOS Keychain, Android Keystore, Roku registry). Staff can
   rename, group or **revoke** the device on the TVs page; revoking kills the token.

Pairing endpoints are served by core on the LAN only (the gateway's `local` access rule),
never through the Cloudflare tunnel.

## Control channel

After pairing the client keeps one **WebSocket** to the box
(`wss://<box>/__venuebox/client`, token in the first message), reconnecting with backoff.

Box → client:
- `show { screen, url, kind: "native-url" | "hls", title }`: open a TV page (WebView) or
  play an HLS URL (player) on one screen. The box only sends delivery methods the client
  declared.
- `off { screen }`, `reload { screen }`
- `identify { screen, label }`: flash the screen's name (find which TV is which)
- `preview { screen, requestId }`: send a picture of the screen
- The idle screen is an ordinary `show` (kind `native-url`); there's no separate `idle`
  message. Its URL is usually a **`data:text/html` page**, not http(s): WebView clients must
  load it (Android: decode and `loadDataWithBaseURL`; a long data: URL in `loadUrl` is
  unreliable).
- **TV pages are laid out for a 1920x1080 CSS viewport** (every box path does this: AirPlay,
  local screens, the desktop client; 4K panels at scale 2). WebView clients must pin the
  viewport to 1920 CSS px and scale to the panel. A TV's default density gives about 960 CSS
  px, and pages then hit their phone layouts.
- Planned, not built: `settings { screen, … }` (per-TV zoom/overscan/rotation from the TVs
  page). Clients ignore message types they don't know, so it can be added later.

Client → box:
- `hello { token, platform, model, appVersion, screens: [{ id, name, w, h, hz }], deliveries: [...] }`
  (one screen for TVs and phones; one per output on a desktop client)
  - Box 0.39.0, `wake?: { macs: string[] }` (PCs and laptops): Wake-on-LAN. Every physical
    adapter's MAC (wired and Wi-Fi, not virtual ones: Hyper-V, VMware, VirtualBox, VPNs; not
    all-zero), lower-case `aa:bb:cc:dd:ee:ff`, at most 8, remembered across runs (an Ethernet
    port unplugged today still counts). The box keeps the last list per device; the TVs page's
    **Wake** button (offline devices) sends the magic packet to all of them on every LAN the
    box is on (255.255.255.255 and each subnet broadcast, ports 9 and 7, three times). Older
    boxes ignore the field. The PC needs Wake on Magic Packet in its adapter and BIOS (and
    Windows Fast startup off to wake from shut down); over Wi-Fi it rarely works.
- `screens [...]`: a monitor/TV was plugged in or unplugged, or a screen's mode changed (any
  client; keep the same screen id for a mode change); the box adds the new displays and
  answers with a fresh `welcome`. Box 0.38.5: a screen missing from the list is remembered,
  not listed (no TV on the TVs page, no casting) with its name, room, touch and content until
  the device reports the same id again, so **screen ids must be stable** (desktop 0.6.1:
  `main`, `internal`, `x-<hash of the monitor's EDID name>`). Purely numeric ids (older
  desktop apps: Windows' monitor numbers) are dropped instead, and their settings move to the
  one new screen. A device that's offline (asleep, off) keeps its screens, shown offline. `w`/`h` are the panel's physical
  pixels (a label on the TVs page only; pages stay 1920x1080 CSS)
- `state { screen, showing, playing | buffering | error, detail }` (feeds the TVs page and
  the startup rules' "online" check)
- `preview { screen, jpeg }` on request (WebView clients; HLS previews come from the box)

The protocol is versioned (`v: 1` in `hello`); the box keeps the previous version working,
the same rule as the game SDK.

## v1 as built (box side, 2026-11-12)

- **Where:** the broker (it owns the displays and shares the host's network), port
  **7210** (`CLIENT_PORT`), plain HTTP/WebSocket for the venue LAN (never through the
  Cloudflare tunnel; Tailscale is for management only, not a client path). Clients use
  `http://<box LAN address>:7210`. `VENUEBOX=off` turns it off.
- **Endpoints and messages:** exactly as typed in
  `apps/broker/src/venuebox/protocol.ts` (the source of truth for field names):
  `GET /health`, `POST /pair/start`, `GET /pair/status?id=`, WebSocket `/client`.
  The first message is `hello`; the box answers `welcome` (device id, name, a label per
  screen) or `error` + close (4401 bad token, 4403 revoked, 4400 protocol, 4409 replaced
  by a newer connection of the same device). The box pings every 30 s.
- **Pairing codes** last 10 minutes; 3 pending per source address, 20 in all. The token is
  handed out once (the next status poll is 404).
- **Reconnects:** on `hello` (and for newly plugged screens) the box re-sends what each
  screen was showing.
- **Admin:** TVs page, "Venuebox apps" card (pair by code, rename, remove) and Identify on
  each Venuebox screen's card. Core reaches it through `/api/broker/venuebox*`.
- **Discovery (box 0.16.2):** the broker answers mDNS (DNS-SD) on the venue LAN, so apps
  find the box without typing an address that DHCP can change:
  - browse **`_venuebox._tcp.local`** (a PTR query to 224.0.0.251:5353; any DNS-SD library:
    Bonjour/`Zeroconf`, Android `NsdManager`, Roku has none, so it takes the address);
  - the instance name is the **venue's name** (Settings → Venue), the SRV record gives port
    **7210** and host `bargames-<id>.local`, A records give every LAN IPv4 address of the box;
  - TXT: `v=1`, `id=<12 hex>` (stable for this box: remember the box by it, not by its IP),
    `name=<venue name>`, `path=/venuebox`;
  - the box announces itself at start and every 2 minutes, and answers legacy-unicast
    queries (from a port other than 5353) directly.
  Pairing still needs the 6-digit code; discovery only finds the box. `DISCOVERY=off` turns it
  off. Networks with client isolation block mDNS too: keep "type the address" as the fallback.
- Not yet: HLS for Roku/Apple TV; a route that sends `reload`.

## Clients as built

- **Android / Google TV, v0.1.0 (2026-11-16):** repo `thezigpc/VenueboxAndroidClient`, APK on
  its GitHub release (package `com.bargames.venuebox`, Android 8.0+, Leanback; debug-signed,
  sideload only). mDNS discovery with a typed-address fallback, Keystore-encrypted token,
  `native-url` shows (data: idle pages too), identify, preview, off, start at boot.
  - **Start at boot** on Android 10+ needs "Display over other apps": grant it from the app's
    panel, or with `adb shell appops set com.bargames.venuebox SYSTEM_ALERT_WINDOW allow`.
  - Tested on the Android TV 14 emulator against a box. Not yet on a real stick.
  - **v0.2.0:** picks the TV's sharpest display mode (4K where the device draws apps at
    4K; pages stay 1920x1080 CSS), reports the panel's real size in `w`/`h`, sends `screens`
    when the mode changes. Tablets: landscape lock and an opt-in home-screen mode, so a
    dedicated tablet restarts straight into the app. Not yet tested on a real 4K TV or tablet.
  - **v0.5.0 (box 0.36.0 kiosks):** reports `touch`, follows `show.touch` (taps only within the shown origin; a non-touch screen swallows touches), sets `show.cookie` and renews it with no reload, and has a kiosk lock (lock-task + home app, 4-8 digit PIN, a 3 s top-left hold to get out; optional device owner via `adb shell dpm set-device-owner com.bargames.venuebox/.android.AdminReceiver` on a reset tablet). The Android TV emulator reports a touchscreen; real sticks usually don't.
  - Desktop **v0.6.0** does the same for Windows (touch from Chromium's per-display touchSupport, lock-down with a staff PIN, Ctrl+Alt+Shift+V or a 3 s corner hold to get out).
  - Before venues install updates, it needs one shared release signing key, kept out of
    every repo. An APK signed with a different key can't upgrade the installed app.

## Video player (box 0.28.0, still protocol v1)

A client can play a video link itself, full screen over the page it was showing: a
movie from the venue's Jellyfin, handed over by an app with `video.play` (the Movies app).
The device streams straight from the media server. The box never carries the video. It's
optional: a client that doesn't declare it keeps working, and the box never sends it
`video`. Field names are typed in `apps/broker/src/venuebox/protocol.ts`.

- **Declare it** in `hello`: `video: { containers, video, audio, maxHeight?, seek, passthrough? }`,
  lower-case names as Jellyfin uses them: containers `mp4` `mkv` `mov` `webm` `ts` `hls`;
  video `h264` `hevc` `av1` `vp9`; audio `aac` `mp3` `ac3` `eac3` `dts` `truehd` `opus` `flac`.
  Only list what the device plays **without** dropping frames (check the decoders:
  Android `MediaCodecList`, hardware HEVC/AV1 only). `maxHeight` 2160 for 4K, 1080 otherwise.
  `seek: true` when it can jump and start part-way. `passthrough`: surround formats sent to
  the TV/receiver as-is. `ranges` (box 0.28.1): picture ranges shown correctly end to end,
  `sdr` `hdr10` `hdr10plus` `hlg` `dovi` (Android: `Display.getHdrCapabilities()` plus a
  decoder for the profile; mpv: what the monitor/OS HDR mode supports, or only `sdr` when
  HDR is off; mpv tone-maps HDR to SDR well, so listing only `sdr` is safe). Apps choose direct play or a transcode from this, so be accurate.
- **Box → client** `video { screen, requestId, op, ... }`:
  - `op: "play"`, `url`, `title`, `mime?`, `poster?`, `startAt?` (seconds): open the player
    over the page and start (from `startAt` when given). `mime` is a hint
    (`application/vnd.apple.mpegurl` = HLS, `video/x-matroska`, `video/mp4`…).
  - `op: "pause" | "resume" | "stop" | "status"`, or `op: "seek"` with `position` (seconds).
  - Answer **every** op with `video-reply { requestId, ok, reason?, message? }`: for play as
    soon as the player is loading (within 15 s), not when the picture starts; others within
    5 s, `status` within 3 s. `reason`: `unsupported` (an op or format it can't do),
    `not-allowed`, or `error`. For `status` (allowed on any op) add
    `state: "loading" | "playing" | "paused" | "stopped" | "error"`, `position`, `duration`
    (seconds).
- **Client → box** `video-state { screen, state, position?, duration?, message? }` when the
  player changes by itself: it started playing, buffering, ended, failed, or someone used the
  TV's own remote. While playing, at most every 10 s (the box asks with `status` when an app
  wants it fresh).
- **When it ends or is stopped**, close the player and show the page again (it kept running
  underneath, or reload the last `show`). A new `show` for that screen also closes the player.
  The TV's remote: play/pause and seek work in the player; Back stops it (send `video-state`
  `stopped`).
- **The link and poster carry the media server's key.** Never log them, never store them,
  never put them in `state.showing` or in any `message`. A failure message says what
  happened ("the server refused the stream", "no HEVC decoder"), not which link.
- Players: Android, Media3/ExoPlayer (HLS, MKV, MP4 and the device's hardware codecs; audio
  passthrough via `AudioCapabilities`). Desktop (Electron): a bundled **mpv**, full screen on
  that screen's monitor, driven over its JSON IPC (direct play of nearly everything: MKV, HEVC,
  AV1, HDR, hardware decoding, audio passthrough).

## Tracks and the remote (box 0.29.0, still protocol v1)

All optional: a client that declares none of it keeps working as in 0.28.

- **Tracks.** Declare `video.tracks: true` in `hello`. `play` then carries
  `tracks: { audio: Track[], subtitles: Track[], audioId?, subtitleId? }`, with
  `Track = { id, label, language?, index?, url?, format?, forced?, default? }`:
  - `index`: the track is inside the stream, 0-based among tracks of its kind in container
    order (mpv: `aid`/`sid` = index + 1; ExoPlayer: the n-th audio / text track group).
  - a subtitle `url` (+ `format` `vtt` | `srt` | `ass`): a side file to load (mpv `sub-add`,
    ExoPlayer `SubtitleConfiguration`). It carries the key: same never-log rules as the link.
  - neither `index` nor `url`: not in this stream. The player can't switch to it.
  - Start with `audioId` / `subtitleId` (`null`: subtitles off).
- **Ops** `video { op: "audio", id }` and `{ op: "subtitle", id | null }`: switch and answer
  `video-reply { ok: true }`, or `{ ok: false, reason: "unsupported" }` for a track with no
  `index`/`url` (the app then restarts the stream with it).
- **Report** `audio` and `subtitle` (ids; `null` = off) in `status` replies and `video-state`,
  also after a change made on the device.
- **On the device:** the player shows an "Audio & subtitles" menu built from `tracks`
  (labels as given). Picking a track it has switches locally. Picking one it doesn't have,
  or "next" / "previous" (the remote's skip keys, where the device has them), sends
  **`video-remote { screen, action }`**, action `"next"` | `"previous"` | `{ audio: id }` |
  `{ subtitle: id | null }`: the box hands it to the app, which starts the new stream.
- **Remote keys from the box.** The TVs page shows a remote for the screen. Play, Rev, Fwd
  and Back need nothing from the client while a video plays: the box turns them into
  `pause`/`resume`, `seek` ±30 s and `stop`. To take more keys, declare
  `keys: [...]` in `hello` (from Up Down Left Right Select Back Home Play Rev Fwd VolumeUp
  VolumeDown VolumeMute) and handle **`key { screen, key }`**: in the player while a video
  plays (arrows open or move in its menu), otherwise as that key in the page (WebView
  `dispatchKeyEvent` / Electron `sendInputEvent`: arrow keys, Enter, Escape).

## Kiosks: touch screens on a Venuebox app (box 0.36.0, still protocol v1)

A touchscreen laptop, an all-in-one PC or an Android tablet running the app can be a **kiosk**:
a page people tap, such as the check-in screen. It works the same as a touch screen plugged
into the box. Everything below is optional, and an older app keeps working as before.

- **Report the hardware:** add `touch: true` to a screen in `hello` / `screens` when the device
  has a touchscreen on it (Windows: `navigator.maxTouchPoints` / `GetSystemMetrics(SM_DIGITIZER)`;
  Android: `FEATURE_TOUCHSCREEN`). It only tells staff on the TVs page; staff still switch
  **Touch** on for that screen. Without the report they can switch it on anyway.
- **`show.touch: true`:** staff switched Touch on. Then:
  - let taps, touch and the page's own keyboard through. Without it, a TV nobody touches
    ignores input, as before.
  - stay on the venue's pages: no address bar, no back/forward, and no navigation to another
    origin than the shown page's (open nothing else, block new windows).
  - When Touch goes on or off, the box sends the same page again with the new flag.
- **`show.cookie`** (every http(s) show while the box has a screen key): set it in the web view
  for `cookie.url` **before** loading the page. Electron: `session.cookies.set({ url, name,
  value, path, httpOnly, secure, sameSite: "lax", expirationDate: expires })`; Android:
  `CookieManager.setCookie(url, "name=value; Path=/; HttpOnly; Secure; SameSite=Lax; Expires=…")`
  then `flush()`.
  - The cookie tells the venue's apps this is one of the box's screens (`bg.screen(req)` →
    `{ id, name, touch }`), which is how Check-in knows it's a kiosk.
  - It lasts 24 hours. While a page shows, the box sends `{ type: "cookie", screen, cookie }`
    every 6 hours: set it, but don't reload. A removed device's cookie runs out within a day.
  - Never log its value.
- **Locking the device down** is the app's job and the OS's, not the box's:
  - Windows: start at sign-in, full screen, no window frame, and optionally Assigned Access
    or Shell Launcher, so the device runs only the app.
  - Android: lock-task (screen pinning) or the app as the home screen, which v0.2.0 already
    offers for tablets.
  - Staff need a way out, such as a long press in a corner plus a PIN typed on the device.

## Live captions (box 0.40.0, still protocol v1)

The box can put live captions (a host's mic, transcribed by an app such as Venuebox Captions)
over what a screen shows. A client that draws them says so in `hello`: `"captions": true`.
Without it the app showing captions is told the screen's client is too old.

- **Message:** `{ "type": "caption", "screen": "<id>", "lines": ["B 12", "O 71"], "partial"?: "N 4", "clear"?: true }`.
  Each message is the whole state: replace what's drawn. Box 0.42.0 adds
  `"style"?: { "caps"?: true, "size"?: "small" | "medium" | "large" }` (the venue's choice:
  ALL CAPS, and about 0.75× or 1.4× the usual size; `medium` or no size is the usual one).
  Clients that ignore it still work.
- **Draw** a bar over the bottom of the page, the page still visible above it: the last 2
  `lines`, or the last line and `partial` (the line in progress, a little dimmer). Large
  (about 3.3% of the screen width), white on near-black, centred, one line each (ellipsis).
  Not over a video the client is playing full screen.
- **Remove** it on `clear`, on a message with no lines and no partial, on `off`, and 8 s
  after the last caption message. When the screen moves to another page inside those 8 s,
  draw the bar on the new page too; the 8 s still count from the last message.
- **Pages that place captions themselves** mark `<html data-bargames-captions="place">`
  (SDK `watchCaptions`). For those, draw nothing and run in the page
  `dispatchEvent(new CustomEvent("bargames:caption", { detail: { lines, partial, clear, at: Date.now() } }))`.
  A web-view client can simply do that for every page and also draw the bar when the
  attribute is absent; it's what the box's own Chromium does.
- **Never log or store the text.**

## Announcements for chosen screens (box 0.47.0, still protocol v1)

Staff can aim an announcement ("Bingo starts in 10 minutes") at some TVs only. Pages can't
tell which TV they're on, so the box draws that bar itself on the TVs it renders, and asks a
Venuebox client to draw it on its own screens. A client that does says so in `hello`:
`"announcements": true`. Without it, staff see "its Venuebox app needs an update" next to
that screen. Ordinary announcements (every TV) are drawn by the pages, as before: do nothing
for those.

- **Show:** `{ "type": "announcement", "screen": "<id>", "text": "Bingo at 9", "position"?: "bottom", "until"?: "<ISO time>", "remaining"?: 600, "colors"?: { "background": "#f2b33d", "text": "#111111" } }`.
  Each message is the whole state: replace what's drawn. `text` is one line, already tidied,
  up to 200 characters today (cope with 400).
- **How long:** `remaining` (box 0.47.1) is the seconds left when the message was sent. Use
  it when it's there: `until` needs the device's clock to be right. With neither, it stays
  until cleared.
- **Take down:** `{ "type": "announcement", "screen": "<id>", "clear": true }`.
- **Draw** a bar across the full width, at the top of the screen (the bottom when `position`
  is `"bottom"`), over the page, the page still visible around it. `text` centred and bold,
  about 2.6% of the screen width (between 20 and 60 px), wrapping if it must, in the colours
  given (default `#101528` background, `#f4f6ff` text; accept only `#` hex colours).
- **Over a video** (box 0.48.0): a client that can draw the bar in a layer above its video
  player says `"announcementsOverVideo": true` in `hello` (with `"announcements": true`;
  the box ignores it on its own).
  The box then also sends announcements to a screen that's playing a video; without the
  flag it doesn't, and staff see "video playing". With the flag:
  - a video is playing when the announcement arrives: draw the bar above the player;
  - a video starts while a bar is up: move the bar above the player, without a gap;
  - the video ends: the bar goes back to the page (or stays in your top layer, if you
    always draw it there), still until `clear` or its end time;
  - same look, position and colours as in the page; it must not take focus, steal input,
    pause or resize the video;
  - the player's own messages (volume, a seek or info bar) stay visible next to the bar:
    move them out from under it if they'd share an edge. A menu the viewer opens (audio and
    subtitles, settings) may cover the bar while it's open;
  - a video playing over your own status or black view (no page showing): draw the bar
    above the player all the same; nothing goes in the page until one loads.
  Captions are unchanged: never over a video.
- **Remove** it on `clear`, when its time is up, and on `off`. The box also sends a clear
  within a few seconds of the end time, but only while it's running: keep your own timer.
  Keep the bar when the screen moves to another page. After an `off`, the box sends the
  announcement again once the screen shows something, if it's still aimed there.
- **Reconnecting:** keep the bar while the connection is down (your timer still ends it).
  After every `welcome` the box sends a clear for each screen nothing is aimed at now; an
  announcement that's still up comes again within a few seconds.
- **No page showing** (still loading, or your own error view): draw nothing; draw it when a
  page loads.
- **The same message can arrive again** (after a reconnect): drawing it again must change
  nothing, with no flicker.
- **With captions:** a bottom announcement sits at the very bottom, and the caption bar
  directly above it.
- **Web-view clients** can draw it in the page, as the box does: element id
  `bargames-tv-announcement`, and set `--bargames-announcement-bottom` on `<html>` to the
  bar's height while a bottom bar is up (pages and the caption bar leave that room). Draw it
  again after each page load, because a new page has no bar.

## Native scenes: TV pages without a browser (box 0.54.0, SDK 0.35.0, still protocol v1)

A Roku has no web view. For TV pages that are mostly pictures and text, the app's server
describes the page as JSON and the TV app draws it: no encoder on the box, no stream delay.
Pages with real animation (bingo calls, a pool table) wait for the HLS stream.

### How a screen gets one
1. An app declares `routes.scene` in `bargames.json` (for example `"/tv.json"`), next to
   `routes.table`. A game's may contain `{code}`, exactly when `routes.table` does. A view
   (`views[]`) may carry its own `scene`.
2. The client says it draws scenes: `hello.deliveries` includes `"scene"` (the Roku app
   sends `["hls", "scene"]`).
3. For a client **without** `native-url`, the box sends
   `show { screen, kind: "scene", url, title?, cookie? }` when the page has a scene.
   Otherwise the show fails and staff are told why (no stream yet). Clients with
   `native-url` are unchanged. The box's own idle screen has a scene too
   (`/__bargames/idle-scene.json`).
4. `url` is plain HTTP on **the box's LAN address** (the address the client's own
   connection reached): `http://192.168.1.20/menu/tv.json`. The box has asked for the
   scene itself first: a link that redirects, errors or isn't a scene is never sent.

### What the client does
- **Fetch `url`**, and pictures, itself. Send `show.cookie` (name=value) as a `Cookie`
  header on the document and on pictures **of the same origin**, never elsewhere, never
  logged. It's the same screen cookie kiosks get, renewed by the same `cookie` message; it
  tells the app which TV asks (`bg.screen(req)`). No sign-in, nothing else.
- **Fetch again** every `refresh` seconds, with `If-None-Match: <last ETag>`; `304` or an
  unchanged body changes nothing on screen. Also fetch at once on
  `{ type: "scene", screen, changed: true }` (at most one fetch a second; collapse bursts).
- **First show fails** (no answer, not JSON, `"v"` newer than it draws): report it in the
  usual `state` message as `status: "error"` with a short `detail`. A failed *refresh*
  keeps the last good document.
- A changed document is shown at once, from the slide the TV is on. Announcements,
  captions and identify are drawn by the TV app as usual.

### The document
Everything is laid out on 1920x1080, whatever the TV. Types and the check:
`packages/sdk/src/scene.ts` (`checkScene`).

```json
{
  "v": 1,
  "refresh": 15,
  "transition": "fade",
  "background": "#101528",
  "overlay": [{ "type": "image", "url": "/__bargames/qr.png?d=https%3A%2F%2Fplay.example.com&s=180", "x": 1700, "y": 860, "w": 180, "h": 180 }],
  "slides": [
    { "seconds": 12, "background": "#1b1026", "items": [
      { "type": "text", "text": "Happy hour", "x": 100, "y": 80, "size": 110, "bold": true, "color": "#f2b33d" },
      { "type": "rect", "x": 1080, "y": 0, "w": 840, "h": 1080, "color": "#f2b33d" },
      { "type": "image", "url": "slides/a.jpg", "x": 1120, "y": 200, "w": 760, "h": 570, "fit": "cover" },
      { "type": "countdown", "seconds": 272, "x": 100, "y": 600, "size": 150, "format": "m:ss" },
      { "type": "progress", "x": 100, "y": 1000, "w": 800, "h": 12, "color": "#ffffff", "track": "#ffffff33", "value": 0.4, "to": 1, "seconds": 130 } ] }
  ]
}
```

| Field | Meaning |
|---|---|
| `refresh` | Seconds between fetches, 5-3600 (15) |
| `transition` | `fade` (default) or `none` |
| `overlay` | Items that stay above every slide |
| `slides` | 1-200 (60 before SDK 0.36.0), looped. One slide simply stays. `seconds` 3-3600 (12). |
| `items` | At most 80 per slide, drawn in order |
| `image` | `url`, `x y w h`, `fit`: `contain` (default), `cover`, `fill`. PNG or JPEG, at most 1920x1080 and about 1 MB; SVG isn't drawn. |
| `text` | `text` (at most 500 characters), `x y`, `size` in pixels (40), `bold`, `color`, `w` with `align` `left`/`center`/`right`, `h`, `lines` (1; more wraps; too long ends in "...") |
| `rect` | `x y w h color` |
| `countdown` | A text item (same look fields) showing `seconds` left **counted from the fetch**, never from the TV's clock. `format` `m:ss` (default) or `s`; `done` is shown at zero. After a `304` it keeps counting from the original fetch. |
| `progress` | `x y w h color`, `track`; `value` 0..1, moving evenly to `to` over `seconds` from the fetch. Without `to` it stays still. |

- **Links:** absolute http(s), relative to the document, or `/...` on the document's host.
  At most 2,000 characters.
- **Colours:** `#rgb`, `#rrggbb` or `#rrggbbaa`.
- **Size:** the document is at most 256 KB.
- **Unknown item types and bad items are skipped**, so new types can be added later.
- **Font:** Inter 4.1, Regular and Bold (static TTFs from the release's `extras/ttf`), in
  the TV app and in the mock box's preview. A TV still measures a little wider than a
  browser: leave 15% spare width. The SDK's table helper does.

### Level 2 (SDK 0.36.0): what was added
Still `"v": 1`: everything here is optional and an app that doesn't know it skips it. A
client that draws all of it says `hello.sceneLevel: 2`. The box never rewrites a document
for an older client, so a scene must still make sense there: a 0.4.x Roku app reads the
first 60 slides, plays an `every` slide in the rotation, and skips clocks, grids and
columns. Pages must also look right with square corners and plain fills (see `radius`).

```json
{
  "v": 1,
  "change": "fade",
  "captions": { "x": 160, "y": 900, "w": 1600, "h": 140 },
  "offline": { "maxAge": 14400 },
  "slides": [
    { "id": "specials", "transition": "none", "items": [
      { "type": "rect", "x": 80, "y": 80, "w": 800, "h": 300, "color": "#1b1026", "colorTo": "#000000", "radius": 24, "border": { "color": "#f2b33d", "width": 4 } },
      { "type": "image", "url": "p/1.jpg?v=3", "x": 960, "y": 80, "w": 880, "h": 660, "radius": 24, "required": true },
      { "type": "clock", "time": 68450, "format": "h:mm a", "shift": { "in": 201600, "by": 3600 }, "x": 1600, "y": 40, "size": 48 },
      { "type": "column", "x": 100, "y": 420, "w": 760, "gap": 8, "items": [
        { "text": "A title that may take two lines", "size": 56, "bold": true, "lines": 2 },
        { "text": "2019 · 1 h 52 min", "size": 34, "color": "#cccccc" } ] },
      { "type": "grid", "x": 100, "y": 700, "w": 1200, "h": 300, "rows": 2, "cols": 4, "gap": 6, "size": 40, "color": "#ffffff", "fill": "#ffffff14", "radius": 8,
        "cells": ["B", { "text": "7", "fill": "#f2b33d", "color": "#000000", "bold": true }, "12", null] } ] },
    { "id": "weather", "every": 10, "overlay": false, "seconds": 15, "items": [] },
    { "id": "photo-812", "next": true, "items": [] }
  ]
}
```

| Field | Meaning |
|---|---|
| `slides` | Now 1-200. The document limit stays 256 KB. |
| `change` | `fade`: when a changed document arrives, the new picture fades in over the old one (about 250 ms). Default `none` (shown at once). |
| `captions` | A box (at least 600 x 80) where the TV app draws live captions and staff announcements instead of its own bar. Both up: the announcement above, captions below, sharing the box. Text shrinks to 28 pixels at the smallest, then ends in "..."; when both don't fit at that size, the announcement shows, with the newest caption line when there is room for it. |
| `offline` | `{ maxAge }` in seconds, 60 to 604800. See "Offline". |
| slide `id` | 1-40 of `A-Z a-z 0-9 _ -`, unique. Lets the TV keep its place and its timers when the document changes. |
| slide `transition` | `fade` or `none`, for the change **to** this slide; overrides the document's. |
| slide `overlay` | `false`: the overlay is hidden while this slide shows. |
| slide `every` | Minutes, 1-1440. See "The order of slides". |
| slide `next` | `true`. See "The order of slides". |
| `rect` | Also `radius` (pixels; more than half the shorter side is cut to half, which makes a circle), `colorTo` (a vertical blend from `color` at the top to `colorTo` at the bottom), `border { color, width 1-40 }`, drawn inside the rect's edge. |
| `image` | Also `radius`, promised only with `fit` `cover` or `fill` (with `contain` the frame may be rounded, not the picture), and `required: true`: while the picture can't be shown, its slide is skipped. If no slide could be shown that way, slides show with the gap: never a blank screen. |
| `clock` | A text item (same look fields) showing the venue's time. `time`: seconds since local midnight **when sent**; the TV counts on from the fetch, wrapping at 86400. `format`: `h:mm a` (default, "9:05 PM"), `h:mm` ("9:05") or `H:mm` ("21:05"). `shift { in, by }`: `in` seconds after the fetch, add `by` seconds (a daylight-saving change in the next 8 days). After a `304` it keeps counting from the original fetch. |
| `column` | `x y w`, `gap` (0), optional `h`; `items`: 1-12 texts (`text`, `size`, `bold`, `color`, `align`, `lines`), stacked from the top, each as tall as the lines it really takes. With `h`, items that don't fit are left out. |
| `grid` | `x y w h`, `rows` x `cols` (at most 100 cells), `gap` (0), `size`, `bold`, `color` (text), `fill` (cells), `radius`, `align` (`center`). `cells`: row by row; each `null` (empty, no fill), a string, or `{ text?, color?, fill?, bold? }`. One line, at most 20 characters a cell. At most 4 grids and 200 cells on a slide (the overlay counts as its own). |

- **Rounded corners, blends and borders** need Roku OS 16 and a capable device
  (`hello.effects: true`). Elsewhere: square corners, the plain `color`, and a border
  drawn as four thin boxes.
- **Emoji aren't drawn.** Take them out of scene text (`sceneText(s)` does).
- **A column or a grid counts as one item** toward the 80; its texts and cells don't.

#### The order of slides
- **The rotation** is the slides without `every`, in document order.
- **`next: true`** (needs `id`): the slide is shown once, right after the slide now on
  screen, wherever the rotation is; then the rotation carries on where it was. Once per
  `id` per screen, for as long as the id stays in the document: one that leaves and comes
  back jumps again. Ids already in the first document a screen loads don't jump (a
  restarted TV doesn't replay them). The slide is also in the rotation at its place; if
  that turn comes straight after its jump, the turn is skipped.
- **`every: N`** (needs `id`): not in the rotation. Shown for its `seconds` when N minutes
  have passed since it last began to show, or since this screen was given the scene. It
  waits for the slide on screen to end. Timers go by `id` and survive a changed document.
  Not together with `next`.
- **When a slide ends:** waiting `next` slides first (oldest first), then the `every`
  slide longest overdue, then the rotation. After an `every` slide at least one other
  slide (by turn, or a `next` slide) shows before the next `every` slide, so the rotation
  always runs. A document needs at least one slide without `every`. An `every` slide
  whose required picture is missing is passed over and tried again N minutes later.
- **One slide in the rotation** stays up as before; it ends after its `seconds` only when
  a `next` or `every` slide is waiting.
- **A changed document** keeps the slide on screen (found by its `id`). The rotation's
  place is the last slide shown **by turn**, not a `next` or `every` slide that happens to
  be up: after a b c d with x jumping in after a, a change while x shows is followed by
  b. If that slide is gone, the one now in its place is next. Without ids: the same
  position.

#### The clock and the tag
`sceneForWire` turns a server-side `{ "type": "clock", "zone": "America/New_York" }` into
`time` and `shift`. `sceneEtag` adds each zone's offset and coming change to the tag, so it
changes exactly when a TV needs new numbers (a change comes within 8 days, or has
happened), never on every fetch.

#### Offline
Without `offline`, as before: a failed refresh keeps the last good document, pictures are
fetched every time round and may come up empty. With `offline { maxAge }`:
- The TV keeps each picture file (by its link) and draws from its copy, so slides stay
  whole while the box or the network is away. **A picture's link must change when the
  picture does.**
- The TV keeps slide pictures up to its own limit (Roku: about 20 MB, in slide order);
  the others load from their link as before. Overlay pictures stay loaded while the
  document does, so they need no copy.
- After `maxAge` seconds with no `200` or `304` for the document (an error answer doesn't
  count) the scene comes down and the app shows its status screen. Old prices or a
  removed photo never stay longer than that. The app keeps asking, and shows the scene
  again at the next `200`.
- The copies belong to the scene on screen: files the newest document no longer names
  are deleted, they may be deleted when another page is shown, and all go on unpairing.
  The screen cookie is never stored with them.
- A TV may drop kept files at any time (Roku's cache is not promised), and nothing is
  kept across a power loss. Starting from a saved copy is not part of this.

#### What the client tells the box
In `hello`, and again in `state` when one changes: `sceneLevel` (2), `effects` (true when
rounded corners and blends are drawn), `screensaver` (minutes until the TV's screensaver
starts, 0 = off). A store app may not stop Roku's screensaver, so staff switch it off in
the TV's settings; the box shows a warning on TVs where it is on.

### What the box serves for scenes
- `GET /__bargames/qr.png?d=<text, up to 500 characters>&s=<64-1024 pixels>`: a QR code as
  a PNG (black on white, with its quiet border).
- `GET /__bargames/idle-scene.json`: the venue's idle screen (name, "Scan to play", the
  Wi-Fi code, the venue countdown). Only for the venue's own network: it carries the
  Wi-Fi code, as the idle TVs do.
- **By IP:** on the box's plain-HTTP port, a `GET` from the venue LAN to an app's own path
  (`/menu/...`), to a QR picture or to the idle scene finds its route by the path alone
  (`lanRoute` in the gateway). So only apps served under a path of the venue's hostname
  have scenes; an app on its own hostname has none.

### For apps (SDK)
- `bg.sendScene(req, res, doc)` answers with the ETag (and `304`); give a countdown as
  `endsAt` and it goes out as the seconds left, without changing the tag while it runs.
- `bg.sceneChanged({ room? })` makes the TVs drawing it fetch now.
- `sceneTable(...)`, `scenePicture(...)`, `sceneQr(text, at)` build the common layouts;
  `sceneText(s)` takes emoji out. A clock is given as `zone` and goes out as numbers.
- `bargames check` fetches the scene and runs `checkScene` (a redirect fails), then the
  scene's pictures; the mock box draws it at `/__bargames/scene-preview?url=/tv.json`,
  with "Older TV" (no rounded corners or blends) and the captions box.

### Limits
- As far as we know, Roku draws app graphics at 1080p at most, also on 4K models, and at
  720p on some sticks. Video isn't bound by that.
- **Screensaver:** a still scene isn't video, so Roku's screensaver may start over it. Not
  tested on a real Roku yet.
- Remote paging (a menu's next/previous) isn't in v1. One app can't switch between a scene
  and the stream while it runs until the stream exists.

## Installing the Roku app from the box (box 0.55.0)

The Venuebox Roku app isn't in Roku's store. The box can put it on a Roku TV through the
TV's developer mode, and keep it up to date.

- **Roku's terms:** the developer agreement allows loading your own app on your own devices
  to test it, not for commercial use, and Roku may switch the access off. The admin says so
  next to the button; whether a TV customers watch counts is the venue owner's call. A store
  app is the long-term answer.
- **By hand, once per TV:** on the TV's remote, Home 3 times, Up 2 times, Right, Left,
  Right, Left, Right; accept Roku's terms; choose a password; the TV restarts. Accepting
  the agreement and choosing the password are the owner's acts: the box never does them.
- **The keys from the box (box 0.56.1):** the sequence is hard to time by hand, so the card
  has "Open developer settings on the TV". The box presses those ten keys over ECP, evenly
  spaced (one more Home first when a channel is open; it asks before taking a TV that shows
  something). It only opens the screen. Not yet confirmed on a TV that the sequence is
  accepted from the network; the remote always works.
- **In the admin** (TVs & Devices > the Roku > Setup > "Venuebox app on this Roku"): type
  that password once, then Install. The box:
  1. checks the TV answers, developer mode is on, and nothing else is on screen (staff can
     install anyway);
  2. reads the app's latest release (`thezigpc/VenueboxRokuClient`, `venuebox-roku.json`:
     `{ version, file, size, sha256, minBoxVersion }`), downloads the zip and checks its
     size and checksum;
  3. uploads it to `http://<tv>/plugin_install` (Digest auth, user `rokudev`). Another
     sideloaded app on that TV is replaced: a Roku has one slot;
  4. starts it: `POST http://<tv>:8060/launch/dev?box=<box address>:7210&setup=<one-time code>`.
- **One-step pairing:** an unpaired app sends `setup` back in `POST /pair/start`. A code is
  good once, for 5 minutes, and only from the TV's own address; then the box approves the
  pairing itself, named after the TV. A paired app ignores `box` and `setup`. Without a
  good code, pairing is the usual 6-digit code.
- **The password** is kept per TV in `data/broker/roku-dev.json` (0600). It is never logged,
  never returned by the API, never in a message, and in a settings backup only with a
  passphrase.
- **Broker API:** `GET /displays/:id/roku-app` (developer mode, password saved, installed
  and newest version), `PUT` / `DELETE /displays/:id/roku-app/password`,
  `POST /displays/:id/roku-app/install { force? }`,
  `POST /displays/:id/roku-app/developer { force? }` (the key sequence). Code:
  `apps/broker/src/drivers/roku/devApp.ts`. `ROKU_APP=off` turns it off; `ROKU_APP_REPO`
  names another repo.
- **Not known yet:** whether the app survives every TV restart and Roku update. "Installed"
  in the admin is what the box last installed, not what the TV reports.

## A Roku TV and its Venuebox app are one TV (box 0.56.0)

Before 0.56.0 a Roku TV with the app showed up twice: the TV, and the app as a second
screen that read "offline" whenever the app was closed. Now:

- **One entry.** A paired device with `platform: "roku"` belongs to the Roku TV at the
  address it connects from (`Device.host`). Its own screen is never listed
  (`DisplayDriver.partOf`); the TV's capabilities carry `app { device, running, version,
  sceneLevel, effects, screensaver }` and its deliveries start with `"scene"`.
- **A cast picks the way.** A page that has a scene goes to the app; anything else is
  streamed as before. Staff can choose per cast (`how: { "<tv id>": "app" | "stream" }`
  on the broker's `/show`, core's `/api/cast` and `/api/cast/page`, and a scene's game
  step), over the TV's own setting (Setup > delivery). The choice is kept with the TV
  (`castHow`) for a restart.
- **The cast opens the app** when it's closed: ECP `launch/dev?box=<box address>`, then it
  waits up to 25 s for the app's `hello` before `show`. Never when the app is connected (a
  launch may restart it), and never to put a page back after a restart or a reconnect:
  then the TV waits, and gets its page when the app connects. If the app can't be opened
  or doesn't connect in time, the page is streamed and the TV's tile says why.
- **The screen cookie names the TV** (`roku:<serial>`), not the app, so `bg.screen(req)`
  gives apps the id they already know.
- **Captions and announcements** for the TV go to the app while it draws the page, and
  to the stream's page otherwise.
- **Movies (box 0.57.0).** When the app's hello carries `video` (the "Video player"
  section above), the Roku TV is offered to apps for videos: `bg.tvs()` gives it
  `video { kind: "venuebox", formats }`. The box keeps what the hello said (`Device.video`),
  so the TV is offered while the app is closed too. A play opens the app first (same ECP
  launch, up to 25 s for the hello), stops the box's own stream to that TV, then sends the
  app the `video` play; controls and status go the same way. Home pressed on the TV closes
  the app, which reads as "stopped". A Roku TV whose app has no player still takes no
  movies. Nothing new in the protocol: the app speaks the same video messages as the
  other clients.
- **A closed app is not a fault.** A Venuebox screen whose app isn't connected reports
  `health { online: false, closed: true }`: "App closed" in the admin, out of the status
  page's offline count. This is true for every Venuebox client, not only Rokus.
- **Updates:** `GET /roku-app/updates` lists TVs the box installed the app on whose
  version isn't the newest release; the TVs page offers "Update all".
- **The log** says when a client socket opens, why a hello was refused, and who closed a
  connection with which code (`by: box | client | dropped`). Never the token.

## Box side (when building starts)

1. Core: pairing endpoints and the device registry (data/core/devices.json), LAN-only.
2. Broker: `venuebox` driver over the control channel, one display per screen;
   `native-url` delivery.
3. Broker: HLS output: the existing Xvfb + Chromium channel feeds GStreamer
   `vah264enc` → `hlssink2` (already in the broker image: gst-plugins-bad), segments served
   by the gateway to LAN clients only; one encode per page + settings, like AirPlay channels.
4. mDNS advert (`_venuebox._tcp`) from the broker (host network).
5. Admin TVs page: "Pair a Venuebox app" (enter code), device rows with their screens,
   revoke.

## What each client needs to develop (tooling, accounts)

| | Dev machine | Accounts / cost | Device setup |
|---|---|---|---|
| Windows / macOS / Linux desktop | Windows is fine: Node + Electron, `electron-builder` for installers. Mac builds need macOS (or GitHub Actions macOS runners) | Optional: a Windows code-signing certificate (avoids SmartScreen warnings); the Apple Developer Program for a notarized Mac app | Install, pair once, start at login; one window per screen |
| Roku | Windows is fine: BrightScript/SceneGraph, VS Code + BrightScript extension, Node (`brighterscript`, `roku-deploy`) | Roku developer account: free (channel store publishing optional) | Developer mode on the Roku (Home x3, Up x2, Right, Left, Right, Left, Right); sideload a zip over the LAN |
| Android / Google TV | Windows is fine: Android Studio, Android SDK, JDK 17, `adb` | Google Play Console $25 one-time, only to publish; sideloading needs nothing | Developer options + network ADB on the TV/stick |
| iOS / iPadOS / tvOS | **A Mac with Xcode is required** (Apple tooling only runs on macOS); CI can use GitHub Actions macOS runners | Apple Developer Program $99/year for TestFlight and installs that don't expire after 7 days | Pair the device with Xcode |

The iOS/tvOS client and the Mac build of the desktop client need a Mac (or macOS CI).
Everything else can be built from this Windows PC.
