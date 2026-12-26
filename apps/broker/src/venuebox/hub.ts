import type { CaptionFrame } from "@bargames/sdk";
// The broker side of Venuebox clients: the pairing HTTP endpoints, the WebSocket control
// channel, and a DisplayDriver ("venuebox") so each paired screen is a display like a Roku.

import type { TvAnnouncement } from "../tvAnnouncement.js";
import type { Logger } from "@bargames/common";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { isSeek, redactUrls, VIDEO_KEYS, videoKeyAction, type VideoRemote, type VideoTracks, type Capabilities, type DeliveryMethod, type DisplayContent, type DisplayDevice, type SceneRef, type DisplayDriver, type Health, type ShowResult, type StreamState, type VideoAction, type VideoInfo, type VideoRequest, type VideoResult, type VideoStatus, type VenueboxAppInfo } from "../types.js";
import { type Device, type DeviceStore, type Pairings } from "./devices.js";
import { screenCookieParams } from "../screenCookie.js";
import { checkWakeMacs, sendWake } from "./wake.js";
import { checkKeys, checkRemoteAsk, checkScreens, checkVideoCaps, CLIENT_PROTOCOL, CLOSE, type BoxMsg, type ClientMsg, type Delivery, type Screen, type ScreenCookie, type VideoCaps, type VideoMsg, type VideoReplyMsg, type VideoState } from "./protocol.js";

/** Box 0.28.0: how long a client gets to accept a video op (play: until its player is loading). */
const VIDEO_TIMEOUT = { play: 15_000, other: 5_000, status: 3_000 };
type VideoOp =
  | { op: "play"; url: string; title: string; mime?: string; poster?: string; startAt?: number; tracks?: VideoTracks }
  | { op: "pause" | "resume" | "stop" | "status" }
  | { op: "audio"; id: string }
  | { op: "subtitle"; id: string | null }
  | { op: "seek"; position: number };

export const DRIVER_ID = "venuebox";
export const displayId = (deviceId: string, screenId: string) => `${DRIVER_ID}:${deviceId}:${screenId}`;

interface Session {
  ws: WebSocket;
  device: Device;
  screens: Screen[];
  deliveries: Delivery[];
  /** Box 0.54.0: the box address this device connected to: the one it can reach the box on. */
  localAddress?: string;
  /** Last state each screen reported. */
  state: Map<string, { showing: string; status: string; detail?: string }>;
  previews: Map<string, (jpeg: Buffer | undefined) => void>;
  alive: boolean;
  /** Box 0.28.0: what its video player plays (absent: no player). */
  video?: VideoCaps;
  /** Last video state each screen reported. */
  videoState: Map<string, VideoSeen>;
  /** Box 0.29.0: remote keys it takes, and what was asked on the device for the app to do. */
  keys: string[];
  /** Box 0.40.0: it draws "caption" messages (hello.captions). */
  captions: boolean;
  /** Box 0.47.0: it draws "announcement" messages (hello.announcements). */
  announcements: boolean;
  /** Box 0.48.0: it draws the bar over a video it plays too (hello.announcementsOverVideo). */
  announcementsOverVideo: boolean;
  /** The announcement last sent to each screen (as JSON), so a repaint doesn't resend it. */
  announced: Map<string, string>;
  remote: Map<string, VideoRemote[]>;
  replies: Map<string, (r: VideoReplyMsg | undefined) => void>;
  /** Box 0.56.0: the box ended this connection (replaced, revoked, no pong), for the log. */
  closedByBox?: boolean;
}

export interface HubDeps {
  devices: DeviceStore;
  pairings: Pairings;
  log: Logger;
  boxName: () => string;
  /** The displays changed (device paired, screens plugged/unplugged, revoked): merge them. */
  /** Box 0.38.4: `devicePrefix`: also drop any other display of that device it no longer reports. */
  displaysChanged: (devices: DisplayDevice[], removedIds: string[], devicePrefix?: string) => Promise<void>;
  /** Box 0.39.0: tests replace the UDP sender. */
  sendWake?: (macs: string[]) => Promise<number>;
  /** Box 0.38.5: every display id with this prefix, remembered (absent) ones included. */
  knownDisplays?: (prefix: string) => string[];
  /** A device (re)connected: put back what its screens were showing. */
  reconnected: (displayIds: string[]) => void;
  /** Box 0.36.0: the key for screen cookies (screenKey(brokerToken)); absent: no cookies. */
  screenKey?: string;
  /**
   * Box 0.54.0: asks the box's own gateway for a scene before a TV is sent to it. Answers
   * why it can't be shown (a redirect, an error page, not a scene), or nothing when it's good.
   * Absent: not checked (tests).
   */
  sceneCheck?: (scene: SceneRef) => Promise<string | undefined>;
  /** The host port TVs reach the gateway's plain-HTTP listener on (80). */
  lanPort?: number;
  /** The box's own LAN address, for a client whose connection doesn't say (it came over loopback). */
  lanAddress?: () => string | undefined;
  /** Box 0.56.0: is there a Roku TV at this address? Its Venuebox app is then part of that TV. */
  rokuAt?: (host: string) => boolean;
}

