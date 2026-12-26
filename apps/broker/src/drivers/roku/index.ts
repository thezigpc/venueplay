import type { CaptionFrame } from "@bargames/sdk";
import type { TvAnnouncement } from "../../tvAnnouncement.js";
import { isSeek, redactUrls, type VenueboxAppInfo, type Capabilities, type DeliveryMethod, type DisplayContent, type DisplayDevice, type DisplayDriver, type Health, type ShowResult, type StreamService, type StreamState, type VideoAction, type VideoInfo, type VideoRequest, type VideoResult, type VideoStatus } from "../../types.js";
import { AtvError, type AtvCall } from "../appletv/helper.js";
import type { JsonStore } from "@bargames/common";
import { RokuEcp, type RokuPlayer } from "./ecp.js";
import { ssdpSearch } from "./ssdp.js";

/** Sideloaded dev channel id; our HLS player app (Phase 3) is installed as the dev app. */
export const ROKU_DEV_APP = "dev";

/** The remote's keys (ECP names). Power and inputs have their own controls. */
export const ROKU_REMOTE_KEYS = ["Home", "Back", "Up", "Down", "Left", "Right", "Select", "Play", "Rev", "Fwd", "InstantReplay", "Info", "Search", "Backspace", "Enter"] as const;
/** Volume and channel keys work on Roku TVs (a player sends volume over HDMI-CEC at best). */
/** TV apps media providers may start, by our name → Roku channel id. */
export const ROKU_APPS: Record<string, string> = { youtube: "837" };
/** Our app name → its DIAL application name. */
export const DIAL_NAMES: Record<string, string> = { youtube: "YouTube" };
export const ROKU_TV_KEYS = ["VolumeUp", "VolumeDown", "VolumeMute", "ChannelUp", "ChannelDown"] as const;

/** Box 0.29.8: AirPlay pairings for movies, by display id (roku-airplay.json, 0600). */
export interface RokuAirplayAuth {
  airplay: Record<string, string>;
}

/**
 * Box 0.56.0: the Venuebox app on a Roku TV (docs/NATIVE-CLIENTS.md). The TV and its app are
 * one TV: a page that has a native scene goes to the app (drawn by the TV, no stream), anything
 * else is streamed as before. The hub is the app's side; `start` opens the app on the TV.
 */
export interface RokuCompanion {
  appAt(host: string): { display: DisplayDevice; info: VenueboxAppInfo } | undefined;
  waitForApp(host: string, ms: number): Promise<boolean>;
  show(device: DisplayDevice, content: DisplayContent, delivery: DeliveryMethod): Promise<ShowResult>;
  streamState(device: DisplayDevice): StreamState | undefined;
  caption(device: DisplayDevice, frame: CaptionFrame): Promise<string | undefined>;
  announce(device: DisplayDevice, a: TvAnnouncement | null, on?: { video?: boolean }): Promise<string | undefined>;
  /** Box 0.57.0: a video the app plays itself (the Venuebox video messages). */
  playVideo?(device: DisplayDevice, video: VideoRequest): Promise<VideoResult>;
  videoControl?(device: DisplayDevice, action: VideoAction): Promise<VideoResult>;
  videoStatus?(device: DisplayDevice): Promise<VideoStatus>;
  /** Opens the app on the TV at `host` (ECP launch). Resolves with why not, or nothing. */
  start(host: string): Promise<string | undefined>;
  /** How long a cast waits for the app it just opened (default 25 s). */
  waitMs?: number;
  /** When a page that couldn't be put back is tried again (default 5, 15, 30 s). */
  retryMs?: number[];
}

export class RokuDriver implements DisplayDriver {
  readonly id = "roku";
  /** Box 0.56.0: set by the broker once the Venuebox hub exists. */
  companion?: RokuCompanion;
  /** TVs whose page is drawn by their Venuebox app right now. */
  private readonly viaApp = new Set<string>();
  /** Why the last cast that asked for the app went out as a stream instead (shown on the TV's tile). */
  private readonly fellBack = new Map<string, string>();
  /** Box 0.57.0: TVs whose Venuebox app is playing a video right now. */
  private readonly appVideo = new Set<string>();
  /** Playing a movie over AirPlay right now (not Roku's own player). */
  private readonly viaAirplay = new Set<string>();
  /** Answered 404 for Roku's own player: straight to AirPlay next time. */
  private readonly noPlayer = new Set<string>();

