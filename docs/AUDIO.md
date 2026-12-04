# Audio: playing sound on the box's speakers

**Who this is for:** a Claude Code session building an app or game that plays sound through
the venue's speakers, such as a music request app or game sound effects. Box 0.15.0 and
SDK 0.13.0 add this.

The venue sets up the speakers once, under **Settings → Connected devices**:

- **The box's own audio jack**, wired to an amplifier or powered speakers.
- **A screen plugged into the box** (HDMI or DisplayPort), which plays the sound.
- **Bluetooth speakers.** The venue pairs them on that page.
- **TVs over AirPlay.** This includes the Rokus and the Apple TV. It stops anything the box is
  casting to that TV while the sound plays.

The venue names each one, sets its volume and picks a **default**. Your app lists those
outputs and plays its own audio on one. You never pair Bluetooth, open sound devices or ask
for host access yourself: that's the box's job.

**Don't edit anything under `C:\CodeProjects\GameBroker`.** Platform needs go in your report
as "SDK requests".

## 1. The manifest

```jsonc
{
  "kind": "app",
  "audio": { "play": true },
  "sdk": { "version": "0.13.0", "level": 1 }
}
```

`audio.play` works for apps and games, but not integrations. Without it, every audio call
gets a 403 that says what to add. The Connected devices page lists the apps that declare it.

## 2. Serve the audio from your own server

The box plays **a path on your own server**, such as `/box-audio/12.mp3`. The box fetches it
from your container over the box's internal network, so you don't need a public URL. Your
app's address never leaves the box. Each request carries:

- `Authorization: Bearer <BG_GAME_TOKEN>`, which `bg.fromBox(req)` checks;
- `x-bargames-audio: 1`;
- a `Range` header. Answer it: Express's `res.sendFile` and `express.static` do.

Keep the route for the box only:

```ts
app.use("/box-audio", (req, res, next) => (bg.fromBox(req) ? next() : res.status(403).end()), express.static(path.join(dataDir, "music")));
```

**Formats:** MP3, AAC/M4A, FLAC, Ogg Vorbis/Opus and WAV, in any sample rate. The box
converts them. Serve a file, not an endless stream.

## 3. Play it

```ts
import { createBarGames } from "@bargames/sdk/server";
const bg = createBarGames();

const outputs = await bg.audio.outputs();
// [{ id: "box:0-0", name: "Bar amp", kind: "box", available: true, default: true, volume: 60 },
//  { id: "bt:11:22:33:44:55:66", name: "Patio speaker", kind: "bluetooth", ... },
//  { id: "tv:roku:abc", name: "Bar TV", kind: "tv", ... }]

const s = await bg.audio.play({
  path: "/box-audio/12.mp3",
  output: "bt:11:22:33:44:55:66",    // leave out for the venue's default
  title: "Song", artist: "Band", durationMs: 214000,
});

await bg.audio.pause(s.id);
await bg.audio.resume(s.id);
await bg.audio.setVolume(s.output, 40); // only while you play there; otherwise the venue's setting
await bg.audio.stop(s.id);

// Follow your sessions, e.g. to start the next song:
const unwatch = bg.audio.watch((sessions) => {
  const mine = sessions.find((x) => x.id === s.id);
  if (mine?.endReason === "finished") playNext();      // SDK 0.13.1; older boxes: mine?.state === "ended"
  if (mine?.state === "error") tellStaff(mine.message);   // plain words: "The speaker disconnected."
});
```

**Without `createBarGames`:** use `import { createAudio } from "@bargames/sdk/audio"`. It
gives the same object, reading `BG_CORE_URL` and `BG_GAME_TOKEN`.

**A short sound:** use `bg.playSound("/sounds/ding.mp3", { outputId })`. It never throws and
returns `{ ok, reason, sessionId }`. `reason` is one of:

| `reason` | Meaning |
|---|---|
| `"standalone"` | Not on a box |
| `"not-allowed"` | The manifest doesn't declare `audio.play` |
| `"busy"` | Another app is playing on that output |
| `"error"` | Anything else |

### Sessions

- **One session per output.** Playing on an output replaces whatever is on it.
- **Another app's output:** if another app is playing there, `play` answers **409**, naming
  that app. Pass `replace: true` to take the output over, but only when staff asked for it.
- **States:** `starting` → `playing` ⇄ `paused` → `ended`, or `error`.
- **`endReason`** (SDK 0.13.1, box 0.15.4): why it ended, for code: `finished` (played to
  the end), `stopped` (an app or staff stopped it, or the box restarted), `replaced`
  (something else started on that output), `disconnected` (the speaker or TV went away) or
  `error`. A queue moves on after `finished`. Older boxes leave it out: fall back to `state`.
