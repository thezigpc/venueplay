import { checkTheme, isApp, onPrimary, venueOpen, WEEKDAYS, type SpecialHours, type ThemeColors, type VenueHours, type Weekday, businessDate } from "@bargames/sdk";
import { useEffect, useState } from "react";
import { api, type Venue } from "../api";

const BASE_COLORS = ["background", "surface", "text", "primary", "accent"] as const;

interface Place {
  name: string;
  admin1?: string;
  country_code?: string;
  latitude: number;
  longitude: number;
  timezone?: string;
}

/** Look a place up by name (Open-Meteo's free geocoder, from this browser; nothing is stored there). */
async function findPlaces(q: string): Promise<Place[]> {
  const r = await fetch(`https://geocoding-api.open-meteo.com/v1/search?count=5&language=en&format=json&name=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error(`lookup failed (HTTP ${r.status})`);
  return ((await r.json()) as { results?: Place[] }).results ?? [];
}
import { useAction, useLoad } from "../useLoad";

const PATTERNS = ["{game}.{domain}", "{game}-{venue}.{domain}", "{game}.internal.{domain}", "{game}.{venue}.{domain}"];

export function VenuePage() {
  const view = useLoad(api.venue);
  const games = useLoad(api.games);
  const [query, setQuery] = useState("");
  const [places, setPlaces] = useState<Place[] | undefined>();
  const [placeError, setPlaceError] = useState("");
  const { busy, run } = useAction(view.reload, view.setError);
  const [v, setV] = useState<Venue | undefined>();
  useEffect(() => setV(view.data?.venue), [view.data]);
  if (!v) return <div className="card">{view.error || "Loading…"}</div>;

  const set = <K extends keyof Venue>(k: K, val: Venue[K]) => setV({ ...v, [k]: val });
  const setColor = (k: keyof ThemeColors, val: string) => setV({ ...v, theme: { ...v.theme, colors: { ...v.theme.colors, [k]: val } } });
  const liveWarnings = checkTheme(v.theme);

  return (
    <div className="grid">
      <section className="card">
        <h2>Venue</h2>
        <label>
          Name
          <input value={v.name} onChange={(e) => set("name", e.target.value)} />
        </label>
        <label>
          Name shown in this admin (top-left, sign-in screen, browser tab)
          <input value={v.adminTitle ?? ""} maxLength={24} placeholder="Bar Games" onChange={(e) => set("adminTitle", e.target.value)} />
        </label>
        <label>
          Short name (for {"{venue}"} in hostnames)
          <input value={v.slug} onChange={(e) => set("slug", e.target.value.toLowerCase())} />
        </label>
        <label>
          Logo URL
          <input value={v.theme.logoUrl ?? ""} onChange={(e) => setV({ ...v, theme: { ...v.theme, logoUrl: e.target.value || undefined } })} />
        </label>
        <label>
          Wi-Fi name (shown on the "join the Wi-Fi" page and placards)
          <input value={v.wifi?.ssid ?? ""} onChange={(e) => set("wifi", e.target.value ? { ...v.wifi, ssid: e.target.value } : undefined)} />
        </label>
        <label>
          Wi-Fi password (for the placard QR)
          <input value={v.wifi?.password ?? ""} onChange={(e) => v.wifi && set("wifi", { ...v.wifi, password: e.target.value || undefined })} />
        </label>
      </section>

      <section className="card">
        <h2>Colors</h2>
        <div className="swatches">
          {BASE_COLORS.map((k) => (
            <label key={k} className="swatch">
              <input type="color" value={v.theme.colors[k]} onChange={(e) => setColor(k, e.target.value)} />
              {k}
            </label>
          ))}
          <label className="swatch">
            <input type="color" value={onPrimary(v.theme.colors)} onChange={(e) => setColor("onPrimary", e.target.value)} />
            text on primary
          </label>
        </div>
        <p className="muted">
          Text on primary: {v.theme.colors.onPrimary ? "your pick" : "automatic (dark or light, whichever reads better)"}
          {v.theme.colors.onPrimary && (
            <>
              {" "}
              <button
                className="ghost"
                onClick={() => {
                  const { onPrimary: _drop, ...rest } = v.theme.colors;
                  setV({ ...v, theme: { ...v.theme, colors: rest as ThemeColors } });
                }}
              >
                Back to automatic
              </button>
            </>
          )}
        </p>
        <div style={{ background: v.theme.colors.primary, color: onPrimary(v.theme.colors), padding: "8px 12px", borderRadius: 8, fontWeight: 700 }}>Last call at 1:30</div>
        <div className="preview" style={{ background: v.theme.colors.background, color: v.theme.colors.text }}>
          <div style={{ background: v.theme.colors.surface, padding: 12, borderRadius: 8 }}>
            <b style={{ color: v.theme.colors.primary }}>{v.name}</b> <span style={{ color: v.theme.colors.accent }}>Bingo tonight</span>
            <p>How text looks on the TVs.</p>
          </div>
        </div>
        {liveWarnings.map((w) => (
          <p key={w} className="warn">
            {w}
          </p>
        ))}
      </section>

      <section className="card">
        <h2>Location and TVs</h2>
        <p className="muted">Menus use this for the weather and the time. Games get it too.</p>
        <label>
          Find a place
          <span className="inline">
            <input value={query} placeholder="City or ZIP code" onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.currentTarget.nextElementSibling as HTMLButtonElement | null)?.click()} />
            <button
              disabled={!query.trim()}
              onClick={() => {
                setPlaceError("");
                findPlaces(query.trim()).then(setPlaces, (e: Error) => setPlaceError(e.message));
              }}
            >
              Search
            </button>
          </span>
        </label>
        {placeError && <p className="error">{placeError}</p>}
        {places && !places.length && <p className="muted">Nothing found.</p>}
        {places?.map((p) => (
          <button
            key={`${p.latitude},${p.longitude}`}
            className="ghost"
            style={{ display: "block" }}
            onClick={() => {
              const label = [p.name, p.admin1].filter(Boolean).join(", ");
              setV({ ...v, location: { latitude: p.latitude, longitude: p.longitude, label }, timezone: p.timezone ?? v.timezone });
              setPlaces(undefined);
            }}
          >
            {[p.name, p.admin1, p.country_code].filter(Boolean).join(", ")}
          </button>
        ))}
        <p className="muted">
          {v.location ? (
            <>
              Venue location: <b>{v.location.label || `${v.location.latitude.toFixed(3)}, ${v.location.longitude.toFixed(3)}`}</b>{" "}
              <button className="ghost" onClick={() => set("location", null)}>
                Clear
              </button>
            </>
          ) : (
            "No location set."
          )}
        </p>
        <label>
          Time zone
          <span className="inline">
            <input value={v.timezone ?? ""} placeholder="America/New_York" onChange={(e) => set("timezone", e.target.value.trim() || null)} />
            <button onClick={() => set("timezone", Intl.DateTimeFormat().resolvedOptions().timeZone)}>Use this iPad's</button>
          </span>
        </label>
        <label>
          Units
          <select value={v.units ?? "imperial"} onChange={(e) => set("units", e.target.value as "imperial" | "metric")}>
            <option value="imperial">°F, miles</option>
            <option value="metric">°C, km</option>
          </select>
        </label>
        <label>
          Country
          <input value={v.country ?? ""} placeholder="US" maxLength={2} style={{ width: "5em" }} onChange={(e) => set("country", e.target.value.trim().toUpperCase() || null)} />
        </label>
        <p className="muted">A two-letter code (US, CA, GB…). Apps use it for phone numbers and formats.</p>
        <label>
          Content on screens
          <select value={v.contentLevel ?? ""} onChange={(e) => set("contentLevel", (e.target.value || null) as "family" | "adult" | null)}>
            <option value="">Each game decides</option>
            <option value="family">Family friendly</option>
            <option value="adult">Adults only: anything goes</option>
          </select>
        </label>
        <p className="muted">Games with a "keep it clean" option follow this (games that support it; others ignore it).</p>
        <HoursEditor hours={v.hours ?? null} timezone={v.timezone ?? null} onChange={(h) => set("hours", h)} />
        {v.hours && <SpecialHoursEditor hours={v.hours} list={v.specialHours ?? []} timezone={v.timezone ?? null} onChange={(l) => set("specialHours", l.length ? l : null)} />}
        <label>
          Idle TVs show
          <select value={v.idleModule ?? ""} onChange={(e) => set("idleModule", e.target.value || null)}>
            <option value="">The box's idle screen (games, Wi-Fi, join QR)</option>
            {(games.data ?? [])
              .filter((g) => isApp(g.manifest) && g.manifest.routes.table && !g.manifest.kiosk)
              .map((g) => (
                <option key={g.id} value={g.id} disabled={!g.enabled}>
                  {g.context.game.displayName}
                  {g.enabled ? "" : " (turned off)"}
                </option>
              ))}
          </select>
        </label>
        <p className="muted">A TV goes back to this when its game room closes.</p>
      </section>

      <section className="card">
        <h2>Addresses</h2>
        <label>
          Domain (your Cloudflare zone)
          <input value={v.domain} onChange={(e) => set("domain", e.target.value.toLowerCase())} />
        </label>
        <label>
          Hostname pattern
          <select value={PATTERNS.includes(v.hostnamePattern) ? v.hostnamePattern : "custom"} onChange={(e) => e.target.value !== "custom" && set("hostnamePattern", e.target.value)}>
            {PATTERNS.map((p) => (
              <option key={p}>{p}</option>
            ))}
            <option value="custom">Custom…</option>
          </select>
        </label>
        <input value={v.hostnamePattern} onChange={(e) => set("hostnamePattern", e.target.value)} />
        <label className="check">
          <input
            type="checkbox"
            checked={Boolean(v.adminOwnHost)}
            onChange={(e) => {
              const on = e.target.checked;
              // Suggest "<games list name>-admin": one level deep, so the free certificate covers it.
              const label = on && v.adminLabel === "admin" && v.playLabel !== "play" ? `${v.playLabel}-admin` : v.adminLabel;
              setV({ ...v, adminOwnHost: on, adminLabel: label });
            }}
          />
          Give the admin its own hostname (recommended)
          <small className="muted">
            Off: the admin is at /admin on the games list's address, with no extra DNS record. On: it gets its own hostname, so no game page can act as signed-in staff (browsers keep hostnames apart, not paths).
          </small>
        </label>
        {v.adminOwnHost && (
          <label>
            Admin hostname name
            <input value={v.adminLabel} onChange={(e) => set("adminLabel", e.target.value.toLowerCase())} autoCapitalize="none" placeholder={`${v.playLabel}-admin`} />
          </label>
        )}
        <p className="muted">
          Landing page: <b>{view.data?.hosts.play}</b> · Admin: <b>{view.data?.hosts.admin}</b>
        </p>
        <p className="muted">
          <small>Moving the admin signs you out here: sign in again at its new address.</small>
        </p>
        {(view.data?.warnings ?? []).map((w) => (
          <p key={w} className="warn">
            {w}
          </p>
        ))}
        {view.error && <p className="error">{view.error}</p>}
      </section>

      <div className="wide">
        <button className="primary big" disabled={busy} onClick={() => run(() => api.saveVenue(v).then(() => void window.dispatchEvent(new Event("bg-venue-saved"))))}>
          Save venue
        </button>
      </div>
    </div>
  );
}

const DAY_NAMES: Record<Weekday, string> = { sun: "Sunday", mon: "Monday", tue: "Tuesday", wed: "Wednesday", thu: "Thursday", fri: "Friday", sat: "Saturday" };

/** Box 0.35.0: business hours, one row per weekday. Apps read them (SDK 0.24.0 venueOpen). */
function HoursEditor({ hours, timezone, onChange }: { hours: VenueHours | null; timezone: string | null; onChange: (h: VenueHours | null) => void }) {
  if (!hours) {
    return (
      <>
        <label>Business hours</label>
        <p className="muted">
          Not set. Apps that care (check-in during open hours, for example) treat the hours as unknown.{" "}
          <button onClick={() => onChange(Object.fromEntries(WEEKDAYS.map((d) => [d, { open: "16:00", close: "02:00" }])) as VenueHours)}>Set business hours</button>
        </p>
      </>
    );
  }
  const now = venueOpen({ hours, timezone }); // the usual week (special dates: below)
  const setDay = (d: Weekday, val: VenueHours[Weekday]) => onChange({ ...hours, [d]: val });
  return (
    <>
      <label>Business hours</label>
      <table className="hours">
        <tbody>
          {WEEKDAYS.map((d) => {
            const h = hours[d];
            return (
              <tr key={d}>
                <td>{DAY_NAMES[d]}</td>
                <td>
                  <label className="inline">
                    <input type="checkbox" checked={!h} onChange={(e) => setDay(d, e.target.checked ? null : { open: "16:00", close: "02:00" })} /> Closed
                  </label>
                </td>
                <td>
                  {h && (
                    <span className="inline">
                      <input type="time" value={h.open} onChange={(e) => e.target.value && setDay(d, { ...h, close: h.close, open: e.target.value })} />
                      to
                      <input type="time" value={h.close} onChange={(e) => e.target.value && setDay(d, { ...h, close: e.target.value })} />
                      {h.close <= h.open && <span className="muted">{h.close === h.open ? "all day" : "next day"}</span>}
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="muted">
        In the venue's time zone{timezone ? ` (${timezone})` : ": set one above, or apps treat the hours as unknown"}. A closing time earlier than the opening time means past midnight.
        {now.known && (now.open ? " Open now." : " Closed now.")}{" "}
        <button onClick={() => onChange(null)}>Clear business hours</button>
      </p>
    </>
  );
}

const pad = (n: number) => String(n).padStart(2, "0");
const addMin = (hhmm: string, mins: number) => {
  const [h, m] = hhmm.split(":").map(Number);
  const t = (((h * 60 + m + mins) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
};
const weekdayOf = (date: string): Weekday => WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()];

/** Box 0.35.0: dates that run differently, and quick changes for tonight. */
function SpecialHoursEditor({ hours, list, timezone, onChange }: { hours: VenueHours; list: SpecialHours[]; timezone: string | null; onChange: (l: SpecialHours[]) => void }) {
  const today = timezone ? businessDate(timezone) : undefined;
  const [date, setDate] = useState("");
  const usual = (d: string) => hours[weekdayOf(d)];
  const put = (e: SpecialHours) => onChange([...list.filter((x) => x.date !== e.date), e].sort((a, b) => a.date.localeCompare(b.date)));
  const tonight = today ? (list.find((x) => x.date === today)?.hours ?? (list.some((x) => x.date === today) ? null : usual(today))) : null;
  const shift = (field: "open" | "close", mins: number) => {
    if (!today || !tonight) return;
    put({ date: today, hours: { ...tonight, [field]: addMin(tonight[field], mins) }, note: list.find((x) => x.date === today)?.note });
  };
  return (
    <>
      <label>Special dates</label>
      {today && (
        <p className="inline">
          Tonight{tonight ? ` (${tonight.open} to ${tonight.close})` : " (closed)"}:
          {tonight && (
            <>
              <button onClick={() => shift("close", 60)}>Close 1 h later</button>
              <button onClick={() => shift("close", 120)}>Close 2 h later</button>
              <button onClick={() => shift("close", -60)}>Close 1 h earlier</button>
              <button onClick={() => shift("open", -60)}>Opened 1 h early</button>
            </>
          )}
          {list.some((x) => x.date === today) && <button onClick={() => onChange(list.filter((x) => x.date !== today))}>Back to the usual hours</button>}
        </p>
      )}
      {!timezone && <p className="muted">Set the time zone above for "tonight".</p>}
      <table className="hours">
        <tbody>
          {list.map((e) => (
            <tr key={e.date}>
              <td>{e.date}</td>
              <td>
                <label className="inline">
                  <input type="checkbox" checked={!e.hours} onChange={(x) => put({ ...e, hours: x.target.checked ? null : (usual(e.date) ?? { open: "16:00", close: "02:00" }) })} /> Closed
                </label>
              </td>
              <td>
                {e.hours && (
                  <span className="inline">
                    <input type="time" value={e.hours.open} onChange={(x) => x.target.value && put({ ...e, hours: { ...e.hours!, open: x.target.value } })} />
                    to
                    <input type="time" value={e.hours.close} onChange={(x) => x.target.value && put({ ...e, hours: { ...e.hours!, close: x.target.value } })} />
                  </span>
                )}
              </td>
              <td>
                <input value={e.note ?? ""} placeholder="Note (staff only)" maxLength={60} onChange={(x) => put({ ...e, note: x.target.value || undefined })} />
              </td>
              <td>
                <button onClick={() => onChange(list.filter((x) => x.date !== e.date))}>Remove</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="inline">
        <input type="date" value={date} min={today} onChange={(e) => setDate(e.target.value)} />
        <button disabled={!date || list.some((x) => x.date === date)} onClick={() => { put({ date, hours: usual(date) ? { ...usual(date)! } : null }); setDate(""); }}>Add a date</button>
      </p>
      <p className="muted">A holiday, a late night, an early close: the date the night starts on. Past dates drop off by themselves. Save the page to apply.</p>
    </>
  );
}