  constructor(
    private readonly streams: StreamService,
    private readonly doFetch: typeof fetch = fetch,
    /**
     * Box 0.29.8: movies over AirPlay when the Roku has no built-in player for links (Roku OS 15+
     * answers /input/15985 with 404). `atv` pairs (stock pyatv), `video` plays (our pyatv build).
     */
    private readonly air: {
      atv?: AtvCall;
      video?: AtvCall;
      auth?: JsonStore<RokuAirplayAuth>;
      clientName?: () => string;
      /**
       * Box 0.30.2: movies on Rokus at all. Off by default: venue Rokus have no player for links
       * (ECP 404) and AirPlay didn't play there either, so Rokus aren't offered for movies until
       * the Venuebox Roku channel exists. ROKU_VIDEO=on brings the 0.29.8 path back for testing.
       */
      movies?: boolean;
    } = {},
  ) {}

  private canAirplay(device: DisplayDevice): boolean {
    return Boolean(this.air.movies && this.air.video && this.air.auth) && device.meta?.supportsAirplay !== false;
  }

  private airTarget(device: DisplayDevice) {
    return { address: new URL(device.address).hostname };
  }

  private airCreds(device: DisplayDevice): string | undefined {
    return this.air.auth?.get().airplay[device.id];
  }

  private airCall(device: DisplayDevice, op: string, args: Record<string, unknown>, timeoutMs?: number) {
    return this.air.video!(op, { ...this.airTarget(device), airplay: this.airCreds(device), ...args }, timeoutMs);
  }

  private airFailure(device: DisplayDevice, err: unknown): VideoResult {
    if (err instanceof AtvError) {
      if (err.code === "needs-pairing" || err.code === "auth")
        return { ok: false, reason: "needs-pairing", message: `${device.name} plays movies over AirPlay and wants the box paired once: TVs > ${device.name} > Setup > Movies over AirPlay (the TV shows a PIN)` };
      if (err.code === "offline") return { ok: false, reason: "offline", message: `${device.name} isn't answering over AirPlay` };
      if (err.code === "unsupported") return { ok: false, reason: "unsupported", message: `${device.name}: ${redactUrls(err.message)}` };
      return { ok: false, reason: "error", message: `${device.name}: ${redactUrls(err.message)}` };
    }
    return { ok: false, reason: "error", message: `${device.name}: ${redactUrls(String(err instanceof Error ? err.message : err))}` };
  }

  /** Box 0.29.8: AirPlay pairing for movies (Setup > Movies over AirPlay). The Roku shows a PIN. */
  async pairControl(device: DisplayDevice, pin?: string): Promise<ShowResult> {
    if (!this.air.atv || !this.canAirplay(device)) return { ok: false, message: `${device.name} doesn't need pairing` };
    const name = this.air.clientName?.() ?? "Bar Games box";
    const done = async (r: { credentials: string }): Promise<ShowResult> => {
      await this.air.auth!.update((s) => {
        s.airplay[device.id] = r.credentials;
      });
      return { ok: true, message: `Paired. The box can hand ${device.name} movies over AirPlay.` };
    };
    try {
      if (!pin) {
        const r = (await this.air.atv("pair_begin", { ...this.airTarget(device), name, protocol: "airplay" })) as { pin?: boolean };
        if (r.pin === false) return await done((await this.air.atv("pair_finish", this.airTarget(device))) as { credentials: string });
        return { ok: false, needsCode: true, message: "Enter the PIN the TV is showing." };
      }
      return await done((await this.air.atv("pair_finish", { ...this.airTarget(device), pin })) as { credentials: string });
    } catch (err) {
      if (err instanceof AtvError) return { ok: false, needsCode: err.code === "pin", message: `${device.name}: ${redactUrls(err.message)}` };
      throw err;
    }
  }

  ecp(device: DisplayDevice): RokuEcp {
    return new RokuEcp(device.address, this.doFetch);
  }

