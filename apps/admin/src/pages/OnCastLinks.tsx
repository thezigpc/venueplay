// SDK 0.32.0: right after a cast, the app's own staff links for the TVs it went to
// (manifest adminLinks with onCast; "{tv}" in a path becomes the TV's id).

import { useState } from "react";
import { api, type Game } from "../api";

export const castLinks = (game: Game | undefined) => (game?.manifest.adminLinks ?? []).filter((l) => l.onCast);

export function OnCastLinks({ game, tvs }: { game: Game | undefined; tvs: { id: string; name: string }[] }) {
  const [note, setNote] = useState("");
  const links = castLinks(game);
  if (!game || !links.length || !tvs.length) return null;
  const open = (path: string) => {
    // Open the tab now (inside the tap), or iPad Safari blocks it as a pop-up.
    const tab = window.open("about:blank", "_blank");
    api.staffLink(game.id, path).then(
      (r) => {
        if (tab) tab.location.href = r.url;
        else window.location.href = r.url;
        setNote("");
      },
      (e: Error) => {
        tab?.close();
        setNote(e.message);
      },
    );
  };
  return (
    <div className="buttons">
      {links.flatMap((l) =>
        tvs.map((t) => (
          <button key={`${l.path}|${t.id}`} type="button" onClick={() => open(l.path.replaceAll("{tv}", encodeURIComponent(t.id)))}>
            {l.name}
            {tvs.length > 1 ? ` · ${t.name}` : ""} ↗
          </button>
        )),
      )}
      {note && <small className="error">{note}</small>}
    </div>
  );
}
