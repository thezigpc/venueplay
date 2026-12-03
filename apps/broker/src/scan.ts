// Box 0.45.0 (test, temporary): a read-only look for smart-home devices on the box's network,
// to see what an add-on module could control. It only listens and asks devices what they are
// (mDNS, SSDP, and each brand's own "who's there" broadcast, plus a few read-only GETs of a
// device's info page); it never switches anything. The broker runs it because it's on the
// host network. If it proves useful, it moves to its own integration module.
//
// Never log what it finds (names, addresses): it's only returned to the admin.

import { createSocket } from "node:dgram";
import { createDecipheriv, createHash, randomInt } from "node:crypto";
import { networkInterfaces } from "node:os";
import { mdnsBrowse, type MdnsService } from "./drivers/airplay/mdns.js";
import { ssdpSearch, type SsdpHit } from "./drivers/roku/ssdp.js";

export type FoundKind = "light" | "plug" | "switch" | "speaker" | "hub" | "sensor" | "tv" | "other";
/**
 * local: its LAN API works as it is; pairing: press a button or enter a code once;
 * setup: a key or a setting from its own app first; cloud: only through the maker's servers.
 */
export type FoundControl = "local" | "pairing" | "setup" | "cloud";

export interface FoundDevice {
  key: string;
  name: string;
  brand: string;
  kind: FoundKind;
  model?: string;
  address?: string;
  /** How it was found, e.g. "mDNS _hue._tcp" or "Kasa broadcast". */
  via: string;
  control: FoundControl;
  /** One line: what an add-on would need to control it. */
  how: string;
  /** What it said about itself: "On", "Off · 40%". */
  state?: string;
  /** Several devices in one row (Matter devices already on one controller). */
  count?: number;
}

export interface ScanResult {
  at: string;
  ms: number;
  devices: FoundDevice[];
  /** Every mDNS service type that answered, known or not, for spotting what's missing. */
  services: string[];
  notes: string[];
}

// ---------- network helpers ----------

/** Directed broadcast addresses of the box's LAN interfaces (not Docker, not Tailscale). */
export function broadcastAddresses(): string[] {
  const out = new Set<string>();
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (/^(lo|docker|br-|veth|tailscale|virbr|zt|wg)/.test(name)) continue;
    for (const a of list ?? []) {
      if (a.family !== "IPv4" || a.internal || a.netmask === "255.255.255.255") continue;
      const ip = a.address.split(".").map(Number);
      const mask = a.netmask.split(".").map(Number);
      out.add(ip.map((o, i) => (o | (~mask[i]! & 255)) & 255).join("."));
    }
  }
  return out.size ? [...out] : ["255.255.255.255"];
}

interface Probe {
  /** Port to listen on (replies that go to a fixed port, Govee; or passive listening, Tuya). */
  port?: number;
  send?: { buf: Buffer; port: number; to: string[] }[];
  ms: number;
}

/** Sends `send` twice (UDP drops packets) and hands every reply to `onMsg` for `ms`. */
function udpProbe(p: Probe, onMsg: (buf: Buffer, from: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      try {
        s.close();
      } catch {
        /* already closed */
      }
      if (err) reject(err);
      else resolve();
    };
    s.on("message", (buf, r) => {
      try {
        onMsg(buf, r.address);
      } catch {
        /* one bad reply */
      }
    });
    s.on("error", (e) => finish(e));
    s.bind(p.port ?? 0, () => {
      try {
        s.setBroadcast(true);
      } catch {
        /* not needed for multicast */
      }
      const fire = () => {
        if (done) return;
        for (const m of p.send ?? []) for (const to of m.to) s.send(m.buf, m.port, to, () => undefined);
      };
      fire();
      setTimeout(fire, 500);
      setTimeout(() => finish(), p.ms);
    });
  });
}

async function getJson(url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return r.ok ? ((await r.json()) as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

async function getText(url: string): Promise<string | undefined> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return r.ok ? (await r.text()).slice(0, 65536) : undefined;
  } catch {
    return undefined;
  }
}

