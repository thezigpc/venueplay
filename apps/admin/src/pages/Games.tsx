import { adminPath, isApp } from "@bargames/sdk";
import { useState } from "react";
import { api, ApiError, type Game, type RoomsOverview, type UpdateInfo } from "../api";
import { go } from "../nav";
import { SwitchRow } from "../Switch";
import { useAction, useLoad } from "../useLoad";
import { GuestHostsCard } from "./GuestHosts";

/**
 * Games and apps: what's live, what needs attention, then a card each with big buttons. The
 * rarely needed settings are in the panel behind each card's chevron.
 */
export function GamesPage() {
  const games = useLoad(api.games, 15_000);
  const updates = useLoad(api.updates);
  const rooms = useLoad(api.rooms, 15_000);
  const attention = useLoad(api.attention, 15_000);
  const reloadAll = async () => {
    await Promise.all([games.reload(), updates.reload()]);
  };
  const { busy, run } = useAction(reloadAll, games.setError);
  const [checking, setChecking] = useState(false);
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState("");
  const [url, setUrl] = useState("");
  const [sub, setSub] = useState("");
  const [notes, setNotes] = useState<string[]>([]);
  // The "Updated from…" lines of the banners: kept here, as a banner's game stops being "ready".
  const [updated, setUpdated] = useState<Record<string, string>>({});
  const all = games.data ?? [];
  const updateOf = (g: Game) => updates.data?.games.find((u) => u.gameId === g.id);
  const banners = all.filter((g) => isReady(g, updateOf(g)) || updated[g.id]);
  const openRooms = (id: string) => rooms.data?.games.find((g) => g.id === id)?.rooms.length ?? 0;
  const live = (rooms.data?.games ?? []).flatMap((g) => g.rooms.map((r) => ({ g, r })));

  const install = () =>
    run(async () => {
      const r = await api.install(url, sub.trim().toLowerCase());
      const where = r.game.manifest.kind === "integration" ? "It's a smart-home connection: turn it on under Settings → Smart home." : "Turn it on in the list below.";
      setNotes([`${r.upgraded ? "Updated" : "Installed"} ${r.game.manifest.name} ${r.game.manifest.version}${r.game.verified ? "" : " (unverified source)"}. ${where}`, ...r.warnings]);
      setUrl("");
      setSub("");
    });
  const [checked, setChecked] = useState("");
  const check = () => {
    setChecking(true);
    setChecked("");
    api
      .checkUpdates()
      .then(async (u) => {
        await updates.reload();
        const n = u.games.filter((x) => x.available).length;
        setChecked(n ? `${n} update${n === 1 ? "" : "s"} found.` : "Everything is up to date.");
      })
      .catch((e: Error) => games.setError(e.message))
      .finally(() => setChecking(false));
  };

  /** Box 0.32.0: how many things an app says wait for staff (its attention items' counts). */
  const waiting = (id: string) => (attention.data?.items ?? []).filter((i) => i.source === id).reduce((n, i) => n + (i.count ?? 0), 0);
  const on = all.filter((g) => g.enabled);
  const sections: [string, Game[]][] = [
    ["Games", on.filter((g) => !isApp(g.manifest))],
    ["Apps", on.filter((g) => isApp(g.manifest))],
    ["Turned off", all.filter((g) => !g.enabled)],
  ];

  return (
    <div className="games-page">
      <div className="page-head">
        <h1>Games &amp; apps</h1>
        <button type="button" disabled={checking || busy} onClick={check}>
          {checking ? "Checking…" : "Check for updates"}
        </button>
        <button type="button" className="primary" aria-expanded={adding} onClick={() => setAdding(!adding)}>
          Add a game or app
        </button>
      </div>
      {games.error && <p className="error">{games.error}</p>}

      {adding && (
        <section className="card stack-gap">
          <h2>Add a game or app</h2>
          <p className="muted">Paste a GitHub repo or a bargames.json address. Leave the name empty to use its id; you can change it later.</p>
          <div className="inline">
            <input placeholder="https://github.com/owner/game" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Repo or manifest address" />
            <input placeholder="Address name (optional)" value={sub} onChange={(e) => setSub(e.target.value)} autoCapitalize="none" style={{ maxWidth: 220 }} aria-label="Address name" />
            <button className="primary" disabled={!url || busy} onClick={install}>
              Install
            </button>
          </div>
        </section>
      )}
      {notes.map((n, i) => (
        <p key={i} className={i ? "warn" : "ok"}>
          {n}
        </p>
      ))}

      {live.length > 0 && (
        <section className="live-now stack-gap" aria-label="Live now">
          <h2>Live now</h2>
          {live.map(({ g, r }) => (
            <LiveRoom key={`${g.id}/${r.code}`} g={g} r={r} game={all.find((x) => x.id === g.id)} />
          ))}
        </section>
      )}

      {banners.length > 0 && (
        <section className="attention-list stack-gap" aria-label="Needs attention">
          {banners.map((g) => (
            <UpdateBanner key={g.id} game={g} update={updateOf(g)} busy={busy} run={run} named result={updated[g.id]} onResult={(line) => setUpdated((u) => ({ ...u, [g.id]: line }))} />
          ))}
        </section>
      )}

      {all.length === 0 && games.data && <p className="card muted">Nothing installed yet. Use "Add a game or app".</p>}
      {/* One flat list, headings included, so a card keeps its open panel's typing when it changes section. */}
      <div className="game-cards">
        {sections.flatMap(([title, items]) =>
          items.length
            ? [
                <h2 key={`section:${title}`}>{title}</h2>,
                ...items.map((g) => <GameRow key={g.id} game={g} busy={busy} run={run} update={updateOf(g)} rooms={openRooms(g.id)} waiting={waiting(g.id)} open={open === g.id} toggle={() => setOpen(open === g.id ? "" : g.id)} />),
              ]
            : [],
        )}
      </div>

      <p className="muted small-print foot-line">
        {updates.data?.lastRun ? `Updates last checked ${new Date(updates.data.lastRun).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}` : "Updates not checked yet"} · the box also checks every 6 hours.
        {checked ? ` ${checked}` : ""}
      </p>
    </div>
  );
}

