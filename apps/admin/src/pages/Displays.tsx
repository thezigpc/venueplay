import { useEffect, useState } from "react";
import { isApp } from "@bargames/sdk";
import { MediaControls, useMediaItems } from "./MediaControls";
import { Remote, TvApps } from "./Remote";
import { RoomDevices, TvCaptions } from "./RoomDevices";
import { OnCastLinks, castLinks, openCastLink } from "./OnCastLinks";
import { go } from "../nav";
import { api, type CastSettings, type Display, type Game, type MediaProvider, type RokuAppStatus, type StartupRule, type StreamSettings, type VideoEnds } from "../api";

const PREVIEWS_KEY = "bargames.tvPreviews";
export const readPreviews = () => {
  try {
    return localStorage.getItem(PREVIEWS_KEY) !== "off";
  } catch {
    return true;
  }
};
import { useAction, useLoad } from "../useLoad";

export function DisplaysPage({ selected, tab }: { selected?: string; tab?: string }) {
  const displays = useLoad(api.displaysAll, 10_000);
  const startup = useLoad(api.tvStartup);
  const media = useLoad(api.media, 5000);
  const games = useLoad(api.games);
  // Box 0.43.0: which TVs show captions now (a CC mark on their tiles).
  const captions = useLoad(api.captions, 10_000);
  const ccTvs = captions.data && !captions.data.off ? captions.data.tvs : [];
  const reloadAll = async () => {
    await Promise.all([displays.reload(), startup.reload()]);
  };
  const { busy, run } = useAction(reloadAll, displays.setError);
  const [adding, setAdding] = useState(false);
  const [group, setGroup] = useState("");
  const [note, setNote] = useState("");
  const [previews, setPreviews] = useState(readPreviews);
  const togglePreviews = (on: boolean) => {
    setPreviews(on);
    try {
      localStorage.setItem(PREVIEWS_KEY, on ? "on" : "off");
    } catch {
      /* this iPad only */
    }
  };
  const all = displays.data ?? [];
  const list = all.filter((d) => !d.ignored);
  const ignoredTvs = all.filter((d) => d.ignored);
  const groups = [...new Set(list.map((d) => d.group).filter(Boolean))] as string[];
  const shown = list.filter((d) => !group || d.group === group);
  const sel = list.find((d) => d.id === selected);
  const detachAll = () => {
    if (!window.confirm("Detach the box from every TV?\n\nIt stops everything the box casts and plays on them, including YouTube started from the box. TVs aren't switched off: they go back to their own home screen.")) return;
    run(async () => {
      const r = await api.detachAll();
      const failed = Object.keys(r.failed).length + r.media.filter((m) => !m.ok).length;
      setNote(`Detached from ${r.stopped.length} TV${r.stopped.length === 1 ? "" : "s"}.${failed ? ` ${failed} didn't answer; they'll stop when they reconnect.` : ""}`);
    });
  };
  const providers = media.data?.providers ?? [];
  // Box 0.27.1: step to the TV before or after this one (in the room filter's order) without leaving the panel.
  const neighbour = (step: number) => {
    const order = sel && shown.some((d) => d.id === sel.id) ? shown : list;
    const i = order.findIndex((d) => d.id === sel?.id);
    return i < 0 || order.length < 2 ? undefined : order[(i + step + order.length) % order.length].id;
  };

  return (
    <div className={`tv-layout${sel ? " has-panel" : ""}`}>
      <div className="tv-main">
        <div className="page-head">
          <h1>TVs &amp; Devices</h1>
          <button type="button" disabled={busy || !list.length} onClick={() => run(async () => void (await api.idleTvs(), setNote("Every TV is on the idle screen.")))}>
            All to idle screen
          </button>
          <button type="button" disabled={busy || !all.length} onClick={detachAll}>
            Detach from all TVs
          </button>
          <button type="button" aria-expanded={adding} onClick={() => setAdding(!adding)}>
            Add a TV
          </button>
        </div>
        {note && <p className="muted">{note}</p>}
        <RokuAppUpdates reload={displays.reload} />
        {displays.error && <p className="error">{displays.error}</p>}
        {adding && (
          <div className="grid stack-gap">
            <AddTvCard busy={busy} run={run} setNote={setNote} previews={previews} togglePreviews={togglePreviews} hasStartup={Object.keys(startup.data ?? {}).length > 0} />
            <VenueboxCard reload={displays.reload} tvs={list} />
            <CastFromGames />
          </div>
        )}
        {groups.length > 0 && (
          <div className="chips" role="group" aria-label="Filter by room">
            <button type="button" className={`chip${group ? "" : " on"}`} aria-pressed={!group} onClick={() => setGroup("")}>
              All · {list.length}
            </button>
            {groups.map((g) => (
              <button key={g} type="button" className={`chip${group === g ? " on" : ""}`} aria-pressed={group === g} onClick={() => setGroup(g)}>
                {g} · {list.filter((d) => d.group === g).length}
              </button>
            ))}
          </div>
        )}
        <div className="tv-wall">
          {shown.map((d) => (
            <TvTile key={d.id} d={d} media={providers} previews={previews} selected={d.id === sel?.id} cc={ccTvs.includes(d.id)} onClick={() => go("tvs", d.id)} />
          ))}
        </div>
        {displays.data && !all.length && <p className="muted">No TVs yet. Use "Add a TV" to find the Rokus and Apple TVs on this network.</p>}
        {ignoredTvs.length > 0 && (
          <details className="ignored-tvs">
            <summary>
              Ignored TVs · {ignoredTvs.length}
            </summary>
            <p className="muted small-print">The box leaves these alone: it doesn't check on them, cast to them or use them in scenes. Their names, rooms and pairings are kept.</p>
            {ignoredTvs.map((d) => (
              <div key={d.id} className="game-row">
                <div className="game-main">
                  <b>{d.label || d.name}</b>
                  <div className="muted game-sub">{[d.group, kindOf(d)].filter(Boolean).join(" · ")}</div>
                </div>
                <button type="button" disabled={busy} onClick={() => run(async () => void (await api.ignoreDisplay(d.id, false), setNote(`${d.label || d.name} is back.`)))}>
                  Stop ignoring
                </button>
              </div>
            ))}
          </details>
        )}
        {list.length > 0 && !sel && <p className="muted small-print">Tap a TV to control it.</p>}
        {!sel && <RoomDevices displays={list} />}
      </div>
      {sel && (
        <TvPanel key={sel.id} d={sel} tab={tab} prev={neighbour(-1)} next={neighbour(1)} busy={busy} run={run} reload={displays.reload} previews={previews} startup={startup.data?.[sel.id]} games={games.data ?? []} media={providers} reloadMedia={media.reload} />
      )}
    </div>
  );
}

