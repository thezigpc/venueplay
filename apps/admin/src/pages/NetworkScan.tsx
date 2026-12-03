// Box 0.45.0 (test, temporary): Settings → Connected devices, "Find smart devices on the
// network". Shows what the broker's read-only scan found, grouped by what an add-on would
// need to control it. Nothing here switches a device.

import { useState } from "react";
import { api, type FoundControl, type FoundDevice, type NetworkScan } from "../api";
import { useLoad } from "../useLoad";

const GROUPS: [FoundControl, string, string][] = [
  ["local", "Works on the network now", "An add-on could switch these with no login."],
  ["pairing", "Needs pairing once", "Press a button on it, or enter its code, one time."],
  ["setup", "Needs a key or a setting first", "From its own app or account."],
  ["cloud", "Cloud only", "Only through the maker's servers. The box can't reach these directly."],
];

const KIND: Record<FoundDevice["kind"], string> = { light: "light", plug: "plug", switch: "switch", speaker: "speaker", hub: "hub", sensor: "sensor", tv: "TV", other: "device" };

export function NetworkScanCard() {
  const last = useLoad(api.lastScan);
  const [scan, setScan] = useState<NetworkScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const shown = scan ?? last.data ?? null;

  const run = async () => {
    setBusy(true);
    setErr("");
    try {
      setScan(await api.scanNetwork());
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card stack-gap">
      <h2>Find smart devices on the network (test)</h2>
      <p className="muted">
        Looks for lights, plugs, switches and speakers on the box's network, to see what an add-on could control here. It only asks devices what they are. It never switches anything.
      </p>
      <div className="inline">
        <button type="button" disabled={busy} onClick={() => void run()}>
          {busy ? "Scanning… about 8 seconds" : shown ? "Scan again" : "Scan the network"}
        </button>
        {shown && !busy && (
          <span className="muted small-print">
            Last scan {new Date(shown.at).toLocaleTimeString()} · {shown.devices.length} found
          </span>
        )}
      </div>
      {err && <p className="error">{err}</p>}
      {shown && !shown.devices.length && <p className="muted">Nothing answered. The devices may be cloud-only, or on another network (a guest Wi-Fi).</p>}
      {shown &&
        GROUPS.map(([control, title, sub]) => {
          const list = shown.devices.filter((d) => d.control === control);
          if (!list.length) return null;
          return (
            <div key={control} className="stack-gap">
              <h3 className="list-label">
                {title} · {list.length}
              </h3>
              <p className="muted small-print">{sub}</p>
              {list.map((d) => (
                <div key={d.key} className="game-row">
                  <div className="game-main">
                    <b>
                      {d.name}
                      {d.count ? ` · ${d.count}` : ""}
                    </b>
                    <div className="muted game-sub">{[d.brand, KIND[d.kind], d.model, d.state, d.address].filter(Boolean).join(" · ")}</div>
                    <div className="muted small-print">{d.how}</div>
                  </div>
                </div>
              ))}
            </div>
          );
        })}
      {shown && shown.notes.length > 0 && (
        <ul className="muted small-print">
          {shown.notes.map((n) => (
            <li key={n}>{n}</li>
          ))}
        </ul>
      )}
      {shown && shown.services.length > 0 && (
        <details>
          <summary>Everything that answered on mDNS · {shown.services.length}</summary>
          <p className="muted small-print">{shown.services.join(", ")}</p>
        </details>
      )}
      <p className="muted small-print">
        It can't see devices that only talk to their maker's cloud (Tapo, newer Kasa, Wyze, most Alexa-only lights). Lights on Alexa show up only if they're Matter devices.
      </p>
    </section>
  );
}
