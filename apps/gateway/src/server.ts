import { ADMIN_COOKIE, certNames, GATEWAY_PROOF_HEADER, tlsCovers, GUEST_COOKIE_PREFIX, MEMBER_COOKIE, MEMBER_TTL_MS, memberOfLink, safeEqual, SCREEN_COOKIE, signMember, signToken, verifyMember, STAFF_COOKIE, verifyScreen, STAFF_LINK_TTL_MS, STAFF_TTL_MS, verifyToken, type GatewayConfig, type GatewayGuest, type GatewayRoute, type Logger } from "@bargames/common";
import { GAMES_LINK_CSS, gamesLinkHtml, HEADERS, PATHS, SCENE_IDLE_PATH, SCENE_QR_PATH, sceneEtag, sceneForWire, themeToCss, venueOpen, type HoursMargin, type VenueContext } from "@bargames/sdk";
import httpProxy from "http-proxy";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { createSecureContext, type SecureContext } from "node:tls";
import type { Duplex } from "node:stream";
import { checkAccess, type AccessDecision } from "./ipgate.js";
import { PinLimiter } from "./pinLimit.js";
import { idleScene, qrPng, qrRequest } from "./scenes.js";
import { closedPage, hoursPage, hubPage, joinWifiPage, onSitePage, pinPage, roomLinkPage, simplePage } from "./pages.js";

const PIN_COOKIE = "bg_pin";
export { STAFF_COOKIE };

export interface GatewayDeps {
  config: () => GatewayConfig | undefined;
  /** Auto-detected venue ranges (public IPv4 /32, IPv6 /64). */
  detectedCidrs: () => string[];
  secret: string;
  /** Sent to core (only core) so it can trust this gateway's access decision. */
  coreToken: string;
  log: Logger;
  /** Wrong-PIN limits (tests pass their own). */
  pinLimiter?: PinLimiter;
  /**
   * Box HTTPS: the container's default gateway (Docker's bridge address, where the userland
   * proxy shows up). On the direct listeners a peer with it is never "local".
   */
  dockerGateway?: string;
}

/**
 * Which listener a request came in on. "tunnel" (7080): Cloudflare's tunnel and the box's
 * own Chromium, unchanged. "direct" (7081, the host's port 80) and "secure" (7443, the
 * host's 443): visitors straight from the network; CF-Connecting-IP means nothing there.
 */
export type Listener = "tunnel" | "direct" | "secure";
type ListenerRequest = IncomingMessage & { bgListener?: Listener };
const listenerOf = (req: IncomingMessage): Listener => (req as ListenerRequest).bgListener ?? "tunnel";
const isDirect = (req: IncomingMessage) => listenerOf(req) !== "tunnel";
/** Came over HTTPS: on 7443, or through the tunnel (Cloudflare's HTTPS) on 7080. */
export const isSecure = (req: IncomingMessage) => listenerOf(req) === "secure" || (listenerOf(req) === "tunnel" && Boolean(header(req, "cf-connecting-ip")));
const secureAttr = (req: IncomingMessage) => (isSecure(req) ? "; Secure" : "");

/** The 7080 server, plus the direct listeners (box HTTPS). Tests use it as the 7080 server. */
export type Gateway = Server & {
  direct: Server;
  secure: HttpsServer;
  /** Starts all three (ports 7080, 7081, 7443 in the box). */
  listenAll(ports: { tunnel: number; direct: number; secure: number }, host?: string): Promise<void>;
  closeAll(): void;
}