- **Testing the reasons on the mock box (SDK 0.13.2):** `POST /__bargames/dev/audio/end?reason=replaced` (or `disconnected`, `error`, `stopped`; add `&session=<id>`) on the mock gateway ends the playing session that way.
- **`message`:** an ended or failed session says why, for example "The app's audio file
  wasn't found.", "The speaker disconnected." or "Replaced by something else on Bar amp.".
  Show it to staff.
- **Finished sessions** stay listed for about a minute, so a poller doesn't miss the end.
- **`positionMs`:** it counts what has been sent to the output. Speakers play it a moment
  later: about 1 s for the box and Bluetooth, and 2 s or so over AirPlay.

### Off a box

`bg.audio.onBox` is false, and every `bg.audio` call rejects with `AudioUnavailable`.
`audioOutputs()` returns `[]`. Keep your own fallback for standalone use, for example a
browser "speaker page" on a PC wired to the sound system.

## 4. Developing without a box

```bash
npx bargames mock-box .        # with "audio": { "play": true } in bargames.json
```

The mock box has three pretend outputs: a box jack (the default), a Bluetooth speaker and an
AirPlay TV. When you play:

- **The file:** it **fetches your path the way the real box does**, with the token and the
  header, so a broken route or a refusing `fromBox` check shows up as an `error` session.
- **Timing:** it "plays" in real time, for `durationMs` or 30 s if you don't give one, so
  `watch()` sees the session end.
- **The log:** it prints every play, pause, stop and volume change.

## 5. Rules

- **Play your own audio, from your own server.** Don't hand the box URLs on the internet.
- **Respect the venue's outputs.**
  - Use the default unless staff picked another output in your app.
  - Don't take over another app's output without staff asking.
  - Don't change the volume except while you're playing there.
- **Licensing is the venue's.** Playing music in public needs the right licences. Don't claim
  your app takes care of them.

## 6. Microphone input and captions (SDK 0.28.0, box 0.40.0)

For live captions of a host's mic, and anything else that listens. The **box** captures (a
USB audio card on the PA's aux send, or a USB mic) and hands your app raw PCM; it never
records it.

```json
"audio": { "listen": true },
"captions": { "show": true }
```

The venue allows each one per app under Settings → Connected devices ("Apps that listen or
show captions"). Taking the approval away, or turning the app off, stops it at once.

```ts
const inputs = await bg.audio.inputs();              // works before approval (staff pick one)
const mic = await bg.audio.listen({ input: inputs[0]?.id, sampleRate: 16000, channels: 1 });
void mic.ended.then(({ reason, message }) => showStaff(reason, message));
for await (const pcm of mic.stream) model.feed(pcm); // s16le, ~20 ms chunks
// ...
await mic.stop();

await bg.captions.show({ text: "B 12", final: false });       // the line in progress
await bg.captions.show({ text: "B 12, B 12", final: true });  // finished
await bg.captions.clear();
```

- **Read the stream promptly.** The box drops audio a slow reader doesn't take (it never
  buffers more than about 2 s).
- **Ends:** `stopped` (you or staff), `replaced` (another listener took the input),
  `disconnected` (unplugged, or the box restarted), `error`. The message is for staff.