/** Box 0.29.2: a phone-width screen (the same 760 px the layout switches at). */
function usePhone(): boolean {
  const q = "(max-width: 760px)";
  const [phone, setPhone] = useState(() => window.matchMedia?.(q).matches ?? false);
  useEffect(() => {
    const m = window.matchMedia?.(q);
    if (!m) return;
    const on = () => setPhone(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return phone;
}

const STREAM_LABEL: Record<string, string> = {
  streaming: "casting",
  connecting: "connecting…",
  pin_required: "waiting for its AirPlay code",
  dropped: "lost connection, retrying",
  error: "error",
};

/** One line on what a TV shows now, and whether that needs attention. */
export function describeTv(d: Display, media: MediaProvider[] = []): { text: string; warn: boolean } {
  // Box 0.56.0: a Venuebox app that isn't open on its device is nothing to worry about.
  if (d.health?.online === false) return d.health.closed ? { text: "App closed", warn: false } : { text: "Not answering", warn: true };
  const target = media.flatMap((p) => p.targets.filter((t) => t.displayId === d.id).map((t) => ({ p, t }))).find((x) => ["playing", "paused", "starting"].includes(x.t.state));
  if (target) return { text: `${target.p.displayName}${target.t.nowPlaying?.listName ? ` · ${target.t.nowPlaying.listName}` : ""} · ${target.t.state}`, warn: false };
  if (d.stream) {
    const state = d.stream.state === "streaming" ? "" : ` · ${STREAM_LABEL[d.stream.state] ?? d.stream.state}`;
    // Box 0.56.0: a Roku TV with the Venuebox app says which way this cast went.
    const via = d.capabilities?.app ? (d.stream.delivery === "scene" ? " · TV app" : " · stream") : "";
    // Box 0.23.1: a screen plugged into the box says what's really on it (a page opened by touch too).
    const shown = d.driver === "local" && d.onScreen ? d.onScreen.name : d.content?.kind === "idle" ? "Idle screen" : (d.content?.title ?? "Showing a page");
    return { text: `${shown}${via}${state}`, warn: d.stream.state !== "streaming" && d.stream.state !== "connecting" };
  }
  // Box 0.20.0: the TV's own word on what's on it beats what the box last sent there.
  if (d.onScreen) return { text: d.onScreen.home ? "TV home screen" : `On the TV: ${d.onScreen.name}`, warn: false };
  if (d.content?.kind === "external") return { text: d.content.title ?? d.content.app ?? "A TV app", warn: false };
  if (d.content?.kind === "idle") return { text: "Idle screen", warn: false };
  return { text: "Nothing from the box", warn: false };
}

/** Box 0.56.0: delivery methods in staff's words. */
const DELIVERY_NAME: Record<string, string> = { scene: "Venuebox app, when the page supports it", airplay: "Stream (AirPlay)" };

const kindOf = (d: Display) => (d.driver === "airplay" ? (d.model ? `AirPlay · ${d.model}` : "AirPlay") : d.driver === "venuebox" ? "Venuebox app" : (d.model ?? d.driver));

/** A TV on the wall: what it shows (a live picture when the box is casting to it), name, room. */
export function TvTile({ d, media, previews, selected, cc, onClick, children }: { d: Display; media: MediaProvider[]; previews: boolean; selected?: boolean; cc?: boolean; onClick?: () => void; children?: React.ReactNode }) {
  const now = describeTv(d, media);
  const body = (
    <>
      {previews && d.stream ? (
        <TvPreview id={d.id} />
      ) : (
        <span className={`tv-screen${d.health?.online === false && !d.health.closed ? " offline" : ""}`}>{now.text}</span>
      )}
      <b>
        {d.label || d.name}
        {cc && (
          <span className="cc-mark" title="Shows live captions">
            CC
          </span>
        )}
      </b>
      <span className={now.warn ? "warn tv-sub" : "tv-sub"}>{[d.group, previews && d.stream ? now.text : kindOf(d)].filter(Boolean).join(" · ")}</span>
    </>
  );
  if (!onClick)
    return (
      <div className="tv-tile">
        {body}
        {children}
      </div>
    );
  return (
    <button type="button" className={`tv-tile${selected ? " selected" : ""}`} aria-pressed={selected} onClick={onClick}>
      {body}
    </button>
  );
}

/** Finding and adding TVs, and the page's own switches. */
function AddTvCard({ busy, run, setNote, previews, togglePreviews, hasStartup }: { busy: boolean; run: (fn: () => Promise<unknown>) => void; setNote: (s: string) => void; previews: boolean; togglePreviews: (on: boolean) => void; hasStartup: boolean }) {
  const [host, setHost] = useState("");
  const [kind, setKind] = useState<"roku" | "airplay" | "vizio" | "appletv">("roku");
  const add = { roku: api.addRoku, airplay: api.addAirplay, vizio: api.addVizio, appletv: api.addAppleTv }[kind];
  return (
    <section className="card wide">
      <h2>Add a TV</h2>
      <div className="buttons">
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            run(async () => {
              const r = await api.discover();
              setNote(`Found ${r.found} device(s).${r.errors.length ? ` Problems: ${r.errors.join("; ")}` : ""}`);
            })
          }
        >
          Find TVs on this network
        </button>
        <select value={kind} onChange={(e) => setKind(e.target.value as "roku" | "airplay" | "vizio" | "appletv")} aria-label="Kind of TV">
          <option value="roku">Roku</option>
          <option value="vizio">Vizio (SmartCast)</option>
          <option value="appletv">Apple TV</option>
          <option value="airplay">Other AirPlay TV</option>
        </select>
        <input placeholder="Or add by IP address" value={host} onChange={(e) => setHost(e.target.value)} aria-label="IP address" />
        <button disabled={!host || busy} onClick={() => run(() => add(host).then(() => setHost("")))}>
          Add
        </button>
      </div>
      <label className="check">
        <input type="checkbox" checked={previews} onChange={(e) => togglePreviews(e.target.checked)} /> Show a live picture of what each TV is showing
      </label>
      {hasStartup && (
        <div className="inline">
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                const r = await api.runTvStartup();
                setNote(r.waiting.length ? `Starting ${r.waiting.length} TV(s) as after a reboot; offline TVs are retried for 30 minutes.` : "No TV has a startup choice.");
              })
            }
          >
            Try startup choices now
          </button>
          <span className="muted">Does what a reboot does, without rebooting.</span>
        </div>
      )}
    </section>
  );
}

// Box 0.27.1: what's on, the buttons and the remote share one Control tab (old #…/now and #…/remote links land there).
// Box 0.29.2: on a phone the remote has a tab (and the page) to itself.
const PANEL_TABS = [
  { id: "control", label: "Control" },
  { id: "remote", label: "Remote" },
  { id: "apps", label: "Apps" },
  { id: "setup", label: "Setup" },
] as const;

/** Everything for one TV, in tabs: control (what it shows, its buttons), its remote, its apps, its setup.
 *  Beside a compact TV list in landscape; a sheet over the TV wall in portrait. */