  async discover(timeoutMs = 3000): Promise<DisplayDevice[]> {
    const hits = await ssdpSearch("roku:ecp", timeoutMs);
    const devices = await Promise.all(
      hits.map(async (hit) => {
        const base = new URL(hit.location).origin;
        try {
          return await this.probe(base);
        } catch {
          return undefined; // seen but not answering ECP (asleep / blocked)
        }
      }),
    );
    return devices.filter((d): d is DisplayDevice => Boolean(d));
  }

  /** Builds a device from an ECP address (also used for manually added TVs). */
  async probe(base: string): Promise<DisplayDevice> {
    const info = await new RokuEcp(base, this.doFetch).deviceInfo();
    return {
      id: `roku:${info.serial || info.udn}`,
      driver: this.id,
      name: info.friendlyName,
      address: base,
      model: `${info.modelName} ${info.modelNumber}`.trim(),
      isTv: info.isTv,
      meta: { softwareVersion: info.softwareVersion, supportsAirplay: info.supportsAirplay, developerEnabled: info.developerEnabled, networkType: info.networkType, supportsSuspend: info.supportsSuspend },
    };
  }

  private host(device: DisplayDevice): string {
    return new URL(device.address).hostname;
  }

  private app(device: DisplayDevice) {
    return this.companion?.appAt(this.host(device));
  }

  /** The app's screen, standing in for this TV (its cookie names the TV). */
  private appScreen(device: DisplayDevice, app: DisplayDevice): DisplayDevice {
    const label = (device as DisplayDevice & { label?: string }).label;
    return { ...app, screenAs: { id: device.id, name: label || device.name }, ...(device.screenView ? { screenView: device.screenView } : {}) };
  }

  drawsAnnouncements(device: DisplayDevice): boolean {
    return this.viaApp.has(device.id) || this.appVideo.has(device.id);
  }

  async announce(device: DisplayDevice, a: TvAnnouncement | null, on?: { video?: boolean }): Promise<string | undefined> {
    const app = this.app(device);
    if (!app || !this.companion) return "this TV can't show it yet";
    return this.companion.announce(this.appScreen(device, app.display), a, on);
  }

  /**
   * Shows a page through the TV's Venuebox app. Resolves with the result, or a string: why it
   * couldn't (the caller then streams it, unless this show must not start anything).
   */
  private async showInApp(device: DisplayDevice, content: DisplayContent): Promise<ShowResult | string> {
    const c = this.companion;
    const app = this.app(device);
    if (!c || !app) return "its Venuebox app isn't installed";
    if (!app.info.running) {
      if (device.noLaunch) return { ok: false, message: `${device.name}: waiting for its Venuebox app to be opened` };
      const why = await c.start(this.host(device));
      if (why) return why;
      if (!(await c.waitForApp(this.host(device), c.waitMs ?? 25_000))) return "its Venuebox app didn't connect in time";
    }
    clearTimeout(this.putBack.get(device.id));
    const r = await c.show(this.appScreen(device, app.display), content, "scene");
    if (!r.ok) {
      // Box 0.57.2: putting a page back (a restart) never turns into a stream: right after a box
      // restart the page's scene can't be checked yet, and a stream would push the app off the
      // TV. The app keeps what it has; the box tries again shortly.
      if (device.noLaunch) {
        this.tryAgain(device, content, 0);
        return { ok: false, message: `${device.name}: its Venuebox app couldn't take the page yet; the box tries again` };
      }
      return r.message?.replace(/^[^:]*: /, "") ?? "its Venuebox app couldn't show it";
    }
    // The app draws it now: a stream to the same TV would cover it.
    if (this.streams.state?.(device.id)) await this.streams.stopFor(device.id).catch(() => undefined);
    this.viaApp.add(device.id);
    this.fellBack.delete(device.id);
    return { ok: true, delivery: "scene" };
  }