export function createGateway(d: GatewayDeps): Gateway {
  const proxy = httpProxy.createProxyServer({ xfwd: false, ws: true, proxyTimeout: 60_000 });
  const injecting = httpProxy.createProxyServer({ xfwd: false, selfHandleResponse: true, proxyTimeout: 60_000 });

  for (const p of [proxy, injecting]) {
    p.on("error", (err, _req, res) => {
      d.log.warn("proxy", "upstream error", { err: String(err) });
      if (res && "writeHead" in res && !res.headersSent) {
        (res as ServerResponse).writeHead(502, { "content-type": "text/html; charset=utf-8" });
        (res as ServerResponse).end(simplePage(d.config()?.venue, "Game is starting", "Give it a moment and refresh."));
      } else (res as Duplex | undefined)?.destroy?.();
    });
  }
  injecting.on("proxyReq", (proxyReq) => proxyReq.setHeader("accept-encoding", "identity"));
  // Path routing: the game's own redirects ("/admin") get its prefix back. http-proxy emits
  // proxyRes before it copies the headers, so changing them here is enough.
  proxy.on("proxyRes", (proxyRes, req) => prefixLocation(proxyRes, req));
  injecting.on("proxyRes", (proxyRes, req, res) => {
    prefixLocation(proxyRes, req);
    const type = String(proxyRes.headers["content-type"] ?? "");
    const headers = { ...proxyRes.headers };
    if (!type.includes("text/html")) {
      res.writeHead(proxyRes.statusCode ?? 502, headers);
      return void proxyRes.pipe(res);
    }
    const chunks: Buffer[] = [];
    proxyRes.on("data", (c: Buffer) => chunks.push(c));
    proxyRes.on("end", () => {
      // Games without the SDK can't place a games link themselves: add it to their landing page.
      const landing = new URL(req.url ?? "/", "http://x").pathname === "/";
      const ctx = landing ? (req as IncomingMessage & { bgContext?: VenueContext }).bgContext : undefined;
      const html = injectTheme(Buffer.concat(chunks).toString("utf8"), ctx);
      delete headers["content-length"];
      delete headers["content-encoding"];
      res.writeHead(proxyRes.statusCode ?? 200, headers);
      res.end(html);
    });
  });

  const pins = d.pinLimiter ?? new PinLimiter();
  const pinToken = (pin: string) => createHmac("sha256", d.secret).update(`pin:${pin}`).digest("base64url");

  function decide(req: IncomingMessage, cfg: GatewayConfig, route: GatewayRoute): AccessDecision {
    const direct = isDirect(req);
    const cfIp = direct ? undefined : header(req, "cf-connecting-ip");
    const decision = checkAccess(
      { cfIp, remote: req.socket.remoteAddress, direct, dockerGateway: d.dockerGateway },
      {
        venueCidrs: [...(cfg.access.autoVenueIp ? d.detectedCidrs() : []), ...cfg.access.venueCidrs],
        whitelist: cfg.access.whitelist,
        // Open mode lets anyone play; the admin stays behind its own "from outside" switch.
        open: Boolean(cfg.access.open) && route.kind !== "admin",
      },
    );
    // The admin UI has its own login; venues can open it to the internet.
    if (!decision.allowed && route.kind === "admin" && cfg.access.adminRemote) return { allowed: true, clientIp: decision.clientIp };
    return decision;
  }

  /**
   * Valid staff cookie: signed by this box, not expired, and issued after the last "sign
   * everyone out" (a password change). Tokens carry their expiry, so issued = expiry - TTL.
   */
  const isStaff = (req: IncomingMessage) => {
    const t = verifyToken(d.coreToken, "staff", readCookie(req.headers.cookie, STAFF_COOKIE));
    return Boolean(t && t.expiresAt - STAFF_TTL_MS >= (d.config()?.staffNotBefore ?? 0));
  };
  /** One-time sign-in links already used (nonce → expiry). */
  const usedLinks = new Map<string, number>();

  /**
   * GET /__bargames/staff?t=<link>&next=/admin: core signs the link for staff signed in to
   * the box admin; this sets the staff cookie for the venue's domain and goes on to `next`.
   */
  function handleStaff(req: IncomingMessage, res: ServerResponse, cfg: GatewayConfig, url: URL, route: GatewayRoute): void {
    const now = Date.now();
    for (const [n, exp] of usedLinks) if (exp < now) usedLinks.delete(n);
    const link = verifyToken(d.coreToken, "staff-link", url.searchParams.get("t") ?? undefined, now);
    if (!link || !link.nonce || usedLinks.has(link.nonce) || link.expiresAt - STAFF_LINK_TTL_MS < (cfg.staffNotBefore ?? 0)) {
      return send(res, 403, simplePage(cfg.venue, "Link expired", "This sign-in link has expired or was already used. Open it again from the box admin."));
    }
    usedLinks.set(link.nonce, link.expiresAt);
    const cookie = signToken(d.coreToken, "staff", now + STAFF_TTL_MS, randomBytes(8).toString("base64url"));
    const domain = cfg.domain && cfg.domain !== "localhost" ? `; Domain=${cfg.domain}` : "";
    res.writeHead(303, {
      location: underPrefix(route.path, safeReturn(url.searchParams.get("next"))),
      "cache-control": "no-store",
      "set-cookie": `${STAFF_COOKIE}=${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${STAFF_TTL_MS / 1000}${domain}${secureAttr(req)}`,
    });
    res.end();
    d.log.info("staff", "staff signed in to a game", { host: req.headers.host });
  }

  /**
   * Box 0.19.0: the guest behind a request to this app, if their cookie is signed by this box,
   * for this app, and the link is still on core's list (not revoked or expired).
   */
  const guestFor = (req: IncomingMessage, route: GatewayRoute, cfg: GatewayConfig | undefined = d.config()): GatewayGuest | undefined => {
    if (route.kind !== "game" || !route.gameId) return undefined;
    const t = verifyToken(d.coreToken, "guest", readCookie(req.headers.cookie, GUEST_COOKIE_PREFIX + route.gameId));
    const g = t && cfg?.guests?.find((x) => x.id === t.nonce);
    return g && g.gameId === route.gameId && g.expiresAt > Date.now() ? g : undefined;
  };

  /**
   * GET /__bargames/guest?t=<link>: a guest link from staff (or a guest host). Unlike staff
   * sign-in it can be opened again until it ends (a guest changing phones), and the cookie
   * only works for this app.
   */
  function handleGuest(req: IncomingMessage, res: ServerResponse, cfg: GatewayConfig, url: URL, route: GatewayRoute): void {
    const raw = url.searchParams.get("t") ?? undefined;
    const t = verifyToken(d.coreToken, "guest", raw);
    const g = t && cfg.guests?.find((x) => x.id === t.nonce && x.gameId === route.gameId);
    if (!t || !g || g.expiresAt <= Date.now()) {
      return send(res, 403, simplePage(cfg.venue, "Link ended", "This guest link has ended or was turned off. Ask the staff for a new one."));
    }
    const domain = cfg.domain && cfg.domain !== "localhost" ? `; Domain=${cfg.domain}` : "";
    const maxAge = Math.max(1, Math.floor((g.expiresAt - Date.now()) / 1000));
    res.writeHead(303, {
      location: underPrefix(route.path, safeReturn(g.landing)),
      "cache-control": "no-store",
      "set-cookie": `${GUEST_COOKIE_PREFIX}${route.gameId}=${raw}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${domain}${secureAttr(req)}`,
    });
    res.end();
    d.log.info("guest", "guest link opened", { gameId: route.gameId, role: g.role });
  }

  /** At the venue: its network, its public address, or a whitelisted one (not open mode, not the PIN). */
  const onSite = (decision: AccessDecision): boolean => decision.reason === "local" || decision.reason === "venue-ip" || decision.reason === "whitelist";

  /**
   * Box 0.33.0: an app the venue keeps for people who are there (a check-in kiosk), even
   * when everything else is open to the internet. Staff and guest hosts still get in.
   */
  const onSiteOk = (req: IncomingMessage, cfg: GatewayConfig, decision: AccessDecision, route: GatewayRoute): boolean =>
    !route.onSite || onSite(decision) || isStaff(req) || Boolean(guestFor(req, route, cfg));
  /** Box 0.35.0: outside business hours (none set: always open). */
  const closedNow = (cfg: GatewayConfig, margin?: HoursMargin): boolean => {
    const s = venueOpen(cfg.venue, Date.now(), margin);
    return s.known && !s.open;
  };
  const hoursOk = (req: IncomingMessage, cfg: GatewayConfig, route: GatewayRoute): boolean =>
    !route.openHoursOnly || isStaff(req) || Boolean(guestFor(req, route, cfg)) || !closedNow(cfg, route.hoursMargin);

  /**
   * Box 0.33.0, GET /__bargames/member: ?t=<link> (from core, good once) makes this browser
   * the member's; ?out=1 forgets it; neither says how to become a member. &next=/path.
   */
  function handleMember(req: IncomingMessage, res: ServerResponse, cfg: GatewayConfig, url: URL, route: GatewayRoute): void {
    const domain = cfg.domain && cfg.domain !== "localhost" ? `; Domain=${cfg.domain}` : "";
    const secure = secureAttr(req);
    const location = underPrefix(route.path, safeReturn(url.searchParams.get("next")));
    if (url.searchParams.get("out")) {
      res.writeHead(303, { location, "cache-control": "no-store", "set-cookie": `${MEMBER_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${domain}${secure}` });
      return void res.end();
    }
    const raw = url.searchParams.get("t") ?? undefined;
    if (!raw) return send(res, 200, simplePage(cfg.venue, "Members", `Check in at ${cfg.venue.name}, then scan the code the check-in screen shows you. That makes this phone yours here.`));
    const now = Date.now();
    for (const [n, exp] of usedLinks) if (exp < now) usedLinks.delete(n);
    const link = memberOfLink(d.coreToken, raw, now);
    if (!link || usedLinks.has(link.nonce)) return send(res, 403, simplePage(cfg.venue, "Link expired", "This link has expired or was already used. Check in again for a new one."));
    usedLinks.set(link.nonce, link.expiresAt);
    res.writeHead(303, {
      location,
      "cache-control": "no-store",
      "set-cookie": `${MEMBER_COOKIE}=${signMember(d.coreToken, link.memberId, now + MEMBER_TTL_MS)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MEMBER_TTL_MS / 1000}${domain}${secure}`,
    });
    res.end();
    d.log.info("member", "member link opened", { member: link.memberId });
  }

  function pinOk(req: IncomingMessage, cfg: GatewayConfig, decision: AccessDecision, route: GatewayRoute): boolean {
    if (!cfg.access.pinEnabled || decision.reason === "local" || route.kind === "admin" || isStaff(req) || guestFor(req, route, cfg)) return true;
    return readCookie(req.headers.cookie, PIN_COOKIE) === pinToken(cfg.access.pin);
  }

  function prepare(req: IncomingMessage, decision: AccessDecision, route: GatewayRoute): void {
    for (const h of [...Object.values(HEADERS), GATEWAY_PROOF_HEADER, "x-forwarded-prefix"]) delete req.headers[h];
    const prefix = (req as PrefixedRequest).bgPrefix;
    if (prefix) req.headers["x-forwarded-prefix"] = prefix;
    if (route.kind === "admin") req.headers[GATEWAY_PROOF_HEADER] = d.coreToken;
    req.headers[HEADERS.via] = "1";
    // Staff: the game hears "staff", never the cookie (a game could replay it elsewhere).
    if (isStaff(req)) req.headers[HEADERS.staff] = "1";
    // Box 0.19.0: a guest is told apart from staff, and only for the app their link is for.
    const guest = guestFor(req, route);
    if (guest) {
      req.headers[HEADERS.guest] = guest.id;
      req.headers[HEADERS.guestRole] = guest.role;
      req.headers[HEADERS.guestName] = encodeURIComponent(guest.label);
    }
    // Box 0.31.0: one of the box's own screens (its broker-signed cookie), for every app.
    const screen = verifyScreen(d.config()?.screenKey, readCookie(req.headers.cookie, SCREEN_COOKIE));
    if (screen) {
      req.headers[HEADERS.screen] = screen.id;
      req.headers[HEADERS.screenName] = encodeURIComponent(screen.name);
      req.headers[HEADERS.screenTouch] = screen.touch ? "1" : "0";
      // Box 0.38.0: the view staff put on this screen, told only to the app it belongs to.
      if (screen.view && route.gameId === screen.view.app) req.headers[HEADERS.screenView] = screen.view.id;
    }
    // Box 0.33.0: the member whose browser this is: only the id. And whether they're at the venue.
    const member = verifyMember(d.coreToken, readCookie(req.headers.cookie, MEMBER_COOKIE));
    if (member) req.headers[HEADERS.member] = member;
    req.headers[HEADERS.onSite] = onSite(decision) ? "1" : "0";
    // Games never see the box admin's session either (it's scoped to /admin, but be sure),
    // nor any guest cookie (theirs could be replayed; another app's is none of their business).
    const base = route.kind === "admin" ? withoutCookie(req.headers.cookie, STAFF_COOKIE) : withoutCookie(withoutCookie(req.headers.cookie, STAFF_COOKIE), ADMIN_COOKIE);
    const cookies = withoutGuestCookies(withoutCookie(withoutCookie(base, SCREEN_COOKIE), MEMBER_COOKIE));
    if (cookies) req.headers.cookie = cookies;
    else delete req.headers.cookie;
    // Box 0.19.3: the admin session can also come as a header (browsers that drop the cookie); games never get it.
    if (route.kind !== "admin") delete req.headers["x-bargames-admin-session"];
    if (decision.clientIp) req.headers[HEADERS.clientIp] = decision.clientIp;
    if (decision.reason) req.headers[HEADERS.access] = decision.reason;
    req.headers["x-forwarded-proto"] = isSecure(req) ? "https" : "http";
    req.headers["x-forwarded-for"] = decision.clientIp ?? "";
    req.headers["x-forwarded-host"] = req.headers.host ?? "";
  }

  /**
   * Box HTTPS: the certificate from core's config, as a TLS context for 7443 and its names
   * for 7081's redirects. Rebuilt only when its id changes.
   */
  let tlsLoaded: { id: string; ctx?: SecureContext; names: string[] } | undefined;
  const currentTls = (): { ctx?: SecureContext; names: string[] } | undefined => {
    const t = d.config()?.tls;
    if (!t) return (tlsLoaded = undefined);
    if (tlsLoaded?.id !== t.id) {
      try {
        tlsLoaded = { id: t.id, ctx: createSecureContext({ cert: t.cert, key: t.key }), names: certNames(t.cert) };
        d.log.info("tls", "certificate loaded", { names: tlsLoaded.names });
      } catch (err) {
        // Never the key or the certificate in the log: only that it didn't load.
        tlsLoaded = { id: t.id, names: [] };
        d.log.warn("tls", "certificate couldn't be loaded", { err: (err as Error).message?.slice(0, 120) });
      }
    }
    return tlsLoaded.ctx ? tlsLoaded : undefined;
  };

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const cfg = d.config();
    // Direct listeners: CF-Connecting-IP is anyone's to send there, so it's gone before anything reads it.
    if (isDirect(req)) delete req.headers["cf-connecting-ip"];
    // The container's own health check (compose; bgctl self-update waits on it). Loopback
    // only, so it's never a public path and never shadows a game's. 7080 only.
    if (req.url === GATEWAY_HEALTH_PATH && listenerOf(req) === "tunnel" && isLoopback(req.socket.remoteAddress)) return send(res, cfg ? 200 : 503, JSON.stringify({ ok: Boolean(cfg) }), "application/json");
    // 7081: a name the certificate covers goes to HTTPS; the bare IP and .local names stay on HTTP (first-run setup).
    if (listenerOf(req) === "direct") {
      const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
      const tls = host && currentTls();
      if (tls && tlsCovers(tls.names, host)) {
        res.writeHead(308, { location: `https://${host}${(req.url ?? "/").startsWith("/") ? req.url : "/"}`, "cache-control": "no-store" });
        return void res.end();
      }
    }
    if (!cfg) return send(res, 503, simplePage(undefined, "Starting up", "The game box is starting. Try again in a moment."));
    const route = findRoute(cfg, req) ?? lanRoute(cfg, req, d.dockerGateway) ?? consoleRoute(cfg, req, d.dockerGateway);
    if (!route) return send(res, 404, simplePage(cfg.venue, "Not found", "There's nothing at this address."));
    const asked = req.url ?? "/";
    if (route.redirectTo) {
      // A game's old subdomain, after it moved to a path on the venue's hostname.
      res.writeHead(301, { location: route.redirectTo + (asked.startsWith("/") ? asked : "/"), "cache-control": "no-store" });
      return void res.end();
    }
    if (route.path) {
      const r = stripPrefix(route.path, asked);
      if (r.redirect) {
        res.writeHead(302, { location: r.redirect, "cache-control": "no-store" });
        return void res.end();
      }
      req.url = r.url;
      (req as PrefixedRequest).bgPrefix = route.path;
    }
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname.startsWith("/internal")) return send(res, 404, simplePage(cfg.venue, "Not found", ""));

    const decision = decide(req, cfg, route);
    if (!decision.allowed) return send(res, 403, joinWifiPage(cfg.venue));

    // Box 0.54.0, native scenes: QR pictures and the idle screen as a scene, for TV apps that
    // draw pages themselves. Public things (a QR of a text the asker gave; what the idle TVs
    // show), behind the venue's access rules above.
    if (req.method === "GET" && url.pathname === SCENE_QR_PATH) {
      const q = qrRequest(url);
      if (!q) return send(res, 400, JSON.stringify({ error: "d: the text, up to 500 characters" }), "application/json");
      const png = await qrPng(q.text, q.size).catch(() => undefined);
      if (!png) return send(res, 400, JSON.stringify({ error: "that text doesn't fit a QR code" }), "application/json");
      res.writeHead(200, { "content-type": "image/png", "content-length": png.length, "cache-control": "public, max-age=86400" });
      return void res.end(png);
    }
    // The idle scene carries the Wi-Fi code, as the idle TVs do: only for the venue's own network.
    if (req.method === "GET" && url.pathname === SCENE_IDLE_PATH && route.kind !== "admin" && decision.reason === "local") {
      const doc = idleScene(cfg.venue);
      const tag = sceneEtag(doc);
      if (header(req, "if-none-match") === tag) {
        res.writeHead(304, { etag: tag, "cache-control": "no-cache" });
        return void res.end();
      }
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", etag: tag, "cache-control": "no-cache" });
      return void res.end(JSON.stringify(sceneForWire(doc)));
    }

    // The announcement and countdown only: idle TV pages (a data: page, so CORS) follow it.
    // Public text, so no PIN; still behind the venue's access rules above.
    if (url.pathname === PATHS.live && req.method === "GET") {
      return held(req, res, url, () => { const v = d.config()?.venue; return v ? { announcement: v.announcement ?? null, countdown: v.countdown ?? null } : undefined; }, { "access-control-allow-origin": "*", "access-control-expose-headers": "x-bargames-etag, x-bargames-wait" });
    }

    if (url.pathname === PATHS.pin && req.method === "POST") return handlePin(req, res, cfg, decision);
    if (url.pathname === PATHS.staff && req.method === "GET" && route.kind === "game") return handleStaff(req, res, cfg, url, route);
    if (url.pathname === PATHS.guest && req.method === "GET" && route.kind === "game") return handleGuest(req, res, cfg, url, route);
    if (url.pathname === PATHS.member && req.method === "GET" && route.kind !== "admin") return handleMember(req, res, cfg, url, route);
    // Box 0.33.0: an on-site-only app, asked for from somewhere else.
    if (!onSiteOk(req, cfg, decision, route)) return send(res, 403, onSitePage(cfg.venue, ctx0(cfg, route)));
    // Box 0.35.0: an app that's only on during business hours, outside them.
    if (!hoursOk(req, cfg, route)) return send(res, 403, hoursPage(cfg.venue, ctx0(cfg, route), venueOpen(cfg.venue, Date.now(), route.hoursMargin).opensAt));
    if (!pinOk(req, cfg, decision, route)) {
      if (req.method !== "GET") return send(res, 401, JSON.stringify({ error: "venue PIN required" }), "application/json");
      return send(res, 401, pinPage(cfg.venue, (route.path ?? "") + url.pathname + url.search));
    }

    const ctx: VenueContext | undefined = cfg.contexts[route.gameId ?? "_hub"];
    if (url.pathname === PATHS.venue && ctx) {
      // SDK 0.11.0: ?wait=<etag> is held until the context changes (or 25 s), so pages
      // hear about an announcement in seconds instead of polling.
      const key = route.gameId ?? "_hub";
      return held(req, res, url, () => d.config()?.contexts[key], {});
    }
    if (url.pathname === PATHS.themeCss && ctx) return send(res, 200, themeToCss(ctx.game.theme), "text/css");

    if (route.kind === "hub") {
      if (cfg.setupRequired) {
        if (decision.reason !== "local") return send(res, 503, simplePage(cfg.venue, "Not set up yet", "This game box hasn't been set up. Staff: open it from the venue network."));
        res.writeHead(302, { location: cfg.adminUrl, "cache-control": "no-store" });
        return void res.end();
      }
      // Box 0.15.6: a short room link, play.venue/AB12, goes straight to that room's join page.
      // Game paths (/bingo) and /admin are routed before this, so they always win.
      const short = /^\/([A-Za-z0-9]{3,8})\/?$/.exec(url.pathname);
      if (short && req.method === "GET") {
        const code = short[1].toUpperCase();
        const matches = cfg.hub.games
          .filter((g) => g.enabled)
          .flatMap((g) => (g.rooms ?? []).filter((r) => r.code.toUpperCase() === code && r.joinUrl).map((r) => ({ game: g, joinUrl: r.joinUrl! })));
        if (matches.length === 1) {
          res.writeHead(302, { location: matches[0].joinUrl, "cache-control": "no-store" });
          return void res.end();
        }
        return send(res, matches.length ? 200 : 404, roomLinkPage(cfg.venue, code, matches));
      }
      // Box 0.29.5: staff (the box's staff cookie) also get a link back to the box admin. Guests never see it.
      return send(res, 200, hubPage(cfg.venue, isStaff(req) ? cfg.hub.games : cfg.hub.games.filter((g) => (!g.onSite || onSite(decision)) && (!g.openHoursOnly || !closedNow(cfg, g.hoursMargin))), isStaff(req) ? cfg.adminUrl : undefined));
    }
    if (!route.enabled) return send(res, 503, closedPage(cfg.venue, ctx?.game.displayName ?? "This game", cfg.venue.playUrl));
    if (!route.target) return send(res, 502, simplePage(cfg.venue, "Misconfigured", "No upstream for this address."));

    prepare(req, decision, route);
    if (route.injectTheme) (req as IncomingMessage & { bgContext?: VenueContext }).bgContext = ctx;
    (route.injectTheme ? injecting : proxy).web(req, res, { target: route.target });
  }

  /**
   * Answers `read()` as JSON with an etag; with ?wait=<that etag> the answer is held until
   * it changes (checked every second, as config refreshes) or 25 s pass.
   */
  async function held(req: IncomingMessage, res: ServerResponse, url: URL, read: () => unknown, headers: Record<string, string>): Promise<void> {
    const wait = url.searchParams.get("wait");
    let body = read();
    if (body === undefined) return send(res, 404, "{}", "application/json");
    if (wait && contentTag(body) === wait) {
      let gone = false;
      res.on("close", () => (gone = true));
      const until = Date.now() + 25_000;
      while (!gone && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 1000));
        body = read() ?? body;
        if (contentTag(body) !== wait) break;
      }
      if (gone) return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-bargames-etag": contentTag(body), "x-bargames-wait": "1", ...headers });
    res.end(JSON.stringify(body));
  }

  async function handlePin(req: IncomingMessage, res: ServerResponse, cfg: GatewayConfig, decision: AccessDecision): Promise<void> {
    const form = new URLSearchParams(await readBody(req, 4096));
    const to = safeReturn(form.get("to"));
    const ip = decision.clientIp ?? req.socket.remoteAddress ?? "unknown";
    if (!pins.allowed(ip, decision.reason)) {
      d.log.warn("pin", "PIN entry locked for a client", { reason: decision.reason });
      return send(res, 429, pinPage(cfg.venue, to, "locked"));
    }
    if (!cfg.access.pinEnabled || !safeEqual(form.get("pin") ?? "", cfg.access.pin)) {
      if (cfg.access.pinEnabled) pins.failed(ip, decision.reason);
      return send(res, 401, pinPage(cfg.venue, to, true));
    }
    pins.succeeded(ip);
    const domain = cfg.domain && cfg.domain !== "localhost" ? `; Domain=${cfg.domain}` : "";
    res.writeHead(303, {
      location: to,
      "set-cookie": `${PIN_COOKIE}=${pinToken(cfg.access.pin)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${domain}${secureAttr(req)}`,
    });
    res.end();
  }

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (isDirect(req)) delete req.headers["cf-connecting-ip"];
    const cfg = d.config();
    const route = cfg && (findRoute(cfg, req) ?? consoleRoute(cfg, req, d.dockerGateway));
    if (!cfg || !route || route.kind !== "game" || !route.enabled || !route.target || route.redirectTo) return void socket.destroy();
    if (route.path) {
      const r = stripPrefix(route.path, req.url ?? "/");
      if (!r.url) return void socket.destroy();
      req.url = r.url;
      (req as PrefixedRequest).bgPrefix = route.path;
    }
    const decision = decide(req, cfg, route);
    if (!decision.allowed || !pinOk(req, cfg, decision, route) || !onSiteOk(req, cfg, decision, route) || !hoursOk(req, cfg, route)) return void socket.destroy();
    prepare(req, decision, route);
    proxy.ws(req, socket, head, { target: route.target });
  }

  const onRequest = (listener: Listener) => (req: IncomingMessage, res: ServerResponse) => {
    (req as ListenerRequest).bgListener = listener;
    handle(req, res).catch((err) => {
      d.log.error("http", "handler failed", { err: String(err) });
      if (!res.headersSent) send(res, 500, simplePage(d.config()?.venue, "Something went wrong", "Please try again."));
    });
  };
  const onUpgrade = (listener: Listener) => (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    (req as ListenerRequest).bgListener = listener;
    upgrade(req, socket, head);
  };
  const server = createServer(onRequest("tunnel"));
  server.on("upgrade", onUpgrade("tunnel"));
  const direct = createServer(onRequest("direct"));
  direct.on("upgrade", onUpgrade("direct"));
  // No certificate: the handshake fails and the listener stays up. A new one applies at once.
  const secure = createHttpsServer(
    {
      SNICallback: (_name, cb) => {
        const t = currentTls();
        if (t?.ctx) cb(null, t.ctx);
        else cb(new Error("no certificate"), undefined);
      },
    },
    onRequest("secure"),
  );
  secure.on("upgrade", onUpgrade("secure"));
  secure.on("tlsClientError", () => undefined);
  const listenOne = (srv: Server | HttpsServer, port: number, host?: string) =>
    new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(port, host, () => {
        srv.off("error", reject);
        resolve();
      });
    });
  return Object.assign(server, {
    direct,
    secure,
    listenAll: async (ports: { tunnel: number; direct: number; secure: number }, host?: string) => {
      await listenOne(server, ports.tunnel, host);
      await listenOne(direct, ports.direct, host);
      await listenOne(secure, ports.secure, host);
    },
    closeAll: () => {
      for (const srv of [server, direct, secure]) {
        srv.close();
        srv.closeAllConnections?.();
      }
    },
  });
}