- **One listener per input**; one app shows captions at a time.
- **Which TVs (box 0.42.0, SDK 0.29.0):** the box decides, not the app. Captions go to:
  - TVs the venue switched on for captions (Settings → Connected devices → "Where captions
    show", or a scene's "Captions on/off" step); and
  - the TVs showing the room a host chose: a game with `"captions": { "follow": true }` calls
    `bg.captions.follow(roomCode)` from its host controls (or staff press "Captions for this
    room" on the Rooms page). The captions move with the room as it's cast to other TVs, and
    stop when the room ends (`room_closed`, or the game stops listing it) or on
    `bg.captions.unfollow(roomCode)`. One room at a time; the newest choice wins.
    `bg.captions.target(roomCode)` says where they go now, whether that room is `mine`, and (SDK 0.29.1) the venue's `style`.
    SDK 0.29.3: `available` is false when the box can't caption (no captioning app that's on,
    allowed and has a mic; box 0.43.0: also while staff have switched captions or the
    microphone off). Hide the host's captions switch then. The admin does the same.

  Nothing else gets captions: a TV showing the menu or the photo wall stays clear. With no
  caption TVs, `show` returns `{ shown: [], note }` (the note says why). `show`'s `tvs`
  only narrows the box's list.
- **Switches (box 0.43.0, TVs and Devices page, and scene steps `{do:"switch", what, on}`):**
  - **Microphone:** a hard mute at the box. Every listener stops at once (`endReason`
    `"stopped"`), `listen()` and the level check answer 423 until it's back on. It stays
    off across restarts; a startup scene can switch it back on.
  - **Captions:** off for the whole box. Every TV is cleared, `show` returns
    `{ shown: [], note }`. Also kept across restarts.
  - Each TV's panel has its own "Captions on this TV" switch (the always-on list), and TV
    tiles showing captions carry a CC mark.
- **The Captions switch starts the app (SDK 0.31.0, box 0.49.0):** an app with
  `"captions": { "show": true, "switch": true }` that the venue allows to caption gets the
  command `captions_switch` `{ on: true | false }` when staff (or a scene's switch step) flip
  the box-wide Captions switch: on a change only, never when the box starts. Handle it with
  `bg.onCommand("captions_switch", …)`; don't list it in the manifest's `commands`. Answer
  `{ ok: false, message }` if captioning couldn't start (no microphone, say): the switch stays
  on and staff see the message. The Captions card also shows a switch app that isn't
  listening (or, without `audio.listen`, isn't captioning), with a Start button that sends
  `captions_switch { on: true }` again, so handle it when already running too.
- **Style (box 0.42.0):** the venue picks ALL CAPS and the size (small, medium, large) on the
  same card. Frames carry it as `style` (`watchCaptions` pages may use it too).
- **Where they can be drawn:** the box's plugged-in screens, TVs it casts to (Apple TVs, Rokus,
  over AirPlay), the virtual test TV, and Venuebox apps that support captions. Not over a
  movie a TV plays itself, nor over a TV's own apps.
- **The bar:** the last 2 lines (or the last line and the line in progress), bottom of the
  screen above a bottom announcement, fading 8 s after the last update.
  `--bargames-caption-bottom` holds its height.
- **Games that place captions:** `"captions": { "place": true }` and
  `watchCaptions((f) => render(f.lines, f.partial))` on the TV page. No bar over that page.
- **Events:** the box sends `captions_on` / `captions_off` (never the text).
- **Privacy:** never log or store what's heard or captioned. Mask swearing yourself when
  `ctx.venue.contentLevel` is family.
- **Pretend box:** `--mic-file caller.wav` (any WAV; looped, real time);
  `POST /__bargames/dev/listen/end?reason=disconnected` ends the session.

### Bluetooth headsets (box 0.41.0)

A paired Bluetooth headset or mic can be an input too. Under Settings → Connected devices,
each paired device that has a mic gets a **Mode**:
- **Speaker** (the default): full-quality sound out (A2DP), no mic.
- **Headset**: its mic is listed under Microphone inputs (kind `bluetooth`), and sound
  sent to it is mono, phone quality (Hands-Free/Headset profile over SCO).

A device does one or the other at a time; changing the mode reconnects it. Headset audio
is 8 kHz (CVSD) on this box's BlueALSA build; the box converts it to the rate the app
asks for. It works for speech, but a wired feed from the PA is clearer.

**Needs pairing again (box 0.41.1).** If a device refuses the box's pairing key (it was
reset, or forgot the box), BlueZ drops the key. The device may still connect, since the box
trusts it, but it isn't paired, so the box can't play to it or hear it. Connected devices
lists it as "Needs pairing again": put it in pairing mode and press **Pair again**.
The broker keeps `data/broker/bluetooth.log` (about 1 MB, then `.1`) with timestamps:
bluetoothd and BlueALSA warnings, plus btmon's pairing, link-key, authentication and
disconnect events with status and reason. It never holds a key. Read it when a device
drops.

Box 0.41.3: a device counts as paired only when BlueZ kept its key (`Bonded: yes`). A
headset the box trusts can reconnect by itself and get a pairing whose key isn't saved,
and that one is gone at the next disconnect. Pair again untrusts it first, then pairs with
bonding, and checks the key was kept. Headsets use CVSD only (`bluealsa -c -mSBC`):
mSBC's SCO link failed on the dev box's adapter.

Box 0.41.4, the root cause: BlueZ leaves the adapter not pairable (`Pairable: no`, the
kernel's "bondable" off), and then Linux forces no-bonding on every pairing, even one the
box starts (btmon: `Store hint: No`). The broker turns pairable on for the pairing and off
again afterwards.

### On the box (platform notes)

- The broker captures with `arecord` from `plughw:CARD=<id>,DEV=<n>`; inputs are named by
  the card's ALSA id, so a replugged card keeps its name and gain (`data/broker/inputs.json`).
  The box's onboard codec is left out when a USB input is there.
- Gain is applied in software (-20 to +30 dB). "Check level" takes a 1-second sample.
- Core passes the PCM through `/internal/audio/listen/:id/stream`; the admin's broker
  pass-through refuses to open microphone sessions (staff can only list and stop them).
- Captions: core → broker `POST /captions`; the broker runs a script in each Chromium it
  drives (DevTools) and sends Venuebox clients a `caption` message (NATIVE-CLIENTS.md).
