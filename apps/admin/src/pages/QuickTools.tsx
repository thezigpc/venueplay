// Box 0.46.0: Quick tools, a drawer staff open from any page (the rail's "Quick tools"):
// the announcement (with its TV choice), the microphone, captions and speakers switches, and
// every TV to the idle screen. Nothing here that needs a manager: settings stay in Settings.

import { useEffect, useState } from "react";
import { api } from "../api";
import { go } from "../nav";
import { useLoad } from "../useLoad";
import { AnnouncementCard } from "./Home";
import { RoomDevices } from "./RoomDevices";

export function QuickTools({ onClose }: { onClose: () => void }) {
  const displays = useLoad(api.displays, 10_000);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [onClose]);

  const allIdle = async () => {
    setBusy(true);
    setMsg("");
    try {
      await api.idleTvs();
      setMsg("Every TV is on the idle screen.");
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="quick-backdrop" onClick={onClose}>
      <aside className="quick-drawer" role="dialog" aria-modal="true" aria-label="Quick tools" onClick={(e) => e.stopPropagation()}>
        <div className="page-head">
          <h1>Quick tools</h1>
          <button type="button" onClick={onClose}>
            Close
          </button>
        </div>
        <RoomDevices displays={displays.data ?? []} />
        <section className="card stack-gap">
          <h2>TVs</h2>
          <div className="inline">
            <button type="button" disabled={busy || !(displays.data ?? []).length} onClick={() => void allIdle()}>
              All TVs to idle screen
            </button>
            <button
              type="button"
              onClick={() => {
                onClose();
                go("tvs");
              }}
            >
              Open TVs &amp; Devices
            </button>
          </div>
          {msg && <p className="muted">{msg}</p>}
        </section>
        <AnnouncementCard />
      </aside>
    </div>
  );
}
