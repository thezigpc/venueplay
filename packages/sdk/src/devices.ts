// SDK 0.30.0 (box 0.44.0): devices that integrations add to the box's "TVs and Devices" page.
// Pure and browser-safe: the box (core), the pretend box and the admin all use these rules.
//
// An integration with the "devices" permission (a Home Assistant or Matter connector, a PA
// mixer's plugin) sends the box its list of devices: lights, switches, speakers, sensors. Staff
// see each one on TVs and Devices with the controls it declares (on/off, a level), and scenes
// can switch them. A staff switch reaches the integration as a "device" stream message; the
// integration does it and sends the device's new state back.

export const DEVICE_KINDS = ["light", "switch", "speaker", "mic", "sensor", "other"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

/** What a device is doing now. All optional: send what applies. */
export interface DeviceState {
  on?: boolean;
  /** 0-100: brightness, volume, … */
  level?: number;
  /** A reading to show as-is, e.g. "72°F", "Occupied", "Door open". Up to 40 characters. */
  value?: string;
}

/** What staff (or a scene) asked for. */
export interface DeviceSet {
  on?: boolean;
  level?: number;
}

export interface IntegrationDevice {
  /** Your id for it: letters, digits and . _ : - (1-64). Keep it stable. */
  id: string;
  /** Shown to staff, e.g. "Bar lights". */
  name: string;
  kind: DeviceKind;
  /** The room it's in, e.g. "Patio" (the TVs' rooms use the same word). */
  group?: string;
  /** Default true. False: shown greyed out, controls off. */
  online?: boolean;
  state?: DeviceState;
  /** What staff can do. Leave it out for a sensor (shown, not switched). */
  controls?: {
    onOff?: boolean;
    /** A 0-100 slider; `label` names it ("Brightness", "Volume"). */
    level?: boolean | { label?: string };
  };
  /** One short line under the name, e.g. "Through Home Assistant". */
  note?: string;
}

/** Most devices one integration may list. */
export const MAX_DEVICES = 64;
const ID = /^[A-Za-z0-9._:-]{1,64}$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, max) : undefined);

export function cleanDeviceState(v: unknown): DeviceState | string {
  if (v === undefined) return {};
  if (!isObj(v)) return "state: { on?, level?, value? }";
  const out: DeviceState = {};
  if (v.on !== undefined) {
    if (typeof v.on !== "boolean") return "state.on: true or false";
    out.on = v.on;
  }
  if (v.level !== undefined) {
    const n = Number(v.level);
    if (typeof v.level !== "number" || !Number.isFinite(n) || n < 0 || n > 100) return "state.level: 0-100";
    out.level = Math.round(n);
  }
  if (v.value !== undefined) {
    if (typeof v.value !== "string") return "state.value: text";
    const t = text(v.value, 40);
    if (t) out.value = t;
  }
  return out;
}

export function cleanDevice(v: unknown): IntegrationDevice | string {
  if (!isObj(v)) return "a device: { id, name, kind, … }";
  if (typeof v.id !== "string" || !ID.test(v.id)) return "id: letters, digits and . _ : - (1-64)";
  const name = text(v.name, 60);
  if (!name) return `${v.id}: a name`;
  if (!(DEVICE_KINDS as readonly unknown[]).includes(v.kind)) return `${v.id}: kind ${DEVICE_KINDS.join(", ")}`;
  const out: IntegrationDevice = { id: v.id, name, kind: v.kind as DeviceKind };
  const group = text(v.group, 40);
  if (group) out.group = group;
  if (v.online !== undefined) {
    if (typeof v.online !== "boolean") return `${v.id}: online true or false`;
    if (!v.online) out.online = false;
  }
  const state = cleanDeviceState(v.state);
  if (typeof state === "string") return `${v.id}: ${state}`;
  if (Object.keys(state).length) out.state = state;
  if (v.controls !== undefined) {
    if (!isObj(v.controls)) return `${v.id}: controls { onOff?, level? }`;
    const c: NonNullable<IntegrationDevice["controls"]> = {};
    if (v.controls.onOff === true) c.onOff = true;
    const lv = v.controls.level;
    if (lv === true) c.level = true;
    else if (isObj(lv)) c.level = text(lv.label, 24) ? { label: text(lv.label, 24) } : true;
    else if (lv !== undefined && lv !== false) return `${v.id}: controls.level true or { label }`;
    if (Object.keys(c).length) out.controls = c;
  }
  const note = text(v.note, 80);
  if (note) out.note = note;
  return out;
}

/** The whole list an integration sends (it replaces the one before). */
export function cleanDevices(v: unknown): IntegrationDevice[] | string {
  if (!Array.isArray(v)) return "devices: a list";
  if (v.length > MAX_DEVICES) return `devices: ${MAX_DEVICES} at most`;
  const out: IntegrationDevice[] = [];
  const seen = new Set<string>();
  for (const d of v) {
    const c = cleanDevice(d);
    if (typeof c === "string") return c;
    if (seen.has(c.id)) return `${c.id}: listed twice`;
    seen.add(c.id);
    out.push(c);
  }
  return out;
}

/** A switch for this device: only what it declares it can do, and only while it's online. */
export function cleanDeviceSet(v: unknown, d: IntegrationDevice): DeviceSet | string {
  if (!isObj(v)) return "{ on } or { level }";
  if (d.online === false) return `${d.name} is offline.`;
  const out: DeviceSet = {};
  if (v.on !== undefined) {
    if (typeof v.on !== "boolean") return "on: true or false";
    if (!d.controls?.onOff) return `${d.name} can't be switched on or off from the box.`;
    out.on = v.on;
  }
  if (v.level !== undefined) {
    const n = Number(v.level);
    if (typeof v.level !== "number" || !Number.isFinite(n) || n < 0 || n > 100) return "level: 0-100";
    if (!d.controls?.level) return `${d.name} has no level to set.`;
    out.level = Math.round(n);
  }
  if (out.on === undefined && out.level === undefined) return "{ on } or { level }";
  return out;
}

/** The label for a device's level slider. */
export const levelLabel = (d: IntegrationDevice): string => (typeof d.controls?.level === "object" && d.controls.level.label ? d.controls.level.label : d.kind === "light" ? "Brightness" : d.kind === "speaker" ? "Volume" : "Level");
