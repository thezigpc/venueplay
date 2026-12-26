import { installCrashHandlers, createLogger, envNum, JsonStore, screenKey } from "@bargames/common";
import { readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBrokerApp } from "./app.js";
import { MockDriver } from "./drivers/mock.js";
import { VirtualScreenDriver } from "./drivers/virtual.js";
import { AirplayDriver } from "./drivers/airplay/index.js";
import { RokuDriver, type RokuAirplayAuth } from "./drivers/roku/index.js";
import { LocalScreenDriver } from "./drivers/local/index.js";
import { hardwareDecoders, LocalVideo } from "./drivers/local/video.js";
import { boxOutputs } from "./audio/boxOutputs.js";
import { VizioDriver, type VizioAuth } from "./drivers/vizio/index.js";
import { AppleTvDriver, type AppleTvAuth } from "./drivers/appletv/index.js";
import { AtvHelper } from "./drivers/appletv/helper.js";
import { DeviceStore, Pairings, type Device } from "./venuebox/devices.js";
import { VenueboxHub } from "./venuebox/hub.js";
import { sceneChecker } from "./venuebox/sceneCheck.js";
import { addressOnNetworkOf, launchDev, RokuAppService, RokuReleases, type RokuDevFile } from "./drivers/roku/devApp.js";
import { networkInterfaces } from "node:os";
import { advertiseVenuebox, lanAddresses } from "./venuebox/advertise.js";
import { playable } from "./registry.js";
import { DisplayRegistry, type DisplayRecord } from "./registry.js";
import { AirplayStreams } from "./airplay.js";
import { NodeProcRunner } from "./procs.js";
import { PendingStreamService } from "./streams.js";
import type { DisplayDriver, StreamService } from "./types.js";
import { existsSync } from "node:fs";
import { audioFromEnv } from "./audio/index.js";
import { listenHosts } from "./listen.js";

const log = createLogger("broker");
installCrashHandlers(log);
const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = process.env.DATA_DIR ?? path.resolve(here, "../../../data/broker");
const port = envNum("PORT", 7200);
// Box 0.15.1: "127.0.0.1,docker0" in compose (core only, never the venue LAN); see listen.ts.
const listen = listenHosts(process.env.HOST);
if (listen.problem) log.warn("boot", listen.problem);
// In development core writes the shared token to data/core/broker.token.
const token =
  process.env.BROKER_TOKEN ?? readFileSync(process.env.BROKER_TOKEN_FILE ?? path.resolve(here, "../../../data/core/broker.token"), "utf8").trim();

// AirPlay needs Xvfb + Chromium + doubletake (the broker image has them); "auto" uses
// them when present, so a dev machine without them still runs (casts say "not built").
const streamMode = process.env.STREAMS ?? "auto";
function hevcEncoder(v: string): string | undefined {
  if (v === "off" || v === "") return undefined;
  if (v === "auto") return existsSync("/dev/nvidiactl") ? "nvenc" : undefined;
  return v; // e.g. "nvenc"
}
const airplayReady = streamMode === "airplay" || (streamMode === "auto" && existsSync("/usr/local/bin/doubletake"));
const runDir = process.env.CAST_RUN_DIR ?? "/tmp/bargames-cast";
const airplay = airplayReady
  ? new AirplayStreams({
      runner: new NodeProcRunner(log, runDir),
      log,
      runDir,
      credsFile: path.join(dataDir, "airplay-credentials.json"),
      hwaccel: process.env.AIRPLAY_HWACCEL ?? "auto",
      // Box 0.16.1: real 4K for 2160p TVs when the container has an Nvidia GPU (compose:
      // BROKER_RUNTIME=nvidia). auto: NVENC if /dev/nvidiactl is there; off: never.
      hevc: hevcEncoder(process.env.AIRPLAY_HEVC ?? "auto"),
      chromium: process.env.CHROMIUM_BIN ?? "chromium",
      fps: envNum("CAST_FPS", 30),
    })
  : undefined;
