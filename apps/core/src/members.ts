// Box 0.33.0 (SDK 0.22.0): venue members in core.
//
// The rules live in the SDK's MemberBook (packages/sdk/src/members.ts), so the mock box
// behaves the same. This file keeps the book on disk (data/core/members.json, owner-only),
// and gives it to:
//   - apps whose manifest says "members": { "manage": true } AND the venue approved
//     (InstalledGame.membersApproved): /internal/members/*  (bg.members)
//   - apps and games with "members": { "read": true }: /internal/members/public (bg.member)
//   - apps with "members": { "lookup": true } AND the venue approved (InstalledGame.lookupApproved,
//     box 0.53.0): /internal/members/lookup, one member by phone or email, a display name only
//   - integrations the venue gave the "members" permission (POS connectors):
//     /internal/integration/members/*, and "member" messages on their stream
//   - the box admin: /api/members/*
//
// Phone numbers and emails are never logged; log lines carry member ids.

import { MEMBER_LINK_TTL_MS, signToken, type JsonStore, type Logger } from "@bargames/common";
import {
  checkPin,
  hashPin,
  LookupLimiter,
  INTEGRATION_PATHS,
  isMemberId,
  maskEmail,
  maskPhone,
  MEMBER_PATHS,
  MemberBook,
  MemberError,
  memberView,
  PATHS,
  displayName,
  type Member,
  type MemberChange,
  type MemberView,
  visitTime,
} from "@bargames/sdk";
import type { Express, Request, RequestHandler, Response } from "express";
import { randomBytes } from "node:crypto";
import { HttpError } from "./games.js";
import type { InstalledGame } from "./state.js";

export interface MembersDeps {
  store: JsonStore<{ members: Member[] }>;
  /** The app or game behind a request's token (401 otherwise). */
  gameAuth: (req: Request) => InstalledGame;
  /** The integration behind a request's token, with the "members" permission (401/403 otherwise). */
  integrationAuth: (req: Request) => InstalledGame;
  /** Tells integrations with "members" about a change. */
  notify: (change: "created" | "updated" | "visit" | "points" | "removed", memberId: string, visit?: number) => void;
  /** When the venue's day began (4 AM local): "checked in recently" counts from here. */
  daySince: () => Date;
  /** An app's public address (the member link is opened there). */
  publicUrl: (game: InstalledGame) => string | undefined;
  gatewayToken: string;
  log: Logger;
}

const h =
  (fn: (req: Request, res: Response) => unknown): RequestHandler =>
  (req, res, next) =>
    new Promise((resolve) => resolve(fn(req, res))).catch((err) => next(err instanceof MemberError ? new HttpError(err.status, err.message) : err));

const PIN_TRIES = 5;
const PIN_LOCK_MS = 15 * 60_000;

/** A member for the admin's list: contact masked until staff ask to see it. */
export function adminRow(m: Member) {
  const v = memberView(m);
  const { phone, email, ...rest } = v;
  return { ...rest, displayName: displayName(m), ...(phone ? { phoneMasked: maskPhone(phone) } : {}), ...(email ? { emailMasked: maskEmail(email) } : {}) };
}

export class Members {
  readonly book: MemberBook;
  private pinFails = new Map<string, { n: number; until: number }>();
  private lookups = new LookupLimiter();

  constructor(private readonly d: MembersDeps) {
    this.book = new MemberBook(d.store.get(), (c) => this.changed(c));
  }

  private changed(c: MemberChange): void {
    void this.d.store.set(this.book.toJSON()).catch((err: Error) => this.d.log.error("members", "save failed", { err: err.message }));
    if (c.type === "removed") this.d.notify("removed", c.memberId);
    else this.d.notify(c.type, c.member.id, c.type === "visit" ? c.visit : undefined);
  }

  /** Throws 429 while a member's PIN is locked; counts a wrong guess; clears on a right one. */
  async pinOk(m: Member, pin: unknown, now = Date.now()): Promise<boolean> {
    const f = this.pinFails.get(m.id);
    if (f && f.n >= PIN_TRIES && now < f.until) throw new HttpError(429, "Too many wrong PINs. Try again in a few minutes, or ask the staff.");
    if (await checkPin(m.pin, pin)) {
      this.pinFails.delete(m.id);
      return true;
    }
    const n = f && now < f.until ? f.n + 1 : 1;
    this.pinFails.set(m.id, { n, until: now + PIN_LOCK_MS });
    if (n === PIN_TRIES) this.d.log.warn("members", "PIN locked after wrong guesses", { member: m.id });
    return false;
  }

