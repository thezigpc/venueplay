// Box 0.39.0: Wake-on-LAN for Venuebox devices (desktop PCs and laptops). The app reports the
// MACs of its physical adapters (`hello.wake.macs`); "Wake" sends the magic packet to every one
// of them (a Wi-Fi MAC rarely wakes anything, but sending to it is harmless).

import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";

export const MAX_WAKE_MACS = 8;
const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/;

/** A hello's `wake.macs`, cleaned: lower-case aa:bb:cc:dd:ee:ff, no all-zero/broadcast/multicast, at most 8. */
export function checkWakeMacs(x: unknown): string[] | undefined {
  const list = (x as { macs?: unknown } | undefined)?.macs;
  if (!Array.isArray(list)) return undefined;
  const out: string[] = [];
  for (const m of list) {
    if (typeof m !== "string") continue;
    const mac = m.trim().toLowerCase().replace(/-/g, ":");
    if (!MAC.test(mac) || mac === "00:00:00:00:00:00" || mac === "ff:ff:ff:ff:ff:ff") continue;
    if (parseInt(mac.slice(0, 2), 16) & 1) continue; // multicast
    if (!out.includes(mac)) out.push(mac);
    if (out.length >= MAX_WAKE_MACS) break;
  }
  return out;
}

/** 6 × 0xFF, then the MAC 16 times. */
export function magicPacket(mac: string): Buffer {
  const bytes = Buffer.from(mac.split(":").map((h) => parseInt(h, 16)));
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => bytes)]);
}

/** 255.255.255.255 plus each LAN interface's subnet broadcast (not loopback, Docker, VPNs). */
export function broadcastTargets(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const out = new Set(["255.255.255.255"]);
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (/^(lo|docker|br-|veth|tailscale|tun|wg|virbr)/.test(name)) continue;
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal) continue;
      const ip = a.address.split(".").map(Number);
      const mask = a.netmask.split(".").map(Number);
      out.add(ip.map((b, i) => (b | (~mask[i] & 255)) & 255).join("."));
    }
  }
  return [...out];
}

/** Sends each MAC's packet to every target on ports 9 and 7, three times, 100 ms apart. */
export async function sendWake(macs: string[], targets = broadcastTargets(), repeat = 3): Promise<number> {
  const sock = createSocket("udp4");
  await new Promise<void>((resolve, reject) => {
    sock.once("error", reject);
    sock.bind(0, () => resolve());
  });
  sock.setBroadcast(true);
  let sent = 0;
  try {
    for (let r = 0; r < repeat; r++) {
      for (const mac of macs) {
        const pkt = magicPacket(mac);
        for (const host of targets) {
          for (const port of [9, 7]) {
            await new Promise<void>((resolve) => sock.send(pkt, port, host, (err) => (err ? resolve() : (sent++, resolve()))));
          }
        }
      }
      if (r < repeat - 1) await new Promise((res) => setTimeout(res, 100));
    }
  } finally {
    sock.close();
  }
  return sent;
}