/**
 * For games without the SDK (level 0): the venue theme on every page and, on the landing
 * page only (pass its context), the "← All games" link at the end of the body.
 */
export function injectTheme(html: string, landingCtx?: VenueContext): string {
  const tag = `<link rel="stylesheet" href="${PATHS.themeCss}" data-bargames>`;
  const i = html.search(/<\/head>/i);
  let out = i >= 0 ? html.slice(0, i) + tag + html.slice(i) : tag + html;
  const link = landingCtx ? gamesLinkHtml(landingCtx) : "";
  if (link) {
    const nav = `<style data-bargames>${GAMES_LINK_CSS}</style><nav class="bargames-games-link" aria-label="Venue games">${link}</nav>`;
    const j = out.search(/<\/body>/i);
    out = j >= 0 ? out.slice(0, j) + nav + out.slice(j) : out + nav;
  }
  return out;
}

type PrefixedRequest = IncomingMessage & { bgPrefix?: string };

/** Answered only to the gateway's own container: 200 once it has its routes from core. */
export const GATEWAY_HEALTH_PATH = "/__bargames/gateway-health";
const isLoopback = (ip: string | undefined) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";

/** A short tag of a JSON body, ignoring generatedAt (it changes on every config refresh). */
export function contentTag(body: unknown): string {
  const text = JSON.stringify(body, (k, v) => (k === "generatedAt" ? undefined : v));
  return createHash("sha1").update(text).digest("base64url").slice(0, 16);
}