  /** A check-in. A member with a PIN needs it (or staff's override), so a number alone isn't enough. */
  async visit(id: string, body: { pin?: unknown; override?: unknown; at?: unknown }): Promise<{ member: MemberView; visit: number }> {
    const m = this.book.get(id);
    if (!m) throw new HttpError(404, "no such member");
    if (m.pin && body?.override !== true) {
      if (body?.pin === undefined || body.pin === "") throw new HttpError(401, "This member has a PIN.");
      if (!(await this.pinOk(m, body.pin))) throw new HttpError(403, "Wrong PIN.");
    }
    const after = this.book.recordVisit(id, visitTime(body?.at));
    return { member: memberView(after), visit: after.visitCount };
  }

  /** A one-time link that makes the browser that opens it this member's (10 minutes). */
  linkFor(game: InstalledGame, id: string, next?: unknown): { url: string; expiresAt: string } {
    const m = this.book.get(id);
    if (!m) throw new HttpError(404, "no such member");
    if (m.blocked) throw new HttpError(403, "This member is blocked.");
    const base = this.d.publicUrl(game);
    if (!base) throw new HttpError(409, "this app has no public address yet");
    const expiresAt = Date.now() + MEMBER_LINK_TTL_MS;
    // The nonce: the member id, then a random part (the gateway uses a link once).
    const t = signToken(this.d.gatewayToken, "member-link", expiresAt, `${m.id}${randomBytes(9).toString("hex")}`);
    const to = typeof next === "string" && next.startsWith("/") && !next.startsWith("//") ? `&next=${encodeURIComponent(next.slice(0, 200))}` : "";
    return { url: `${base.replace(/\/$/, "")}${PATHS.member}?t=${encodeURIComponent(t)}${to}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  // ---------------------------------------------------------------- apps

  private access(game: InstalledGame): { read: boolean; manage: boolean; points: boolean; lookup: boolean } {
    const m = game.manifest.members;
    const manage = Boolean(game.enabled && m?.manage && game.membersApproved);
    // Lookup is a small part of manage, so an app allowed to manage may look up too.
    return { read: Boolean(game.enabled && m?.read), manage, points: Boolean(game.enabled && m?.points && game.pointsApproved), lookup: manage || Boolean(game.enabled && m?.lookup && game.lookupApproved) };
  }

  private manage(req: Request): InstalledGame {
    const game = this.d.gameAuth(req);
    if (!game.manifest.members?.manage) throw new HttpError(403, `this app's bargames.json doesn't declare "members": { "manage": true }`);
    if (!this.access(game).manage) throw new HttpError(403, "The venue hasn't allowed this app to manage members (box admin → Settings → Members).");
    return game;
  }

  private need(id: string): Member {
    const m = isMemberId(id) ? this.book.get(id) : undefined;
    if (!m) throw new HttpError(404, "no such member");
    return m;
  }

  mountInternal(app: Express): void {
    const book = this.book;
    app.get(MEMBER_PATHS.access, h((req, res) => res.json(this.access(this.d.gameAuth(req)))));
    // SDK 0.26.0: points from a game or app the venue allowed. The app decides how many; the box keeps the balance.
    const pointsApp = (req: Request): InstalledGame => {
      const game = this.d.gameAuth(req);
      if (!game.manifest.members?.points) throw new HttpError(403, `this app's bargames.json doesn't declare "members": { "points": true }`);
      if (!this.access(game).points) throw new HttpError(403, "The venue hasn't allowed this app to award points (box admin → Settings → Members).");
      return game;
    };
    app.get(
      MEMBER_PATHS.award,
      h((req, res) => {
        pointsApp(req);
        const m = typeof req.query.id === "string" && isMemberId(req.query.id) ? book.get(req.query.id) : undefined;
        if (!m || m.blocked) throw new HttpError(404, "no such member");
        res.json({ memberId: m.id, points: m.points });
      }),
    );
    app.post(
      MEMBER_PATHS.award,
      h((req, res) => {
        const game = pointsApp(req);
        const id = String(req.body?.memberId ?? "");
        const m = isMemberId(id) ? book.get(id) : undefined;
        if (!m || m.blocked) throw new HttpError(404, "no such member");
        const points = req.body?.points;
        if (!Number.isInteger(points) || points < 1 || points > 10_000) throw new HttpError(400, "points: a whole number from 1 to 10000");
        const after = book.award(m.id, { points, note: typeof req.body?.note === "string" ? req.body.note : undefined }, game.id);
        res.json({ memberId: m.id, points: after.points, added: points });
      }),
    );

    // Box 0.53.0 (SDK 0.34.0): one member by a phone or email staff typed. A display name
    // comes back, never contact, and the count of tries is kept so it can't walk the list.
    app.post(
      MEMBER_PATHS.lookup,
      h((req, res) => {
        const game = this.d.gameAuth(req);
        if (!game.manifest.members?.lookup && !game.manifest.members?.manage) throw new HttpError(403, `this app's bargames.json doesn't declare "members": { "lookup": true }`);
        if (!this.access(game).lookup) throw new HttpError(403, "The venue hasn't allowed this app to look members up (box admin → Settings → Members).");
        try {
          this.lookups.ask(game.id);
        } catch (err) {
          this.d.log.warn("members", "lookups refused: too many", { app: game.id });
          throw err;
        }
        const found = book.lookup({ phone: typeof req.body?.phone === "string" ? req.body.phone : undefined, email: typeof req.body?.email === "string" ? req.body.email : undefined }, this.d.daySince());
        if (!found) this.lookups.missed(game.id);
        res.json({ member: found ?? null });
      }),
    );

    app.get(
      MEMBER_PATHS.public,
      h((req, res) => {
        const game = this.d.gameAuth(req);
        if (!this.access(game).read) throw new HttpError(403, `this module's bargames.json doesn't declare "members": { "read": true }`);
        const m = typeof req.query.id === "string" && isMemberId(req.query.id) ? book.get(req.query.id) : undefined;
        const view = m && book.publicView(m, this.d.daySince());
        if (!view) throw new HttpError(404, "no such member");
        res.json(view);
      }),
    );

    app.post(
      MEMBER_PATHS.find,
      h((req, res) => {
        this.manage(req);
        const m = book.find({ phone: typeof req.body?.phone === "string" ? req.body.phone : undefined, email: typeof req.body?.email === "string" ? req.body.email : undefined });
        res.json({ member: m ? memberView(m) : null });
      }),
    );
    app.get(MEMBER_PATHS.count, h((req, res) => (this.manage(req), res.json({ count: book.count() }))));
    app.post(
      MEMBER_PATHS.search,
      h((req, res) => {
        this.manage(req);
        const r = book.search(req.body ?? {}, Number(req.body?.limit) || 50);
        res.json({ total: r.total, members: r.members.map(memberView) });
      }),
    );
    app.post(
      MEMBER_PATHS.import,
      h((req, res) => {
        const game = this.manage(req);
        const out = book.import(Array.isArray(req.body?.members) ? req.body.members.slice(0, 20_000) : []);
        this.d.log.info("members", "imported", { by: game.id, ...out });
        res.json(out);
      }),
    );
    app.post(MEMBER_PATHS.many, h((req, res) => (this.manage(req), res.json({ members: book.getMany(req.body?.ids).map(memberView) }))));
    app.get(MEMBER_PATHS.list, h((req, res) => (this.manage(req), res.json({ members: book.list().map(memberView) }))));
    app.post(
      MEMBER_PATHS.list,
      h((req, res) => {
        const game = this.manage(req);
        const before = book.count();
        const m = book.create(req.body ?? {});
        if (book.count() > before) this.d.log.info("members", "member created", { by: game.id, member: m.id });
        res.json({ member: memberView(m), created: book.count() > before });
      }),
    );

    const one = MEMBER_PATHS.one(":id").replace("%3Aid", ":id");
    app.get(one, h((req, res) => (this.manage(req), res.json({ member: memberView(this.need(req.params.id)) }))));
    app.patch(one, h((req, res) => (this.manage(req), res.json({ member: memberView(book.update(this.need(req.params.id).id, req.body ?? {})) }))));
    app.delete(
      one,
      h((req, res) => {
        const game = this.manage(req);
        const ok = book.remove(req.params.id);
        if (ok) this.d.log.info("members", "member removed", { by: game.id, member: req.params.id });
        res.json({ ok });
      }),
    );
    app.post(`${one}/visit`, h(async (req, res) => (this.manage(req), res.json(await this.visit(this.need(req.params.id).id, req.body ?? {})))));
    app.post(
      `${one}/points`,
      h((req, res) => {
        const game = this.manage(req);
        res.json({ member: memberView(book.award(this.need(req.params.id).id, req.body ?? {}, game.id)) });
      }),
    );
    app.put(
      `${one}/pin`,
      h(async (req, res) => {
        this.manage(req);
        const m = this.need(req.params.id);
        // Changing a PIN needs the old one, unless staff override it.
        if (m.pin && req.body?.override !== true && !(await this.pinOk(m, req.body?.currentPin))) throw new HttpError(403, "Wrong PIN.");
        book.setPin(m.id, await hashPin(String(req.body?.pin ?? "")));
        this.pinFails.delete(m.id);
        res.json({ ok: true });
      }),
    );
    app.delete(
      `${one}/pin`,
      h(async (req, res) => {
        this.manage(req);
        const m = this.need(req.params.id);
        if (m.pin && req.body?.override !== true && !(await this.pinOk(m, req.body?.currentPin))) throw new HttpError(403, "Wrong PIN.");
        book.setPin(m.id, null);
        res.json({ ok: true });
      }),
    );
    app.post(`${one}/pin`, h(async (req, res) => (this.manage(req), res.json({ ok: await this.pinOk(this.need(req.params.id), req.body?.pin) }))));
    app.post(`${one}/link`, h((req, res) => res.json(this.linkFor(this.manage(req), this.need(req.params.id).id, req.body?.next))));

    // ---- integrations with the "members" permission (POS connectors)
    const imember = INTEGRATION_PATHS.member(":id").replace("%3Aid", ":id");
    app.get(imember, h((req, res) => (this.d.integrationAuth(req), res.json({ member: memberView(this.need(req.params.id)) }))));
    app.post(
      INTEGRATION_PATHS.memberFind,
      h((req, res) => {
        const g = this.d.integrationAuth(req);
        const b = (req.body ?? {}) as { phone?: unknown; email?: unknown; externalId?: unknown };
        const m = (typeof b.externalId === "string" && b.externalId ? book.findByLink(g.id, b.externalId) : undefined) ?? book.find({ phone: typeof b.phone === "string" ? b.phone : undefined, email: typeof b.email === "string" ? b.email : undefined });
        res.json({ member: m ? memberView(m) : null });
      }),
    );
    app.put(
      `${imember}/link`,
      h((req, res) => {
        const g = this.d.integrationAuth(req);
        const m = book.setLink(this.need(req.params.id).id, g.id, { externalId: String(req.body?.externalId ?? ""), note: typeof req.body?.note === "string" ? req.body.note : undefined });
        this.d.log.info("members", "linked", { connector: g.id, member: m.id });
        res.json({ member: memberView(m) });
      }),
    );
    app.delete(`${imember}/link`, h((req, res) => res.json({ member: memberView(book.setLink(this.need(req.params.id).id, this.d.integrationAuth(req).id, null)) })));
    app.post(
      `${imember}/points`,
      h((req, res) => {
        const g = this.d.integrationAuth(req);
        res.json({ member: memberView(book.award(this.need(req.params.id).id, req.body ?? {}, g.id)) });
      }),
    );
  }

  // ---------------------------------------------------------------- box admin (/api, signed-in staff)

  mountAdmin(app: Express, apps: () => InstalledGame[], approve: (id: string, allow: boolean) => Promise<void>, approvePoints: (id: string, allow: boolean) => Promise<void> = async () => undefined, approveLookup: (id: string, allow: boolean) => Promise<void> = async () => undefined): void {
    const book = this.book;
    app.get(
      "/api/members",
      h((req, res) => {
        const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
        const digits = /^\+?[\d\s().-]{2,}$/.test(q) ? q.replace(/\D/g, "") : "";
        const r = book.search(digits ? { digits } : { name: q, tag: typeof req.query.tag === "string" ? req.query.tag : undefined }, 100);
        const linked: Record<string, number> = {};
        for (const m of book.list()) for (const k of Object.keys(m.links ?? {})) linked[k] = (linked[k] ?? 0) + 1;
        res.json({
          count: book.count(),
          total: r.total,
          members: r.members.map(adminRow),
          linked,
          // Who may manage members or award points, and whether the venue said yes.
          apps: apps()
            .filter((g) => g.manifest.members?.manage || g.manifest.members?.points || g.manifest.members?.lookup)
            .map((g) => ({
              id: g.id,
              name: g.branding.displayName ?? g.manifest.name,
              enabled: g.enabled,
              ...(g.manifest.members?.manage ? { manage: true, approved: Boolean(g.membersApproved) } : { approved: true }),
              ...(g.manifest.members?.points ? { points: true, pointsApproved: Boolean(g.pointsApproved) } : {}),
              ...(g.manifest.members?.lookup ? { lookup: true, lookupApproved: Boolean(g.lookupApproved) } : {}),
            })),
        });
      }),
    );
    /** The full number and email of one member, for staff who ask. Logged (the id, never the contact). */
    app.post(
      "/api/members/:id/reveal",
      h((req, res) => {
        const m = this.need(req.params.id);
        this.d.log.info("members", "contact shown to staff", { member: m.id });
        res.json({ phone: m.phone ?? null, email: m.email ?? null });
      }),
    );
    app.patch(
      "/api/members/:id",
      h((req, res) => {
        const b = (req.body ?? {}) as Record<string, unknown>;
        // Staff edit what staff own; contact changes go through check-in.
        const patch = Object.fromEntries(["firstName", "nickname", "handle", "note", "tags", "blocked", "ageChecked", "birthday", "avatar", "language"].filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
        res.json({ member: adminRow(book.update(this.need(req.params.id).id, patch)) });
      }),
    );
    app.post("/api/members/:id/points", h((req, res) => res.json({ member: adminRow(book.award(this.need(req.params.id).id, req.body ?? {}, "staff")) })));
    /** Staff clear a forgotten PIN; the member sets a new one at check-in. */
    app.delete(
      "/api/members/:id/pin",
      h((req, res) => {
        const m = this.need(req.params.id);
        book.setPin(m.id, null);
        this.pinFails.delete(m.id);
        this.d.log.info("members", "PIN cleared by staff", { member: m.id });
        res.json({ ok: true });
      }),
    );
    app.delete(
      "/api/members/:id",
      h((req, res) => {
        const ok = book.remove(req.params.id);
        if (ok) this.d.log.info("members", "member removed by staff", { member: req.params.id });
        res.json({ ok });
      }),
    );
    app.post(
      "/api/members/export",
      h((req, res) => {
        if (req.body?.confirm !== "export") throw new HttpError(400, 'send { "confirm": "export" }');
        const cell = (v: unknown) => {
          const s = v === undefined || v === null ? "" : String(v);
          // No formulas in a spreadsheet (a phone number, "+1828…", is only digits), and quotes doubled.
          return `"${(/^[=+\-@\t\r]/.test(s) && !/^\+\d+$/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
        };
        const head = ["id", "phone", "email", "firstName", "nickname", "handle", "firstSeen", "lastSeen", "visits", "points", "smsConsent", "emailConsent", "tags", "blocked"];
        const rows = book.list().map((m) => [m.id, m.phone, m.email, m.firstName, m.nickname, m.handle, m.firstSeen, m.lastSeen, m.visitCount, m.points, m.consent.sms.status, m.consent.email.status, (m.tags ?? []).join(" "), m.blocked ? "yes" : ""].map(cell).join(","));
        this.d.log.info("members", "exported by staff", { count: rows.length });
        res.setHeader("content-type", "text/csv; charset=utf-8");
        res.setHeader("content-disposition", 'attachment; filename="members.csv"');
        res.send(`﻿${head.join(",")}\r\n${rows.join("\r\n")}\r\n`);
      }),
    );
    app.put(
      "/api/members/access/:id",
      h(async (req, res) => {
        const g = apps().find((x) => x.id === req.params.id);
        // SDK 0.26.0: { points: true|false } is the "award points" switch; { allow } the "manage" one.
        if (typeof req.body?.points === "boolean") {
          if (!g?.manifest.members?.points) throw new HttpError(404, "that app doesn't ask to award points");
          await approvePoints(g.id, req.body.points);
          this.d.log.info("members", req.body.points ? "app allowed to award points" : "app no longer awards points", { app: g.id });
          return void res.json({ ok: true });
        }
        // Box 0.53.0: { lookup: true|false } is the "find a member" switch.
        if (typeof req.body?.lookup === "boolean") {
          if (!g?.manifest.members?.lookup) throw new HttpError(404, "that app doesn't ask to look members up");
          await approveLookup(g.id, req.body.lookup);
          this.d.log.info("members", req.body.lookup ? "app allowed to look members up" : "app no longer looks members up", { app: g.id });
          return void res.json({ ok: true });
        }
        if (!g?.manifest.members?.manage) throw new HttpError(404, "that app doesn't ask to manage members");
        await approve(g.id, req.body?.allow === true);
        this.d.log.info("members", req.body?.allow === true ? "app allowed to manage members" : "app no longer manages members", { app: g.id });
        res.json({ ok: true });
      }),
    );
  }
}
