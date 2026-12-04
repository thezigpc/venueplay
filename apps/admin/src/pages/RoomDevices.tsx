// Box 0.43.0: the "Devices" half of TVs and Devices. Night-to-night switches for what's in the
// room besides the TVs: the microphone (a hard mute at the box), captions (box-wide on/off),
// and the speakers (volume, what's playing). Bartenders and managers both use this page, so
// it only switches things; setting them up (pairing, gain, letting apps use them) stays in
// Settings → Connected devices.
//
// Each card follows the capabilities rule (apps/core/src/capabilities.ts): full controls when
// something supplies the feature and something uses it, a short hint when only one side is
// there, nothing when neither is.

import { useEffect, useRef, useState } from "react";
import { levelLabel, type IntegrationDevice } from "@bargames/sdk";
import { api, type AudioInputView, type AudioOutputView, type Capabilities, type CaptionView, type DeviceGroup, type Display, type Game } from "../api";
import { go } from "../nav";
import { Switch } from "../Switch";
import { useLoad } from "../useLoad";

const setupLink = (
  <a href="#settings/devices" onClick={(e) => (e.preventDefault(), go("settings", "devices"))}>
    Settings → Connected devices
  </a>
);

export function RoomDevices({ displays }: { displays: Display[] }) {
  const caps = useLoad(api.capabilities, 5000);
  const audio = useLoad(api.audio, 4000);
  const captions = useLoad(api.captions, 5000);
  const games = useLoad(api.games);
  // Box 0.44.0: devices that integrations added (lights, a PA…).
  const plugins = useLoad(api.devices, 5000);
  const c = caps.data;
  const a = audio.data;
  if (!c || !a) return null;
  const reload = async () => {
    await Promise.all([caps.reload(), audio.reload(), captions.reload()]);
  };
  const groups = (plugins.data?.groups ?? []).filter((g) => g.devices.length);
  const inputs = (a.inputs ?? []).filter((i) => i.available);
  const outputs = a.available ? a.outputs.filter((o) => o.available) : [];
  const mic = inputs.length > 0 || c.listen.apps.length > 0;
  const cc = c.captions.apps.length > 0;
  if (!mic && !cc && !outputs.length && !groups.length) return null;
  const name = (id: string) => {
    const d = displays.find((x) => x.id === id);
    return d ? d.label || d.name : id;
  };
  const appName = (owner: string) => (owner === "admin" ? "a test" : (games.data?.find((g) => `app:${g.id}` === owner)?.context.game.displayName ?? owner.replace(/^app:/, "")));
  return (
    <section className="device-section" aria-labelledby="devices-head">
      <h2 id="devices-head">Devices</h2>
      <div className="device-strip">
      {mic && <MicCard caps={c} inputs={inputs} muted={Boolean(a.micMuted)} appName={appName} reload={reload} />}
      {cc && captions.data && <CaptionsSwitchCard caps={c} view={captions.data} games={games.data ?? []} name={name} reload={reload} />}
      {outputs.length > 0 && <SpeakersCard outputs={outputs} appName={appName} reload={audio.reload} />}
      {groups.map((g) => (
        <PluginCard key={g.integration.id} g={g} reload={plugins.reload} />
      ))}
      </div>
    </section>
  );
}

function useAct(reload: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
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
  return { busy, msg, act };
}

/** The microphone: one hard mute for the whole box, and who's hearing it now. */
function MicCard({ caps, inputs, muted, appName, reload }: { caps: Capabilities; inputs: AudioInputView[]; muted: boolean; appName: (owner: string) => string; reload: () => Promise<void> }) {
  const { busy, msg, act } = useAct(reload);
  const users = caps.listen.apps;
  const allowed = users.filter((u) => u.enabled && u.approved);
  const live = inputs.filter((i) => i.session?.state === "listening");
  const names = inputs.map((i) => i.name).join(", ");
  let status: React.ReactNode;
  let dot = "off";
  if (!inputs.length) status = "No microphone plugged in. Plug a USB audio card (from the PA) or a USB mic into the box.";
  else if (!users.length) status = `${names}: plugged in. No app uses a microphone yet (live captions do).`;
  else if (!allowed.length) status = (
    <>
      {users.map((u) => u.name).join(", ")} {users.length === 1 ? "wants" : "want"} to hear it. A manager allows that in {setupLink}.
    </>
  );
  else if (muted) status = "Off. Nothing can hear it.";
  else if (live.length) {
    dot = "listening";
    status = `Listening: ${live.map((i) => `${appName(i.session!.owner)} (${i.name})`).join(", ")}.`;
  } else {
    dot = "on";
    status = `On. ${names}. Nobody is listening right now.`;
  }
  const usable = inputs.length > 0 && allowed.length > 0;
  return (
    <div className={`device-card${usable ? "" : " dim"}`}>
      <div className="device-head">
        <span className={`dot ${dot}`} aria-hidden="true" />
        <b>Microphone</b>
        {usable && <Switch checked={!muted} disabled={busy} label="Microphone" onChange={(on) => void act(() => api.setMic(!on))} />}
      </div>
      <p className="muted device-sub">{status}</p>
      {msg && <p className="error">{msg}</p>}
    </div>
  );
}

