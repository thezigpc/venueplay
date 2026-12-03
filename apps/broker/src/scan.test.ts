import { test } from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import { broadcastAddresses, kasaDecrypt, kasaDevice, kasaEncrypt, lifxPacket, lifxReply, matterDevices, parseHeaders, tuyaBroadcast } from "./scan.js";

test("scan: Kasa's cipher round-trips and its sysinfo becomes a device", () => {
  const q = '{"system":{"get_sysinfo":{}}}';
  assert.equal(kasaDecrypt(kasaEncrypt(q)), q);
  const plug = kasaDevice(JSON.stringify({ system: { get_sysinfo: { alias: "Bar sign", model: "HS103(US)", type: "IOT.SMARTPLUGSWITCH", relay_state: 1, deviceId: "abc" } } }), "192.0.2.5");
  assert.deepEqual([plug?.name, plug?.kind, plug?.model, plug?.state, plug?.control], ["Bar sign", "plug", "HS103", "On", "local"]);
  const dimmer = kasaDevice(JSON.stringify({ system: { get_sysinfo: { alias: "Patio", model: "HS220(US)", mic_type: "IOT.SMARTPLUGSWITCH", relay_state: 1, brightness: 40 } } }), "192.0.2.6");
  assert.deepEqual([dimmer?.kind, dimmer?.state], ["switch", "On · 40%"]);
  const bulb = kasaDevice(JSON.stringify({ system: { get_sysinfo: { alias: "Lamp", model: "KL125", mic_type: "IOT.SMARTBULB", light_state: { on_off: 0 } } } }), "192.0.2.7");
  assert.deepEqual([bulb?.kind, bulb?.state], ["light", "Off"]);
  assert.equal(kasaDevice("{}", "192.0.2.8"), null);
});

test("scan: LIFX packets and replies", () => {
  const p = lifxPacket(23, 1234);
  assert.equal(p.length, 36);
  assert.equal(p.readUInt16LE(2), 0x3400);
  assert.equal(p.readUInt16LE(32), 23);
  const reply = Buffer.alloc(68);
  reply.writeUInt16LE(68, 0);
  reply.writeUInt16LE(0x1400, 2);
  Buffer.from("d073d5010203", "hex").copy(reply, 8);
  reply.writeUInt16LE(25, 32);
  reply.write("Back bar", 36);
  assert.deepEqual(lifxReply(reply), { mac: "d073d5010203", label: "Back bar" });
  const power = Buffer.alloc(38);
  power.writeUInt16LE(0x1400, 2);
  power.writeUInt16LE(22, 32);
  power.writeUInt16LE(65535, 36);
  assert.equal(lifxReply(power)?.on, true);
  assert.equal(lifxReply(Buffer.alloc(10)), null);
});

test("scan: Tuya broadcasts, plain and encrypted", () => {
  const frame = (body: Buffer) => {
    const head = Buffer.alloc(20);
    head.writeUInt32BE(0x000055aa, 0);
    head.writeUInt32BE(0x13, 8);
    head.writeUInt32BE(body.length + 12, 12);
    return Buffer.concat([head, body, Buffer.alloc(4), Buffer.from([0, 0, 0xaa, 0x55])]);
  };
  const msg = { ip: "192.0.2.9", gwId: "bf123", productKey: "key1", version: "3.3" };
  assert.deepEqual(tuyaBroadcast(frame(Buffer.from(JSON.stringify(msg)))), msg);
  const c = createCipheriv("aes-128-ecb", createHash("md5").update("yGAdlopoPVldABfn").digest(), null);
  assert.deepEqual(tuyaBroadcast(frame(Buffer.concat([c.update(JSON.stringify(msg)), c.final()]))), msg);
  assert.equal(tuyaBroadcast(Buffer.from("hello there, not tuya at all")), null);
});

test("scan: Yeelight headers, Matter controllers, broadcast addresses", () => {
  assert.equal(parseHeaders("HTTP/1.1 200 OK\r\nLocation: yeelight://192.0.2.10:55443\r\npower: on\r\n")?.power, "on");
  assert.equal(parseHeaders("M-SEARCH * HTTP/1.1\r\n"), null);
  const svc = (name: string, host: string) => ({ name, fqdn: `${name}._matter._tcp.local`, host, txt: {} });
  const rows = matterDevices([svc("AAAABBBBCCCCDDDD-0000000000000001", "plug.local"), svc("1111222233334444-0000000000000009", "plug.local"), svc("AAAABBBBCCCCDDDD-0000000000000002", "lamp.local"), svc("junk", "x.local")]);
  assert.deepEqual(rows.map((r) => [r.name, r.model]), [["Matter device plug", "shared with 2 apps"], ["Matter device lamp", "shared with 1 app"]]);
  for (const a of broadcastAddresses()) assert.match(a, /^\d+\.\d+\.\d+\.\d+$/);
});