/** "/bingo/x?y" under "/bingo" → "/x?y"; "/bingo?y" → redirect to "/bingo/?y". */
export function stripPrefix(prefix: string, asked: string): { url?: string; redirect?: string } {
  const q = asked.indexOf("?");
  const path = q < 0 ? asked : asked.slice(0, q);
  const query = q < 0 ? "" : asked.slice(q);
  if (path === prefix) return { redirect: `${prefix}/${query}` };
  return path.startsWith(`${prefix}/`) ? { url: asked.slice(prefix.length) } : {};
}

/** A game's own path with its prefix ("/admin" → "/menu/admin"); already prefixed paths stay. */
function underPrefix(prefix: string | undefined, p: string): string {
  return !prefix || p === prefix || p.startsWith(`${prefix}/`) ? p : prefix + p;
}

/** A redirect from a path-routed game to one of its own paths gets the prefix back. */
function prefixLocation(proxyRes: IncomingMessage, req: IncomingMessage): void {
  const prefix = (req as PrefixedRequest).bgPrefix;
  const loc = proxyRes.headers.location;
  if (!prefix || typeof loc !== "string" || !loc.startsWith("/") || loc.startsWith("//")) return;
  if (loc === prefix || loc.startsWith(`${prefix}/`)) return;
  proxyRes.headers.location = prefix + loc;
}