/** Captions for the whole box, where they show now, and the room they follow. */
function CaptionsSwitchCard({ caps, view, games, name, reload }: { caps: Capabilities; view: CaptionView; games: Game[]; name: (id: string) => string; reload: () => Promise<void> }) {
  const { busy, msg, act } = useAct(reload);
  // Box 0.49.0: what an app answered when the switch (or Start) told it to start.
  const [note, setNote] = useState("");
  const send = (patch: { off?: boolean; start?: true }) =>
    void act(async () => {
      setNote("");
      setNote((await api.setCaptions(patch)).note ?? "");
    });
  const stopped = caps.captions.ready && !view.off ? view.switchApps.filter((a) => !a.running) : [];
  const app = caps.captions.apps[0];
  const why = (() => {
    if (caps.captions.ready) return "";
    const g = games.find((x) => x.id === app?.id);
    if (!app?.enabled) return `${app?.name ?? "The captions app"} is off (Games).`;
    if (!app.approved || (g?.manifest.audio?.listen && !g.listenApproved)) return "";
    if (g?.manifest.audio?.listen && caps.listen.inputs === 0) return "No microphone is plugged in.";
    return "";
  })();
  const needsOk = !caps.captions.ready && !why;
  let status: React.ReactNode;
  let dot = "off";
  if (why) status = why;
  else if (needsOk)
    status = (
      <>
        {app?.name} isn't allowed to hear the mic or show captions yet. A manager allows that in {setupLink}.
      </>
    );
  else if (view.off) status = "Off for the whole box. No TV shows captions.";
  else if (caps.listen.muted && !caps.captions.on) status = "The microphone is off, so there's nothing to caption.";
  else {
    dot = view.captioning ? "listening" : "on";
    status = `${view.captioning ? `${view.captioning.name} is captioning` : "On, waiting for someone to speak"}${view.tvs.length ? ` · on ${view.tvs.map(name).join(", ")}` : " · no TV is set to show them (switch a TV on below)"}.`;
  }
  return (
    <div className={`device-card${caps.captions.ready ? "" : " dim"}`}>
      <div className="device-head">
        <span className={`dot ${dot}`} aria-hidden="true" />
        <b>Captions</b>
        {caps.captions.ready && <Switch checked={!view.off} disabled={busy} label="Captions" onChange={(on) => send({ off: !on })} />}
      </div>
      {note && <p className="muted device-sub">{note}</p>}
      {stopped.length > 0 && (
        <>
          {stopped.map((a) => (
            <p key={a.id} className="muted device-sub">
              {a.name} isn't listening.{a.message ? ` ${a.message}` : ""}
            </p>
          ))}
          <p className="device-sub">
            <button type="button" className="ghost small" disabled={busy} onClick={() => send({ start: true })}>
              Start
            </button>
          </p>
        </>
      )}
      <p className="muted device-sub">{status}</p>
      {view.following && !view.off && (
        <p className="device-sub">
          Following {view.following.gameName} room {view.following.room}.{" "}
          <button type="button" className="ghost small" disabled={busy} onClick={() => void act(() => api.setCaptions({ following: null }))}>
            Stop
          </button>
        </p>
      )}
      {msg && <p className="error">{msg}</p>}
    </div>
  );
}