/** Box 0.56.0: what a client says about scenes, kept to sane values. */
function sceneSays(m: { sceneLevel?: unknown; effects?: unknown; screensaver?: unknown }): { sceneLevel?: number; effects?: boolean; screensaver?: number } {
  return {
    ...(typeof m.sceneLevel === "number" && Number.isInteger(m.sceneLevel) && m.sceneLevel >= 1 && m.sceneLevel <= 99 ? { sceneLevel: m.sceneLevel } : {}),
    ...(typeof m.effects === "boolean" ? { effects: m.effects } : {}),
    ...(typeof m.screensaver === "number" && Number.isFinite(m.screensaver) && m.screensaver >= 0 && m.screensaver <= 1440 ? { screensaver: Math.round(m.screensaver) } : {}),
  };
}
const peerOf = (address: string | undefined) => (address ?? "").replace(/^::ffff:/i, "");

/** Box 0.36.0: a Venuebox screen's cookie lasts a day and is renewed every 6 hours, so a removed device's runs out soon. */
export const VENUEBOX_COOKIE_TTL_MS = 24 * 3600_000;
const COOKIE_RENEW_MS = 6 * 3600_000;

export class VenueboxHub implements DisplayDriver {
  readonly id = DRIVER_ID;
  private readonly sessions = new Map<string, Session>();
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  private pinger?: NodeJS.Timeout;
  private renewer?: NodeJS.Timeout;
  /** Box 0.36.0: what each screen shows (http(s) only), to renew its cookie. */
  private readonly shown = new Map<string, { device: DisplayDevice; url: string }>();
  /** Box 0.55.0: one-time setup codes the box gave an app it just installed (the Roku app). */
  private readonly setups = new Map<string, { host: string; name: string; expiresAt: number }>();
  /** Box 0.54.0: screens drawing a native scene, and whose scene it is. */
  private readonly scenes = new Map<string, { app?: string; room?: string }>();
  /** Box 0.56.0: waiting for some device to connect (a cast that just started a TV's app). */
  private waiters: (() => void)[] = [];

  constructor(private readonly d: HubDeps) {}

  // ---------------------------------------------------------------- HTTP + WebSocket

