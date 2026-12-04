// Box 0.46.0: "which TVs" for something that otherwise goes to all of them: closed until
// asked for, then chips for all, each room and each TV. Announcements, and (box 0.50.0)
// announcement steps in scenes.

import { useState, type ReactNode } from "react";
import type { Display } from "../api";

/** `chosen` [] = every TV. */
export function ChooseTvs({ list, chosen, onChange, children }: { list: Display[]; chosen: string[]; onChange: (ids: string[]) => void; children?: ReactNode }) {
  const [picking, setPicking] = useState(false);
  const groups = [...new Set(list.map((d) => d.group).filter((g): g is string => Boolean(g)))].sort();
  const toggle = (ids: string[]) => {
    const all = ids.every((id) => chosen.includes(id));
    onChange(all ? chosen.filter((id) => !ids.includes(id)) : [...new Set([...chosen, ...ids])]);
  };
  return (
    <div className="stack-gap announce-tvs">
      <div className="announce-tvs-head">
        <span className="list-label">Which TVs{chosen.length ? ` · ${chosen.length} chosen` : " · all of them"}</span>
        {chosen.length === 0 && (
          <button type="button" className="ghost small" aria-expanded={picking} onClick={() => setPicking(!picking)}>
            {picking ? "Hide" : "Choose TVs"}
          </button>
        )}
      </div>
      {(picking || chosen.length > 0) && (
        <div className="chips" role="group" aria-label="Which TVs">
          <button type="button" className={`chip${chosen.length ? "" : " on"}`} aria-pressed={!chosen.length} onClick={() => onChange([])}>
            All TVs
          </button>
          {groups.map((g) => {
            const ids = list.filter((d) => d.group === g).map((d) => d.id);
            const on = ids.every((id) => chosen.includes(id));
            return (
              <button key={`g:${g}`} type="button" className={`chip${on ? " on" : ""}`} aria-pressed={on} onClick={() => toggle(ids)}>
                {g} · all
              </button>
            );
          })}
          {list.map((d) => (
            <button key={d.id} type="button" className={`chip${chosen.includes(d.id) ? " on" : ""}`} aria-pressed={chosen.includes(d.id)} onClick={() => toggle([d.id])}>
              {d.label || d.name}
            </button>
          ))}
        </div>
      )}
      {children}
    </div>
  );
}