function TvPanel({
  d,
  tab,
  prev,
  next,
  busy,
  run,
  reload,
  previews,
  startup,
  games,
  media,
  reloadMedia,
}: {
  d: Display;
  tab?: string;
  prev?: string;
  next?: string;
  busy: boolean;
  run: (fn: () => Promise<unknown>) => void;
  reload: () => unknown;
  previews: boolean;
  startup?: StartupRule;
  games: Game[];
  media: MediaProvider[];
  reloadMedia: () => unknown;
}) {
  const [settings, setSettings] = useState<StreamSettings | null>(d.streamSettings ?? null);
  const [touch, setTouch] = useState(Boolean(d.touch));
  const [label, setLabel] = useState(d.label ?? "");
  const [group, setGroup] = useState(d.group ?? "");
  const [delivery, setDelivery] = useState(d.delivery ?? "");
  const [saved, setSaved] = useState("");
  const online = d.health?.online;
  const stream = d.stream;
  const canPair = d.capabilities?.delivery.includes("airplay");
  const hasRemote = (d.capabilities?.remoteKeys?.length ?? 0) > 0;
  const hasApps = Boolean(d.capabilities?.apps);
  const phone = usePhone();
  const tabs = PANEL_TABS.filter((t) => (t.id === "apps" ? hasApps : t.id === "remote" ? hasRemote : true));
  const active = tabs.find((t) => t.id === tab)?.id ?? "control";
  const keepTab = active === "control" ? undefined : active;
  const now = describeTv(d, media);

  return (
    <aside className="tv-panel" aria-label={d.label || d.name}>
      <div className="tv-panel-head">
        {phone && (
          <button type="button" className="ghost step" aria-label="Back to all TVs" onClick={() => go("tvs")}>
            ‹
          </button>
        )}
        <div>
          <h2>{d.label || d.name}</h2>
          <span className="muted">
            {[d.group, kindOf(d), d.health?.powerMode ?? (online ? "online" : "offline")].filter(Boolean).join(" · ")}
          </span>
        </div>
        {prev && (
          <button type="button" className="ghost step" aria-label="Previous TV" onClick={() => go("tvs", prev, ...(keepTab ? [keepTab] : []))}>
            {phone ? "▲" : "‹"}
          </button>
        )}
        {next && (
          <button type="button" className="ghost step" aria-label="Next TV" onClick={() => go("tvs", next, ...(keepTab ? [keepTab] : []))}>
            {phone ? "▼" : "›"}
          </button>
        )}
        {!phone && (
          <button type="button" className="ghost close" aria-label="Close" onClick={() => go("tvs")}>
            ×
          </button>
        )}
      </div>
      <div className="seg" role="tablist" aria-label="TV controls">
        {tabs.map((t) => (
          <button key={t.id} type="button" role="tab" aria-selected={t.id === active} className={t.id === active ? "on" : ""} onClick={() => go("tvs", d.id, t.id)}>
            {t.label}
          </button>
        ))}
      </div>

      {active === "control" && (
        <div className="tv-control">
        <div className="tv-panel-body">
          {previews && stream ? <TvPreview id={d.id} /> : <span className={`tv-screen big${online === false ? " offline" : ""}`}>{now.text}</span>}
          <p className={now.warn ? "warn" : ""}>
            <b>{now.text}</b>
            {stream?.settings ? <span className="muted"> · {stream.settings}</span> : null}
            {stream?.detail ? <span className="muted"> ({stream.detail})</span> : null}
          </p>
          {canPair && stream?.needsCode && <Pairing d={d} needsCode reload={reload} />}
          <ShowOnTv d={d} games={games} reload={reload} />
          <MediaControls displayId={d.id} providers={media} reload={reloadMedia} />
          <div className="buttons">
            <button disabled={busy} onClick={() => run(() => api.idleTvs({ displayIds: [d.id] }))}>
              Idle screen
            </button>
            {stream && (
              <button disabled={busy} onClick={() => run(() => api.show({ displayIds: [d.id] }, { kind: "off" }))}>
                Stop casting
              </button>
            )}
            {d.capabilities?.power && (
              <>
                <button disabled={busy} onClick={() => run(() => api.power(d.id, true))}>
                  Power on
                </button>
                <button disabled={busy} onClick={() => run(() => api.power(d.id, false))}>
                  Power off
                </button>
              </>
            )}
            {d.driver === "venuebox" && online && (
              <button type="button" onClick={() => void api.identify(d.id)}>
                Flash its name
              </button>
            )}
          </div>
          <TvCaptions d={d} />
          {(d.capabilities?.inputs.length ?? 0) > 0 && (
            <div className="tv-inputs">
              <span className="muted">Input</span>
              <div className="buttons">
                {d.capabilities!.inputs.map((i) => (
                  <button key={i} type="button" disabled={busy || online === false} onClick={() => run(() => api.setInput(d.id, i))}>
                    {inputLabel(i, d.driver)}
                  </button>
                ))}
              </div>
            </div>
          )}
          {d.capabilities?.control && !d.capabilities.control.paired && (
            <p className="muted small-print">
              {d.driver === "appletv" ? "To use this Apple TV's remote and apps from here, pair it once:" : "To switch this TV on and off, change its input or use its remote from here, pair it once:"} <a href={`#tvs/${encodeURIComponent(d.id)}/setup`} onClick={(e) => (e.preventDefault(), go("tvs", d.id, "setup"))}>Setup &gt; Pair TV control</a>.
            </p>
          )}
        </div>
        </div>
      )}

      {/* Box 0.39.1: the remote is its own tab everywhere (it was under the controls on wide screens). */}
      {active === "remote" && hasRemote && (
        <div className="tv-panel-body">
          <p className={now.warn ? "warn" : "muted"}>
            On now: <b>{now.text}</b>
            {/* Box 0.39.2: the app's status line (a Venuebox PC's "Volume 40%"). */}
            {stream?.detail ? <span> · {stream.detail}</span> : null}
          </p>
          <Remote d={d} keys={d.capabilities!.remoteKeys!} embedded />
        </div>
      )}

      {active === "apps" && hasApps && (
        <div className="tv-panel-body">
          <TvApps d={d} online={online !== false} />
        </div>
      )}

      {active === "setup" && (
        <div className="tv-panel-body">
          <label>
            Name
            <input placeholder={d.name} value={label} onChange={(e) => setLabel(e.target.value)} />
          </label>
          <label>
            Room (group)
            <input placeholder="e.g. Main room, Patio" value={group} onChange={(e) => setGroup(e.target.value)} />
          </label>
          <label>
            How the box sends to it
            <select value={delivery} onChange={(e) => setDelivery(e.target.value)}>
              <option value="">Auto ({DELIVERY_NAME[d.capabilities?.delivery[0] ?? ""] ?? d.capabilities?.delivery[0] ?? "none"})</option>
              {(d.capabilities?.delivery ?? []).map((m) => (
                <option key={m} value={m}>
                  {DELIVERY_NAME[m] ?? m}
                </option>
              ))}
            </select>
          </label>
          {canPair && <StreamSettingsFields value={settings} onChange={setSettings} />}
          {d.capabilities?.touch && (
            <div className="touch-setting">
              <label className="inline">
                <input type="checkbox" checked={touch} onChange={(e) => setTouch(e.target.checked)} style={{ width: "auto" }} /> Touch screen: people can tap it
              </label>
              <p className="muted small-print">
                {d.driver === "venuebox"
                  ? d.capabilities.touch.devices.length
                    ? "The Venuebox app found a touchscreen. Touch on makes it a kiosk: the app stays on the venue's pages and apps know it's one of the box's screens."
                    : "The Venuebox app hasn't reported a touchscreen (an older app, or none on this screen). You can still switch it on."
                  : d.capabilities.touch.devices.length
                    ? `Touchscreen found: ${d.capabilities.touch.devices.join(", ")}.`
                    : "No touchscreen found yet: plug its USB cable into the box."}{" "}
                With touch on, the screen only opens the venue's own pages, and games show their own big keyboard. Off: the screen ignores any touch, mouse or keyboard.
              </p>
            </div>
          )}
          <div className="buttons">
            <button
              className="primary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.patchDisplay(d.id, { label, group, delivery: delivery || undefined, ...(canPair ? { streamSettings: settings } : {}), ...(d.capabilities?.touch && touch !== Boolean(d.touch) ? { touch } : {}) });
                  setSaved("Saved.");
                })
              }
            >
              Save
            </button>
            {saved && <span className="ok">{saved}</span>}
          </div>
          <StartupChoice d={d} rule={startup} games={games} run={run} busy={busy} media={media.filter((p) => p.targets.some((t) => t.displayId === d.id))} />
          {d.video && <TvVideoEnds d={d} games={games} />}
          {d.capabilities?.control && <ControlPairing d={d} paired={d.capabilities.control.paired} reload={reload} />}
          {d.capabilities?.moviePairing && <ControlPairing d={d} paired={d.capabilities.moviePairing.paired} reload={reload} movies />}
          {canPair && <Pairing d={d} needsCode={Boolean(stream?.needsCode)} reload={reload} />}
          {d.driver === "roku" && <RokuAppSetup d={d} reload={reload} />}
          <div className="forget-tv">
            <h3 className="sub-head">Ignore this TV</h3>
            <p className="muted small-print">
              For a TV that's away (at the other site, or unplugged). The box stops checking on it and leaves it out of casting, scenes and startup choices, but keeps its name, room and pairings. Bring it back from "Ignored TVs" at the bottom of this page.
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api.ignoreDisplay(d.id, true);
                  go("tvs");
                })
              }
            >
              Ignore this TV
            </button>
          </div>
          <div className="forget-tv">
            <h3 className="sub-head">Forget this TV</h3>
            <p className="muted small-print">
              Removes it from the box, with its startup choice. Use it for TVs from another venue. A TV still on this network comes back the next time you scan.
            </p>
            <button
              className="danger"
              disabled={busy}
              onClick={() => {
                const note = stream ? "\n\nThe box stops casting to it." : "";
                if (!window.confirm(`Forget "${d.label || d.name}"?${note}`)) return;
                run(async () => {
                  await api.forgetDisplay(d.id);
                  go("tvs");
                });
              }}
            >
              Forget this TV
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}

