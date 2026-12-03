// Settings → Connected devices (box 0.15.0): where the box's sound goes. The box's own jack
// and HDMI, Bluetooth speakers paired here, and TVs over AirPlay. Apps that play sound
// (music requests, game sounds) use these outputs; the venue picks the default and volumes.
// Box 0.40.0: microphone inputs (USB audio cards), and which apps may hear them or show captions.

import { useEffect, useRef, useState } from "react";
import { api, type AudioInputView, type AudioOutputView, type AudioSessionView, type BluetoothDevice, type Game } from "../api";
import { useLoad } from "../useLoad";
import { SwitchRow } from "../Switch";
import { NetworkScanCard } from "./NetworkScan";

const KIND: Record<AudioOutputView["kind"], string> = { box: "Box", bluetooth: "Bluetooth", tv: "TV · AirPlay" };

export function DevicesPage() {
  const audio = useLoad(api.audio, 3000);
  const games = useLoad(api.games);
  const a = audio.data;
  const appName = (owner: string) => (owner === "admin" ? "Test sound" : (games.data?.find((g) => `app:${g.id}` === owner)?.context.game.displayName ?? owner.replace(/^app:/, "")));
  const soundApps = (games.data ?? []).filter((g) => g.manifest.audio?.play);
  const listenApps = (games.data ?? []).filter((g) => g.manifest.audio?.listen || g.manifest.captions?.show);

  return (
    <div className="stack-gap">
      <p className="muted">Where the box plays sound: its own audio jack, a screen plugged into it, Bluetooth speakers you pair here, and TVs over AirPlay. Apps that play sound, such as music requests, use these. You choose the default and the volume.</p>
      {audio.error && <p className="error">{audio.error}</p>}
      {a && !a.available && <p className="muted">This box has no sound outputs it can use.</p>}

      {a && a.available && (
        <section className="card stack-gap">
          <h2>Sound outputs</h2>
          {!a.outputs.length && <p className="muted">None found.</p>}
          {a.outputs.map((o) => (
            <OutputRow key={o.id} o={o} appName={appName} reload={audio.reload} />
          ))}
        </section>
      )}

      {a?.bluetooth && <BluetoothCard reload={audio.reload} />}

      {a && (a.inputs?.length || listenApps.length) ? (
        <section className="card stack-gap">
          <h2>Microphone inputs</h2>
          <p className="muted">Sound coming into the box, such as the host's mic from the PA's aux send through a USB audio card. Apps you allow below, such as live captions, can hear it. The box never records it.</p>
          {!a.inputs?.length && <p className="muted">None plugged in. Plug a USB audio card or USB mic into the box, or put a paired Bluetooth headset in headset mode below.</p>}
          {(a.inputs ?? []).map((i) => (
            <InputRow key={i.id} i={i} appName={appName} reload={audio.reload} />
          ))}
        </section>
      ) : null}

      {listenApps.length > 0 && <ListenApps apps={listenApps} reload={games.reload} />}
      {(games.data ?? []).some((g) => g.manifest.captions?.show) && <CaptionsCard />}

      <section className="card stack-gap">
        <h2>Apps that play sound</h2>
        {soundApps.length ? (
          <ul className="plain-list">
            {soundApps.map((g: Game) => (
              <li key={g.id}>
                <b>{g.context.game.displayName}</b> <span className="muted">{g.enabled ? "on" : "off"}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">None installed. Apps that want to play sound say so, and appear here.</p>
        )}
      </section>

      <NetworkScanCard />
    </div>
  );
}

function OutputRow({ o, appName, reload }: { o: AudioOutputView; appName: (owner: string) => string; reload: () => Promise<void> }) {
  const [volume, setVolume] = useState(o.volume);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const dragging = useRef(false);
  useEffect(() => {
    if (!dragging.current) setVolume(o.volume);
  }, [o.volume]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg("");
    try {
      await fn();
      await reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const changeVolume = (v: number) => {
    setVolume(v);
    dragging.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      dragging.current = false;
      void api.audioOutput(o.id, { volume: v }).catch((e: Error) => setMsg(e.message));
    }, 300);
  };
  const rename = () => {
    const name = window.prompt(`Name for ${o.name} (empty: back to "${o.name}")`, o.label ?? o.name);
    if (name !== null) void act(() => api.audioOutput(o.id, { label: name.trim() && name.trim() !== o.name ? name.trim() : null }));
  };
  const s: AudioSessionView | undefined = o.session && ["starting", "playing", "paused"].includes(o.session.state) ? o.session : undefined;

  return (
    <div className={`output-row${o.available ? "" : " off"}`}>
      <div className="game-row">
        <div className="game-main">
          <b>{o.label || o.name}</b> <span className="pill">{KIND[o.kind]}</span> {o.default && <span className="pill ok">Default</span>}
          <div className="muted game-sub">
            {o.label && <span>{o.name} · </span>}
            {o.detail}
          </div>
          {s && (
            <div className="game-sub">
              <span className={`dot ${s.state === "paused" ? "warn" : "on"}`} /> {s.state === "paused" ? "Paused" : "Playing"}: {s.title ? `${s.title}${s.artist ? ` · ${s.artist}` : ""}` : "sound"} <span className="muted">({appName(s.owner)})</span>
            </div>
          )}
        </div>
      </div>
      <div className="inline">
        <label className="volume">
          <span className="muted">Volume</span>
          <input type="range" min={0} max={100} step={5} value={volume} disabled={!o.available} onChange={(e) => changeVolume(Number(e.target.value))} aria-label={`Volume for ${o.label || o.name}`} />
          <span className="volume-value">{volume}</span>
        </label>
      </div>
      <div className="buttons">
        <button type="button" disabled={busy || !o.available} onClick={() => void act(() => api.audioTest(o.id))}>
          Test sound
        </button>
        {s && (
          <button type="button" disabled={busy} onClick={() => void act(() => api.audioStop(s.id))}>
            Stop
          </button>
        )}
        {!o.default && (
          <button type="button" disabled={busy} onClick={() => void act(() => api.audioOutput(o.id, { default: true }))}>
            Make default
          </button>
        )}
        <button type="button" disabled={busy} onClick={rename}>
          Rename
        </button>
      </div>
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}

function BluetoothCard({ reload: reloadOutputs }: { reload: () => Promise<void> }) {
  const [scanUntil, setScanUntil] = useState(0);
  const scanning = Date.now() < scanUntil;
  const bt = useLoad(api.bluetooth, scanning ? 2500 : 8000);
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!scanning) return;
    const t = setTimeout(() => setTick((n) => n + 1), scanUntil - Date.now() + 100);
    return () => clearTimeout(t);
  }, [scanning, scanUntil]);

  const status = bt.data?.status;
  const devices = bt.data?.devices ?? [];
  // Box 0.41.1: a device the box still trusts but has no pairing key for (the device refused
  // the old key) stays in the list as "Needs pairing again" instead of vanishing.
  const lost = (d: { paired: boolean; trusted?: boolean }) => !d.paired && Boolean(d.trusted);
  const paired = devices.filter((d) => (d.paired || lost(d)) && d.audio);
  const nearby = devices.filter((d) => !d.paired && !lost(d) && (d.audio || showAll)).sort((x, y) => (y.rssi ?? -999) - (x.rssi ?? -999));
  const others = devices.filter((d) => !d.paired && !lost(d) && !d.audio).length;

  const act = async (key: string, fn: () => Promise<unknown>, done?: string) => {
    setBusy(key);
    setMsg("");
    try {
      await fn();
      if (done) setMsg(done);
      await Promise.all([bt.reload(), reloadOutputs()]);
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy("");
    }
  };
  const scan = () => act("scan", async () => setScanUntil(Date.now() + (await api.bluetoothScan()).seconds * 1000));
  // The mode change's own message ("its mic is under Microphone inputs…"), shown after act's reload.
  let pending = "";
  const setMsgAfter = (r: { message: string }) => {
    pending = r.message;
    setTimeout(() => setMsg(pending), 0);
  };

  return (
    <section className="card stack-gap">
      <h2>Bluetooth speakers and headsets</h2>
      {bt.error && <p className="error">{bt.error}</p>}
      {status && !status.available && <p className="warn">{status.message ?? "Bluetooth isn't working on this box."}</p>}
      {status?.available && (
        <>
          {paired.length ? (
            paired.map((d) => (
              <div key={d.address} className="game-row">
                <div className="game-main">
                  <b>{d.name}</b>
                  {lost(d) ? (
                    <div className="game-sub">
                      <span className="warn">Needs pairing again.</span>{" "}
                      <span className="muted">
                        It refused the box's pairing key, so the box can't use it{d.connected ? " (it's connected, but not paired)" : ""}. That happens when the device forgets the box: it was
                        reset, or its list of remembered devices filled up. Put it in pairing mode, then press Pair again.
                      </span>
                      {jobText(d) && <span className="muted">{` · ${jobText(d)}`}</span>}
                    </div>
                  ) : (
                    <div className="muted game-sub">
                      <span className={`dot ${d.connected ? "on" : "off"}`} /> {d.connected ? "Connected" : "Not connected (the box connects when it plays)"}
                      {jobText(d) && ` · ${jobText(d)}`}
                    </div>
                  )}
                  {d.mic && d.paired && (
                    <label className="inline game-sub">
                      <span className="muted">Mode</span>
                      <select
                        value={d.mode ?? "speaker"}
                        disabled={Boolean(busy)}
                        onChange={(e) => {
                          const mode = e.target.value as "speaker" | "headset";
                          void act(d.address, async () => setMsgAfter(await api.bluetoothMode(d.address, mode)));
                        }}
                        aria-label={`Mode for ${d.name}`}
                      >
                        <option value="speaker">Speaker: full-quality sound, no mic</option>
                        <option value="headset">Headset: mic on, phone-quality sound</option>
                      </select>
                    </label>
                  )}
                </div>
                <div className="buttons">
                  {lost(d) ? (
                    <button type="button" className="primary" disabled={Boolean(busy) || d.job?.state === "pairing" || d.job?.state === "connecting"} onClick={() => void act(d.address, () => api.bluetoothAction(d.address, "pair"))}>
                      {d.job?.state === "pairing" ? "Pairing…" : d.job?.state === "connecting" ? "Connecting…" : "Pair again"}
                    </button>
                  ) : d.connected ? (
                    <button type="button" disabled={Boolean(busy)} onClick={() => void act(d.address, () => api.bluetoothAction(d.address, "disconnect"))}>
                      Disconnect
                    </button>
                  ) : (
                    <button type="button" disabled={Boolean(busy)} onClick={() => void act(d.address, () => api.bluetoothAction(d.address, "connect"), `Connected to ${d.name}.`)}>
                      {busy === d.address ? "Connecting…" : "Connect"}
                    </button>
                  )}
                  <button type="button" className="danger" disabled={Boolean(busy)} onClick={() => window.confirm(`Forget ${d.name}? You'd have to pair it again to use it.`) && void act(d.address, () => api.bluetoothForget(d.address))}>
                    Forget
                  </button>
                </div>
              </div>
            ))
          ) : (
            <p className="muted">No speakers or headsets paired yet.</p>
          )}

          <div className="stack-gap">
            <p className="muted">To add a speaker or headset, put it in pairing mode (usually: hold its Bluetooth button until the light flashes), then press Find devices.</p>
            <div className="buttons">
              <button className="primary" disabled={scanning || Boolean(busy)} onClick={() => void scan()}>
                {scanning ? "Looking for devices…" : "Find devices"}
              </button>
              {others > 0 && (
                <button type="button" onClick={() => setShowAll(!showAll)}>
                  {showAll ? "Audio devices only" : `Show other devices (${others})`}
                </button>
              )}
            </div>
            {nearby.map((d) => (
              <div key={d.address} className="game-row">
                <div className="game-main">
                  <b>{d.name}</b>
                  <div className="muted game-sub">
                    {d.mic ? "Headset" : d.audio ? "Speaker or headphones" : "Not an audio device"}
                    {d.rssi !== undefined && ` · signal ${signal(d.rssi)}`}
                    {jobText(d) && ` · ${jobText(d)}`}
                  </div>
                </div>
                <button type="button" className="primary" disabled={Boolean(busy) || d.job?.state === "pairing" || d.job?.state === "connecting"} onClick={() => void act(d.address, () => api.bluetoothAction(d.address, "pair"))}>
                  {d.job?.state === "pairing" ? "Pairing…" : d.job?.state === "connecting" ? "Connecting…" : "Pair"}
                </button>
              </div>
            ))}
            {scanning && !nearby.length && <p className="muted">Nothing yet…</p>}
          </div>
        </>
      )}
      {msg && <p className="muted">{msg}</p>}
    </section>
  );
}

function jobText(d: BluetoothDevice): string {
  if (!d.job) return "";
  if (d.job.state === "failed") return d.job.message ?? "Didn't work";
  if (d.job.state === "done") return "Paired";
  return d.job.state === "pairing" ? "Pairing…" : "Connecting…";
}

const signal = (rssi: number) => (rssi >= -60 ? "strong" : rssi >= -75 ? "good" : "weak");

/** Box 0.40.0: one microphone input: name, gain, default, a level check, who's listening. */
function InputRow({ i, appName, reload }: { i: AudioInputView; appName: (owner: string) => string; reload: () => Promise<void> }) {
  const [gain, setGain] = useState(i.gain);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [level, setLevel] = useState<number>();
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => setGain(i.gain), [i.gain]);
  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg("");
    try {
      await fn();
      await reload();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const changeGain = (v: number) => {
    setGain(v);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void api.audioInput(i.id, { gain: v }).catch((e: Error) => setMsg(e.message)), 300);
  };
  const check = async () => {
    setBusy(true);
    setMsg("");
    try {
      const r = await api.audioInputLevel(i.id);
      setLevel(r.level);
      setMsg(r.level <= -60 ? "Silent. Is the PA's aux send up, and the cable in the card's input?" : r.level >= -1 ? "Too loud (clipping): turn the aux send or the gain down." : r.level < -30 ? "Quiet. Speak into the mic while checking; raise the gain if it stays low." : "Good level.");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const rename = () => {
    const name = window.prompt(`Name for ${i.hardware} (empty: back to "${i.hardware}")`, i.label ?? i.hardware);
    if (name !== null) void act(() => api.audioInput(i.id, { label: name.trim() && name.trim() !== i.hardware ? name.trim() : null }));
  };
  const s = i.session && i.session.state === "listening" ? i.session : undefined;
  const pct = level === undefined ? 0 : Math.max(0, Math.min(100, ((level + 60) / 60) * 100));
  return (
    <div className={`output-row${i.available ? "" : " off"}`}>
      <div className="game-row">
        <div className="game-main">
          <b>{i.name}</b> <span className="pill">{i.kind === "bluetooth" ? "Bluetooth" : "USB"}</span> {i.default && <span className="pill ok">Default</span>} {!i.available && <span className="pill">Unplugged</span>}
          <div className="muted game-sub">{i.kind === "bluetooth" ? `${i.label ? `${i.hardware} · ` : ""}A Bluetooth headset's mic (phone quality; the box connects when an app listens)` : i.label ? i.hardware : "A USB audio card or mic"}</div>
          {s && (
            <div className="game-sub">
              <span className="dot on" /> Microphone in use by {appName(s.owner)}
            </div>
          )}
        </div>
      </div>
      <div className="inline">
        <label className="volume">
          <span className="muted">Gain</span>
          <input type="range" min={-20} max={30} step={1} value={gain} disabled={!i.available} onChange={(e) => changeGain(Number(e.target.value))} aria-label={`Gain for ${i.name}`} />
          <span className="volume-value">{gain > 0 ? `+${gain}` : gain} dB</span>
        </label>
      </div>
      {level !== undefined && (
        <div className="level-meter" role="meter" aria-valuemin={-60} aria-valuemax={0} aria-valuenow={level} aria-label="Input level">
          <span style={{ width: `${pct}%`, background: level >= -1 ? "var(--danger, #c62828)" : level < -30 ? "var(--warn, #f9a825)" : "var(--ok, #2e7d32)" }} />
        </div>
      )}
      <div className="buttons">
        <button type="button" disabled={busy || !i.available} onClick={() => void check()}>
          Check level
        </button>
        {s && (
          <button type="button" disabled={busy} onClick={() => void act(() => api.audioListenStop(s.id))}>
            Stop listening
          </button>
        )}
        {!i.default && i.available && (
          <button type="button" disabled={busy} onClick={() => void act(() => api.audioInput(i.id, { default: true }))}>
            Make default
          </button>
        )}
        <button type="button" disabled={busy} onClick={rename}>
          Rename
        </button>
        {!i.available && (
          <button type="button" disabled={busy} onClick={() => void act(() => api.audioInputForget(i.id))}>
            Forget
          </button>
        )}
      </div>
      {msg && <p className="muted">{msg}</p>}
    </div>
  );
}

/** Box 0.40.0: which apps may hear the microphone and show captions on the TVs. Box 0.42.3: switches. */
function ListenApps({ apps, reload }: { apps: Game[]; reload: () => Promise<void> }) {
  const [msg, setMsg] = useState("");
  const set = async (id: string, patch: { listenApproved?: boolean; captionsApproved?: boolean }) => {
    setMsg("");
    try {
      await api.patchGame(id, patch);
      await reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  return (
    <section className="card stack-gap">
      <h2>Apps that listen or show captions</h2>
      <p className="muted">An app can hear the microphone, or put captions on the TVs, only once you allow it here. Turning it off stops it at once.</p>
      {apps.map((g) => (
        <div key={g.id}>
          <p className="list-label">
            {g.context.game.displayName}
            {!g.enabled && " · app is off"}
          </p>
          <div className="switch-list">
            {g.manifest.audio?.listen && (
              <SwitchRow label="Hear the microphone" sub="It gets the sound while it runs. The box never records it." checked={Boolean(g.listenApproved)} onChange={(on) => void set(g.id, { listenApproved: on })} />
            )}
            {g.manifest.captions?.show && (
              <SwitchRow label="Show captions on the TVs" sub="Only on the TVs chosen below, or a room a host picks." checked={Boolean(g.captionsApproved)} onChange={(on) => void set(g.id, { captionsApproved: on })} />
            )}
          </div>
        </div>
      ))}
      {msg && <p className="error">{msg}</p>}
    </section>
  );
}

const SIZES = [
  { id: "small", label: "Small" },
  { id: "medium", label: "Medium" },
  { id: "large", label: "Large" },
] as const;

/**
 * Box 0.42.0: where live captions go. TVs switched on here (or by a scene) show captions
 * whenever an app captions; a game's host can also turn them on for their room (the TVs
 * showing it get them until the room ends). Nothing else gets captions.
 * Box 0.42.3: a switch per TV, and the style as a segmented control.
 */
function CaptionsCard() {
  const cap = useLoad(api.captions, 5000);
  const tvs = useLoad(api.displays);
  const [msg, setMsg] = useState("");
  const c = cap.data;
  const save = async (patch: Parameters<typeof api.setCaptions>[0]) => {
    setMsg("");
    try {
      await api.setCaptions(patch);
      await cap.reload();
    } catch (e) {
      setMsg((e as Error).message);
    }
  };
  const list = (tvs.data ?? []).filter((d) => !d.ignored);
  const name = (id: string) => {
    const d = list.find((x) => x.id === id);
    return d ? d.label || d.name : id;
  };
  const roomTv = (id: string) => Boolean(c?.following) && c!.tvs.includes(id) && !c!.always.includes(id);
  return (
    <section className="card stack-gap">
      <h2>Where captions show</h2>
      <p className="muted">Switch on the TVs that always show live captions (scenes can switch them too). A game's host can also turn captions on for their room: the TVs showing it get them until the room ends.</p>
      {cap.error && <p className="error">{cap.error}</p>}
      {c && (
        <>
          <p>
            <span className={`dot ${c.captioning ? "listening" : "off"}`} />{" "}
            {c.captioning ? `${c.captioning.name} is captioning` : "Nobody is captioning right now"}
            {c.tvs.length ? ` · on ${c.tvs.map(name).join(", ")}` : " · no TV is set to show captions"}.
          </p>
          {c.following && (
            <div className="row">
              <div className="switch-text">
                <b>
                  Following {c.following.gameName} room {c.following.room}
                </b>
                <small>Its host turned captions on. The TVs showing that room get them until it ends.</small>
              </div>
              <button type="button" onClick={() => void save({ following: null })}>
                Stop
              </button>
            </div>
          )}
          <p className="list-label">Always show captions on</p>
          <div className="switch-list">
            {list.map((d) => (
              <SwitchRow
                key={d.id}
                label={d.label || d.name}
                sub={roomTv(d.id) ? "Showing the followed room, so it has captions now" : d.group}
                checked={c.always.includes(d.id)}
                onChange={(on) => void save({ always: on ? [...c.always, d.id] : c.always.filter((x) => x !== d.id) })}
              />
            ))}
            {!list.length && <p className="muted">No TVs yet.</p>}
          </div>
          <p className="list-label">How they look</p>
          <div className="switch-list">
            <SwitchRow label="ALL CAPS" sub="Easier to read from across the room." checked={Boolean(c.style.caps)} onChange={(on) => void save({ style: { ...c.style, caps: on } })} />
            <div className="row switch-row">
              <div className="switch-text">
                <b>Size</b>
              </div>
              <div className="segmented" role="group" aria-label="Caption size">
                {SIZES.map((z) => (
                  <button key={z.id} type="button" aria-pressed={(c.style.size ?? "medium") === z.id} onClick={() => void save({ style: { ...c.style, size: z.id } })}>
                    {z.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </>
      )}
      {msg && <p className="error">{msg}</p>}
    </section>
  );
}