const xmlTag = (xml: string, tag: string) => xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`, "i"))?.[1]?.trim() || undefined;
const onOff = (on: unknown, level?: unknown) =>
  on === undefined ? undefined : `${on ? "On" : "Off"}${typeof level === "number" && on ? ` · ${Math.round(level)}%` : ""}`;

// ---------- TP-Link Kasa (UDP 9999, the "autokey" XOR cipher) ----------

export function kasaEncrypt(s: string): Buffer {
  const b = Buffer.from(s);
  const out = Buffer.alloc(b.length);
  let k = 171;
  for (let i = 0; i < b.length; i++) out[i] = k = k ^ b[i]!;
  return out;
}

export function kasaDecrypt(b: Buffer): string {
  const out = Buffer.alloc(b.length);
  let k = 171;
  for (let i = 0; i < b.length; i++) {
    out[i] = k ^ b[i]!;
    k = b[i]!;
  }
  return out.toString();
}

export function kasaDevice(json: string, from: string): FoundDevice | null {
  const info = (JSON.parse(json) as { system?: { get_sysinfo?: Record<string, unknown> } }).system?.get_sysinfo;
  if (!info) return null;
  const type = String(info.type ?? info.mic_type ?? "");
  const model = String(info.model ?? "").split("(")[0] || undefined;
  const bulb = /BULB/i.test(type);
  const sw = /^(HS2|KS2|ES2)/i.test(model ?? "");
  const light = info.light_state as { on_off?: number; brightness?: number } | undefined;
  const children = Array.isArray(info.children) ? info.children.length : 0;
  const state = bulb ? onOff(light?.on_off, light?.brightness) : onOff(info.relay_state, info.brightness);
  return {
    key: `kasa:${String(info.deviceId ?? info.mac ?? from)}`,
    name: String(info.alias || model || "Kasa device"),
    brand: "TP-Link Kasa",
    kind: bulb ? "light" : sw ? "switch" : "plug",
    model,
    address: from,
    via: "Kasa broadcast",
    control: "local",
    how: `Local API, no login${children ? `; ${children} outlets` : ""}`,
    state,
  };
}

// ---------- LIFX (UDP 56700) ----------

export function lifxPacket(type: number, source: number): Buffer {
  const b = Buffer.alloc(36);
  b.writeUInt16LE(36, 0);
  b.writeUInt16LE(1024 | 0x1000 | 0x2000, 2); // protocol, addressable, tagged (to every bulb)
  b.writeUInt32LE(source, 4);
  b.writeUInt8(0x01, 22); // res_required
  b.writeUInt8(1, 23);
  b.writeUInt16LE(type, 32);
  return b;
}

/** StateLabel (25) and StatePower (22) replies, keyed by the bulb's MAC. */
export function lifxReply(buf: Buffer): { mac: string; label?: string; on?: boolean } | null {
  if (buf.length < 36 || (buf.readUInt16LE(2) & 0xfff) !== 1024) return null;
  const mac = buf.subarray(8, 14).toString("hex");
  const type = buf.readUInt16LE(32);
  if (type === 25 && buf.length >= 68) return { mac, label: buf.toString("utf8", 36, 68).replace(/\0.*$/s, "") };
  if (type === 22 && buf.length >= 38) return { mac, on: buf.readUInt16LE(36) > 0 };
  if (type === 3) return { mac };
  return null;
}

// ---------- Tuya (passive broadcasts on UDP 6666 / 6667) ----------

const TUYA_KEY = createHash("md5").update("yGAdlopoPVldABfn").digest();

export function tuyaBroadcast(buf: Buffer): { ip?: string; gwId?: string; productKey?: string; version?: string } | null {
  if (buf.length < 28 || buf.readUInt32BE(0) !== 0x000055aa) return null;
  const json = (b: Buffer) => {
    try {
      const v = JSON.parse(b.toString("utf8")) as unknown;
      return v && typeof v === "object" ? (v as { ip?: string; gwId?: string; productKey?: string; version?: string }) : null;
    } catch {
      return null;
    }
  };
  for (const start of [20, 16]) {
    const body = buf.subarray(start, buf.length - 8);
    const plain = json(body);
    if (plain) return plain;
    try {
      const d = createDecipheriv("aes-128-ecb", TUYA_KEY, null);
      const out = json(Buffer.concat([d.update(body), d.final()]));
      if (out) return out;
    } catch {
      /* not at this offset */
    }
  }
  return null;
}

// ---------- SSDP-style headers (Yeelight) ----------

export function parseHeaders(msg: string): Record<string, string> | null {
  const lines = msg.split(/\r?\n/);
  if (!/^(HTTP\/1\.1 200|NOTIFY)/i.test(lines[0] ?? "")) return null;
  const h: Record<string, string> = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) h[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return h;
}

// ---------- mDNS ----------

const HAP_CATEGORY: Record<string, [FoundKind, string]> = {
  "2": ["hub", "bridge"],
  "3": ["other", "fan"],
  "5": ["light", "light"],
  "7": ["plug", "outlet"],
  "8": ["switch", "switch"],
  "9": ["other", "thermostat"],
  "10": ["sensor", "sensor"],
  "14": ["other", "blinds"],
  "15": ["switch", "button"],
  "17": ["other", "camera"],
  "26": ["speaker", "speaker"],
  "31": ["tv", "TV"],
};

/** Matter device types (the DT key), decimal. */
const MATTER_TYPE: Record<string, [FoundKind, string]> = {
  "256": ["light", "on/off light"],
  "257": ["light", "dimmable light"],
  "268": ["light", "white-tunable light"],
  "269": ["light", "color light"],
  "266": ["plug", "plug"],
  "267": ["plug", "dimmable plug"],
  "259": ["switch", "light switch"],
  "260": ["switch", "dimmer switch"],
  "261": ["switch", "color dimmer switch"],
  "14": ["hub", "bridge"],
  "21": ["sensor", "contact sensor"],
  "263": ["sensor", "occupancy sensor"],
  "770": ["sensor", "temperature sensor"],
  "34": ["speaker", "speaker"],
  "35": ["tv", "casting player"],
  "43": ["other", "fan"],
  "514": ["other", "blinds"],
  "769": ["other", "thermostat"],
};

/** mDNS service types worth asking about, with how to read each answer. */
const MDNS: Record<string, (s: MdnsService) => FoundDevice | null> = {
  "_hap._tcp.local": (s) => hap(s, "_hap._tcp"),
  "_hap._udp.local": (s) => hap(s, "_hap._udp"),
  "_matterc._udp.local": (s) => {
    const [kind, what] = MATTER_TYPE[s.txt.dt ?? ""] ?? ["other", "device"];
    return {
      key: `matterc:${s.fqdn}`,
      name: s.txt.dn || `Matter ${what}`,
      brand: "Matter",
      kind,
      model: s.txt.vp ? `vendor+product ${s.txt.vp}` : undefined,
      address: s.address,
      via: "mDNS _matterc._udp",
      control: "pairing",
      how: `In pairing mode now (${what}): an add-on can pair it with its Matter setup code (QR or 11 digits)`,
    };
  },
  "_hue._tcp.local": (s) => ({
    key: `hue:${s.address}`,
    name: s.name,
    brand: "Philips Hue",
    kind: "hub",
    model: s.txt.modelid,
    address: s.address,
    via: "mDNS _hue._tcp",
    control: "pairing",
    how: "Hue bridge: press its link button once to give an add-on a key; then every Hue light is local",
  }),
  "_shelly._tcp.local": (s) => shelly(s, "mDNS _shelly._tcp"),
  "_http._tcp.local": (s) => (/^shelly/i.test(s.name) ? shelly(s, "mDNS _http._tcp") : null),
  "_esphomelib._tcp.local": (s) => ({
    key: `esphome:${s.address ?? s.fqdn}`,
    name: s.txt.friendly_name || s.name,
    brand: "ESPHome",
    kind: "other",
    model: s.txt.project_name || s.txt.board || undefined,
    address: s.address,
    via: "mDNS _esphomelib._tcp",
    control: "setup",
    how: "ESPHome native API: needs the device's API encryption key, if it has one",
  }),
  "_wled._tcp.local": (s) => ({
    key: `wled:${s.address}`,
    name: s.name,
    brand: "WLED",
    kind: "light",
    address: s.address,
    via: "mDNS _wled._tcp",
    control: "local",
    how: "Local JSON API, no login",
  }),
  "_elg._tcp.local": (s) => ({
    key: `elgato:${s.address}`,
    name: s.name,
    brand: "Elgato",
    kind: "light",
    model: s.txt.md,
    address: s.address,
    via: "mDNS _elg._tcp",
    control: "local",
    how: "Local API on port 9123, no login",
  }),
  "_nanoleafapi._tcp.local": (s) => nanoleaf(s),
  "_nanoleafms._tcp.local": (s) => nanoleaf(s),
  "_lutron._tcp.local": (s) => ({
    key: `lutron:${s.address}`,
    name: s.name,
    brand: "Lutron",
    kind: "hub",
    address: s.address,
    via: "mDNS _lutron._tcp",
    control: "pairing",
    how: "Caséta / RA bridge: press its button once to pair an add-on (LEAP); then its dimmers are local",
  }),
  "_sonos._tcp.local": (s) => ({
    key: `sonos:${s.address}`,
    name: s.name.includes("@") ? s.name.split("@").pop()! : s.name,
    brand: "Sonos",
    kind: "speaker",
    address: s.address,
    via: "mDNS _sonos._tcp",
    control: "local",
    how: "Local API: volume, play and pause, no login",
  }),
  "_googlecast._tcp.local": (s) => {
    const speaker = /speaker|home|nest|audio|mini|group/i.test(s.txt.md ?? "");
    return {
      key: `cast:${s.txt.id ?? s.address}`,
      name: s.txt.fn || s.name,
      brand: "Google Cast",
      kind: speaker ? "speaker" : "tv",
      model: s.txt.md,
      address: s.address,
      via: "mDNS _googlecast._tcp",
      control: "local",
      how: speaker ? "Cast: volume and what plays, no login" : "A Cast screen: TVs belong on the TVs page",
    };
  },
  "_amzn-wplay._tcp.local": (s) => ({
    key: `echo:${s.address ?? s.fqdn}`,
    name: s.txt.n || s.name,
    brand: "Amazon Echo",
    kind: "speaker",
    address: s.address,
    via: "mDNS _amzn-wplay._tcp",
    control: "cloud",
    how: "No local control. Lights on Alexa reach the box only if they're Matter devices Alexa shares, or through Home Assistant",
  }),
  "_home-assistant._tcp.local": (s) => ({
    key: `ha:${s.txt.uuid ?? s.address}`,
    name: s.txt.location_name || s.name,
    brand: "Home Assistant",
    kind: "hub",
    model: s.txt.version ? `version ${s.txt.version}` : undefined,
    address: s.address,
    via: "mDNS _home-assistant._tcp",
    control: "setup",
    how: "Already handles the house: connect it with the box's Home Assistant integration",
  }),
  "_meshcop._udp.local": (s) => ({
    key: `thread:${s.txt.xa ?? s.address ?? s.fqdn}`,
    name: s.txt.nn ? `Thread network "${s.txt.nn}"` : s.name,
    brand: s.txt.vn || "Thread",
    kind: "hub",
    model: s.txt.mn,
    address: s.address,
    via: "mDNS _meshcop._udp",
    control: "setup",
    how: "Thread border router: Matter-over-Thread devices go through it (and its owner's app)",
  }),
  "_ewelink._tcp.local": (s) => ({
    key: `ewelink:${s.txt.id ?? s.address}`,
    name: s.name,
    brand: "Sonoff (DIY mode)",
    kind: /light|bulb/i.test(s.txt.type ?? "") ? "light" : "plug",
    model: s.txt.type,
    address: s.address,
    via: "mDNS _ewelink._tcp",
    control: "local",
    how: "Local DIY-mode API, no login",
  }),
  "_miio._udp.local": (s) => ({
    key: `miio:${s.address ?? s.fqdn}`,
    name: s.name,
    brand: "Xiaomi",
    kind: "other",
    address: s.address,
    via: "mDNS _miio._udp",
    control: "cloud",
    how: "Local API needs the device token, which only comes from the Mi cloud account",
  }),
};

function hap(s: MdnsService, via: string): FoundDevice {
  const [kind, what] = HAP_CATEGORY[s.txt.ci ?? ""] ?? ["other", "accessory"];
  const unpaired = s.txt.sf === "1";
  return {
    key: `hap:${s.txt.id ?? s.fqdn}`,
    name: s.name,
    brand: "HomeKit",
    kind,
    model: s.txt.md,
    address: s.address,
    via: `mDNS ${via}`,
    control: "pairing",
    how: unpaired
      ? `HomeKit ${what}, not paired: an add-on can pair it with its 8-digit HomeKit code`
      : `HomeKit ${what}, already paired to an Apple Home: remove it there first, or use its Matter side if it has one`,
  };
}

function shelly(s: MdnsService, via: string): FoundDevice {
  return {
    key: `shelly:${s.address ?? s.fqdn}`,
    name: s.name,
    brand: "Shelly",
    kind: /bulb|dimmer|rgbw|duo|vintage/i.test(`${s.name} ${s.txt.app ?? ""}`) ? "light" : /plug/i.test(`${s.name} ${s.txt.app ?? ""}`) ? "plug" : "switch",
    model: s.txt.app,
    address: s.address,
    via,
    control: "local",
    how: "Local HTTP API, no login unless a password was set",
  };
}

function nanoleaf(s: MdnsService): FoundDevice {
  return {
    key: `nanoleaf:${s.address}`,
    name: s.name,
    brand: "Nanoleaf",
    kind: "light",
    model: s.txt.md,
    address: s.address,
    via: "mDNS nanoleaf",
    control: "pairing",
    how: "Hold its power button 5-7 seconds once to give an add-on a key; then local",
  };
}

/**
 * Matter devices already paired: one row per device (its host), however many apps (Alexa,
 * Google Home, Apple Home…) it's shared with. Each app is a "fabric" with its own instance name.
 */
export function matterDevices(services: MdnsService[]): FoundDevice[] {
  const devices = new Map<string, { address?: string; fabrics: Set<string> }>();
  for (const s of services) {
    const fabric = s.name.split("-")[0]?.toUpperCase();
    if (!fabric || !/^[0-9A-F]{16}$/.test(fabric)) continue;
    const key = s.host ?? s.address ?? s.fqdn;
    const d = devices.get(key) ?? { address: s.address, fabrics: new Set<string>() };
    d.fabrics.add(fabric);
    devices.set(key, d);
  }
  return [...devices].map(([host, d]) => ({
    key: `matter:${host}`,
    name: `Matter device ${host.replace(/\.local\.?$/, "")}`,
    brand: "Matter",
    kind: "other" as const,
    model: `shared with ${d.fabrics.size} app${d.fabrics.size === 1 ? "" : "s"}`,
    address: d.address,
    via: "mDNS _matter._tcp",
    control: "pairing" as const,
    how: "Already paired to Matter apps (Alexa, Google Home, Apple Home…). In one of them, turn on pairing for another app; an add-on can then join with that code",
  }));
}

// ---------- the scan ----------

export async function scanNetwork(): Promise<ScanResult> {
  const t0 = Date.now();
  const found = new Map<string, FoundDevice>();
  const notes: string[] = [];
  const add = (d: FoundDevice | null | undefined) => {
    if (!d) return;
    const had = found.get(d.key);
    found.set(d.key, had ? { ...d, ...Object.fromEntries(Object.entries(had).filter(([, v]) => v !== undefined)) } : d);
  };
  const fail = (what: string) => (e: Error) => void notes.push(`${what}: ${(e as NodeJS.ErrnoException).code === "EADDRINUSE" ? "its port is in use on the box" : e.message}`);
  const bcast = broadcastAddresses();

  // mDNS: which service types are here, then the ones we know.
  let services: string[] = [];
  const mdnsAll = mdnsBrowse("_services._dns-sd._udp.local", 3000)
    .then((list) => void (services = [...new Set(list.map((s) => s.fqdn.toLowerCase().replace(/\.local\.?$/, "")))].sort()))
    .catch(fail("mDNS"));
  const mdnsKnown = Object.entries(MDNS).map(([type, read]) =>
    mdnsBrowse(type, 3000)
      .then((list) => list.forEach((s) => add(read(s))))
      .catch(() => undefined),
  );
  const matter = mdnsBrowse("_matter._tcp.local", 3000)
    .then((list) => matterDevices(list).forEach(add))
    .catch(() => undefined);

  // SSDP: WeMo, Hue and Sonos answer here too.
  const wemo: SsdpHit[] = [];
  const ssdp = ssdpSearch("ssdp:all", 3000)
    .then((hits) => {
      for (const h of hits) {
        const tag = `${h.st ?? ""} ${h.usn ?? ""} ${h.server ?? ""}`;
        let host: string | undefined;
        try {
          host = new URL(h.location).hostname;
        } catch {
          continue;
        }
        if (/belkin/i.test(tag)) wemo.push(h);
        else if (/IpBridge/i.test(tag))
          add({ key: `hue:${host}`, name: "Hue bridge", brand: "Philips Hue", kind: "hub", address: host, via: "SSDP", control: "pairing", how: "Hue bridge: press its link button once to give an add-on a key; then every Hue light is local" });
        else if (/sonos/i.test(tag))
          add({ key: `sonos:${host}`, name: "Sonos speaker", brand: "Sonos", kind: "speaker", address: host, via: "SSDP", control: "local", how: "Local API: volume, play and pause, no login" });
      }
    })
    .catch(fail("SSDP"));

  // Kasa: get_sysinfo (read-only) to every LAN broadcast address.
  const kasa = udpProbe({ send: [{ buf: kasaEncrypt('{"system":{"get_sysinfo":{}}}'), port: 9999, to: bcast }], ms: 3000 }, (buf, from) =>
    add(kasaDevice(kasaDecrypt(buf), from)),
  ).catch(fail("Kasa"));

  // LIFX: GetLabel and GetPower to every bulb.
  const lifx = new Map<string, { label?: string; on?: boolean; from: string }>();
  const source = randomInt(2, 0x7fffffff);
  const lifxP = udpProbe({ send: [20, 23].map((t) => ({ buf: lifxPacket(t, source), port: 56700, to: bcast })), ms: 3000 }, (buf, from) => {
    const r = lifxReply(buf);
    if (r) lifx.set(r.mac, { ...lifx.get(r.mac), ...Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== "mac" && v !== undefined)), from });
  }).catch(fail("LIFX"));

  // WiZ: getPilot (state) and getSystemConfig (model), both read-only.
  const wiz = new Map<string, { from: string; on?: boolean; dim?: number; module?: string }>();
  const wizP = udpProbe(
    { send: ['{"method":"getPilot","params":{}}', '{"method":"getSystemConfig","params":{}}'].map((m) => ({ buf: Buffer.from(m), port: 38899, to: bcast })), ms: 3000 },
    (buf, from) => {
      const r = (JSON.parse(buf.toString()) as { result?: { mac?: string; state?: boolean; dimming?: number; moduleName?: string } }).result;
      if (!r?.mac) return;
      const w = wiz.get(r.mac) ?? { from };
      if (r.state !== undefined) w.on = r.state;
      if (r.dimming !== undefined) w.dim = r.dimming;
      if (r.moduleName) w.module = r.moduleName;
      wiz.set(r.mac, w);
    },
  ).catch(fail("WiZ"));

  // Yeelight: its own M-SEARCH on port 1982 (answers only with "LAN control" on).
  const yee = udpProbe(
    { send: [{ buf: Buffer.from(["M-SEARCH * HTTP/1.1", "HOST: 239.255.255.250:1982", 'MAN: "ssdp:discover"', "ST: wifi_bulb", "", ""].join("\r\n")), port: 1982, to: ["239.255.255.250"] }], ms: 3000 },
    (buf, from) => {
      const h = parseHeaders(buf.toString());
      if (!h?.location?.startsWith("yeelight://")) return;
      add({
        key: `yeelight:${h.id ?? from}`,
        name: h.name || `Yeelight ${h.model ?? "light"}`,
        brand: "Yeelight",
        kind: "light",
        model: h.model,
        address: from,
        via: "Yeelight search",
        control: "local",
        how: "Local API (LAN control is on), no login",
        state: onOff(h.power === undefined ? undefined : h.power === "on", h.bright ? Number(h.bright) : undefined),
      });
    },
  ).catch(fail("Yeelight"));

  // Govee: scan to 239.255.255.250:4001; lights answer to port 4002 (only with LAN control on).
  const govee = udpProbe(
    { port: 4002, send: [{ buf: Buffer.from('{"msg":{"cmd":"scan","data":{"account_topic":"reserve"}}}'), port: 4001, to: ["239.255.255.250"] }], ms: 3000 },
    (buf, from) => {
      const d = (JSON.parse(buf.toString()) as { msg?: { cmd?: string; data?: { ip?: string; device?: string; sku?: string } } }).msg;
      if (d?.cmd !== "scan" || !d.data) return;
      add({ key: `govee:${d.data.device ?? from}`, name: `Govee ${d.data.sku ?? "light"}`, brand: "Govee", kind: "light", model: d.data.sku, address: d.data.ip ?? from, via: "Govee LAN scan", control: "local", how: "Local API (LAN control is on), no login" });
    },
  ).catch(fail("Govee"));

  // Tuya (Smart Life and most no-name plugs and bulbs): they announce themselves every few seconds.
  const tuyaSeen = new Map<string, { gwId?: string; productKey?: string; version?: string }>();
  const tuya = [6666, 6667].map((port) =>
    udpProbe({ port, ms: 6000 }, (buf, from) => {
      const t = tuyaBroadcast(buf);
      if (t) tuyaSeen.set(t.ip ?? from, t);
    }).catch(fail(`Tuya (${port})`)),
  );

  await Promise.all([mdnsAll, ...mdnsKnown, matter, ssdp, kasa, lifxP, wizP, yee, govee, ...tuya]);

  for (const [mac, l] of lifx)
    add({ key: `lifx:${mac}`, name: l.label || "LIFX bulb", brand: "LIFX", kind: "light", address: l.from, via: "LIFX broadcast", control: "local", how: "Local API, no login", state: onOff(l.on) });
  for (const [mac, w] of wiz)
    add({
      key: `wiz:${mac}`,
      name: `WiZ ${/socket|plug/i.test(w.module ?? "") ? "plug" : "light"} …${mac.slice(-4)}`,
      brand: "WiZ",
      kind: /socket|plug/i.test(w.module ?? "") ? "plug" : "light",
      model: w.module,
      address: w.from,
      via: "WiZ broadcast",
      control: "local",
      how: "Local API, no login (names live in the WiZ app, not on the light)",
      state: onOff(w.on, w.dim),
    });
  for (const [ip, t] of tuyaSeen)
    add({
      key: `tuya:${t.gwId ?? ip}`,
      name: "Tuya / Smart Life device",
      brand: "Tuya",
      kind: "other",
      model: t.productKey ? `product ${t.productKey}${t.version ? `, protocol ${t.version}` : ""}` : undefined,
      address: ip,
      via: "Tuya broadcast",
      control: "setup",
      how: "Local API needs the device's local key, fetched once from a Tuya developer account",
    });

  // A look at each device's own info page (GET only) for names and models.
  const enrich: Promise<void>[] = [];
  for (const d of found.values()) {
    if (!d.address) continue;
    const base = `http://${d.address}`;
    if (d.brand === "Philips Hue")
      enrich.push(getJson(`${base}/api/config`).then((c) => void (c && Object.assign(d, { name: String(c.name ?? d.name), model: String(c.modelid ?? d.model ?? "") || undefined }))));
    else if (d.brand === "Shelly")
      enrich.push(
        getJson(`${base}/shelly`).then((c) => {
          if (!c) return;
          d.model = String(c.model ?? c.type ?? d.model ?? "") || undefined;
          if (typeof c.name === "string" && c.name) d.name = c.name;
          if (c.auth_en === true || c.auth_en === undefined && c.auth === true) d.how = "Local HTTP API with the password set on it";
        }),
      );
    else if (d.brand === "WLED")
      enrich.push(
        Promise.all([getJson(`${base}/json/info`), getJson(`${base}/json/state`)]).then(([i, s]) => {
          if (typeof i?.name === "string") d.name = i.name;
          if (s) d.state = onOff(s.on, typeof s.bri === "number" ? (s.bri / 255) * 100 : undefined);
        }),
      );
  }
  for (const h of wemo)
    enrich.push(
      getText(h.location).then((xml) => {
        const host = new URL(h.location).hostname;
        const type = `${h.st ?? ""} ${xml ? xmlTag(xml, "deviceType") ?? "" : ""}`;
        add({
          key: `wemo:${(xml && xmlTag(xml, "UDN")) ?? host}`,
          name: (xml && xmlTag(xml, "friendlyName")) || "WeMo",
          brand: "Belkin WeMo",
          kind: /lightswitch|dimmer/i.test(type) ? "switch" : /bridge/i.test(type) ? "hub" : "plug",
          model: xml ? xmlTag(xml, "modelName") : undefined,
          address: host,
          via: "SSDP",
          control: "local",
          how: "Local UPnP API, no login",
        });
      }),
    );
  await Promise.all(enrich);

  const order: FoundControl[] = ["local", "pairing", "setup", "cloud"];
  const devices = [...found.values()].sort((a, b) => order.indexOf(a.control) - order.indexOf(b.control) || a.brand.localeCompare(b.brand) || a.name.localeCompare(b.name));
  return { at: new Date().toISOString(), ms: Date.now() - t0, devices, services, notes };
}