const streams: StreamService = airplay ?? new PendingStreamService();
const drivers = new Map<string, DisplayDriver>();
const enabled = (process.env.DRIVERS ?? "roku,airplay,vizio,appletv").split(",").map((s) => s.trim());
// Apple TVs: AirPlay for content, Companion (pyatv, PIN-paired) for remote, apps, power, typing.
const atvPython = process.env.ATV_PYTHON ?? "/opt/pyatv/bin/python";
const atvScript = process.env.ATV_HELPER ?? "/usr/local/lib/bargames/atv-helper.py";
const atvHelper = (enabled.includes("appletv") || enabled.includes("roku")) && existsSync(atvPython) && existsSync(atvScript) ? new AtvHelper({ python: atvPython, script: atvScript, log }) : undefined;
// Box 0.29.7: Apple TV video runs in its own helper on our pyatv build (apps/broker/atv/vendor/README.md).
const atvVideoPython = process.env.ATV_VIDEO_PYTHON ?? "/opt/pyatv-video/bin/python";
const atvVideoHelper = atvHelper && existsSync(atvVideoPython) ? new AtvHelper({ python: atvVideoPython, script: atvScript, log }) : undefined;
// Box 0.29.8: Rokus without a built-in player for links get movies over AirPlay (pyatv).
const roku = enabled.includes("roku")
  ? new RokuDriver(streams, fetch, {
      atv: atvHelper?.call,
      video: (atvVideoHelper ?? atvHelper)?.call,
      movies: process.env.ROKU_VIDEO === "on",
      auth: new JsonStore<RokuAirplayAuth>(path.join(dataDir, "roku-airplay.json"), { airplay: {} }, 0o600),
      clientName: () => process.env.BOX_NAME ?? "Bar Games box",
    })
  : undefined;
if (roku) drivers.set(roku.id, roku);
const airplayDriver = enabled.includes("airplay") ? new AirplayDriver(streams) : undefined;
if (airplayDriver) drivers.set(airplayDriver.id, airplayDriver);
// Vizio SmartCast TVs: AirPlay for content, SmartCast (PIN-paired) for power, input, remote.
const vizio = enabled.includes("vizio")
  ? new VizioDriver(streams, new JsonStore<VizioAuth>(path.join(dataDir, "vizio-auth.json"), { clientId: "", tokens: {} }, 0o600), { clientName: () => process.env.BOX_NAME ?? "Bar Games box" })
  : undefined;
if (vizio) drivers.set(vizio.id, vizio);
const appletv = atvHelper && enabled.includes("appletv")
  ? new AppleTvDriver(streams, new JsonStore<AppleTvAuth>(path.join(dataDir, "appletv-auth.json"), { credentials: {} }, 0o600), { call: atvHelper.call, videoCall: atvVideoHelper?.call, clientName: () => process.env.BOX_NAME ?? "Bar Games box" })
  : undefined;
if (appletv) drivers.set(appletv.id, appletv);
// Plugged-in screens (HDMI/DisplayPort): cage + Chromium on the real output.
if (enabled.includes("local")) {
  const localDir = process.env.LOCAL_RUN_DIR ?? "/tmp/bargames-local";
  // Box 0.28.2: movies on the plugged-in screen with mpv; sound on the box's HDMI (LOCAL_VIDEO_AUDIO: an ALSA device instead).
  const mpv = process.env.LOCAL_VIDEO === "off" || !existsSync("/usr/bin/mpv") ? undefined : "/usr/bin/mpv";
  const video = new LocalVideo({ mpv, log, audioDevice: () => process.env.LOCAL_VIDEO_AUDIO || boxOutputs().find((o) => o.available && /HDMI/.test(o.name))?.address });
  drivers.set("local", new LocalScreenDriver({ runner: existsSync("/usr/bin/cage") ? new NodeProcRunner(log, localDir) : undefined, log, runDir: localDir, video, hardwareDecoders, screenKey: screenKey(token) }));
}
const mockCount = envNum("MOCK_DISPLAYS", 0);
if (mockCount) drivers.set("mock", new MockDriver(mockCount));
// Box 0.30.1: the virtual test TV. Always there, off (and hidden) until POST /virtual turns it on.
const virtual = new VirtualScreenDriver({ log, runDir: process.env.VIRTUAL_RUN_DIR ?? "/tmp/bargames-virtual", noBrowser: !existsSync("/usr/bin/chromium"), screenKey: screenKey(token) });
drivers.set(virtual.id, virtual);