const isReady = (game: Game, update?: UpdateInfo) => Boolean(update?.available && update.installed === game.manifest.version);

function GameIcon({ name, url }: { name: string; url?: string }) {
  return url ? (
    <img className="game-icon" src={url} alt="" />
  ) : (
    <span className="game-icon" aria-hidden="true">
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

type LiveGame = RoomsOverview["games"][number];

/** One open room. Hosting and casting stay on the Rooms list (on Tonight): these lead there. */
function LiveRoom({ g, r, game }: { g: LiveGame; r: LiveGame["rooms"][number]; game?: Game }) {
  const host = () => {
    if (g.commands.includes("host_link") || g.commands.includes("cohost_link") || !r.hostUrl) go("tonight");
    else window.open(r.hostUrl, "_blank", "noopener");
  };
  const tvs = r.tvs.length ? `on ${r.tvs.map((t) => t.name).join(", ")}` : "not on a TV";
  return (
    <div className="live-room">
      <GameIcon name={g.name} url={game?.context.game.iconUrl} />
      <div className="game-main">
        <b>{g.name}</b> <span className="live-detail">room {r.code}</span>
        <div className="live-detail game-sub">
          {typeof r.players === "number" ? `${r.players} player${r.players === 1 ? "" : "s"} · ` : ""}
          {tvs}
        </div>
      </div>
      <div className="buttons">
        <button type="button" className="primary" onClick={host}>
          Host controls
        </button>
        <button type="button" onClick={() => go("tonight")}>
          {r.tvs.length ? "Move TV" : "Put on a TV"}
        </button>
      </div>
    </div>
  );
}

function GameRow({ game, busy, run, update, rooms, waiting, open, toggle }: { game: Game; busy: boolean; run: (fn: () => Promise<unknown>) => void; update?: UpdateInfo; rooms: number; waiting: number; open: boolean; toggle: () => void }) {
  const name = game.context.game.displayName;
  const url = game.context.game.publicUrl;
  const app = isApp(game.manifest);
  const state = !game.enabled ? "Turned off" : game.state && game.state !== "running" ? game.state : app ? "Ready" : rooms ? `${rooms} open room${rooms === 1 ? "" : "s"}` : "No rooms open";
  const setOn = (on: boolean) => {
    if (!on && rooms && !window.confirm(`Turn ${name} off? Its ${rooms} open room${rooms === 1 ? "" : "s"} will close.`)) return;
    run(() => api.patchGame(game.id, { enabled: on }));
  };
  const openLink = url && (
    <a className="btn primary big-button" href={url} target="_blank" rel="noreferrer">
      Open ↗
    </a>
  );
  return (
    <div className={`game-card${game.enabled ? "" : " off"}`}>
      <div className="game-card-row">
        <GameIcon name={name} url={game.context.game.iconUrl} />
        <div className="game-main">
          <b className="game-name">{name}</b>
          {waiting > 0 && game.enabled ? (
            <span className="count-badge" title={`${waiting} waiting for staff`}>
              {waiting}
            </span>
          ) : null}
          <div className={`game-sub ${game.enabled && !app && rooms ? "ok" : "muted"}`}>
            {state}
            {isReady(game, update) ? " · Update ready" : ""}
            {/* Box 0.56.0: its TV page has a version a Roku TV's Venuebox app draws itself. */}
            {game.manifest.routes.scene || game.manifest.views?.some((v) => v.scene) ? " · Works on Roku TVs" : ""}
          </div>
        </div>
        <div className="game-actions">
          {!game.enabled ? (
            <button type="button" className="big-button" disabled={busy} onClick={() => setOn(true)}>
              Turn on
            </button>
          ) : app ? (
            <>
              {staffPage(game) ? <OpenStaffPage game={game} /> : openLink}
              {adminPath(game.manifest) && <SettingsButton game={game} />}
            </>
          ) : (
            <>
              {openLink}
              {/* No TV view, nothing the cast flow could put up. */}
              {game.manifest.routes.table && (
                <button type="button" className="big-button" onClick={() => go("tonight", "newroom", game.id)}>
                  New room
                </button>
              )}
            </>
          )}
          <button type="button" className="chevron" aria-expanded={open} aria-label={`${open ? "Less" : "More"} for ${name}`} onClick={toggle}>
            <svg aria-hidden="true" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d={open ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} />
            </svg>
          </button>
        </div>
      </div>
      {open && (
        <div className="game-panel">
          <div className="game-panel-top">
            <div className="switch-list game-switches">
              <SwitchRow label="On" checked={game.enabled} disabled={busy} onChange={setOn} />
              <SwitchRow
                label="Only at the venue"
                sub={`The venue's Wi-Fi or a whitelisted address.${game.manifest.onSite ? " This app asks for it." : ""}`}
                // Box 0.33.0: the venue's choice, else what the app asks for (null = no choice of its own).
                checked={game.onSite ?? Boolean(game.manifest.onSite)}
                disabled={busy}
                onChange={(on) => run(() => api.patchGame(game.id, { onSite: on === Boolean(game.manifest.onSite) ? null : on }))}
              />
            </div>
            <div className="game-facts">
              <div className="muted game-sub">
                {app ? "App" : "Game"} · version {game.manifest.version} · players use{" "}
                {url ? (
                  <a href={url} target="_blank" rel="noreferrer">
                    {url.replace(/^https?:\/\//, "")}
                  </a>
                ) : (
                  game.host
                )}
                {!game.verified && <span className="warn"> · unverified source</span>}
              </div>
              {game.enabled && <OwnPages game={game} />}
            </div>
          </div>
          <GameCard game={game} busy={busy} run={run} update={update} />
        </div>
      )}
    </div>
  );
}

/**
 * An update line with its button. "named": the amber banner at the top of the page, whose
 * result line the page keeps (result/onResult).
 */
function UpdateBanner({ game, update, busy, run, named = false, result, onResult }: { game: Game; update?: UpdateInfo; busy: boolean; run: (fn: () => Promise<unknown>) => void; named?: boolean; result?: string; onResult?: (line: string) => void }) {
  const [done, setDone] = useState("");
  // A banner shows its result until a newer update is ready.
  const finished = named ? (isReady(game, update) ? "" : result) : done;
  if (finished) return <p className="ok">{named ? `${game.context.game.displayName}: ${finished}` : finished}</p>;
  if (!update || update.installed !== game.manifest.version) return null;
  if (update.error) return <p className="muted">Update check: {update.error}</p>;
  if (!update.available) {
    if (update.note && update.note !== "up to date") return <p className="muted">Update: {update.note}</p>;
    return game.enabled ? (
      <p>
        <span className="pill ok">Up to date</span>
      </p>
    ) : null;
  }
  const confirmAndUpdate = () => {
    const live = game.enabled ? "\n\nIt restarts, so open rooms close (players can start new ones a moment later)." : "";
    if (!window.confirm(`Update ${game.context.game.displayName} from ${update.installed} to ${update.latest}?${live}`)) return;
    run(async () => {
      let r;
      try {
        r = await api.updateGame(game.id);
      } catch (e) {
        // Box 0.19.0: a room is being played. Say which, and let staff go ahead anyway.
        if (!(e instanceof ApiError && e.status === 409 && e.message.startsWith("being played"))) throw e;
        if (!window.confirm(`${game.context.game.displayName} is ${e.message}.\n\nUpdate now anyway?`)) return;
        r = await api.updateGame(game.id, true);
      }
      (onResult ?? setDone)(`Updated from ${r.from} to ${r.game.manifest.version}.${r.warnings.length ? ` ${r.warnings.join(" ")}` : ""}`);
    });
  };
  const button = (
    <button type="button" className="primary" disabled={busy} onClick={confirmAndUpdate}>
      Update
    </button>
  );
  if (named)
    return (
      <div className="attention-banner">
        <div className="game-main">
          <b>{game.context.game.displayName}: update ready</b>
          <div className="attention-detail game-sub">
            {update.installed} to {update.latest}
            {game.enabled ? " · restarts it and closes its open rooms" : ""}
            {update.note ? ` · ${update.note}` : ""}
          </div>
        </div>
        {button}
      </div>
    );
  return (
    <div className="inline update">
      <b>
        Update available: {update.installed} to {update.latest}
      </b>
      {button}
      {update.note && <span className="muted">{update.note}</span>}
    </div>
  );
}

/**
 * Box 0.29.4: an app's staff page (routes.host) when its public address is a guest page
 * (routes.player at another path, e.g. Movies "/" for guests, "/staff" for staff).
 */
const staffPage = (game: Game): string | undefined => {
  const r = game.manifest.routes;
  return isApp(game.manifest) && r.host && r.host !== r.player && r.host !== adminPath(game.manifest) ? r.host : undefined;
};

/** Opens the app's staff page, signed in as staff, in a new tab. */
function OpenStaffPage({ game }: { game: Game }) {
  const { note, open } = useStaffLink(game);
  return (
    <button type="button" className="primary big-button" onClick={() => open(staffPage(game))} title={note || `Open ${game.context.game.displayName}'s staff page`}>
      Open (staff) ↗
    </button>
  );
}

/**
 * Opens a game's/app's page, signed in as staff (SDK 0.7.0 games skip their own password;
 * older ones still ask for it). No path: its own admin page.
 */
function useStaffLink(game: Game) {
  const [note, setNote] = useState("");
  const open = (path?: string) => {
    // Open the tab now (inside the tap), or iPad Safari blocks it as a pop-up.
    const tab = window.open("about:blank", "_blank");
    api.staffLink(game.id, path).then(
      (r) => {
        if (tab) tab.location.href = r.url;
        else window.location.href = r.url;
        setNote(r.staffAware ? "" : `${game.context.game.displayName} doesn't support box sign-in yet, so it may still ask for its own password.`);
      },
      (e: Error) => {
        tab?.close();
        setNote(e.message);
      },
    );
  };
  return { note, open };
}

/** The card's "Settings" button: the game's/app's own admin page. */
function SettingsButton({ game }: { game: Game }) {
  const { note, open } = useStaffLink(game);
  return (
    <button type="button" className="big-button" onClick={() => open()} title={note || `Open ${game.context.game.displayName}'s own settings`}>
      Settings
    </button>
  );
}

/** In the panel: its own settings and its other staff pages. */
function OwnPages({ game }: { game: Game }) {
  const { note, open } = useStaffLink(game);
  // SDK 0.32.0: a link that needs a TV is only offered right after a cast (OnCastLinks).
  const links = (game.manifest.adminLinks ?? []).filter((l) => !(l.onCast && l.path.includes("{tv}")));
  const settings = Boolean(adminPath(game.manifest));
  if (!settings && !links.length) return null;
  return (
    <>
      <div className="buttons">
        {settings && (
          <button type="button" onClick={() => open()}>
            Its own settings ↗
          </button>
        )}
        {/* Box 0.38.0: the app's other staff pages (manifest adminLinks). */}
        {links.map((l) => (
          <button key={l.path} type="button" onClick={() => open(l.path)}>
            {l.name} ↗
          </button>
        ))}
      </div>
      {note && <small className="muted">{note}</small>}
    </>
  );
}

/**
 * Secret settings (API keys, OAuth clients) for this game/app: stored on the box only,
 * handed to it as environment variables. Values are write-only: never shown again.
 */
function SecretSettings({ game }: { game: Game }) {
  const list = useLoad(() => api.secrets(game.id));
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const save = async (n: string, v: string | null) => {
    setBusy(true);
    setMsg("");
    try {
      await api.setSecret(game.id, n, v);
      setMsg(v === null ? `Removed ${n}.` : `Saved ${n}${game.enabled ? "; restarted with it" : ""}.`);
      setName("");
      setValue("");
      await list.reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const secrets = list.data?.secrets ?? [];
  return (
    <details className="stream-settings">
      <summary>Secret settings{secrets.length ? ` (${secrets.length})` : ""}</summary>
      <p className="muted">For keys the game or app asks for (e.g. a Google client). Stored on this box only; values are never shown again.</p>
      {secrets.map((s) => (
        <div key={s.name} className="inline">
          <code>{s.name}</code>
          <span className="muted">set ({s.length} characters)</span>
          <button className="danger" disabled={busy} onClick={() => window.confirm(`Remove ${s.name}?`) && void save(s.name, null)}>
            Remove
          </button>
        </div>
      ))}
      <div className="inline">
        <input placeholder="NAME" value={name} onChange={(e) => setName(e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, ""))} style={{ maxWidth: 260 }} autoCapitalize="characters" />
        <input type="password" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="off" />
        <button disabled={busy || !name || !value} onClick={() => void save(name, value)}>
          Save
        </button>
      </div>
      {msg && <p className="muted">{msg}</p>}
    </details>
  );
}

/** The rest of a card's panel: updates, guest hosts, secrets, names and address, hours, removal. */
function GameCard({ game, busy, run, update }: { game: Game; busy: boolean; run: (fn: () => Promise<unknown>) => void; update?: UpdateInfo }) {
  const slots = new Set(game.manifest.brandable);
  const [name, setName] = useState(game.branding.displayName ?? "");
  const [tagline, setTagline] = useState(game.branding.tagline ?? "");
  const [accent, setAccent] = useState(game.branding.accent ?? "");
  const [alias, setAlias] = useState(game.hostnameAlias ?? "");
  const [ownHost, setOwnHost] = useState(Boolean(game.ownHostname));
  // Box 0.35.0: only during business hours, with an early/late margin (minutes).
  const [hoursOnly, setHoursOnly] = useState(game.openHoursOnly ?? Boolean(game.manifest.openHoursOnly));
  const [early, setEarly] = useState(game.hoursMargin?.before ?? 0);
  const [late, setLate] = useState(game.hoursMargin?.after ?? 0);
  const pathCapable = Boolean(game.manifest.routing?.basePath);
  const onPath = Boolean(game.context.game.basePath);
  const label = (alias.trim().toLowerCase() || game.id);
  const current = game.hostnameAlias ?? game.id;
  const previewHost = game.host.startsWith(`${current}.`) || game.host.startsWith(`${current}-`) ? label + game.host.slice(current.length) : game.host;

  return (
    <div>
      <p className="muted small-print">
        SDK level {game.manifest.sdk.level} · {game.state}
        {game.verified ? " · verified" : ""}
      </p>
      <UpdateBanner game={game} update={update} busy={busy} run={run} />
      {game.manifest.guests && <GuestHostsCard gameId={game.id} embedded />}
      <SecretSettings game={game} />
      {slots.has("displayName") && (
        <label>
          Display name
          <input placeholder={game.manifest.name} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
      )}
      {slots.has("tagline") && (
        <label>
          Tagline
          <input value={tagline} onChange={(e) => setTagline(e.target.value)} />
        </label>
      )}
      {slots.has("accent") && (
        <label>
          Accent color
          <input type="color" value={accent || game.context.venue.theme.colors.accent} onChange={(e) => setAccent(e.target.value)} />
        </label>
      )}
      <label>
        {onPath && !ownHost ? "Address name" : "Subdomain"}
        <input placeholder={game.id} value={alias} onChange={(e) => setAlias(e.target.value)} autoCapitalize="none" />
        <small className="muted">
          {onPath && !ownHost
            ? `Players use ${game.host}/${label}`
            : label === current
              ? `Players use ${game.host}`
              : `After saving: ${previewHost} (DNS updates within a minute; the old address stops working)`}
        </small>
      </label>
      {pathCapable ? (
        <label className="check">
          <input type="checkbox" checked={ownHost} onChange={(e) => setOwnHost(e.target.checked)} />
          Give it its own hostname
          <small className="muted">
            Off (recommended): it lives on the games list's address, at /{label}, with no extra DNS record or tunnel route. On: {label}.… gets its own record.
          </small>
        </label>
      ) : (
        <p className="muted">
          <small>This version can't run under a path yet (no "routing" in its bargames.json), so it keeps its own hostname.</small>
        </p>
      )}
      <label className="check">
        <input type="checkbox" checked={hoursOnly} onChange={(e) => setHoursOnly(e.target.checked)} />
        Only during business hours
        <small className="muted">
          Outside the hours on the Venue page (special dates included) it isn't listed and says the venue is closed. Staff and guest hosts still get in. No hours set: always on.
          {game.manifest.openHoursOnly ? " This app asks for it." : ""}
        </small>
      </label>
      {hoursOnly && (
        <span className="inline">
          On
          <select value={early} onChange={(e) => setEarly(Number(e.target.value))}>
            {MARGINS.map((m) => (
              <option key={m} value={m}>{m ? marginLabel(m) + " before opening" : "from opening"}</option>
            ))}
          </select>
          until
          <select value={late} onChange={(e) => setLate(Number(e.target.value))}>
            {MARGINS.map((m) => (
              <option key={m} value={m}>{m ? marginLabel(m) + " after closing" : "closing"}</option>
            ))}
          </select>
        </span>
      )}
      <div className="buttons">
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            run(() => api.patchGame(game.id, { branding: { displayName: name || undefined, tagline: tagline || undefined, accent: accent || undefined }, hostnameAlias: alias || null, ...(pathCapable ? { ownHostname: ownHost } : {}), openHoursOnly: hoursOnly === Boolean(game.manifest.openHoursOnly) ? null : hoursOnly, hoursMargin: early || late ? { before: early, after: late } : null }))
          }
        >
          Save
        </button>
        <button className="danger" disabled={busy} onClick={() => confirm(`Remove ${game.manifest.name}? Its data is kept.`) && run(() => api.removeGame(game.id))}>
          Remove
        </button>
      </div>
    </div>
  );
}

/** Box 0.35.0: early/late choices for "Only during business hours" (minutes). */
const MARGINS = [0, 15, 30, 60, 90, 120, 180, 240];
function marginLabel(m: number): string {
  return m < 60 ? `${m} min` : `${m / 60} h`.replace(".5 h", "½ h");
}