/** The app's name, for pages about it. */
function ctx0(cfg: GatewayConfig, route: GatewayRoute): string {
  return cfg.contexts[route.gameId ?? "_hub"]?.game.displayName ?? "This page";
}

function findRoute(cfg: GatewayConfig, req: IncomingMessage): GatewayRoute | undefined {
  const host = (req.headers.host ?? "").toLowerCase().replace(/:\d+$/, "");
  const path = (req.url ?? "/").split("?")[0];
  // A game under a path on this hostname first, then the hostname itself (the games list).
  return (
    cfg.routes.find((r) => r.host === host && r.path && (path === r.path || path.startsWith(`${r.path}/`))) ??
    cfg.routes.find((r) => r.host === host && !r.path)
  );
}

/**
 * Out of the box (no domain, no DNS) staff reach the box by IP or LAN name, e.g.
 * http://192.168.77.13/. Any hostname we don't serve, asked from the LAN, gets the
 * admin console: first-run setup, then login. Never via the tunnel.
 */
function consoleRoute(cfg: GatewayConfig, req: IncomingMessage, dockerGateway?: string): GatewayRoute | undefined {
  const admin = cfg.routes.find((r) => r.kind === "admin" && !r.redirectTo);
  if (!admin) return undefined;
  const direct = isDirect(req);
  const local = checkAccess({ cfIp: direct ? undefined : header(req, "cf-connecting-ip"), remote: req.socket.remoteAddress, direct, dockerGateway }, { venueCidrs: [], whitelist: [] });
  if (local.reason !== "local") return undefined;
  // By IP the admin answers at the root, and at /admin too (the address staff learn).
  const p = (req.url ?? "/").split("?")[0];
  const { path: _p, redirectTo: _r, ...rest } = admin;
  return p === "/admin" || p.startsWith("/admin/") ? { ...rest, host: "", path: "/admin" } : { ...rest, host: "" };
}