  listen(port: number, host = "0.0.0.0"): Server {
    const server = createServer((req, res) => void this.http(req, res).catch((err) => this.send(res, 500, { error: String(err) })));
    server.on("upgrade", (req, socket, head) => {
      if (new URL(req.url ?? "/", "http://x").pathname !== "/client") return void socket.destroy();
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws, req));
    });
    this.pinger = setInterval(() => this.ping(), 30_000);
    this.pinger.unref();
    this.renewer = setInterval(() => this.renewCookies(), COOKIE_RENEW_MS);
    this.renewer.unref();
    return server.listen(port, host);
  }

  close(): void {
    if (this.pinger) clearInterval(this.pinger);
    if (this.renewer) clearInterval(this.renewer);
    for (const s of this.sessions.values()) s.ws.close(1001, "box shutting down");
    this.wss.close();
  }

  private send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  }

  private async http(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://x");
    if (req.method === "GET" && url.pathname === "/health") return this.send(res, 200, { ok: true, box: this.d.boxName(), protocol: CLIENT_PROTOCOL });
    if (req.method === "POST" && url.pathname === "/pair/start") {
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req, 16 * 1024));
      } catch {
        return this.send(res, 400, { error: "send JSON" });
      }
      const screens = checkScreens(body.screens);
      const platform = typeof body.platform === "string" ? body.platform.slice(0, 32) : "";
      const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 60) : "";
      if (!screens || !platform || !name) return this.send(res, 400, { error: "need name, platform and screens [{ id, name, w, h, hz? }]" });
      const p = this.d.pairings.start(
        { name, platform, screens, model: typeof body.model === "string" ? body.model.slice(0, 80) : undefined, appVersion: typeof body.appVersion === "string" ? body.appVersion.slice(0, 32) : undefined },
        req.socket.remoteAddress ?? "?",
      );
      if (!p) return this.send(res, 429, { error: "too many pairing requests; wait a few minutes" });
      this.d.log.info("venuebox", "pairing requested", { name, platform, screens: screens.length, from: req.socket.remoteAddress });
      // Box 0.55.0: an app the box itself just installed and started hands back its one-time
      // setup code. From the address it was given to, once, it's approved without staff typing.
      const setup = typeof body.setup === "string" ? this.takeSetup(body.setup, req.socket.remoteAddress) : undefined;
      if (setup) await this.approve(p.code, setup.name).catch((err: Error) => this.d.log.warn("venuebox", "setup code pairing failed", { err: err.message }));
      return this.send(res, 200, { pairingId: p.id, code: p.code, expiresAt: new Date(p.expiresAt).toISOString(), pollMs: 2000 });
    }
    if (req.method === "GET" && url.pathname === "/pair/status") {
      const s = this.d.pairings.status(url.searchParams.get("id") ?? "");
      if (!s) return this.send(res, 404, { status: "expired" });
      return this.send(res, 200, s.status === "approved" ? { ...s, wsPath: "/client" } : s);
    }
    this.send(res, 404, { error: "not found" });
  }

  private accept(ws: WebSocket, req: IncomingMessage) {
    let session: Session | undefined;
    const from = peerOf(req.socket.remoteAddress);
    // Box 0.56.0: a client that can't get in is hard to debug from its side: say who and why (never the token).
    this.d.log.info("venuebox", "client socket opened", { from });
    const fail = (code: number, msg: BoxMsg & { type: "error" }) => {
      this.d.log.warn("venuebox", "hello refused", { from, why: msg.code, close: code });
      ws.send(JSON.stringify(msg));
      ws.close(code, msg.code);
    };
    const helloTimer = setTimeout(() => !session && fail(CLOSE.protocol, { type: "error", code: "bad-hello", message: "send hello first" }), 10_000);
    ws.on("message", (raw) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(raw)) as ClientMsg;
      } catch {
        return;
      }
      if (!session) {
        clearTimeout(helloTimer);
        if (msg.type !== "hello") return fail(CLOSE.protocol, { type: "error", code: "bad-hello", message: "the first message must be hello" });
        if (msg.v !== CLIENT_PROTOCOL) return fail(CLOSE.protocol, { type: "error", code: "version", message: `this box speaks protocol ${CLIENT_PROTOCOL}` });
        const device = this.d.devices.byToken(msg.token);
        if (!device) return fail(CLOSE.badToken, { type: "error", code: "bad-token", message: "not paired with this box (or revoked): pair again" });
        const screens = checkScreens(msg.screens) ?? device.screens;
        const deliveries = (Array.isArray(msg.deliveries) ? msg.deliveries : ["native-url"]).filter((x): x is Delivery => x === "native-url" || x === "hls" || x === "scene");
        session = { ws, device, screens, deliveries, localAddress: req.socket.localAddress, state: new Map(), previews: new Map(), alive: true, video: checkVideoCaps(msg.video), videoState: new Map(), replies: new Map(), keys: checkKeys(msg.keys), remote: new Map(), captions: msg.captions === true, announcements: msg.announcements === true, announcementsOverVideo: msg.announcements === true && msg.announcementsOverVideo === true, announced: new Map() };
        void this.connected(session, msg, req);
        return;
      }
      this.onMessage(session, msg);
    });
    ws.on("pong", () => session && (session.alive = true));
    ws.on("close", (code, reason) => {
      clearTimeout(helloTimer);
      // 1006 = the connection went away with no close message (the device, or the network).
      const how = { code, ...(reason?.length ? { reason: String(reason).slice(0, 60) } : {}), by: session?.closedByBox ? "box" : code === 1006 ? "dropped" : "client" };
      if (session && this.sessions.get(session.device.id) === session) {
        this.sessions.delete(session.device.id);
        for (const done of session.previews.values()) done(undefined);
        for (const done of session.replies.values()) done(undefined);
        this.d.log.info("venuebox", "device disconnected", { device: session.device.name, ...how });
      } else if (!session) this.d.log.info("venuebox", "client socket closed before hello", { from, ...how });
    });
  }

  private async connected(s: Session, hello: ClientMsg & { type: "hello" }, req: IncomingMessage) {
    const old = this.sessions.get(s.device.id);
    if (old) {
      old.closedByBox = true;
      old.ws.close(CLOSE.replaced, "connected again elsewhere");
    }
    this.sessions.set(s.device.id, s);
    const prev = s.device.screens;
    const macs = checkWakeMacs(hello.wake);
    const host = peerOf(req.socket.remoteAddress);
    const device = (await this.d.devices.update(s.device.id, { screens: s.screens, lastSeen: new Date().toISOString(), model: hello.model ?? s.device.model, appVersion: hello.appVersion ?? s.device.appVersion, ...(macs ? { wake: macs.length ? { macs } : undefined } : {}), ...(host ? { host } : {}), sceneLevel: undefined, effects: undefined, screensaver: undefined, ...sceneSays(hello), video: s.video })) ?? s.device;
    s.device = device;
    this.welcome(s);
    for (const w of this.waiters.splice(0)) w();
    this.d.log.info("venuebox", "device connected", { device: device.name, platform: hello.platform, screens: s.screens.length, from: req.socket.remoteAddress });
    await this.syncDisplays(device, s.screens, prev);
    this.d.reconnected(s.screens.map((x) => displayId(device.id, x.id)));
  }

  private welcome(s: Session) {
    this.post(s, { type: "welcome", v: CLIENT_PROTOCOL, deviceId: s.device.id, name: s.device.name, screens: s.screens.map((x) => ({ id: x.id, label: this.label(s.device, x) })) });
    // Box 0.47.1: the app may still hold an announcement from before it dropped off. When none
    // is aimed at a screen now, say so; one that is arrives with the next repaint (a few seconds).
    if (s.announcements) for (const x of s.screens) if (!this.announcedNow?.(displayId(s.device.id, x.id))) this.post(s, { type: "announcement", screen: x.id, clear: true });
  }

  private onMessage(s: Session, msg: ClientMsg) {
    if (msg.type === "state" && typeof msg.screen === "string") {
      s.state.set(msg.screen, { showing: String(msg.showing ?? ""), status: String(msg.status ?? ""), detail: typeof msg.detail === "string" ? msg.detail.slice(0, 200) : undefined });
      const says = sceneSays({ effects: msg.effects, screensaver: msg.screensaver });
      if (Object.keys(says).length) void this.d.devices.update(s.device.id, says).then((d) => d && (s.device = d));
    } else if (msg.type === "screens") {
      const screens = checkScreens(msg.screens);
      if (!screens) return;
      const prev = s.screens;
      const before = new Set(prev.map((x) => x.id));
      s.screens = screens;
      void this.d.devices.update(s.device.id, { screens }).then(async (d) => {
        if (d) s.device = d;
        this.welcome(s);
        await this.syncDisplays(s.device, screens, prev);
        // New screens: put back what they showed before (if they were ever paired).
        this.d.reconnected(screens.filter((x) => !before.has(x.id)).map((x) => displayId(s.device.id, x.id)));
      });
    } else if (msg.type === "video-reply" && typeof msg.requestId === "string") {
      const done = s.replies.get(msg.requestId);
      if (!done) return;
      s.replies.delete(msg.requestId);
      done(msg);
    } else if (msg.type === "video-state" && typeof msg.screen === "string" && VIDEO_STATES.has(msg.state)) {
      s.videoState.set(msg.screen, { ...seenTracks(msg, s.videoState.get(msg.screen)), state: msg.state, position: seconds(msg.position), duration: seconds(msg.duration), message: clean(msg.message) });
    } else if (msg.type === "video-remote" && typeof msg.screen === "string") {
      const ask = checkRemoteAsk(msg.action);
      if (ask) s.remote.set(msg.screen, [...(s.remote.get(msg.screen) ?? []), ask].slice(-8));
    } else if (msg.type === "preview" && typeof msg.requestId === "string") {
      const done = s.previews.get(msg.requestId);
      if (!done) return;
      s.previews.delete(msg.requestId);
      done(typeof msg.jpeg === "string" && msg.jpeg.length < 400_000 ? Buffer.from(msg.jpeg, "base64") : undefined);
    }
  }

  private ping() {
    for (const s of this.sessions.values()) {
      if (!s.alive) {
        s.closedByBox = true;
        this.d.log.info("venuebox", "no pong in 30 s: closing", { device: s.device.name });
        s.ws.terminate();
        continue;
      }
      s.alive = false;
      s.ws.ping();
    }
  }

  private post(s: Session, msg: BoxMsg) {
    if (s.ws.readyState === s.ws.OPEN) s.ws.send(JSON.stringify(msg));
  }

  // ---------------------------------------------------------------- admin

  /** Staff typed a pairing code on the TVs page. */
  async approve(code: string, name?: string): Promise<Device> {
    const p = this.d.pairings.byCode(code);
    if (!p) throw Object.assign(new Error("No device is showing that code (it may have expired; codes last 10 minutes)."), { status: 404 });
    const { device, token } = await this.d.devices.add({ ...p.request, name: name?.trim().slice(0, 60) || p.request.name });
    this.d.pairings.approve(p.id, device.id, token);
    await this.syncDisplays(device, device.screens);
    this.d.log.info("venuebox", "device paired", { device: device.name, screens: device.screens.length });
    return device;
  }

  /**
   * Box 0.55.0: a one-time code for an app the box is about to start on the device at `host`.
   * It pairs that app as `name`, once, from that address only, within 5 minutes.
   */
  setupCode(host: string, name: string): string {
    const now = Date.now();
    for (const [k, v] of this.setups) if (v.expiresAt < now) this.setups.delete(k);
    const code = randomBytes(12).toString("base64url");
    this.setups.set(code, { host, name: name.slice(0, 60), expiresAt: now + 5 * 60_000 });
    return code;
  }

  private takeSetup(code: string, from: string | undefined): { name: string } | undefined {
    const s = this.setups.get(code);
    if (!s) return undefined;
    this.setups.delete(code);
    const peer = (from ?? "").replace(/^::ffff:/i, "");
    return s.expiresAt >= Date.now() && peer === s.host ? { name: s.name } : undefined;
  }

  async revoke(id: string): Promise<boolean> {
    const device = this.d.devices.get(id);
    if (!device) return false;
    await this.d.devices.remove(id);
    const s = this.sessions.get(id);
    if (s) {
      this.post(s, { type: "error", code: "revoked", message: "This device was removed from the box." });
      s.closedByBox = true;
      s.ws.close(CLOSE.revoked, "revoked");
      this.sessions.delete(id);
    }
    // Removed from the box: every screen it ever reported goes, the remembered ones too.
    await this.d.displaysChanged([], this.d.knownDisplays?.(displayId(id, "")) ?? device.screens.map((x) => displayId(id, x.id)));
    this.d.log.info("venuebox", "device revoked", { device: device.name });
    return true;
  }

  async rename(id: string, name: string): Promise<Device | undefined> {
    const d = await this.d.devices.update(id, { name: name.trim().slice(0, 60) });
    const s = this.sessions.get(id);
    if (d && s) {
      s.device = d;
      this.welcome(s);
    }
    return d;
  }

  /**
   * Box 0.39.0: Wake-on-LAN: the magic packet to every MAC the device reported, broadcast on
   * the box's LANs. Undefined: no such device; 0 macs: it never reported any.
   */
  async wake(id: string): Promise<{ macs: number; sent: number } | undefined> {
    const device = this.d.devices.get(id);
    if (!device) return undefined;
    const macs = device.wake?.macs ?? [];
    const sent = macs.length ? await (this.d.sendWake ?? sendWake)(macs) : 0;
    this.d.log.info("venuebox", "wake sent", { device: device.name, macs: macs.length, packets: sent });
    return { macs: macs.length, sent };
  }

  devicesView() {
    return {
      // Box 0.39.0: `wake` is how many MACs it can be woken on (the MACs stay in the broker).
      devices: this.d.devices.list().map(({ tokenHash: _t, wake, ...d }) => ({ ...d, online: this.sessions.has(d.id), wake: wake?.macs.length ?? 0 })),
      pending: this.d.pairings.list(),
    };
  }

  /** Flash the screen's name on it (which TV is which). */
  identify(device: DisplayDevice): boolean {
    const { s, screen } = this.find(device);
    if (!s || !screen) return false;
    this.post(s, { type: "identify", screen: screen.id, label: this.label(s.device, screen) });
    return true;
  }

  private label(d: Device, screen: Screen): string {
    return d.screens.length > 1 || screen.name !== screen.id ? `${d.name} · ${screen.name}` : d.name;
  }

  /**
   * Box 0.38.4: `prev` is what the device reported before (0.38.3 and older compared with the
   * list already saved, so a screen the device stopped reporting was never dropped and a
   * Windows monitor that got a new id showed up as a second screen).
   */
  private async syncDisplays(device: Device, screens: Screen[], prev: Screen[] = []) {
    await this.d.displaysChanged(
      screens.map((x) => this.toDisplay(device, x)),
      prev.filter((x) => !screens.some((y) => y.id === x.id)).map((x) => displayId(device.id, x.id)),
      displayId(device.id, ""),
    );
  }

  /** Box 0.36.0: the signed screen cookie for this page's site (bg.screen in the venue's apps). */
  private cookieFor(device: DisplayDevice, url: string): ScreenCookie | undefined {
    // Box 0.56.0: through a TV's own app, the cookie names the TV (what staff and apps know).
    const as = device.screenAs ? { ...device, id: device.screenAs.id, name: device.screenAs.name, label: undefined } : device;
    return screenCookieParams(this.d.screenKey, as, url, Date.now(), VENUEBOX_COOKIE_TTL_MS) as ScreenCookie | undefined;
  }

  // ---------------------------------------------------------------- box 0.56.0: an app that is part of a TV

  /** A Roku's Venuebox app belongs to the Roku TV at the address it connects from. */
  partOf(device: DisplayDevice): boolean {
    const dev = this.d.devices.get(device.id.split(":")[1]);
    return Boolean(dev && dev.platform === "roku" && dev.host && this.d.rokuAt?.(dev.host));
  }

  /** The Venuebox app's screen on the Roku TV at `host`, when one is paired. */
  appAt(host: string): { display: DisplayDevice; info: VenueboxAppInfo } | undefined {
    const dev = this.d.devices
      .list()
      .filter((d) => d.platform === "roku" && d.host === host && d.screens.length)
      .sort((a, b) => String(b.lastSeen ?? "").localeCompare(String(a.lastSeen ?? "")))[0];
    if (!dev) return undefined;
    const running = this.sessions.has(dev.id);
    return {
      display: this.toDisplay(dev, dev.screens[0]),
      info: { device: dev.id, running, ...(dev.appVersion ? { version: dev.appVersion } : {}), ...(dev.sceneLevel ? { sceneLevel: dev.sceneLevel } : {}), ...(dev.effects !== undefined ? { effects: dev.effects } : {}), ...(dev.screensaver !== undefined ? { screensaver: dev.screensaver } : {}), ...(dev.video ? { video: dev.video } : {}) },
    };
  }

  /** The address the device behind this display last connected from. */
  hostOf(id: string): string | undefined {
    return this.d.devices.get(id.split(":")[1])?.host;
  }

  /** Resolves true as soon as the app at `host` is connected, false after `ms`. */
  async waitForApp(host: string, ms: number): Promise<boolean> {
    const until = Date.now() + ms;
    for (;;) {
      if (this.appAt(host)?.info.running) return true;
      const left = until - Date.now();
      if (left <= 0) return false;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(left, 1000));
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
  }

  /** Box 0.36.0: renew the cookies of what's showing on connected screens. */
  renewCookies(): void {
    for (const [id, { device, url }] of this.shown) {
      const { s, screen } = this.find(device);
      const cookie = this.cookieFor(device, url);
      if (!s || !screen || !cookie) {
        if (!s) this.shown.delete(id);
        continue;
      }
      this.post(s, { type: "cookie", screen: screen.id, cookie });
    }
  }

  private toDisplay(device: Device, screen: Screen): DisplayDevice {
    return {
      id: displayId(device.id, screen.id),
      driver: DRIVER_ID,
      name: this.label(device, screen),
      address: `venuebox:${device.id}`,
      model: `${device.platform}${device.model ? ` · ${device.model}` : ""} · ${screen.w}×${screen.h}${screen.hz ? `@${Math.round(screen.hz)}` : ""}`,
      isTv: true,
      meta: { deviceId: device.id, screenId: screen.id, platform: device.platform, appVersion: device.appVersion },
    };
  }

  private find(device: DisplayDevice): { s?: Session; screen?: Screen } {
    const [, deviceId, screenId] = device.id.split(":");
    const s = this.sessions.get(deviceId);
    return { s, screen: s?.screens.find((x) => x.id === screenId) };
  }

  // ---------------------------------------------------------------- DisplayDriver

  async discover(): Promise<DisplayDevice[]> {
    return this.d.devices.list().flatMap((d) => d.screens.map((x) => this.toDisplay(d, x)));
  }

  async capabilities(device: DisplayDevice): Promise<Capabilities> {
    const { s } = this.find(device);
    // Offline devices keep their last declared ability (native-url for every v1 client).
    // Box 0.29.0: a remote for it: the keys it takes, plus the ones that drive its video player.
    const remoteKeys = s ? [...new Set([...s.keys, ...(s.video ? VIDEO_KEYS : [])])] : [];
    // Box 0.36.0: staff can switch Touch on for any Venuebox screen (a kiosk); `devices`: the app found a touchscreen.
    const screen = this.find(device).screen ?? this.d.devices.list().find((d) => d.id === device.id.split(":")[1])?.screens.find((x) => x.id === device.id.split(":")[2]);
    const touch = { devices: screen?.touch ? ["the app's touchscreen"] : [] };
    // Box 0.54.0: a client with no browser that draws scenes (the Roku app) takes "scene".
    const delivery: DeliveryMethod[] = !s || s.deliveries.includes("native-url") ? ["native-url"] : s.deliveries.includes("scene") ? ["scene"] : [];
    return { delivery, power: false, inputs: [], ...(remoteKeys.length ? { remoteKeys } : {}), touch };
  }

  /** Box 0.29.0: a remote key. While a video plays, Play/Rev/Fwd/Back drive it; other keys go to the client if it takes them. */
  async keypress(device: DisplayDevice, key: string): Promise<void> {
    const { s, screen } = this.find(device);
    if (!s || !screen) throw Object.assign(new Error(`${device.name} isn't connected to the box right now.`), { status: 409 });
    if (s.video && (VIDEO_KEYS as readonly string[]).includes(key)) {
      const seen = s.videoState.get(screen.id);
      if (seen && seen.state !== "stopped" && seen.state !== "error") {
        const action = videoKeyAction(key, await this.videoStatus(device));
        if (action) {
          const r = await this.videoControl(device, action);
          if (!r.ok) throw Object.assign(new Error(r.message ?? "The player couldn't do that."), { status: 409 });
          return;
        }
      }
    }
    if (!s.keys.includes(key)) throw Object.assign(new Error(s.video ? "Nothing is playing on this screen." : `${device.name} doesn't take that key`), { status: 409 });
    this.post(s, { type: "key", screen: screen.id, key });
  }

  async power(): Promise<void> {
    throw Object.assign(new Error("Venuebox screens don't switch TVs on or off (yet)"), { status: 400 });
  }

  async setInput(): Promise<void> {
    throw Object.assign(new Error("Venuebox screens have no inputs"), { status: 400 });
  }

  async show(device: DisplayDevice, content: DisplayContent): Promise<ShowResult> {
    const { s, screen } = this.find(device);
    if (!s || !screen) return { ok: false, message: `${device.name} isn't connected to the box right now.` };
    if (content.kind === "off") {
      this.shown.delete(device.id);
      this.scenes.delete(device.id);
      this.post(s, { type: "off", screen: screen.id });
      // The app drops its announcement on "off": send it again when the screen shows something.
      s.announced.delete(screen.id);
      return { ok: true, delivery: "native-url" };
    }
    if (content.kind === "external") return { ok: false, message: "an app on the TV: nothing to send" };
    if (!s.deliveries.includes("native-url")) return this.showScene(device, s, screen, content);
    this.scenes.delete(device.id);
    if (!content.url) return { ok: false, message: "nothing to show" };
    const cookie = this.cookieFor(device, content.url);
    if (cookie) this.shown.set(device.id, { device, url: content.url });
    else this.shown.delete(device.id);
    this.post(s, { type: "show", screen: screen.id, url: content.url, kind: "native-url", title: content.title, ...(device.touch ? { touch: true } : {}), ...(cookie ? { cookie } : {}) });
    return { ok: true, delivery: "native-url" };
  }

  /**
   * Box 0.54.0: a client with no browser. It gets the page as a native scene when the page
   * has one: a link on the box's LAN address (the address the client itself connected to),
   * with the screen cookie it sends along. Otherwise staff are told why not.
   */
  private async showScene(device: DisplayDevice, s: Session, screen: Screen, content: DisplayContent): Promise<ShowResult> {
    const name = device.name;
    if (!s.deliveries.includes("scene")) return { ok: false, message: `${name} can't show pages: its app has no browser and doesn't draw scenes (update its Venuebox app)` };
    const scene = content.kind === "url" || content.kind === "idle" ? content.scene : undefined;
    if (!scene) return { ok: false, message: `${name} has no browser, and this page has no version a TV can draw itself yet` };
    const why = await this.d.sceneCheck?.(scene).catch((err: Error) => `the box couldn't check it (${err.message})`);
    if (why) return { ok: false, message: `${name}: this page's scene can't be shown: ${why}` };
    const host = lanHost(s.localAddress) ?? lanHost(this.d.lanAddress?.());
    if (!host) return { ok: false, message: `${name}: the box doesn't know which of its addresses this TV reaches` };
    const port = this.d.lanPort ?? 80;
    const url = `http://${host}${port === 80 ? "" : `:${port}`}${scene.path}`;
    const cookie = this.cookieFor(device, url);
    if (cookie) this.shown.set(device.id, { device, url });
    else this.shown.delete(device.id);
    this.scenes.set(device.id, { ...(scene.app ? { app: scene.app } : {}), ...(scene.room ? { room: scene.room } : {}) });
    this.post(s, { type: "show", screen: screen.id, url, kind: "scene", title: "title" in content ? content.title : undefined, ...(cookie ? { cookie } : {}) });
    return { ok: true, delivery: "scene" };
  }

  /** Box 0.54.0: an app's scene changed: the screens drawing it fetch it now. Returns how many were told. */
  sceneChanged(app: string, room?: string): number {
    let told = 0;
    for (const [id, what] of this.scenes) {
      if (what.app !== app || (room && what.room !== room)) continue;
      const [, deviceId, screenId] = id.split(":");
      const s = this.sessions.get(deviceId);
      if (!s || !s.screens.some((x) => x.id === screenId)) continue;
      this.post(s, { type: "scene", screen: screenId, changed: true });
      told++;
    }
    return told;
  }

  async stop(device: DisplayDevice): Promise<void> {
    await this.show(device, { kind: "off" });
  }

  async health(device: DisplayDevice): Promise<Health> {
    const { s, screen } = this.find(device);
    if (!s) return { online: false, closed: true, detail: "app closed" };
    if (!screen) return { online: false, detail: "screen unplugged" };
    return { online: true };
  }

  streamState(device: DisplayDevice): StreamState | undefined {
    const { s, screen } = this.find(device);
    const st = screen && s?.state.get(screen.id);
    if (!st || !st.showing) return undefined;
    const map: Record<string, string> = { playing: "streaming", loading: "connecting", error: "error" };
    const scene = this.scenes.has(device.id);
    return { delivery: scene ? "scene" : "native-url", url: st.showing, state: map[st.status] ?? st.status, needsCode: false, detail: st.detail, settings: `${screen!.w}×${screen!.h} · ${scene ? "drawn by the TV app" : "rendered on the device"}` };
  }

  // ---------------------------------------------------------------- video (box 0.28.0)

  videoInfo(device: DisplayDevice): VideoInfo | undefined {
    const { s, screen } = this.find(device);
    if (!s?.video || !screen) return undefined;
    return { kind: "venuebox", model: `${s.device.platform}${s.device.model ? ` · ${s.device.model}` : ""}`, formats: s.video };
  }

  /** The ids on now, as the app sent them, until the client says otherwise. */
  private startTracks(t?: VideoTracks): { audio?: string; subtitle?: string | null } {
    return { ...(t?.audioId ? { audio: t.audioId } : {}), ...(t?.subtitleId !== undefined ? { subtitle: t.subtitleId } : {}) };
  }

  /** Sends a video op and waits for the client's reply (no reply: timed out or disconnected). */
  private videoAsk(device: DisplayDevice, body: VideoOp): Promise<{ reply?: VideoReplyMsg; s?: Session; offline?: boolean }> {
    const { s, screen } = this.find(device);
    if (!s || !screen) return Promise.resolve({ offline: true });
    const requestId = randomBytes(6).toString("hex");
    const ms = body.op === "play" ? VIDEO_TIMEOUT.play : body.op === "status" ? VIDEO_TIMEOUT.status : VIDEO_TIMEOUT.other;
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        s.replies.delete(requestId);
        resolve({ s });
      }, ms);
      s.replies.set(requestId, (reply) => {
        clearTimeout(t);
        resolve({ reply, s });
      });
      this.post(s, { type: "video", screen: screen.id, requestId, ...body } as VideoMsg);
    });
  }

  private videoResult(device: DisplayDevice, r: { reply?: VideoReplyMsg; offline?: boolean }): VideoResult {
    if (r.offline) return { ok: false, reason: "offline", message: `${device.name} isn't connected to the box right now.` };
    if (!r.reply) return { ok: false, reason: "error", message: `${device.name} didn't answer.` };
    const message = clean(r.reply.message);
    if (r.reply.ok) return message ? { ok: true, message } : { ok: true };
    const reason = r.reply.reason === "unsupported" || r.reply.reason === "not-allowed" ? r.reply.reason : "error";
    return { ok: false, reason, message: message ?? "The player couldn't do that." };
  }

  async playVideo(device: DisplayDevice, video: VideoRequest): Promise<VideoResult> {
    if (!this.videoInfo(device)) return { ok: false, reason: "unsupported", message: `${device.name} has no video player (update its Venuebox app)` };
    const r = await this.videoAsk(device, {
      op: "play",
      url: video.url,
      title: video.title,
      ...(video.mime ? { mime: video.mime } : {}),
      ...(video.poster ? { poster: video.poster } : {}),
      ...(video.startAt ? { startAt: video.startAt } : {}),
      ...(video.tracks && this.videoInfo(device)?.formats?.tracks ? { tracks: video.tracks } : {}),
    });
    const { screen } = this.find(device);
    if (r.reply?.ok && r.s && screen) {
      r.s.videoState.set(screen.id, { state: "loading", ...this.startTracks(video.tracks) });
      r.s.remote.delete(screen.id);
    }
    return this.videoResult(device, r);
  }

  async videoControl(device: DisplayDevice, action: VideoAction): Promise<VideoResult> {
    const info = this.videoInfo(device);
    if (!info) return { ok: false, reason: "unsupported", message: `${device.name} has no video player` };
    if (typeof action === "object" && !isSeek(action)) {
      if (!info.formats?.tracks) return { ok: false, reason: "unsupported", message: `${device.name} can't switch tracks by itself` };
      const r = await this.videoAsk(device, "audio" in action ? { op: "audio", id: action.audio } : { op: "subtitle", id: action.subtitle });
      const { s, screen } = this.find(device);
      const seen = screen && s?.videoState.get(screen.id);
      if (r.reply?.ok && seen) Object.assign(seen, "audio" in action ? { audio: action.audio } : { subtitle: action.subtitle });
      return this.videoResult(device, r);
    }
    if (typeof action === "object" && !info.formats?.seek) return { ok: false, reason: "unsupported", message: `${device.name} can't jump to a position` };
    return this.videoResult(device, await this.videoAsk(device, typeof action === "object" ? { op: "seek", position: Math.max(0, Math.floor(action.seek)) } : { op: action }));
  }

  async videoStatus(device: DisplayDevice): Promise<VideoStatus> {
    const { s, screen } = this.find(device);
    if (!s || !screen) return { state: "stopped", message: "not connected" };
    const r = await this.videoAsk(device, { op: "status" });
    const fresh = r.reply?.ok && r.reply.state && VIDEO_STATES.has(r.reply.state);
    const st: VideoSeen | undefined = fresh
      ? { ...seenTracks(r.reply!, s.videoState.get(screen.id)), state: r.reply!.state!, position: seconds(r.reply!.position), duration: seconds(r.reply!.duration), message: clean(r.reply!.message) }
      : s.videoState.get(screen.id);
    if (fresh && st) s.videoState.set(screen.id, st);
    if (!st) return { state: "stopped" };
    const out: VideoStatus = { state: st.state === "loading" ? "playing" : st.state };
    if (st.position !== undefined) out.position = st.position;
    if (st.duration !== undefined) out.duration = st.duration;
    if (st.message) out.message = st.message;
    if (st.audio !== undefined) out.audio = st.audio;
    if (st.subtitle !== undefined) out.subtitle = st.subtitle;
    const asked = s.remote.get(screen.id);
    if (asked?.length) {
      out.remote = asked;
      s.remote.delete(screen.id);
    }
    return out;
  }

  /** Box 0.40.0: sends a caption frame to the screen's app, which draws it (hello.captions). */
  async caption(device: DisplayDevice, frame: CaptionFrame): Promise<string | undefined> {
    const { s, screen } = this.find(device);
    if (!s || !screen) return "offline";
    if (!s.captions) return "client too old";
    this.post(s, { type: "caption", screen: screen.id, lines: frame.lines, ...(frame.partial ? { partial: frame.partial } : {}), ...(frame.clear ? { clear: true } : {}), ...(frame.style ? { style: frame.style } : {}) });
    return undefined;
  }

  /**
   * Box 0.47.0: an announcement staff aimed at this screen, or null to take it down. The app
   * draws it (hello.announcements). Called again every few seconds while it's up: only a change
   * is sent, and a reconnected app (a new session) gets it again.
   */
  /** Set by the broker app: is an announcement aimed at this display right now? */
  announcedNow?: (displayId: string) => boolean;

  async announce(device: DisplayDevice, a: TvAnnouncement | null, on?: { video?: boolean }): Promise<string | undefined> {
    const { s, screen } = this.find(device);
    if (!s || !screen) return "offline";
    if (!s.announcements) return a ? "its Venuebox app needs an update" : undefined;
    // Box 0.48.0: over a video the app plays, only when the app draws above its player.
    if (a && on?.video && !s.announcementsOverVideo) return "video playing (its Venuebox app can't draw over a video yet)";
    const msg = a
      ? { type: "announcement" as const, screen: screen.id, text: a.text, ...(a.position ? { position: a.position } : {}), ...(a.until ? { until: a.until } : {}), ...(a.colors ? { colors: a.colors } : {}) }
      : { type: "announcement" as const, screen: screen.id, clear: true };
    const key = JSON.stringify(msg);
    if (s.announced.get(screen.id) === key) return undefined;
    if (!a && !s.announced.has(screen.id)) return undefined;
    // `remaining` (seconds left) isn't part of the key: it changes every second, the announcement doesn't.
    const left = a?.until ? Math.max(0, Math.round((Date.parse(a.until) - Date.now()) / 1000)) : undefined;
    this.post(s, left === undefined ? msg : { ...msg, remaining: left });
    if (a) s.announced.set(screen.id, key);
    else s.announced.delete(screen.id);
    return undefined;
  }

  /** Asks the device for a JPEG of the screen (3 s timeout). */
  preview(device: DisplayDevice): Promise<Buffer | undefined> {
    const { s, screen } = this.find(device);
    if (!s || !screen) return Promise.resolve(undefined);
    const requestId = randomBytes(6).toString("hex");
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        s.previews.delete(requestId);
        resolve(undefined);
      }, 3000);
      s.previews.set(requestId, (jpeg) => {
        clearTimeout(t);
        resolve(jpeg);
      });
      this.post(s, { type: "preview", screen: screen.id, requestId });
    });
  }
}