  /** Box 0.57.2: a page that couldn't be put back in the app is tried again after 5, 15 and 30 s. */
  private readonly putBack = new Map<string, NodeJS.Timeout>();
  private tryAgain(device: DisplayDevice, content: DisplayContent, n: number): void {
    const wait = this.companion?.retryMs ?? [5000, 15_000, 30_000];
    if (n >= wait.length) return;
    const t = setTimeout(() => {
      this.putBack.delete(device.id);
      const app = this.app(device);
      // Something else took the TV meanwhile (a cast, a stream), or the app was closed: leave it.
      if (this.viaApp.has(device.id) || this.streams.state?.(device.id) || !app?.info.running || !this.companion) return;
      void this.companion
        .show(this.appScreen(device, app.display), content, "scene")
        .then((r) => {
          if (r.ok) {
            this.viaApp.add(device.id);
            this.fellBack.delete(device.id);
          } else this.tryAgain(device, content, n + 1);
        })
        .catch(() => this.tryAgain(device, content, n + 1));
    }, wait[n]);
    t.unref?.();
    this.putBack.set(device.id, t);
  }

  private async appOff(device: DisplayDevice): Promise<void> {
    clearTimeout(this.putBack.get(device.id));
    const page = this.viaApp.delete(device.id);
    const video = this.appVideo.delete(device.id);
    if (!page && !video) return;
    const app = this.app(device);
    if (app && this.companion) await this.companion.show(app.display, { kind: "off" }, "scene").catch(() => undefined);
  }

  async capabilities(device: DisplayDevice): Promise<Capabilities> {
    const delivery: DeliveryMethod[] = [];
    // Box 0.56.0: with the Venuebox app on the TV, pages that have a scene go to it first.
    const app = this.app(device);
    if (app) delivery.push("scene");
    // device-info doesn't always report AirPlay; unknown counts as "try it".
    if (device.meta?.supportsAirplay !== false) delivery.push("airplay");
    if (device.meta?.developerEnabled) delivery.push("roku-hls");
    return {
      delivery,
      // ECP PowerOn/PowerOff only work on Roku TVs and players that can sleep. An Express
      // or Stick accepts the keypress and ignores it, so don't offer a button that can't work.
      power: Boolean(device.isTv || device.meta?.supportsSuspend),
      inputs: device.isTv ? ["hdmi1", "hdmi2", "hdmi3", "hdmi4", "tuner"] : [],
      remoteKeys: [...ROKU_REMOTE_KEYS, ...(device.isTv ? ROKU_TV_KEYS : [])],
      apps: true,
      text: true,
      tvChannels: Boolean(device.isTv),
      ...(this.canAirplay(device) ? { moviePairing: { paired: Boolean(this.airCreds(device)) } } : {}),
      ...(app ? { app: app.info } : {}),
    };
  }

  async power(device: DisplayDevice, on: boolean): Promise<void> {
    if (!(await this.capabilities(device)).power) throw new Error(`${device.name} is a Roku player that can't be switched off over the network; switch the TV itself (its own remote or HDMI-CEC)`);
    const ecp = this.ecp(device);
    await (on ? ecp.powerOn() : ecp.powerOff());
  }

  launchableApps(): string[] {
    return Object.keys(ROKU_APPS);
  }

  async launchApp(device: DisplayDevice, app: string): Promise<{ ok: true } | { ok: false; reason: "unsupported" | "offline" | "ecp-blocked" | "error"; message: string }> {
    const channel = ROKU_APPS[app];
    if (!channel) return { ok: false, reason: "unsupported", message: `${device.name} can't start ${app}` };
    try {
      await this.ecp(device).launch(channel);
      return { ok: true };
    } catch (err) {
      const msg = String(err instanceof Error ? err.message : err);
      if (/Permissive|403/.test(msg)) return { ok: false, reason: "ecp-blocked", message: `${device.name} refused: on the Roku, set Settings → System → Advanced system settings → Control by mobile apps → Network access to Permissive` };
      if (/no built-in video player/.test(msg)) return { ok: false, reason: "unsupported", message: `${device.name} has no built-in video player for links (its Roku OS answers 404). Installing "Roku Media Player" from the Roku channel store may add it; other TVs can play this` };
  if (/abort|timeout|ECONNREFUSED|EHOSTUNREACH|fetch failed/i.test(msg)) return { ok: false, reason: "offline", message: `${device.name} isn't answering` };
      return { ok: false, reason: "error", message: msg };
    }
  }