/**
 * Box 0.54.0: a TV app on the venue's network that draws scenes itself (a Roku) asks by the
 * box's IP address, where no hostname says which app it wants. For those, a GET straight
 * from the LAN to an app's own path ("/menu/tv.json"), to a box QR picture or to the idle
 * scene finds its route by the path alone. Plain HTTP only (port 80), never the tunnel, and
 * the route's own rules (on, at the venue, open hours) still apply after this.
 */
export function lanRoute(cfg: GatewayConfig, req: IncomingMessage, dockerGateway?: string): GatewayRoute | undefined {
  if (listenerOf(req) !== "direct" || (req.method !== "GET" && req.method !== "HEAD")) return undefined;
  const local = checkAccess({ cfIp: undefined, remote: req.socket.remoteAddress, direct: true, dockerGateway }, { venueCidrs: [], whitelist: [] });
  if (local.reason !== "local") return undefined;
  const path = (req.url ?? "/").split("?")[0];
  if (path === SCENE_QR_PATH || path === SCENE_IDLE_PATH) {
    const hub = cfg.routes.find((r) => r.kind === "hub" && !r.path && !r.redirectTo);
    return hub && { ...hub, host: "" };
  }
  const game = cfg.routes.find((r) => r.kind === "game" && r.path && !r.redirectTo && path.startsWith(`${r.path}/`));
  return game && { ...game, host: "" };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function send(res: ServerResponse, status: number, body: string, type = "text/html"): void {
  res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
  res.end(body);
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return undefined;
}

async function readBody(req: IncomingMessage, max: number): Promise<string> {
  let body = "";
  for await (const c of req) {
    body += c;
    if (body.length > max) break;
  }
  return body;
}

/** Only same-site relative paths, so the PIN form can't be used as an open redirect. */
/** The cookie header without one cookie ("" when nothing is left). */
function withoutCookie(header: string | undefined, name: string): string {
  return (header ?? "")
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && c.split("=")[0] !== name)
    .join("; ");
}

function withoutGuestCookies(header: string): string {
  return header
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && !c.startsWith(GUEST_COOKIE_PREFIX))
    .join("; ");
}

function safeReturn(to: string | null): string {
  return to && to.startsWith("/") && !to.startsWith("//") ? to : "/";
}
