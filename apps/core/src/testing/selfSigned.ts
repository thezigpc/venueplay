// Test-only: makes small X.509 certificates in pure Node (no openssl on this Windows
// machine, no extra library). Just enough DER for node:crypto's X509Certificate and for
// TLS servers in tests. Not built into the image (tsconfig excludes src/testing).

import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";

const len = (n: number): Buffer => {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag: number, body: Buffer): Buffer => Buffer.concat([Buffer.from([tag]), len(body.length), body]);
const seq = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const set = (...parts: Buffer[]) => tlv(0x31, Buffer.concat(parts));
const oid = (dotted: string): Buffer => {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const out = [40 * a + b];
  for (const n of rest) {
    const bytes = [n & 0x7f];
    let v = n >> 7;
    while (v > 0) {
      bytes.unshift((v & 0x7f) | 0x80);
      v >>= 7;
    }
    out.push(...bytes);
  }
  return tlv(0x06, Buffer.from(out));
};
const utf8 = (s: string) => tlv(0x0c, Buffer.from(s, "utf8"));
const time = (d: Date): Buffer => {
  const s = d.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return d.getUTCFullYear() < 2050 ? tlv(0x17, Buffer.from(`${s.slice(2)}Z`)) : tlv(0x18, Buffer.from(`${s}Z`));
};
const name = (cn: string) => seq(set(seq(oid("2.5.4.3"), utf8(cn))));
const pem = (label: string, der: Buffer) => `-----BEGIN ${label}-----\n${der.toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END ${label}-----\n`;

export interface TestCert {
  cert: string;
  key: string;
  keyObject: KeyObject;
}

/**
 * A certificate for `names` (DNS SANs), valid from `from` to `to`, signed by `issuer` (a
 * CA from this helper) or by itself. EC P-256 by default, RSA with `rsa: true`.
 */
export function makeCert(o: { names: string[]; cn?: string; from?: Date; to?: Date; issuer?: TestCert & { cn: string }; rsa?: boolean; ca?: boolean }): TestCert & { cn: string } {
  const pair = o.rsa ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ec", { namedCurve: "P-256" });
  const cn = o.cn ?? o.names[0] ?? "test";
  const signer = o.issuer?.keyObject ?? pair.privateKey;
  const signerRsa = o.issuer ? o.issuer.keyObject.asymmetricKeyType === "rsa" : Boolean(o.rsa);
  const alg = signerRsa ? seq(oid("1.2.840.113549.1.1.11"), Buffer.from([0x05, 0x00])) : seq(oid("1.2.840.10045.4.3.2"));
  const serial = tlv(0x02, Buffer.concat([Buffer.from([0x01]), createHash("sha1").update(cn + Math.random()).digest().subarray(0, 8)]));
  const from = o.from ?? new Date(Date.now() - 86_400_000);
  const to = o.to ?? new Date(Date.now() + 90 * 86_400_000);
  const exts: Buffer[] = [];
  if (o.names.length) exts.push(seq(oid("2.5.29.17"), tlv(0x04, seq(...o.names.map((n) => tlv(0x82, Buffer.from(n)))))));
  if (o.ca) exts.push(seq(oid("2.5.29.19"), Buffer.from([0x01, 0x01, 0xff]), tlv(0x04, seq(Buffer.from([0x01, 0x01, 0xff])))));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([0x02]))),
    serial,
    alg,
    name(o.issuer?.cn ?? cn),
    seq(time(from), time(to)),
    name(cn),
    pair.publicKey.export({ type: "spki", format: "der" }),
    ...(exts.length ? [tlv(0xa3, seq(...exts))] : []),
  );
  const sig = sign("sha256", tbs, signer);
  const der = seq(tbs, alg, tlv(0x03, Buffer.concat([Buffer.from([0x00]), sig])));
  return { cert: pem("CERTIFICATE", der), key: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), keyObject: pair.privateKey, cn };
}