const registry = new DisplayRegistry(new JsonStore<{ displays: DisplayRecord[] }>(path.join(dataDir, "displays.json"), { displays: [] }), drivers);

// Box 0.16.2: the venue's name (core sends it: PUT /box), for Venuebox apps and discovery.
const boxName = (() => {
  let name = process.env.BOX_NAME ?? "Bar Games box";
  return { get: () => name, set: (n: string) => void (name = n) };
})();

// Venuebox apps (docs/NATIVE-CLIENTS.md): pair with the box, render TV pages themselves.
const clientPort = envNum("CLIENT_PORT", 7210);
// On unless VENUEBOX=off (it only answers devices staff paired).
const venuebox = process.env.VENUEBOX !== "off"
  ? new VenueboxHub({
      devices: new DeviceStore(new JsonStore<{ devices: Device[] }>(path.join(dataDir, "venuebox-devices.json"), { devices: [] }, 0o600)),
      pairings: new Pairings(),
      log,
      boxName: () => boxName.get(),
      displaysChanged: (found, removed, prefix) => registry.syncScreens(found, removed, prefix),
      knownDisplays: (prefix) => registry.knownIds(prefix),
      screenKey: screenKey(token),
      // Box 0.54.0: native scenes are checked through the gateway on this box before a TV gets one.
      sceneCheck: sceneChecker(envNum("GATEWAY_PORT", 7080)),
      lanPort: envNum("LAN_HTTP_PORT", 80),
      lanAddress: () => lanAddresses()[0],
      rokuAt: (host) => registry.hasAt("roku", host),
      reconnected: (ids) => {
        for (const id of ids) {
          // Box 0.56.0: a Roku's app is part of its TV: the TV's page goes back to it (unless
          // staff chose the stream for that cast). Nothing is opened for this.
          const host = registry.get(id) ? undefined : venuebox?.hostOf(id);
          const d = registry.get(id) ?? (host ? registry.at("roku", host) : undefined);
          if (!d?.content || playable(d.content).kind !== "url" || d.ignored) continue;
          if (host && (d.castHow === "stream" || d.delivery === "airplay" || d.delivery === "roku-hls")) continue;
          void registry.show({ displayIds: [d.id] }, d.content, { noLaunch: true }).catch(() => undefined);
        }
      },
    })
  : undefined;
if (venuebox) drivers.set(venuebox.id, venuebox);
// Box 0.56.0: the box's address on a TV's own network (a box on wired and Wi-Fi has two).
const boxAddressFor = (host: string): string | undefined => {
  const mine = lanAddresses();
  const nets = Object.values(networkInterfaces()).flatMap((list) => (list ?? []).filter((i) => i.family === "IPv4" && !i.internal && mine.includes(i.address)).map((i) => ({ address: i.address, netmask: i.netmask })));
  const a = addressOnNetworkOf(host, nets) ?? mine[0];
  return a ? `${a}:${clientPort}` : undefined;
};
// Box 0.56.0: a Roku TV and the Venuebox app on it are one TV; a cast may open the app first.
if (venuebox && roku && process.env.ROKU_APP !== "off") {
  roku.companion = {
    appAt: (host) => venuebox.appAt(host),
    waitForApp: (host, ms) => venuebox.waitForApp(host, ms),
    show: (device, content) => venuebox.show(device, content),
    streamState: (device) => venuebox.streamState(device),
    caption: (device, frame) => venuebox.caption(device, frame),
    announce: (device, a, on) => venuebox.announce(device, a, on),
    playVideo: (device, video) => venuebox.playVideo(device, video),
    videoControl: (device, action) => venuebox.videoControl(device, action),
    videoStatus: (device) => venuebox.videoStatus(device),
    start: async (host) => {
      const r = await launchDev({ host, box: boxAddressFor(host) });
      log.info("roku", "opened the Venuebox app for a cast", { ok: r.ok, ...(r.ok ? {} : { why: r.reason }) });
      return r.ok ? undefined : r.message.replace(/\.$/, "");
    },
  };
}