/**
 * Put a game or app on this TV now. A game gets a new room, hosted by whoever joins first
 * from the TV's QR code (games on SDK 0.7.0); an app (the menu) just shows.
 */
function ShowOnTv({ d, games, reload }: { d: Display; games: Game[]; reload: () => unknown }) {
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  // SDK 0.32.0: what was just put on the TV, for its own links, and the room's host screen when we stay here.
  const [shown, setShown] = useState<{ game: Game; hostUrl?: string }>();
  // Box 0.31.0: kiosk apps (pages people tap) only for touch screens.
  const castable = games.filter((g) => g.enabled && g.manifest.routes.table && (isApp(g.manifest) || g.manifest.commands.includes("create_room")) && (!g.manifest.kiosk || d.touch));
  // Box 0.24.0: players' pages, for touch screens used as kiosks or host screens.
  const pages = games.filter((g) => g.enabled && !isApp(g.manifest) && g.manifest.routes.player);
  // Box 0.38.0: apps' other screen pages (a staff counter screen…); touch-only ones for touch screens.
  const views = games.filter((g) => g.enabled).flatMap((g) => (g.manifest.views ?? []).filter((v) => !v.touch || d.touch).map((v) => ({ g, v })));
  if (!castable.length && !pages.length && !views.length) return null;
  const show = async () => {
    setShown(undefined);
    if (pick.startsWith("view:")) {
      const [, gameId, view] = pick.split(":");
      setBusy(true);
      setMsg("");
      try {
        const r = await api.castPage({ page: "view", gameId, view, displayIds: [d.id] });
        const res = r.results[d.id];
        setMsg(res && !res.ok ? (res.message ?? "The screen didn't start.") : "On the screen.");
        const g = games.find((x) => x.id === gameId);
        if (g && res?.ok !== false) setShown({ game: g });
      } catch (e) {
        setMsg((e as Error).message);
      } finally {
        setBusy(false);
        void reload();
      }
      return;
    }
    if (pick === "page:players" || pick.startsWith("page:game:")) {
      setBusy(true);
      setMsg("");
      try {
        const r = await api.castPage(pick === "page:players" ? { page: "players", displayIds: [d.id] } : { page: "game", gameId: pick.slice(10), displayIds: [d.id] });
        const res = r.results[d.id];
        setMsg(res && !res.ok ? (res.message ?? "The TV didn't start.") : d.touch ? "On the screen. People can tap it to join or host." : "On the TV. Switch Touch on (Setup) if people should tap it.");
      } catch (e) {
        setMsg((e as Error).message);
      } finally {
        setBusy(false);
        void reload();
      }
      return;
    }
    const g = castable.find((x) => x.id === pick);
    if (!g) return;
    setBusy(true);
    setMsg(isApp(g.manifest) ? `Starting ${g.context.game.displayName}…` : `Creating a ${g.context.game.displayName} room…`);
    try {
      const r = await api.cast({ gameId: g.id, displayIds: [d.id], firstJoinerHosts: true });
      const res = r.results[d.id];
      // Box 0.30.0: whoever started the room hosts it. This device goes to the room's host
      // screen (that also closes the first-scanner-hosts offer). Same tab: a new tab opened
      // after an await is blocked as a popup on iPhones and iPads.
      if (res?.ok && r.created && r.hostUrl && !castLinks(g).length) {
        setMsg(`Room ${r.roomCode} is on the TV. Opening the host screen…`);
        window.location.assign(r.hostUrl);
        return;
      }
      // SDK 0.33.0: the app has a page for whoever cast it: this device goes there.
      if (res?.ok && (await openCastLink(g, [d.id]))) {
        setMsg(`${g.context.game.displayName} is on the TV. Opening its controls…`);
        return;
      }
      setMsg(
        res && !res.ok
          ? (res.message ?? "The TV didn't start.")
          : r.roomCode
            ? `Room ${r.roomCode} is on the TV. The first person to scan its QR code hosts.`
            : `${g.context.game.displayName} is on the TV.`,
      );
      if (res?.ok !== false) setShown({ game: g, ...(r.created && r.hostUrl ? { hostUrl: r.hostUrl } : {}) });
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
      void reload();
    }
  };
  return (
    <div>
      <label>
        Show on this TV
        <span className="inline">
          <select value={pick} onChange={(e) => setPick(e.target.value)}>
            <option value="">Pick a game or app…</option>
            <optgroup label="On the TV">
              {castable.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.context.game.displayName}
                  {isApp(g.manifest) ? "" : " (new room, you host)"}
                </option>
              ))}
            </optgroup>
            <optgroup label="Sign-in pages, for touch screens people tap (kiosk)">
              <option value="page:players">Players' sign-in page (all games)</option>
              {pages.map((g) => (
                <option key={g.id} value={`page:game:${g.id}`}>
                  {g.context.game.displayName}: sign-in page (join or host by tapping the screen)
                </option>
              ))}
            </optgroup>
            {views.length > 0 && (
              <optgroup label="Other screens apps offer">
                {views.map(({ g, v }) => (
                  <option key={`${g.id}:${v.id}`} value={`view:${g.id}:${v.id}`}>
                    {g.context.game.displayName}: {v.name}
                    {v.staff ? " (for staff)" : ""}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
          <button className="primary" type="button" disabled={!pick || busy} onClick={() => void show()}>
            Show
          </button>
        </span>
      </label>
      {msg && <p className="muted">{msg}</p>}
      {shown?.hostUrl && (
        <p>
          <a href={shown.hostUrl}>Open the host screen for this room</a>
        </p>
      )}
      {shown && <OnCastLinks game={shown.game} tvs={[{ id: d.id, name: d.label || d.name }]} />}
    </div>
  );
}

/** Venuebox apps (desktop, Android, iOS…): pair by the code they show; rename; remove. */
/**
 * Box 0.56.0: a newer Venuebox Roku app is out for TVs the box installed it on: one button
 * updates them all, one after the other. A TV showing something else is skipped and named.
 */
function RokuAppUpdates({ reload }: { reload: () => unknown }) {
  const updates = useLoad(api.rokuAppUpdates, 5 * 60_000);
  const [busy, setBusy] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const tvs = updates.data?.tvs ?? [];
  if (!tvs.length && !lines.length) return null;
  const run = async () => {
    setBusy(true);
    const out: string[] = [];
    for (const tv of tvs) {
      setLines([...out, `${tv.name}: installing…`]);
      const r = await api.rokuAppInstall(tv.id).catch((e: Error) => ({ ok: false as const, message: e.message }));
      out.push(`${tv.name}: ${r.ok ? `updated to ${r.version}` : r.message}`);
    }
    setLines(out);
    setBusy(false);
    await updates.reload();
    void reload();
  };
  return (
    <div className="card stack-gap" role="status">
      {tvs.length > 0 && (
        <div className="row">
          <div>
            <b>Venuebox app {updates.data?.latest} is out for Roku TVs</b>
            <small>
              {tvs.map((t) => `${t.name} (has ${t.installed})`).join(", ")}. Updating restarts the app on each TV, about a minute apiece.
            </small>
          </div>
          <div className="buttons">
            <button className="primary" disabled={busy} onClick={() => void run()}>
              {busy ? "Updating…" : tvs.length === 1 ? "Update it" : `Update all ${tvs.length}`}
            </button>
          </div>
        </div>
      )}
      {lines.map((l, i) => (
        <p key={i} className="muted">
          {l}
        </p>
      ))}
    </div>
  );
}

function VenueboxCard({ reload, tvs = [] }: { reload: () => unknown; tvs?: Display[] }) {
  const view = useLoad(api.venuebox, 10_000);
  const downloads = useLoad(api.venueboxDownloads);
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [msg, setMsg] = useState("");
  const pair = async () => {
    setMsg("");
    try {
      const dev = await api.pairVenuebox(code, name);
      setMsg(`Paired ${dev.name}: ${dev.screens.length} screen(s) added below.`);
      setCode("");
      setName("");
      await Promise.all([view.reload(), reload()]);
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  if (view.error && !view.data) return null; // Venuebox clients turned off on this box
  const devices = view.data?.devices ?? [];
  return (
    <section className="card wide">
      <h2>Venuebox apps</h2>
      <p className="muted">
        PCs, Android TVs and iPads running the Venuebox app. They render games themselves (no encoding on the box). To pair one, open the app, point it at this box, and type the code it shows.
      </p>
      {/* Box 0.38.2: get the app here (the latest releases). */}
      {(downloads.data?.windows || downloads.data?.android) && (
        <div className="buttons">
          {downloads.data.windows && (
            <a className="btn" href={downloads.data.windows.url} download>
              ⬇ Windows app {downloads.data.windows.version} ({Math.round(downloads.data.windows.size / 1e6)} MB)
            </a>
          )}
          {downloads.data.android && (
            <a className="btn" href={downloads.data.android.url} download>
              ⬇ Android app {downloads.data.android.version} ({Math.round(downloads.data.android.size / 1e6)} MB)
            </a>
          )}
        </div>
      )}
      {downloads.data?.android && (
        <p className="muted small-print">
          Android: open the download on the device and allow installs from your browser or file manager. On an Android TV, use a file manager, or ask us to sideload it. The Windows app updates itself after that (Settings in the app).
        </p>
      )}
      <div className="inline">
        <input placeholder="6-digit code" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} style={{ maxWidth: 140 }} />
        <input placeholder="Name (optional), e.g. Patio PC" value={name} onChange={(e) => setName(e.target.value)} />
        <button className="primary" disabled={code.length !== 6} onClick={() => void pair()}>
          Pair
        </button>
      </div>
      {(view.data?.pending ?? []).length > 0 && (
        <p className="muted">
          Waiting to pair: {view.data!.pending.map((p) => `${p.name} (${p.platform}, ${p.screens} screen(s))`).join(", ")}
        </p>
      )}
      {msg && <p className="muted">{msg}</p>}
      {devices.map((dv) => (
        <div key={dv.id} className="row">
          <div>
            <b>
              <span className={`dot ${dv.online ? "on" : "off"}`} /> {dv.name}
            </b>
            <small>
              {dv.platform}
              {dv.model ? ` · ${dv.model}` : ""} · {dv.screens.length} screen(s){dv.appVersion ? ` · app ${dv.appVersion}` : ""} · {dv.online ? "online" : dv.lastSeen ? `last seen ${new Date(dv.lastSeen).toLocaleString()}` : "never connected"}
              {/* Box 0.56.0: a Roku's app isn't a TV of its own: it's listed with its TV. */}
              {tvs.some((t) => t.capabilities?.app?.device === dv.id) ? ` · the app on ${tvs.find((t) => t.capabilities?.app?.device === dv.id)!.label || tvs.find((t) => t.capabilities?.app?.device === dv.id)!.name} (cast to that TV)` : ""}
            </small>
          </div>
          <div className="buttons">
            {/* Box 0.39.0: Wake-on-LAN (the PC needs it switched on in its network adapter and BIOS). */}
            {!dv.online && (dv.wake ?? 0) > 0 && (
              <button
                title="Sends a Wake-on-LAN packet to every network adapter it reported. Works on PCs plugged in by cable, with Wake on LAN switched on."
                onClick={() =>
                  void api.wakeVenuebox(dv.id).then(
                    () => setMsg(`Wake sent to ${dv.name}. It shows up as online within a minute if it woke.`),
                    (e: unknown) => setMsg(String((e as Error).message ?? e)),
                  )
                }
              >
                Wake
              </button>
            )}
            <button
              onClick={() => {
                const n = window.prompt("Name for this device", dv.name);
                if (n?.trim()) void api.renameVenuebox(dv.id, n.trim()).then(() => Promise.all([view.reload(), reload()]));
              }}
            >
              Rename
            </button>
            <button
              className="danger"
              onClick={() => window.confirm(`Remove ${dv.name}? Its screens disappear from the box, and it has to pair again.`) && void api.revokeVenuebox(dv.id).then(() => Promise.all([view.reload(), reload()]))}
            >
              Remove
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

/** "When the box starts": what this TV shows after the box boots (saved right away). */
function StartupChoice({ d, rule, games, run, busy, media }: { d: Display; rule?: StartupRule; games: Game[]; run: (fn: () => Promise<unknown>) => void; busy: boolean; media: MediaProvider[] }) {
  const value = !rule || rule.mode === "last" ? "last" : rule.mode === "game" ? `game:${rule.gameId}` : rule.mode === "media" ? `media:${rule.gameId}:${rule.itemId}` : rule.mode;
  const provider = media[0];
  const { items } = useMediaItems(provider?.gameId);
  const castable = games.filter((g) => g.manifest.routes.table && (!g.manifest.kiosk || d.touch));
  const choose = (v: string) => {
    const next: StartupRule = v.startsWith("game:")
      ? { mode: "game", gameId: v.slice(5) }
      : v.startsWith("media:")
        ? { mode: "media", gameId: v.split(":")[1], itemId: v.split(":").slice(2).join(":") }
        : { mode: v as "last" | "idle" | "off" };
    run(() => api.setTvStartup(d.id, next));
  };
  return (
    <label>
      When the box starts
      <select value={value} disabled={busy} onChange={(e) => choose(e.target.value)}>
        <option value="last">Keep what it was showing</option>
        <option value="idle">The idle screen</option>
        {castable
          .filter((g) => isApp(g.manifest))
          .map((g) => (
            <option key={g.id} value={`game:${g.id}`}>
              {g.context.game.displayName}
              {g.enabled ? "" : " (turned off)"}
            </option>
          ))}
        {castable
          .filter((g) => !isApp(g.manifest) && g.manifest.commands.includes("create_room"))
          .map((g) => (
            <option key={g.id} value={`game:${g.id}`}>
              {g.context.game.displayName}: a new room
              {g.enabled ? "" : " (turned off)"}
            </option>
          ))}
        {provider &&
          (items ?? [])
            .filter((i) => i.kind === "list")
            .map((i) => (
              <option key={i.id} value={`media:${provider.gameId}:${i.id}`}>
                {provider.displayName}: {i.name}
              </option>
            ))}
        <option value="off">Nothing (leave the TV alone)</option>
      </select>
    </label>
  );
}

/** What the box is sending this TV, refreshed every few seconds while the card is on screen. */
function TvPreview({ id }: { id: string }) {
  const [src, setSrc] = useState(() => api.previewUrl(id));
  const [ok, setOk] = useState(true);
  useEffect(() => {
    const t = setInterval(() => setSrc(api.previewUrl(id)), 4000);
    return () => clearInterval(t);
  }, [id]);
  return (
    <div className="tv-preview">
      <img src={src} alt="What this TV is showing" onLoad={() => setOk(true)} onError={() => setOk(false)} style={{ display: ok ? "block" : "none" }} />
      {!ok && <span className="muted">No picture yet</span>}
    </div>
  );
}

const DEFAULT_SETTINGS: StreamSettings = { resolution: "1080p", fps: 30 };

/** Resolution, frame rate and bitrate for this TV (AirPlay). */
function StreamSettingsFields({ value, onChange }: { value: StreamSettings | null; onChange: (s: StreamSettings | null) => void }) {
  const v = value ?? DEFAULT_SETTINGS;
  const set = (patch: Partial<StreamSettings>) => onChange({ ...v, ...patch });
  return (
    <details className="stream-settings">
      <summary>
        Picture: {value ? `${v.resolution}, ${v.fps} fps${v.bitrateKbps ? `, ${v.bitrateKbps} kbps` : ""}` : "box default (1080p, 30 fps)"}
      </summary>
      <label className="inline">
        <input type="checkbox" checked={value === null} onChange={(e) => onChange(e.target.checked ? null : DEFAULT_SETTINGS)} style={{ width: "auto" }} /> Use the box default
      </label>
      {value !== null && (
        <>
          <label>
            Resolution
            <select value={v.resolution} onChange={(e) => set({ resolution: e.target.value as StreamSettings["resolution"] })}>
              <option value="2160p">4K / 2160p (Apple TV 4K; real 4K on a box with an Nvidia GPU, otherwise drawn at 4K and sent at 1080p)</option>
              <option value="1080p">1080p (recommended)</option>
              <option value="720p">720p (lighter on the box and Wi-Fi)</option>
            </select>
          </label>
          <label>
            Frame rate
            <select value={v.fps} onChange={(e) => set({ fps: Number(e.target.value) as StreamSettings["fps"] })}>
              <option value={15}>15 fps (static boards, menus)</option>
              <option value={24}>24 fps</option>
              <option value={30}>30 fps (default)</option>
              <option value={60}>60 fps (smoothest, most work)</option>
            </select>
          </label>
          <label>
            Bitrate
            <select value={v.bitrateKbps ?? 0} onChange={(e) => set({ bitrateKbps: Number(e.target.value) || undefined })}>
              <option value={0}>Automatic</option>
              <option value={2000}>2 Mbps (weak Wi-Fi)</option>
              <option value={4000}>4 Mbps</option>
              <option value={8000}>8 Mbps</option>
              <option value={12000}>12 Mbps (wired, fast motion)</option>
              <option value={20000}>20 Mbps (4K)</option>
            </select>
          </label>
        </>
      )}
      <p className="muted">Saving restarts the stream to this TV with the new settings. TVs on the same page with the same settings share one encoder.</p>
    </details>
  );
}


/** "hdmi2" → "HDMI 2"; a Vizio's "cast" is its SmartCast home screen. */
export function inputLabel(input: string, driver?: string): string {
  const m = /^hdmi-?(\d+)$/i.exec(input);
  if (m) return `HDMI ${m[1]}`;
  const names: Record<string, string> = { tuner: "Antenna", comp: "Composite", cast: driver === "vizio" ? "SmartCast" : "Cast", av: "AV" };
  return names[input.toLowerCase()] ?? input;
}

function controlText(driver: string, paired: boolean, movies = false): string {
  if (movies)
    return paired
      ? "Paired: apps can hand this TV movies over AirPlay (its Roku OS has no built-in player for links). Pair again if movies ask for it."
      : "This TV's Roku OS has no built-in player for links, so movies go over AirPlay. If a movie asks for pairing, pair once here: someone needs to see the TV, it shows a PIN. On the Roku, Settings > Apple AirPlay and HomeKit must have AirPlay on.";
  if (driver === "appletv")
    return paired
      ? "Paired: the box can use this Apple TV's remote, open its apps, type into search boxes, and wake it or put it to sleep. To let apps hand it movies, pair again and enter both PINs. Remove the pairing on the Apple TV in Settings > Remotes and Devices."
      : "Pair once so the box can use this Apple TV's remote, open its apps, type into it, wake it or put it to sleep, and hand it movies to play. Someone needs to see the TV: the Apple TV shows a 4-digit PIN, then a second one for movies.";
  return paired
    ? "Paired: the box can switch this TV on and off, change its input and use its remote. To switch it on from off, the TV's Power Mode must be Quick Start (Menu > System > Power Mode)."
    : "Pair once so the box can switch this TV on and off, change its input and use its remote. Someone needs to see the TV: it shows a 4-digit PIN. For switching on from off, set the TV's Power Mode to Quick Start (Menu > System > Power Mode).";
}

/**
 * TV control (Vizio, Apple TV): Pair → the TV shows a 4-digit PIN → enter it here. Needed once per TV;
 * after that the box can switch it on and off, change its input and use its remote.
 */
function ControlPairing({ d, paired, reload, movies = false }: { d: Display; paired: boolean; reload: () => unknown; movies?: boolean }) {
  const [phase, setPhase] = useState<"idle" | "starting" | "code" | "sending">("idle");
  const [code, setCode] = useState("");
  const [msg, setMsg] = useState("");
  const start = async () => {
    setPhase("starting");
    setMsg("Asking the TV for a PIN…");
    try {
      const r = await api.pairControl(d.id);
      setPhase(r.needsCode ? "code" : "idle");
      setMsg(r.needsCode ? "Enter the PIN the TV is showing." : (r.message ?? "Pairing failed."));
    } catch (e) {
      setPhase("idle");
      setMsg((e as Error).message);
    }
  };
  const send = async () => {
    setPhase("sending");
    try {
      const r = await api.pairControl(d.id, code);
      setCode("");
      setPhase(r.ok ? "idle" : "code");
      // Box 0.27.0: an Apple TV asks for a second PIN (AirPlay, for movies): not a failure.
      const next = !r.ok && r.needsCode && /second PIN/.test(r.message ?? "");
      setMsg(r.ok || next ? (r.message ?? "Paired.") : `${r.message ?? "Pairing failed."} Press "New PIN" for another try.`);
    } catch (e) {
      setPhase("code");
      setMsg((e as Error).message);
    }
    void reload();
  };
  return (
    <div className="pairing">
      <h3 className="sub-head">{movies ? "Movies over AirPlay" : "TV control"}</h3>
      <p className="muted small-print">{controlText(d.driver, paired, movies)}</p>
      {phase === "code" || phase === "sending" ? (
        <div className="buttons">
          <input inputMode="numeric" autoComplete="one-time-code" placeholder="PIN on the TV" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 8))} />
          <button className="primary" disabled={code.length < 4 || phase === "sending"} onClick={() => void send()}>
            Pair
          </button>
          <button disabled={phase === "sending"} onClick={() => void start()}>
            New PIN
          </button>
        </div>
      ) : (
        <button disabled={phase === "starting"} onClick={() => void start()}>
          {phase === "starting" ? "Pairing…" : paired ? "Pair TV control again" : "Pair TV control"}
        </button>
      )}
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}

/**
 * Box 0.55.0: the Venuebox app on a Roku TV. Staff switch developer mode on at the TV and
 * choose its password there; here they save that password once, and the box installs and
 * updates the app. The password is sent to the box and never shown again.
 */
function RokuAppSetup({ d, reload }: { d: Display; reload: () => unknown }) {
  const [st, setSt] = useState<RokuAppStatus | undefined>();
  const [open, setOpen] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<"" | "saving" | "installing" | "keys">("");
  const [msg, setMsg] = useState("");
  const load = () => api.rokuApp(d.id).then(setSt, (e: Error) => setMsg(e.message));
  useEffect(() => {
    if (open && !st) void load();
  }, [open]);
  const save = async () => {
    setBusy("saving");
    try {
      await api.rokuAppPassword(d.id, password);
      setPassword("");
      setMsg("Password saved.");
      await load();
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy("");
  };
  // Box 0.56.1: the box presses the developer-settings keys; the terms and the password stay at the TV.
  const developer = async (force = false) => {
    setBusy("keys");
    setMsg("Pressing the keys on the TV…");
    try {
      const r = await api.rokuAppDeveloper(d.id, force);
      if (r.ok) setMsg("Keys sent. If the TV shows its developer settings, accept Roku's terms and choose a password there. If it doesn't, press the button again or use the remote.");
      else if (r.reason === "in-use" && window.confirm(`${r.message}\n\nDo it anyway?`)) return void developer(true);
      else setMsg(r.message);
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy("");
  };
  const install = async (force = false) => {
    setBusy("installing");
    setMsg("Installing… this takes up to a minute.");
    try {
      const r = await api.rokuAppInstall(d.id, force);
      if (r.ok) setMsg(r.message ?? (r.unchanged ? `Version ${r.version} was already on the TV. Started it.` : `Installed version ${r.version} and started it. It pairs with the box by itself in a moment.`));
      else if (r.reason === "in-use" && window.confirm(`${r.message}\n\nInstall anyway?`)) return void install(true);
      else setMsg(r.message);
      await load();
      void reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
    setBusy("");
  };
  const name = d.label || d.name;
  const upToDate = st?.installed && st.latest && st.installed.version === st.latest;
  const app = d.capabilities?.app;
  return (
    <div className="pairing">
      <h3 className="sub-head">Venuebox app on this Roku</h3>
      {app && (
        <>
          <p className="muted">
            {app.running ? "Running" : "Closed (a cast opens it)"}
            {app.version ? ` · version ${app.version}` : ""}
            {app.effects === false ? " · this TV draws square corners and plain fills (Roku OS 16 adds rounded ones)" : ""}
          </p>
          {app.screensaver !== undefined && app.screensaver > 0 && (
            <p className="warn">
              The TV's screensaver starts after {app.screensaver} minute{app.screensaver === 1 ? "" : "s"} and will cover a still page. Switch it off in the TV's own settings (Settings &gt; Theme &gt; Screensavers).
            </p>
          )}
        </>
      )}
      {!open ? (
        <button onClick={() => setOpen(true)}>Set up the Venuebox app</button>
      ) : (
        <>
          <p className="muted small-print">
            The app lets this TV show the box's pages itself, with no AirPlay stream. The box installs it through the TV's developer mode. Roku's developer terms allow that for testing your own app; a TV that customers watch is your call.
          </p>
          <ol className="muted small-print">
            <li>
              Open the TV's developer settings: press the button below, or on the TV's remote press Home 3 times, Up 2 times, then Right, Left, Right, Left, Right. At the TV, accept Roku's terms, choose a password, and let the TV restart.
            </li>
            <li>Type that password here once. The box keeps it for {name} and never shows it again.</li>
            <li>Press Install. Another sideloaded app on this TV is replaced.</li>
          </ol>
          {!st ? (
            <p className="muted">Asking the TV…</p>
          ) : (
            <>
              <p className="muted">
                Developer mode: {st.developer === undefined ? "the TV isn't answering" : st.developer ? "on" : "off"} · Password: {st.hasPassword ? "saved" : "not saved"} · App:{" "}
                {st.installed ? `version ${st.installed.version} installed` : "not installed by the box"}
                {st.latest ? ` · newest: ${st.latest}` : st.latestError ? ` · newest: unknown (${st.latestError})` : ""}
              </p>
              {!st.developer && (
                <div className="buttons">
                  <button disabled={st.developer === undefined || busy !== ""} onClick={() => void developer()}>
                    {busy === "keys" ? "Pressing keys…" : "Open developer settings on the TV"}
                  </button>
                </div>
              )}
              <div className="buttons">
                <input type="password" autoComplete="off" placeholder={st.hasPassword ? "New developer password" : "Developer password"} value={password} onChange={(e) => setPassword(e.target.value.slice(0, 100))} />
                <button disabled={!password || busy !== ""} onClick={() => void save()}>
                  {busy === "saving" ? "Saving…" : "Save password"}
                </button>
              </div>
              <div className="buttons">
                <button className="primary" disabled={!st.hasPassword || st.developer === false || busy !== ""} onClick={() => void install()}>
                  {busy === "installing" ? "Installing…" : st.installed ? (upToDate ? "Install again" : "Update the app") : "Install the app"}
                </button>
                {st.hasPassword && (
                  <button disabled={busy !== ""} onClick={() => window.confirm(`Forget the developer password saved for ${name}? The app stays on the TV.`) && void api.rokuAppForget(d.id).then(load)}>
                    Forget password
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}

/** AirPlay pairing: Pair → the TV shows a code → enter it here. Needed once per TV. */
function Pairing({ d, needsCode, reload }: { d: Display; needsCode: boolean; reload: () => unknown }) {
  const [phase, setPhase] = useState<"idle" | "starting" | "code" | "sending">(needsCode ? "code" : "idle");
  const [code, setCode] = useState("");
  const [msg, setMsg] = useState("");
  useEffect(() => {
    if (needsCode && phase === "idle") setPhase("code");
  }, [needsCode, phase]);

  const start = async () => {
    setPhase("starting");
    setMsg("Connecting to the TV…");
    try {
      const r = await api.pair(d.id);
      if (r.needsCode) {
        setPhase("code");
        setMsg("Enter the code the TV is showing.");
      } else {
        setPhase("idle");
        setMsg(r.ok ? (r.message ?? "Paired.") : (r.message ?? "Pairing failed."));
      }
    } catch (e) {
      setPhase("idle");
      setMsg((e as Error).message);
    }
    void reload();
  };
  const send = async () => {
    setPhase("sending");
    try {
      const r = await api.pair(d.id, code);
      setCode("");
      if (r.ok) {
        setPhase("idle");
        setMsg("Paired. The TV goes back to what it was showing in a few seconds.");
      } else if (r.needsCode) {
        setPhase("code");
        setMsg("That code didn't work. Check the TV for a new one.");
      } else {
        setPhase("idle");
        setMsg(r.message ?? "Pairing failed.");
      }
    } catch (e) {
      setPhase("code");
      setMsg((e as Error).message);
    }
    void reload();
  };

  return (
    <div className="pairing">
      {phase === "code" || phase === "sending" ? (
        <div className="buttons">
          <input inputMode="numeric" autoComplete="one-time-code" placeholder="Code on the TV" value={code} onChange={(e) => setCode(e.target.value.trim())} />
          <button className="primary" disabled={!code || phase === "sending"} onClick={() => void send()}>
            Pair
          </button>
          <button disabled={phase === "sending"} onClick={() => void start()}>
            New code
          </button>
        </div>
      ) : (
        <button disabled={phase === "starting"} onClick={() => void start()}>
          {phase === "starting" ? "Pairing…" : "Pair (AirPlay)"}
        </button>
      )}
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}

/** Box 0.50.0: "When a video ends", as a select's value. */
const endsValue = (v: VideoEnds | undefined) => (v === undefined ? "" : typeof v === "string" ? v : `app:${v.app}`);
const endsOf = (v: string): VideoEnds => (v.startsWith("app:") ? { app: v.slice(4) } : (v as "previous" | "off" | "idle"));
function VideoEndsOptions({ games, chosen }: { games: Game[]; chosen: string }) {
  // Everything with a TV view; a game gets a new room each time.
  const pages = games.filter((g) => g.enabled && g.manifest.routes.table && (isApp(g.manifest) || g.manifest.commands.includes("create_room")));
  return (
    <>
      <option value="previous">Back to what was showing (default)</option>
      <option value="off">Let go of the TV</option>
      <option value="idle">Idle screen</option>
      {pages.map((g) => (
        <option key={g.id} value={`app:${g.id}`}>
          Show {g.context.game.displayName}
          {isApp(g.manifest) ? "" : " (new room)"}
        </option>
      ))}
      {chosen.startsWith("app:") && !pages.some((g) => `app:${g.id}` === chosen) && <option value={chosen}>Show {chosen.slice(4)} (not available: idle screen)</option>}
    </>
  );
}

/** One TV's own choice, over the venue's (saved right away). */
function TvVideoEnds({ d, games }: { d: Display; games: Game[] }) {
  const settings = useLoad(api.castSettings);
  const { busy, run } = useAction(settings.reload, settings.setError);
  const value = endsValue(settings.data?.videoEndsByTv?.[d.id]);
  const choose = (v: string) =>
    run(async () => {
      const map = { ...((await api.castSettings()).videoEndsByTv ?? {}) };
      if (v) map[d.id] = endsOf(v);
      else delete map[d.id];
      await api.saveCastSettings({ videoEndsByTv: map });
    });
  return (
    <label>
      When a video ends
      <select value={value} disabled={busy || !settings.data} onChange={(e) => choose(e.target.value)}>
        <option value="">Same as the venue</option>
        <VideoEndsOptions games={games} chosen={value} />
      </select>
      {settings.error && <span className="error">{settings.error}</span>}
    </label>
  );
}

/** Whether game hosts may cast their rooms to these TVs from inside the game. */
function CastFromGames() {
  const settings = useLoad(api.castSettings);
  const games = useLoad(api.games);
  const [s, setS] = useState<CastSettings>({ fromGames: false, pin: "" });
  const [saved, setSaved] = useState("");
  const { busy, run } = useAction(settings.reload, settings.setError);
  useEffect(() => {
    if (settings.data) setS(settings.data);
  }, [settings.data]);
  return (
    <section className="card wide">
      <h2>Casting from games</h2>
      <p className="muted">
        Lets a game's host put their room on these TVs from inside the game (for games that support it). Staff can always cast from the Home tab.
      </p>
      <label className="switch">
        <input type="checkbox" checked={s.fromGames} onChange={(e) => setS({ ...s, fromGames: e.target.checked })} />
        <span>{s.fromGames ? "Allowed" : "Off"}</span>
      </label>
      <label>
        TV PIN (optional, 4-8 digits). Hosts must enter it to cast. Leave empty for no PIN.
        <input inputMode="numeric" placeholder="none" value={s.pin} onChange={(e) => setS({ ...s, pin: e.target.value.replace(/\D/g, "").slice(0, 8) })} />
      </label>
      <label>
        When a movie or video is left paused or stopped for two hours
        <select value={s.videoLeftOn ?? "off"} onChange={(e) => setS({ ...s, videoLeftOn: e.target.value === "idle" ? "idle" : "off" })}>
          <option value="off">End it and disconnect the box from the TV</option>
          <option value="idle">End it and show the idle screen</option>
        </select>
      </label>
      <label>
        When a video ends
        <select value={endsValue(s.videoEnds) || "previous"} onChange={(e) => setS({ ...s, videoEnds: endsOf(e.target.value) })}>
          <VideoEndsOptions games={games.data ?? []} chosen={endsValue(s.videoEnds)} />
        </select>
      </label>
      <p className="muted small-print">Applies when a movie or video an app started ends or is stopped. TVs running their own app before the video can't be put back on it.</p>
      <div className="buttons">
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            run(async () => {
              // Not the per-TV choices: those are saved from each TV's panel.
              await api.saveCastSettings({ fromGames: s.fromGames, pin: s.pin, videoLeftOn: s.videoLeftOn ?? "off", videoEnds: s.videoEnds ?? "previous" });
              setSaved("Saved.");
            })
          }
        >
          Save
        </button>
      </div>
      {saved && <p className="muted">{saved}</p>}
      {settings.error && <p className="error">{settings.error}</p>}
    </section>
  );
}