/** Where the box plays sound: volume, and what's playing with a Stop. */
function SpeakersCard({ outputs, appName, reload }: { outputs: AudioOutputView[]; appName: (owner: string) => string; reload: () => Promise<void> }) {
  const [all, setAll] = useState(false);
  // The short list: the default output and whatever has sound going.
  const main = outputs.filter((o) => o.default || (o.session && ["starting", "playing", "paused"].includes(o.session.state)));
  const rows = all ? outputs : main;
  return (
    <div className="device-card wide">
      <div className="device-head">
        <span className={`dot ${outputs.some((o) => o.session?.state === "playing") ? "on" : "idle"}`} aria-hidden="true" />
        <b>Speakers</b>
      </div>
      {rows.map((o) => (
        <SpeakerRow key={o.id} o={o} appName={appName} reload={reload} />
      ))}
      {main.length < outputs.length && (
        <button type="button" className="ghost small" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${outputs.length} speakers`}
        </button>
      )}
    </div>
  );
}

function SpeakerRow({ o, appName, reload }: { o: AudioOutputView; appName: (owner: string) => string; reload: () => Promise<void> }) {
  const [volume, setVolume] = useState(o.volume);
  const [msg, setMsg] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const dragging = useRef(false);
  useEffect(() => {
    if (!dragging.current) setVolume(o.volume);
  }, [o.volume]);
  const change = (v: number) => {
    setVolume(v);
    dragging.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      dragging.current = false;
      void api.audioOutput(o.id, { volume: v }).catch((e: Error) => setMsg(e.message));
    }, 300);
  };
  const s = o.session && ["starting", "playing", "paused"].includes(o.session.state) ? o.session : undefined;
  return (
    <div className="speaker-row">
      <div className="switch-text">
        <b>{o.label || o.name}</b>
        <small className="muted">
          {s ? `${s.state === "paused" ? "Paused" : "Playing"}: ${s.title ? `${s.title}${s.artist ? ` · ${s.artist}` : ""}` : "sound"} (${appName(s.owner)})` : o.default ? "Default · quiet" : "Quiet"}
        </small>
      </div>
      <label className="volume">
        <input type="range" min={0} max={100} step={5} value={volume} onChange={(e) => change(Number(e.target.value))} aria-label={`Volume for ${o.label || o.name}`} />
        <span className="volume-value">{volume}</span>
      </label>
      {s && (
        <button type="button" className="ghost small" onClick={() => void api.audioStop(s.id).then(reload, (e: Error) => setMsg(e.message))}>
          Stop
        </button>
      )}
      {msg && <p className="error">{msg}</p>}
    </div>
  );
}

/** Box 0.43.0: this TV's captions switch (TV panel → Control). */
export function TvCaptions({ d }: { d: Display }) {
  const caps = useLoad(api.capabilities, 15_000);
  const view = useLoad(api.captions, 5000);
  const [msg, setMsg] = useState("");
  const c = view.data;
  if (!caps.data?.captions.apps.length || !c) return null;
  const always = c.always.includes(d.id);
  const room = !always && c.tvs.includes(d.id);
  const save = (on: boolean) =>
    void api
      .setCaptions({ always: on ? [...c.always, d.id] : c.always.filter((x) => x !== d.id) })
      .then(() => view.reload())
      .catch((e: Error) => setMsg(e.message));
  return (
    <div className="row switch-row tv-captions">
      <div className="switch-text">
        <b>Captions on this TV</b>
        <small>
          {c.off
            ? "Captions are off for the whole box (Devices, above the TVs)."
            : room
              ? `On now: it's showing ${c.following?.gameName ?? "the"} room ${c.following?.room ?? ""}, which has captions.`
              : always
                ? "Always shows live captions when someone's captioning."
                : "Off. Switch on to show live captions here."}
        </small>
      </div>
      <Switch checked={always} label="Captions on this TV" onChange={save} />
      {msg && <p className="error">{msg}</p>}
    </div>
  );
}

/** Box 0.44.0: one integration's devices (Home Assistant's lights, a PA plugin's mixer…). */
function PluginCard({ g, reload }: { g: DeviceGroup; reload: () => Promise<void> }) {
  return (
    <div className={`device-card wide${g.connected ? "" : " dim"}`}>
      <div className="device-head">
        <span className={`dot ${g.connected ? "on" : "off"}`} aria-hidden="true" />
        <b>{g.integration.name}</b>
      </div>
      {!g.connected && <p className="muted device-sub">{g.integration.name} isn't connected to the box right now, so these can't be switched.</p>}
      {g.devices.map((d) => (
        <PluginDeviceRow key={d.id} integration={g.integration.id} d={d} connected={g.connected} reload={reload} />
      ))}
    </div>
  );
}

function PluginDeviceRow({ integration, d, connected, reload }: { integration: string; d: IntegrationDevice; connected: boolean; reload: () => Promise<void> }) {
  const [level, setLevel] = useState(d.state?.level ?? 0);
  const [msg, setMsg] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const dragging = useRef(false);
  useEffect(() => {
    if (!dragging.current) setLevel(d.state?.level ?? 0);
  }, [d.state?.level]);
  const online = d.online !== false;
  const usable = connected && online;
  const send = (set: { on?: boolean; level?: number }) =>
    api
      .setDevice(integration, d.id, set)
      .then(() => reload())
      .catch((e: Error) => setMsg(e.message));
  const change = (v: number) => {
    setLevel(v);
    dragging.current = true;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      dragging.current = false;
      void send({ level: v });
    }, 300);
  };
  const sub = [online ? (d.state?.value ?? (d.state?.on === undefined || d.controls?.onOff ? undefined : d.state.on ? "On" : "Off")) : "Offline", d.group, d.note].filter(Boolean).join(" · ");
  return (
    <div className="speaker-row">
      <div className="switch-text">
        <b>{d.name}</b>
        {sub && <small className="muted">{sub}</small>}
      </div>
      {d.controls?.level && (
        <label className="volume">
          <span className="muted">{levelLabel(d)}</span>
          <input type="range" min={0} max={100} step={5} value={level} disabled={!usable} onChange={(e) => change(Number(e.target.value))} aria-label={`${levelLabel(d)} for ${d.name}`} />
          <span className="volume-value">{level}</span>
        </label>
      )}
      {d.controls?.onOff && <Switch checked={Boolean(d.state?.on)} disabled={!usable} label={d.name} onChange={(on) => void send({ on })} />}
      {msg && <p className="error">{msg}</p>}
    </div>
  );
}