  /** YouTube's Lounge screen id over DIAL (GET http://roku:8060/dial/YouTube). Never launches anything. */
  async dialScreenId(device: DisplayDevice, app: string): Promise<string | undefined> {
    const dialName = DIAL_NAMES[app];
    if (!dialName) return undefined;
    try {
      // Roku's DIAL server answers 403 without an Origin; a "package:" origin (as a phone app
      // sends) is accepted. Ours names this box, not someone else's app.
      const res = await this.doFetch(`${device.address.replace(/\/$/, "")}/dial/${dialName}`, { headers: { origin: DIAL_ORIGIN }, signal: AbortSignal.timeout(3000) });
      if (!res.ok) return undefined;
      const m = /<screenId>([^<]+)<\/screenId>/i.exec(await res.text());
      return m?.[1]?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  /** What's on screen: our app name when it's one we launch (837 → "youtube"), or "home". */
  async foregroundApp(device: DisplayDevice): Promise<{ id: string; name: string; app?: string; home: boolean } | undefined> {
    const a = await this.ecp(device).activeApp();
    if (!a) return undefined;
    const app = Object.entries(ROKU_APPS).find(([, ch]) => ch === a.id)?.[0];
    // The home screen is a "home" app (Roku Dynamic Menu); older firmware reports just "Roku".
    const home = a.id === "562859" || /^roku( dynamic menu)?$/i.test(a.name);
    return { id: a.id, name: a.name, ...(app ? { app } : {}), home };
  }

  /** Installed channels and the one on screen (remote's Apps list). */
  async listApps(device: DisplayDevice): Promise<{ apps: { id: string; name: string }[]; active?: string }> {
    const ecp = this.ecp(device);
    const [apps, active] = await Promise.all([ecp.apps(), ecp.activeApp().catch(() => undefined)]);
    return { apps, active: active?.id };
  }

  appIcon(device: DisplayDevice, appId: string): Promise<{ type: string; data: Buffer } | undefined> {
    return this.ecp(device).icon(appId);
  }

  /** Starts any installed channel by its Roku id (from listApps). */
  async launchChannel(device: DisplayDevice, appId: string): Promise<void> {
    await this.ecp(device).launch(appId);
  }

  async keypress(device: DisplayDevice, key: string): Promise<void> {
    if (!(await this.capabilities(device)).remoteKeys?.includes(key)) throw Object.assign(new Error(`${device.name} has no "${key}" key`), { status: 400 });
    await this.ecp(device).keypress(key);
  }

  /** ECP types one character per Lit_ keypress. */
  async typeText(device: DisplayDevice, text: string): Promise<void> {
    const ecp = this.ecp(device);
    for (const ch of text) await ecp.keypress(`Lit_${ch}`);
  }

  preview(device: DisplayDevice): Promise<Buffer | undefined> {
    return this.streams.preview?.(device.id) ?? Promise.resolve(undefined);
  }

  /** Box 0.40.0: captions on the page the box casts to this TV (not over the TV's own apps or movies). */
  caption(device: DisplayDevice, frame: CaptionFrame, script: string): Promise<string | undefined> {
    const app = this.viaApp.has(device.id) ? this.app(device) : undefined;
    if (app && this.companion) return this.companion.caption(app.display, frame);
    return this.streams.caption ? this.streams.caption(device.id, script) : Promise.resolve("can't draw captions");
  }

  // ---- Box 0.27.0: a video URL the Roku plays itself (its built-in player, channel 15985)

  /** Box 0.57.0: the TV's Venuebox app, when it has a video player (also while it's closed). */
  private videoApp(device: DisplayDevice) {
    const app = this.companion?.playVideo ? this.app(device) : undefined;
    return app?.info.video ? app : undefined;
  }

  videoInfo(device: DisplayDevice): VideoInfo | undefined {
    const app = this.videoApp(device);
    if (app) return { kind: "venuebox", model: `roku${device.model ? ` · ${device.model}` : ""}`, formats: app.info.video };
    if (!this.air.movies) return undefined;
    // device.model is "Roku Express 3930X": the last word is the model number.
    return { kind: "roku", model: (device.model ?? "").split(/\s+/).pop() || "Roku" };
  }

  /** Box 0.57.0: the video goes to the TV's Venuebox app, opened first when it's closed. */
  private async playInApp(device: DisplayDevice, v: VideoRequest): Promise<VideoResult> {
    const c = this.companion!;
    const host = this.host(device);
    if (!this.app(device)?.info.running) {
      const why = await c.start(host);
      if (why) return { ok: false, reason: "error", message: `${device.name}: ${why}` };
      if (!(await c.waitForApp(host, c.waitMs ?? 25_000))) return { ok: false, reason: "offline", message: `${device.name}: its Venuebox app didn't connect in time` };
      // A page the box puts back when the app connects must reach it before the play: Roku app
      // 0.5.0 closes its player on any show (0.6.0 doesn't).
      await new Promise((r) => setTimeout(r, c.waitMs !== undefined ? 0 : 1500));
    }
    const app = this.app(device);
    if (!app) return { ok: false, reason: "offline", message: `${device.name}: its Venuebox app is gone` };
    // The app plays it: the box's stream to the same TV would cover it.
    if (this.streams.state?.(device.id)) await this.streams.stopFor(device.id).catch(() => undefined);
    const r = await c.playVideo!(app.display, v);
    if (r.ok) this.appVideo.add(device.id);
    return r;
  }

  async playVideo(device: DisplayDevice, v: VideoRequest): Promise<VideoResult> {
    if (this.videoApp(device)) return this.playInApp(device, v);
    if (!this.air.movies) return { ok: false, reason: "unsupported", message: `${device.name} can't play movies yet: Roku TVs get them with the Venuebox Roku channel` };
    if (this.streams.state?.(device.id)) await this.streams.stopFor(device.id).catch(() => undefined);
    if (this.viaAirplay.has(device.id)) await this.airCall(device, "video_control", { action: "stop" }).catch(() => undefined);
    this.viaAirplay.delete(device.id);
    if (!(this.noPlayer.has(device.id) && this.canAirplay(device))) {
      try {
        await this.ecp(device).playUrl({ url: v.url, title: v.title, poster: v.poster, format: rokuFormat(v.mime, v.url) });
        // The built-in player can't start part-way through or seek.
        return v.startAt ? { ok: true, message: `${device.name} starts from the beginning (a Roku can't start part-way through)` } : { ok: true };
      } catch (err) {
        const noPlayer = /no built-in video player/.test(err instanceof Error ? err.message : String(err));
        if (!(noPlayer && this.canAirplay(device))) return rokuFailure(device, err);
        this.noPlayer.add(device.id);
      }
    }
    // Box 0.29.8: no built-in player (Roku OS 15+): the Roku's AirPlay plays the link instead.
    try {
      await this.airCall(device, "video_play", { url: v.url, ...(v.startAt ? { startAt: v.startAt } : {}) }, 40_000);
      this.viaAirplay.add(device.id);
      return { ok: true };
    } catch (err) {
      return this.airFailure(device, err);
    }
  }

  async videoControl(device: DisplayDevice, action: VideoAction): Promise<VideoResult> {
    if (this.appVideo.has(device.id)) {
      const app = this.app(device);
      if (!app || !this.companion?.videoControl) return { ok: false, reason: "offline", message: `${device.name}: its Venuebox app is gone` };
      const r = await this.companion.videoControl(app.display, action);
      if (action === "stop" && r.ok) this.appVideo.delete(device.id);
      return r;
    }
    // Box 0.57.1: a TV whose movies go to its app has nothing playing here. Never fall through to
    // the built-in player's path: its "stop" presses Home, which closes the app.
    if (this.videoApp(device)) return action === "stop" ? { ok: true } : { ok: false, reason: "error", message: `${device.name} isn't playing a video` };
    if (this.viaAirplay.has(device.id)) {
      if (typeof action === "object" && !isSeek(action)) return { ok: false, reason: "unsupported", message: `${device.name} can't switch tracks by itself` };
      try {
        await this.airCall(device, "video_control", typeof action === "object" ? { action: "seek", position: action.seek } : { action });
        if (action === "stop") this.viaAirplay.delete(device.id);
        return { ok: true };
      } catch (err) {
        return this.airFailure(device, err);
      }
    }
    try {
      const ecp = this.ecp(device);
      if (typeof action === "object") return { ok: false, reason: "unsupported", message: isSeek(action) ? `${device.name} can't seek (a Roku's built-in player can't); use pause and resume` : `${device.name} can't switch tracks by itself` };
      if (action === "stop") {
        await ecp.keypress("Home");
        return { ok: true };
      }
      // Play is a toggle on a Roku: press it only when it would do what was asked.
      const p = await ecp.mediaPlayer();
      if (p.plugin !== ROKU_URL_PLAYER) return { ok: false, reason: "error", message: `${device.name} isn't playing the video any more` };
      const playing = ["play", "buffer", "startup"].includes(p.state);
      if ((action === "pause" && playing) || (action === "resume" && p.state === "pause")) await ecp.keypress("Play");
      return { ok: true };
    } catch (err) {
      return rokuFailure(device, err);
    }
  }

  async videoStatus(device: DisplayDevice): Promise<VideoStatus> {
    if (this.appVideo.has(device.id)) {
      const app = this.app(device);
      // The app was closed on the TV (someone pressed Home): the video is over.
      const st: VideoStatus = app?.info.running && this.companion?.videoStatus ? await this.companion.videoStatus(app.display) : { state: "stopped" };
      if (st.state === "stopped" || st.state === "error") this.appVideo.delete(device.id);
      return st;
    }
    if (this.videoApp(device)) return { state: "stopped" };
    if (this.viaAirplay.has(device.id)) {
      try {
        const st = (await this.airCall(device, "video_status", {})) as VideoStatus;
        if (st.state === "stopped" || st.state === "error") this.viaAirplay.delete(device.id);
        return st;
      } catch (err) {
        return { state: "error", message: this.airFailure(device, err).message };
      }
    }
    let p: RokuPlayer;
    try {
      p = await this.ecp(device).mediaPlayer();
    } catch (err) {
      return { state: "error", message: rokuFailure(device, err).message };
    }
    // Something else playing (another channel) means our video has stopped.
    if (p.plugin && p.plugin !== ROKU_URL_PLAYER) return { state: "stopped" };
    const times = { ...(p.position !== undefined ? { position: p.position } : {}), ...(p.duration ? { duration: p.duration } : {}) };
    if (p.error) return { state: "error", ...times, message: `${device.name} couldn't play the video (its format, or the server refused the TV)` };
    if (["play", "buffer", "startup", "open"].includes(p.state)) return { state: "playing", ...times };
    if (p.state === "pause") return { state: "paused", ...times };
    return { state: "stopped", ...times };
  }

  /** Live TV on a Roku TV's tuner: ECP launch tvinput.dtv?ch=7.1. */
  async tuneChannel(device: DisplayDevice, channel: string): Promise<void> {
    if (!device.isTv) throw Object.assign(new Error(`${device.name} is a Roku player; it has no TV tuner`), { status: 400 });
    if (!TV_CHANNEL.test(channel)) throw Object.assign(new Error("channel: like 7 or 7.1"), { status: 400 });
    await this.ecp(device).launch("tvinput.dtv", { ch: channel });
  }

  async setInput(device: DisplayDevice, input: string): Promise<void> {
    if (!device.isTv) throw new Error(`${device.name} is a Roku player; it has no inputs`);
    await this.ecp(device).setInput(input);
  }

  async show(device: DisplayDevice, content: DisplayContent, delivery: DeliveryMethod): Promise<ShowResult> {
    if (content.kind === "off") {
      await this.stop(device);
      return { ok: true };
    }
    if (content.kind === "idle") return { ok: false, message: "idle screen is rendered by the broker (Phase 3)" };
    if (content.kind === "external") return { ok: false, message: "an app on the TV: nothing to cast" };
    let note: string | undefined;
    if (delivery === "scene") {
      // Only a page with a scene can go to the app; the rest is streamed, as on a TV without it.
      if (content.kind === "url" && content.scene) {
        const r = await this.showInApp(device, content);
        if (typeof r !== "string") return r;
        note = r;
      }
      const stream = (await this.capabilities(device)).delivery.find((x) => x !== "scene");
      if (!stream) return { ok: false, message: note ? `${device.name}: ${note}` : `${device.name} has no version of this page it can show` };
      delivery = stream;
    }
    await this.appOff(device);
    if (note) this.fellBack.set(device.id, note);
    else this.fellBack.delete(device.id);
    const sent = await this.stream(device, content, delivery);
    return note && sent.ok ? { ...sent, message: `Streamed instead of using the Venuebox app: ${note}.` } : sent;
  }

  private async stream(device: DisplayDevice, content: DisplayContent & { kind: "url" }, delivery: DeliveryMethod): Promise<ShowResult> {
    switch (delivery) {
      case "airplay":
        return this.streams.startAirplay(device, content);
      case "roku-hls": {
        const url = await this.streams.hlsUrl(content);
        await this.ecp(device).launch(ROKU_DEV_APP, { url });
        return { ok: true, delivery };
      }
      default:
        return { ok: false, message: `Roku cannot use ${delivery}` };
    }
  }

  async stop(device: DisplayDevice): Promise<void> {
    // Ending the AirPlay session returns the Roku to what it showed before. (The HLS
    // app, when built, will need an ECP Home keypress here.)
    await this.streams.stopFor(device.id);
    await this.appOff(device);
    this.fellBack.delete(device.id);
  }

  /** AirPlay pairing: the screen to show while pairing is supplied by the registry. */
  async pair(device: DisplayDevice, code?: string): Promise<ShowResult> {
    if (!this.streams.pair) return { ok: false, message: "AirPlay isn't available on this box" };
    if (!code) return { ok: false, message: "no code" };
    return this.streams.pair(device, code);
  }

  streamState(device: DisplayDevice): StreamState | undefined {
    if (this.viaApp.has(device.id)) {
      const app = this.app(device);
      const st = app && this.companion?.streamState(app.display);
      // The app was closed on the TV (someone pressed Home): say so, the page isn't on screen.
      return st ?? { delivery: "scene", url: "", state: app?.info.running ? "connecting" : "app closed", needsCode: false, detail: app?.info.running ? undefined : "The Venuebox app isn't open on this TV. Cast again to open it." };
    }
    const st = this.streams.state?.(device.id);
    const why = this.fellBack.get(device.id);
    return st && why ? { ...st, detail: st.detail ?? `Streamed: ${why}` } : st;
  }

  async health(device: DisplayDevice): Promise<Health> {
    try {
      const info = await this.ecp(device).deviceInfo();
      return { online: true, powerMode: info.powerMode };
    } catch (err) {
      return { online: false, detail: String(err) };
    }
  }
}

/** Roku's built-in URL player ("Play on Roku"). */
export const ROKU_URL_PLAYER = "15985";

/** The built-in player's videoFormat, from the MIME type (or the URL's extension). */
export function rokuFormat(mime?: string, url?: string): string {
  const m = (mime ?? "").toLowerCase();
  if (m.includes("mpegurl")) return "hls";
  if (m.includes("matroska")) return "mkv";
  if (m.includes("quicktime")) return "mov";
  if (m.includes("dash")) return "dash";
  if (m.startsWith("video/")) return "mp4";
  let path = "";
  try {
    path = new URL(url ?? "").pathname.toLowerCase();
  } catch {
    /* not a URL: the default below */
  }
  if (path.endsWith(".m3u8")) return "hls";
  if (path.endsWith(".mkv")) return "mkv";
  if (path.endsWith(".mov")) return "mov";
  return "mp4";
}

function rokuFailure(device: DisplayDevice, err: unknown): VideoResult {
  const msg = redactUrls(String(err instanceof Error ? err.message : err));
  if (/Permissive|403/.test(msg)) return { ok: false, reason: "not-allowed", message: `${device.name} refused: on the Roku, set Settings → System → Advanced system settings → Control by mobile apps → Network access to Permissive` };
  if (/no built-in video player/.test(msg)) return { ok: false, reason: "unsupported", message: `${device.name} has no built-in video player for links (its Roku OS answers 404). Installing "Roku Media Player" from the Roku channel store may add it; other TVs can play this` };
  if (/abort|timeout|ECONNREFUSED|EHOSTUNREACH|fetch failed|didn't answer/i.test(msg)) return { ok: false, reason: "offline", message: `${device.name} isn't answering` };
  return { ok: false, reason: "error", message: `${device.name}: ${msg}` };
}

/** A tuner channel: "7", "7.1", "1004". */
export const TV_CHANNEL = /^\d{1,4}(\.\d{1,3})?$/;

/** The Origin our DIAL requests carry (Roku refuses DIAL without one). */
export const DIAL_ORIGIN = "package:com.bargames.box";