// Box 0.16.2: Venuebox apps find the box on the LAN by mDNS (_venuebox._tcp). DISCOVERY=off
// turns it off. The id is made once and kept, so apps recognize the box after an IP change.
const boxId = (() => {
  const file = path.join(dataDir, "box-id");
  try {
    const id = readFileSync(file, "utf8").trim();
    if (/^[a-f0-9]{12}$/.test(id)) return id;
  } catch {
    /* first run */
  }
  const id = randomBytes(6).toString("hex");
  try {
    writeFileSync(file, `${id}\n`);
  } catch {
    /* read-only data folder: a new id each start, discovery still works */
  }
  return id;
})();
const stopAdvertising =
  venuebox && process.env.DISCOVERY !== "off"
    ? advertiseVenuebox({ info: () => ({ name: boxName.get(), id: boxId, port: clientPort, addresses: lanAddresses() }), log })
    : undefined;

if (venuebox) venuebox.listen(clientPort).on("listening", () => log.info("boot", "venuebox clients", { port: clientPort }));

// The box's sound (Settings → Connected devices): its jack/HDMI, Bluetooth speakers, AirPlay TVs.
const audio = audioFromEnv(registry, dataDir, log, { python: atvPython, script: atvScript });

// restart: exit and let compose (restart: unless-stopped) start it with the restored files.
// Box 0.55.0: the box installs the Venuebox Roku app on Roku TVs in developer mode. Off with ROKU_APP=off.
const rokuApp =
  venuebox && roku && process.env.ROKU_APP !== "off"
    ? new RokuAppService({
        store: new JsonStore<RokuDevFile>(path.join(dataDir, "roku-dev.json"), { tvs: {} }, 0o600),
        releases: new RokuReleases({ repo: process.env.ROKU_APP_REPO || "thezigpc/VenueboxRokuClient" }),
        boxVersion: process.env.BARGAMES_VERSION || "dev",
        // Box 0.55.1: the box's address on the TV's own network (a box on wired and Wi-Fi has two).
        boxAddress: boxAddressFor,
        setupCode: (host, name) => venuebox.setupCode(host, name),
        info: async (tv) => {
          const dev = registry.get(tv.id);
          if (!dev) return undefined;
          const [info, showing] = await Promise.all([roku.ecp(dev).deviceInfo().catch(() => undefined), roku.foregroundApp(dev).catch(() => undefined)]);
          return info ? { developer: info.developerEnabled, ...(showing ? { showing: { id: showing.id, name: showing.name, home: showing.home } } : {}) } : undefined;
        },
        // Box 0.56.1: the developer-settings key sequence (plain ECP keys every Roku has).
        key: async (tv, key) => {
          const dev = registry.get(tv.id);
          if (!dev) throw new Error("the TV is gone from the box's list");
          await roku.ecp(dev).keypress(key);
        },
        log,
      })
    : undefined;
const brokerApp = createBrokerApp({ registry, virtual, roku, airplay: airplayDriver, vizio, appletv, venuebox, rokuApp, audio, separate: airplay ? (tvs: string[]) => airplay.separate(tvs) : undefined, token, log, dataDir, setBoxName: boxName.set, restart: () => process.kill(process.pid, "SIGTERM") });
let started = false;
for (const host of listen.hosts) {
  brokerApp.listen(port, host, () => {
    log.info("boot", "listening", { port, host, drivers: [...drivers.keys()], airplay: Boolean(airplay), audio: Boolean(audio), bluetooth: Boolean(audio?.bluetooth) });
    if (started) return;
    started = true;
    if (mockCount) void registry.discover();
    if (airplay) {
      airplay.start();
      void registry.resume();
    }
  });
}

process.on("SIGTERM", () => {
  stopAdvertising?.();
  audio?.engine.shutdown();
  audio?.inputs?.shutdown();
  atvHelper?.stop();
  void (airplay?.shutdown() ?? Promise.resolve()).finally(() => process.exit(0));
});
