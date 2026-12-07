import os from "node:os";
import { BOOT_WINDOW_SEC } from "./startup.js";
import { installCrashHandlers, createLogger } from "@bargames/common";
import { createApp } from "./app.js";
import { AdminAuth } from "./auth.js";
import { CloudflareService } from "./cloudflare/service.js";
import { BOX_VERSION, config } from "./config.js";
import { EventBus } from "./events.js";
import { GameRegistry } from "./games.js";
import { publicUrl } from "./hostnames.js";
import { DockerRuntime } from "./runtime/docker.js";
import { NoopRuntime, type GameRuntime } from "./runtime/types.js";
import { openState } from "./state.js";
import { TlsService } from "./tls.js";
import path from "node:path";
import { allHosts, gamePath, gameUrl } from "./venue.js";

const log = createLogger("core");
installCrashHandlers(log);
const state = openState(config.dataDir);
const games = new GameRegistry(state.games);
const bus = new EventBus(200, (sink, err) => log.warn("events", "sink failed", { sink, err: String(err) }));
bus.subscribe((evt) => log.info("events", evt.type, { game: evt.gameId, room: evt.roomCode }));

const runtime: GameRuntime =
  config.runtime === "docker"
    ? new DockerRuntime(config.dockerUrl, {
        coreUrl: config.internalUrl,
        hostCoreUrl: config.hostCoreUrl,
        attach: config.attachContainers,
        publicUrlFor: (g) => gameUrl(state.venue.get(), g),
        basePathFor: (g) => gamePath(g),
        secretsFor: (id) => state.appSecrets.get()[id] ?? {},
        log,
        tunnel: { image: config.tunnel.image, network: config.tunnel.network },
      })
    : new NoopRuntime();

const cloudflare = new CloudflareService({
  store: state.cloudflare,
  connector: runtime as DockerRuntime | NoopRuntime,
  desiredHosts: () => allHosts(state.venue.get(), games.list()),
  tunnelName: () => `bargames-${state.venue.get().slug}-${config.boxId}`,
  origin: config.tunnel.origin,
  log,
});

// Box HTTPS (docs/HTTPS.md): the certificate the gateway serves on port 443.
const tls = new TlsService({
  file: path.join(config.dataDir, "tls.json"),
  wanted: () => allHosts(state.venue.get(), games.list()),
  cloudflare: () => state.cloudflare.get(),
  directoryUrl: process.env.ACME_DIRECTORY || undefined,
  log,
  onChange: () => (app.locals.refreshBoxAttention as (() => void) | undefined)?.(),
});

const app = createApp({
  state,
  games,
  runtime,
  bus,
  auth: new AdminAuth(state.auth, config.sessionSecret),
  cloudflare,
  tls,
  log,
  config: { ...config, boxVersion: BOX_VERSION },
});

app.listen(config.port, () => {
  log.info("boot", "listening", { port: config.port, runtime: runtime.kind, dataDir: config.dataDir });
  cloudflare.start();
  tls.start();
  (app.locals.tvWatch as { start(): void }).start();
  (app.locals.videoWatch as { start(): void }).start();
  (app.locals.videoAfter as { start(): void }).start();
  (app.locals.roomCache as { start(): void }).start();
  (app.locals.updates as { start(): void }).start();
  // TV startup choices: only when the machine itself just booted, never on a core restart (deploys).
  if (os.uptime() < BOOT_WINDOW_SEC) {
    log.info("boot", "box just booted: applying TV startup choices", { uptimeSec: Math.round(os.uptime()) });
    setTimeout(() => (app.locals.startup as { start(): void }).start(), 15_000).unref();
  }
  // Bring enabled games, apps and integrations back after a reboot.
  for (const g of games.all().filter((g) => g.enabled)) {
    runtime.ensureRunning(g).catch((err) => log.error("runtime", "failed to start game", { game: g.id, err: String(err) }));
  }
});
