import { createLogger } from "@bargames/common";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createBackup, TLS_SKIPPED } from "./backup.js";
import { CloudflareError } from "./cloudflare/api.js";
import { attentionOf, checkUpload, cloudflareChallenges, covers, issueCertificate, plainError, renewDue, RETRY_MS, TlsService, uncoveredOf, type AcmeAuto, type TlsFile } from "./tls.js";
import { makeCert } from "./testing/selfSigned.js";

const DAY = 86_400_000;
const log = createLogger("t", "error");

test("tls upload: accepts a matching pair, refuses a mismatched key, an expired certificate, an encrypted key", () => {
  const a = makeCert({ names: ["play.example.com", "*.example.com"] });
  const ok = checkUpload(a.cert, a.key);
  assert.deepEqual(ok.names, ["play.example.com", "*.example.com"]);
  assert.match(ok.key, /BEGIN PRIVATE KEY/);
  assert.ok(Date.parse(ok.notAfter) > Date.now() + 80 * DAY);

  const rsa = makeCert({ names: ["play.example.com"], rsa: true });
  assert.deepEqual(checkUpload(rsa.cert, rsa.key).names, ["play.example.com"], "RSA keys too");

  const b = makeCert({ names: ["play.example.com"] });
  assert.throws(() => checkUpload(a.cert, b.key), /The key doesn't match the certificate\./);

  const old = makeCert({ names: ["play.example.com"], from: new Date("2020-01-01"), to: new Date("2021-01-02T00:00:00Z") });
  assert.throws(() => checkUpload(old.cert, old.key), /This certificate expired on 2021-01-02\./);

  const enc = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "secret" }).toString();
  assert.throws(() => checkUpload(a.cert, enc), /Remove the key's passphrase first\./);
  assert.throws(() => checkUpload("hello", a.key), /isn't a certificate/);
});

test("tls upload: a chain with the leaf not first is put in order; a stranger in it is refused", () => {
  const ca = makeCert({ names: [], cn: "Test CA", ca: true });
  const leaf = makeCert({ names: ["play.example.com"], issuer: ca });
  const ok = checkUpload(ca.cert + leaf.cert, leaf.key);
  const blocks = ok.cert.match(/-----BEGIN CERTIFICATE-----/g)!;
  assert.equal(blocks.length, 2);
  assert.ok(ok.cert.startsWith(leaf.cert.trim().split("\n")[0]) && ok.cert.indexOf(leaf.cert.trim().split("\n")[1]) < ok.cert.indexOf(ca.cert.trim().split("\n")[1]), "leaf first");
  const other = makeCert({ names: [], cn: "Other", ca: true });
  assert.throws(() => checkUpload(leaf.cert + other.cert, leaf.key), /don't belong/);
});

test("tls covers: exact and one-level wildcard names; uncovered", () => {
  assert.ok(covers(["play.example.com"], "play.example.com"));
  assert.ok(covers(["play.example.com"], "PLAY.example.com."));
  assert.ok(covers(["*.example.com"], "bingo.example.com"));
  assert.ok(!covers(["*.example.com"], "example.com"));
  assert.ok(!covers(["*.example.com"], "a.b.example.com"));
  assert.ok(!covers(["play.example.com"], "admin.example.com"));
  assert.deepEqual(uncoveredOf(["play.example.com", "*.bar.example.com"], ["play.example.com", "admin.example.com", "x.bar.example.com"]), ["admin.example.com"]);
});

test("tls renewal decision: days left, a new wanted name, back-off after a failure", () => {
  const now = Date.parse("2026-12-07T12:00:00Z");
  const base: TlsFile = { source: "letsencrypt", cert: "x", key: "y", names: ["play.example.com"], notAfter: new Date(now + 60 * DAY).toISOString(), le: { agreedAt: "", accountKey: "k" } };
  const wanted = ["play.example.com"];
  assert.equal(renewDue(base, wanted, now, true).due, false, "60 days left: nothing to do");
  assert.equal(renewDue({ ...base, notAfter: new Date(now + 29 * DAY).toISOString() }, wanted, now, true).due, true, "under 30 days");
  assert.equal(renewDue(base, [...wanted, "bingo.example.com"], now, true).due, true, "a new name");
  assert.equal(renewDue({ ...base, notAfter: new Date(now + 10 * DAY).toISOString() }, wanted, now, false).due, false, "Cloudflare gone: no try");
  assert.equal(renewDue({ ...base, source: "uploaded" }, [...wanted, "x.example.com"], now, true).due, false, "never an uploaded one");
  const failed = { ...base, notAfter: new Date(now + 10 * DAY).toISOString(), lastError: "nope", lastTry: new Date(now - 2 * 3_600_000).toISOString() };
  assert.equal(renewDue(failed, wanted, now, true).due, false, "2 h after a failure: wait");
  assert.equal(renewDue(failed, wanted, now + RETRY_MS, true).due, true, "6 h after: again");
});

test("tls attention items: 14 days, expired, failed renewal; none when fine", () => {
  const now = Date.now();
  const f: TlsFile = { source: "letsencrypt", cert: "x", key: "y", notAfter: new Date(now + 40 * DAY).toISOString() };
  assert.deepEqual(attentionOf(f, now), []);
  assert.match(attentionOf({ ...f, notAfter: new Date(now + 14 * DAY - 1000).toISOString() }, now)[0].message, /expires in 13 days/);
  assert.equal(attentionOf({ ...f, notAfter: new Date(now - DAY).toISOString() }, now)[0].level, "error");
  assert.match(attentionOf({ ...f, lastError: "rate limited" }, now)[0].message, /failed: rate limited/);
  assert.deepEqual(attentionOf({}, now), [], "HTTPS off: nothing");
});

test("tls errors in plain words", () => {
  assert.match(plainError(new CloudflareError(403, [10000], "Authentication error: the token is missing the permission Zone › DNS › Edit")), /Zone › DNS › Edit/);
  assert.match(plainError(Object.assign(new Error("too many certificates already issued"), { type: "urn:ietf:params:acme:error:rateLimited" })), /limit/);
  assert.match(plainError(new Error("getaddrinfo ENOTFOUND acme-v02.api.letsencrypt.org")), /internet connection/);
});

/** A fake Cloudflare: records by id, and what was asked. */
function fakeCf() {
  const records = new Map<string, { name: string; content: string }>();
  const deleted: string[] = [];
  let n = 0;
  return {
    records,
    deleted,
    api: {
      createTxt: async (_zone: string, name: string, content: string) => {
        const id = `rec${++n}`;
        records.set(id, { name, content });
        return { id, type: "TXT", name, content };
      },
      deleteRecord: async (_zone: string, id: string) => {
        deleted.push(id);
        records.delete(id);
      },
    },
  };
}

test("ACME flow: TXT records are made for each name and removed, even when issuance throws; only those ids", async () => {
  const names = ["play.example.com", "admin.example.com"];
  const accountKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  // A record that isn't ours, already in the zone: never touched.
  const cf = fakeCf();
  cf.records.set("venue-www", { name: "www.example.com", content: "1.2.3.4" });

  const challenges = (fail: "none" | "after-create" | "remove-skipped"): AcmeAuto =>
    async (client, opts) => {
      assert.equal(client.directoryUrl, "https://acme.test/dir");
      assert.deepEqual(opts.challengePriority, ["dns-01"]);
      assert.equal(opts.termsOfServiceAgreed, true);
      for (const value of names) {
        const authz = { identifier: { type: "dns", value }, challenges: [], status: "pending" } as never;
        const ch = { type: "dns-01", url: "u", status: "pending", token: "t" } as never;
        await opts.challengeCreateFn(authz, ch, `ka-${value}`);
        if (fail === "after-create") throw new Error("too many certificates already issued");
        if (fail !== "remove-skipped") await opts.challengeRemoveFn(authz, ch, `ka-${value}`);
      }
      return makeCert({ names }).cert;
    };

  const dns = cloudflareChallenges(cf.api, "zone1", names);
  const out = await issueCertificate({ names, accountKey, directoryUrl: "https://acme.test/dir", dns, auto: challenges("none") });
  assert.match(out.cert, /BEGIN CERTIFICATE/);
  assert.match(out.key, /PRIVATE KEY/);
  assert.deepEqual(cf.deleted, ["rec1", "rec2"]);
  assert.deepEqual([...cf.records.keys()], ["venue-www"]);

  const dns2 = cloudflareChallenges(cf.api, "zone1", names);
  await assert.rejects(issueCertificate({ names, accountKey, directoryUrl: "https://acme.test/dir", dns: dns2, auto: challenges("after-create") }), /too many/);
  assert.deepEqual(cf.deleted.slice(2), ["rec3"], "the one record made before the failure is removed");

  const dns3 = cloudflareChallenges(cf.api, "zone1", names);
  await issueCertificate({ names, accountKey, directoryUrl: "https://acme.test/dir", dns: dns3, auto: challenges("remove-skipped") });
  assert.deepEqual(cf.deleted.slice(3).sort(), ["rec4", "rec5"], "the finally removes what the library didn't");
  assert.deepEqual([...cf.records.keys()], ["venue-www"], "the venue's own record is never touched");

  // Only _acme-challenge.<own name>; and removing an id it didn't make does nothing.
  await assert.rejects(dns3.create("_acme-challenge.www.example.com", "x"), /isn't one of this box's/);
  await dns3.remove("venue-www");
  assert.ok(cf.records.has("venue-www"));
});

test("tls service: upload, view never has the key, gateway id, off removes the file; Let's Encrypt in the background", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tls-"));
  const file = path.join(dir, "tls.json");
  let wanted = ["play.example.com", "admin.example.com"];
  let cf: { apiToken?: string; zoneId?: string; zoneName?: string } = {};
  let now = Date.now();
  let issueCalls = 0;
  let failNext = false;
  const svc = new TlsService({
    file,
    wanted: () => wanted,
    cloudflare: () => cf,
    log,
    now: () => now,
    issue: async (names) => {
      issueCalls++;
      if (failNext) throw Object.assign(new Error("too many certificates"), { type: "urn:ietf:params:acme:error:rateLimited" });
      const c = makeCert({ names, to: new Date(now + 90 * DAY) });
      return { cert: c.cert, key: c.key };
    },
  });

  let v = svc.view(["192.168.1.5"]);
  assert.equal(v.on, false);
  assert.deepEqual(v.letsEncrypt, { available: false, reason: "Connect Cloudflare on this page first." });
  assert.deepEqual(v.lan.addresses, ["192.168.1.5"]);

  const own = makeCert({ names: ["play.example.com"] });
  await svc.upload(own.cert, own.key);
  v = svc.view();
  assert.equal(v.on, true);
  assert.equal(v.source, "uploaded");
  assert.deepEqual(v.uncovered, ["admin.example.com"]);
  assert.ok(!JSON.stringify(v).includes("PRIVATE KEY"), "the view never carries the key");
  const g1 = svc.gatewayTls()!;
  assert.match(g1.key, /PRIVATE KEY/);
  assert.equal(svc.gatewayTls()!.id, g1.id, "same certificate, same id");
  if (process.platform !== "win32") assert.equal((await import("node:fs")).statSync(file).mode & 0o777, 0o600);

  // Let's Encrypt: needs agreement, Cloudflare, and every name inside the zone.
  await assert.rejects(svc.letsEncrypt({ agree: false }), /Agree to Let's Encrypt's terms first\./);
  await assert.rejects(svc.letsEncrypt({ agree: true }), /Connect Cloudflare/);
  cf = { apiToken: "tok", zoneId: "z", zoneName: "example.com" };
  wanted = ["play.example.com", "admin.other.org"];
  assert.match(svc.view().letsEncrypt.reason!, /admin\.other\.org isn't inside example\.com/);
  wanted = ["play.example.com", "admin.example.com"];
  await svc.letsEncrypt({ agree: true, email: "owner@example.com" });
  await assert.rejects(svc.letsEncrypt({ agree: true }), /Already working on it\./);
  await svc.wait();
  v = svc.view();
  assert.equal(v.source, "letsencrypt");
  assert.deepEqual(v.names, wanted);
  assert.deepEqual(v.uncovered, []);
  assert.equal(v.letsEncrypt.email, "owner@example.com");
  assert.notEqual(svc.gatewayTls()!.id, g1.id, "a new certificate, a new id");
  const onDisk = readFileSync(file, "utf8");
  assert.match(onDisk, /accountKey/);
  assert.ok(!JSON.stringify(svc.view()).includes("accountKey") && !JSON.stringify(svc.view()).includes("tok"), "no account key, no token in the view");

  // Renewal: not due now; a new name makes it due; a failure keeps the certificate and backs off.
  assert.equal(svc.renewIfDue(), false);
  wanted = [...wanted, "bingo.example.com"];
  failNext = true;
  assert.equal(svc.renewIfDue(), true);
  await svc.wait();
  v = svc.view();
  assert.equal(v.on, true, "a failure never removes a working certificate");
  assert.match(v.lastError!, /limit/);
  assert.equal(svc.renewIfDue(), false, "backs off after a failure");
  now += RETRY_MS + 1000;
  failNext = false;
  assert.equal(svc.renewIfDue(), true);
  await svc.wait();
  v = svc.view();
  assert.equal(v.lastError, undefined);
  assert.deepEqual(v.uncovered, []);
  assert.equal(issueCalls, 3);

  // Off: the file goes.
  await svc.off();
  assert.equal(existsSync(file), false);
  assert.equal(svc.view().on, false);
  assert.equal(svc.gatewayTls(), undefined);
});

test("tls split-DNS check: points here or not; a failed lookup is no addresses", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tls-"));
  const svc = new TlsService({ file: path.join(dir, "tls.json"), wanted: () => ["play.example.com", "admin.example.com", "x.example.com"], cloudflare: () => ({}), log });
  const answers: Record<string, string[]> = { "play.example.com": ["192.168.1.5"], "admin.example.com": ["104.16.1.1"] };
  const out = await svc.check(["192.168.1.5"], async (n) => {
    if (!answers[n]) throw new Error("ENOTFOUND");
    return answers[n];
  });
  assert.deepEqual(out, [
    { name: "play.example.com", addresses: ["192.168.1.5"], pointsHere: true },
    { name: "admin.example.com", addresses: ["104.16.1.1"], pointsHere: false },
    { name: "x.example.com", addresses: [], pointsHere: false },
  ]);
});

test("backup: tls.json goes in only with a passphrase", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tlsbk-"));
  writeFileSync(path.join(dir, "venue.json"), "{}");
  writeFileSync(path.join(dir, "tls.json"), JSON.stringify({ cert: "c", key: "k" }));
  const deps = { dataDir: dir, boxVersion: "0", venueName: () => "Kava", gameIds: () => [], brokerFiles: async () => ({}) };
  const plain = await createBackup(deps);
  assert.equal(plain.core["tls.json"], undefined);
  assert.ok(plain.core["venue.json"]);
  assert.ok(plain.skipped.includes(TLS_SKIPPED));
  const locked = await createBackup({ ...deps, encrypted: true });
  assert.ok(locked.core["tls.json"]);
  assert.ok(!locked.skipped.includes(TLS_SKIPPED));
});
