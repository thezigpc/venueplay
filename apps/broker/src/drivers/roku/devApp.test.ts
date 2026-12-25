import { createLogger, JsonStore } from "@bargames/common";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { addressOnNetworkOf, checkRelease, compareVersions, digest, installerOn, installZip, launchDev, RokuAppService, RokuReleases, type RokuDevFile } from "./devApp.js";

const md5 = (s: string) => createHash("md5").update(s).digest("hex");
const SECRET = "tv-dev-pass";

/** A stand-in for a Roku's developer installer (Digest auth) and its ECP launch. */
async function fakeRoku(o: { answer?: string } = {}) {
  const seen: { path: string; auth: boolean; bytes: number }[] = [];
  const challenge = 'Digest realm="rokudev", nonce="abc123", qop="auth"';
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      const body = Buffer.concat(chunks);
      if (req.url?.startsWith("/launch/")) {
        seen.push({ path: req.url, auth: false, bytes: 0 });
        res.writeHead(200);
        return void res.end();
      }
      const h = String(req.headers.authorization ?? "");
      const get = (k: string) => new RegExp(`${k}="?([^",]+)"?`).exec(h)?.[1] ?? "";
      const want = md5(`${md5(`rokudev:rokudev:${SECRET}`)}:abc123:${get("nc")}:${get("cnonce")}:auth:${md5(`${req.method}:/plugin_install`)}`);
      const ok = h.startsWith("Digest ") && get("response") === want;
      seen.push({ path: req.url ?? "", auth: ok, bytes: body.length });
      if (!ok) {
        res.writeHead(401, { "www-authenticate": challenge });
        return void res.end();
      }
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><font color="red">${o.answer ?? "Install Success."}</font></html>`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as AddressInfo).port, seen, close: () => server.close() };
}

test("box 0.55.0: the Roku developer installer: digest, upload, refusals, launch", async () => {
  assert.equal(
    digest('Digest realm="r", nonce="n", qop="auth", opaque="o"', { method: "POST", uri: "/plugin_install", password: "p", cnonce: "c" }),
    `Digest username="rokudev", realm="r", nonce="n", uri="/plugin_install", response="${md5(`${md5("rokudev:r:p")}:n:00000001:c:auth:${md5("POST:/plugin_install")}`)}", qop=auth, nc=00000001, cnonce="c", opaque="o"`,
  );
  const zip = Buffer.from("PK\u0003\u0004 pretend zip");
  const tv = await fakeRoku();
  try {
    assert.equal(await installerOn("127.0.0.1", tv.port), true);
    assert.deepEqual(await installZip({ host: "127.0.0.1", port: tv.port, password: SECRET, zip }), { ok: true, unchanged: false });
    assert.ok(tv.seen.at(-1)!.auth && tv.seen.at(-1)!.bytes > zip.length, "the zip went up, signed in");
    const wrong = await installZip({ host: "127.0.0.1", port: tv.port, password: "nope", zip });
    assert.ok(!wrong.ok && wrong.reason === "password" && !wrong.message.includes("nope"), "the password is never in a message");
    assert.deepEqual(await launchDev({ host: "127.0.0.1", port: tv.port, box: "192.168.1.20:7210", setup: "CODE" }), { ok: true });
    assert.equal(tv.seen.at(-1)!.path, "/launch/dev?box=192.168.1.20%3A7210&setup=CODE");
  } finally {
    tv.close();
  }
  const same = await fakeRoku({ answer: "Application Received: Identical to previous version -- not replacing." });
  const bad = await fakeRoku({ answer: "Install Failure: Compilation Failed." });
  try {
    assert.deepEqual(await installZip({ host: "127.0.0.1", port: same.port, password: SECRET, zip }), { ok: true, unchanged: true });
    const r = await installZip({ host: "127.0.0.1", port: bad.port, password: SECRET, zip });
    assert.ok(!r.ok && r.reason === "refused" && /Install Failure/.test(r.message));
  } finally {
    same.close();
    bad.close();
  }
  // Nothing listening: developer mode is off.
  const off = await installZip({ host: "127.0.0.1", port: 1, password: SECRET, zip });
  assert.ok(!off.ok && off.reason === "not-developer");
  assert.equal(await installerOn("127.0.0.1", 1), false);
});

test("box 0.55.0: the app's release is checked, and a deploy goes step by step", async () => {
  assert.equal(typeof checkRelease({ version: "0.4.0", file: "venuebox-roku-0.4.0.zip", size: 10, sha256: "a".repeat(64), minBoxVersion: "0.54.0" }), "object");
  assert.equal(typeof checkRelease({ version: "0.4.0", file: "../evil.zip", size: 10, sha256: "a".repeat(64) }), "string");
  assert.equal(typeof checkRelease({ version: "0.4.0", file: "venuebox-roku-0.4.0.zip", size: 10, sha256: "short" }), "string");
  assert.equal(typeof checkRelease({ version: "0.4.0", file: "venuebox-roku-0.4.0.zip", size: 99_000_000, sha256: "a".repeat(64) }), "string");
  const nets = [{ address: "192.168.1.5", netmask: "255.255.255.0" }, { address: "192.168.50.127", netmask: "255.255.255.0" }];
  assert.equal(addressOnNetworkOf("192.168.50.223", nets), "192.168.50.127", "box 0.55.1: the box's address on the TV's own network");
  assert.equal(addressOnNetworkOf("192.168.1.77", nets), "192.168.1.5");
  assert.equal(addressOnNetworkOf("10.0.0.9", nets), "192.168.1.5", "no match: the first");
  assert.equal(addressOnNetworkOf("192.168.50.223", []), undefined);
  assert.ok(compareVersions("0.54.0", "0.9.12") > 0 && compareVersions("0.54.0", "0.54.0") === 0 && compareVersions("0.53.9", "0.54.0") < 0);

  const zip = Buffer.from("the app");
  const sha256 = createHash("sha256").update(zip).digest("hex");
  let release: Record<string, unknown> = { version: "0.4.0", file: "venuebox-roku-0.4.0.zip", size: zip.length, sha256, minBoxVersion: "0.54.0" };
  let served = zip;
  const fakeFetch = (async (url: string | URL | Request) => (String(url).endsWith(".json") ? new Response(JSON.stringify(release)) : new Response(new Uint8Array(served)))) as typeof fetch;
  const dir = mkdtempSync(path.join(tmpdir(), "roku-dev-"));
  const file = path.join(dir, "roku-dev.json");
  const store = new JsonStore<RokuDevFile>(file, { tvs: {} }, 0o600);
  let info: { developer: boolean; showing?: { id: string; name: string; home: boolean } } | undefined = { developer: true, showing: { id: "562859", name: "Roku Dynamic Menu", home: true } };
  const calls: string[] = [];
  const lines: string[] = [];
  const log = createLogger("test", "error");
  for (const k of ["info", "warn", "error"] as const) log[k] = (...a: unknown[]) => void lines.push(JSON.stringify(a));
  const svc = new RokuAppService({
    store,
    releases: new RokuReleases({ repo: "acme/roku", fetch: fakeFetch }),
    boxVersion: "0.55.0",
    boxAddress: () => "192.168.1.20:7210",
    setupCode: (host, name) => `code-for-${host}-${name}`,
    info: async () => info,
    log,
    install: async (o) => {
      calls.push(`install ${o.host} ${o.zip.length} ${o.password === SECRET}`);
      return { ok: true, unchanged: false };
    },
    launch: async (o) => {
      calls.push(`launch ${o.host} ${o.box} ${o.setup}`);
      return { ok: true };
    },
    installerOn: async () => true,
  });
  const tv = { id: "roku:X1", name: "Left TV", host: "192.168.1.77" };

  assert.deepEqual(await svc.deploy(tv), { ok: false, reason: "no-password", message: "Save the TV's developer password first." });
  await svc.setPassword(tv, SECRET);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await svc.status(tv), { developer: true, hasPassword: true, latest: "0.4.0" });
  assert.ok(!JSON.stringify(await svc.status(tv)).includes(SECRET), "the password never comes back");

  info = { developer: true, showing: { id: "837", name: "YouTube", home: false } };
  const busy = await svc.deploy(tv);
  assert.ok(!busy.ok && busy.reason === "in-use" && busy.message.includes("YouTube"));
  assert.deepEqual(calls, [], "nothing was sent to a TV in use");
  const forced = await svc.deploy(tv, { force: true });
  assert.deepEqual(forced, { ok: true, version: "0.4.0", unchanged: false, started: true });
  assert.deepEqual(calls, ["install 192.168.1.77 7 true", "launch 192.168.1.77 192.168.1.20:7210 code-for-192.168.1.77-Left TV"]);
  assert.equal((await svc.status(tv)).installed?.version, "0.4.0");

  info = { developer: false };
  assert.equal(((await svc.deploy(tv)) as { reason: string }).reason, "not-developer");
  info = undefined;
  assert.equal(((await svc.deploy(tv)) as { reason: string }).reason, "offline");
  info = { developer: true };
  release = { ...release, version: "0.5.0", file: "venuebox-roku-0.5.0.zip", minBoxVersion: "0.60.0" };
  assert.equal(((await svc.deploy(tv)) as { reason: string }).reason, "box-too-old");
  release = { ...release, minBoxVersion: "0.54.0" };
  served = Buffer.from("tampered");
  const tampered = await svc.deploy(tv);
  assert.ok(!tampered.ok && tampered.reason === "release", "a download that doesn't match its checksum is never installed");
  assert.equal(calls.length, 2);

  assert.ok(!lines.join("\n").includes(SECRET), "the password is never logged");
  assert.ok(readFileSync(file, "utf8").includes(SECRET), "it is kept in the box's own file");
  await svc.forget(tv.id);
  assert.deepEqual(store.get().tvs, {});
});

test("the developer-settings keys: the sequence in order, an extra Home from inside a channel, never on a TV in use unasked", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "roku-dev-"));
  let info: { developer: boolean; showing?: { id: string; name: string; home: boolean } } | undefined = { developer: false, showing: { id: "562859", name: "Roku Dynamic Menu", home: true } };
  const keys: string[] = [];
  let fail = false;
  const svc = new RokuAppService({
    store: new JsonStore<RokuDevFile>(path.join(dir, "roku-dev.json"), { tvs: {} }, 0o600),
    releases: new RokuReleases({ repo: "acme/roku", fetch: (async () => new Response("{}")) as typeof fetch }),
    boxVersion: "0.56.1",
    boxAddress: () => undefined,
    setupCode: () => "x",
    info: async () => info,
    key: async (_tv, k) => {
      if (fail) throw new Error("HTTP 403");
      keys.push(k);
    },
    keyGapMs: 0,
    log: createLogger("test", "error"),
  });
  const tv = { id: "roku:X1", name: "Left TV", host: "192.168.1.77" };
  assert.deepEqual(await svc.openDeveloper(tv), { ok: true });
  assert.deepEqual(keys, ["Home", "Home", "Home", "Up", "Up", "Right", "Left", "Right", "Left", "Right"]);

  keys.length = 0;
  info = { developer: false, showing: { id: "837", name: "YouTube", home: false } };
  const busy = await svc.openDeveloper(tv);
  assert.ok(!busy.ok && busy.reason === "in-use" && busy.message.includes("YouTube"));
  assert.deepEqual(keys, [], "no key reaches a TV in use");
  assert.deepEqual(await svc.openDeveloper(tv, { force: true }), { ok: true });
  assert.equal(keys.length, 11, "one Home to leave the channel, then the sequence");

  info = undefined;
  assert.equal(((await svc.openDeveloper(tv)) as { reason: string }).reason, "offline");
  info = { developer: false };
  fail = true;
  assert.equal(((await svc.openDeveloper(tv)) as { reason: string }).reason, "keys");
});