interface VideoSeen {
  state: VideoState;
  position?: number;
  duration?: number;
  message?: string;
  audio?: string;
  subtitle?: string | null;
}
const TRACK = /^[\w.:-]{1,64}$/;
/** The track ids a client reported, else the ones known before. */
function seenTracks(m: { audio?: unknown; subtitle?: unknown }, before?: VideoSeen): { audio?: string; subtitle?: string | null } {
  const audio = typeof m.audio === "string" && TRACK.test(m.audio) ? m.audio : before?.audio;
  const subtitle = m.subtitle === null || (typeof m.subtitle === "string" && TRACK.test(m.subtitle)) ? (m.subtitle as string | null) : before?.subtitle;
  return { ...(audio !== undefined ? { audio } : {}), ...(subtitle !== undefined ? { subtitle } : {}) };
}
const VIDEO_STATES = new Set<string>(["loading", "playing", "paused", "stopped", "error"]);
const seconds = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
/** A client's message, short and with any link taken out (it may echo the media server's key). */
const clean = (v: unknown) => (typeof v === "string" && v.trim() ? redactUrls(v.trim()).slice(0, 200) : undefined);

/** The box address a client connected to, as a URL host ("192.168.1.20", "[fd00::1]"); never loopback. */
export function lanHost(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const a = address.replace(/^::ffff:/i, "");
  if (a === "::1" || a.startsWith("127.")) return undefined;
  return a.includes(":") ? `[${a.replace(/%.*$/, "")}]` : a;
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = "";
    req.on("data", (c: Buffer) => {
      s += c;
      if (s.length > limit) {
        reject(new Error("too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(s));
    req.on("error", reject);
  });
}
