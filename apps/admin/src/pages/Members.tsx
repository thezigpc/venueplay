// Box 0.33.0: the venue's members. Staff look someone up, add a note or tags, block them,
// change points, clear a forgotten PIN, and say which app may manage the list. Numbers and
// emails stay masked until staff ask to see one.

import { useRef, useState } from "react";
import { api, type MemberRow } from "../api";
import { useLoad } from "../useLoad";

const day = (iso: string) => new Date(iso).toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });

export function MembersPage() {
  const [q, setQ] = useState("");
  const [asked, setAskedState] = useState("");
  const askedRef = useRef("");
  const list = useLoad(() => api.members(askedRef.current), 30_000);
  const setAsked = (v: string) => {
    askedRef.current = v;
    setAskedState(v);
    void list.reload();
  };
  const [open, setOpen] = useState("");
  const [note, setNote] = useState("");
  const data = list.data;

  const run = async (fn: () => Promise<unknown>, done = "") => {
    setNote("");
    try {
      await fn();
      setNote(done);
      void list.reload();
    } catch (e) {
      setNote((e as Error).message);
    }
  };
  const exportAll = async () => {
    if (!window.confirm("Download every member's name, number and email as a file? Keep that file somewhere safe.")) return;
    setNote("");
    try {
      const url = URL.createObjectURL(await api.exportMembers());
      const a = document.createElement("a");
      a.href = url;
      a.download = "members.csv";
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setNote((e as Error).message);
    }
  };

  return (
    <div className="grid">
      <section className="card wide">
        <h2>Members</h2>
        <p className="muted">
          People who checked in here. {data ? `${data.count} member${data.count === 1 ? "" : "s"}.` : ""} Being a member is optional: everyone else plays as before.
        </p>
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            setAsked(q.trim());
          }}
        >
          <input placeholder="Name, handle, or the number's last digits" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Find a member" />
          <button className="primary">Find</button>
          {asked && (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                setQ("");
                setAsked("");
              }}
            >
              Show everyone
            </button>
          )}
        </form>
        {list.error && <p className="error">{list.error}</p>}
        {note && <p className="note">{note}</p>}
        {data && data.total > data.members.length && <p className="muted">Showing the {data.members.length} seen most recently of {data.total}.</p>}
        {data && data.members.length === 0 && <p className="muted">{data.count ? "Nobody matches." : "No members yet. They appear here once people check in."}</p>}
      </section>

      {data?.members.map((m) => (
        <section key={m.id} className={`card${m.blocked ? " off" : ""}`}>
          <h2>
            {m.avatar?.icon ? `${m.avatar.icon} ` : ""}
            {m.displayName}
            {m.handle && m.handle !== m.displayName ? <small> @{m.handle}</small> : null}
          </h2>
          <p className="muted">
            {[m.firstName && m.firstName !== m.displayName ? m.firstName : "", m.phoneMasked, m.emailMasked].filter(Boolean).join(" · ")}
          </p>
          <p className="muted">
            {m.visitCount} visit{m.visitCount === 1 ? "" : "s"} · last {day(m.lastSeen)} · since {day(m.firstSeen)} · {m.points} point{m.points === 1 ? "" : "s"}
            {m.hasPin ? " · has a PIN" : ""}
            {m.ageChecked ? " · ID seen" : ""}
          </p>
          {(m.tags?.length || m.blocked || Object.keys(m.links ?? {}).length > 0) && (
            <p>
              {m.blocked && <span className="pill warn">Blocked{m.blocked.reason ? `: ${m.blocked.reason}` : ""}</span>} {(m.tags ?? []).map((t) => (
                <span key={t} className="badge">
                  {t}
                </span>
              ))}{" "}
              {Object.entries(m.links ?? {}).map(([k, l]) => (
                <span key={k} className="badge" title={l.note}>
                  linked: {k}
                </span>
              ))}
            </p>
          )}
          {m.note && <p className="muted">Note: {m.note}</p>}
          <div className="buttons">
            <button type="button" onClick={() => setOpen(open === m.id ? "" : m.id)}>
              {open === m.id ? "Close" : "Edit"}
            </button>
          </div>
          {open === m.id && <MemberEdit m={m} run={run} />}
        </section>
      ))}

      {data && (
        <section className="card wide">
          <h2>Who can manage members</h2>
          {!data.apps.some((a) => a.manage) && <p className="muted">No installed app asks to manage members. A check-in app does.</p>}
          {data.apps
            .filter((a) => a.manage)
            .map((a) => (
              <label key={a.id} className="check">
                <input type="checkbox" checked={a.approved} onChange={(e) => void run(() => api.memberAccess(a.id, e.target.checked))} />
                {a.name}
                <small className="muted">Sees every member's name, number and email, adds members and records check-ins.{a.enabled ? "" : " (This app is turned off.)"}</small>
              </label>
            ))}
          <h2>Who can give points</h2>
          {!data.apps.some((a) => a.points) && <p className="muted">No installed game or app asks to give points.</p>}
          {data.apps
            .filter((a) => a.points)
            .map((a) => (
              <label key={`p-${a.id}`} className="check">
                <input type="checkbox" checked={Boolean(a.pointsApproved)} onChange={(e) => void run(() => api.memberPointsAccess(a.id, e.target.checked))} />
                {a.name}
                <small className="muted">Adds points to members (for a win, an entry…). How many is set in the app's own settings.{a.enabled ? "" : " (This app is turned off.)"}</small>
              </label>
            ))}
          {data.apps.some((a) => a.lookup) && (
            <>
              <h2>Who can find a member by phone</h2>
              {data.apps
                .filter((a) => a.lookup)
                .map((a) => (
                  <label key={`l-${a.id}`} className="check">
                    <input type="checkbox" checked={Boolean(a.lookupApproved)} onChange={(e) => void run(() => api.memberLookupAccess(a.id, e.target.checked))} />
                    {a.name}
                    <small className="muted">Staff type a number or email and it finds that one member's name. It can't see the list, numbers or emails.{a.enabled ? "" : " (This app is turned off.)"}</small>
                  </label>
                ))}
            </>
          )}
          {Object.keys(data.linked).length > 0 && (
            <p className="muted">
              Linked to other systems: {Object.entries(data.linked).map(([k, n]) => `${k} (${n})`).join(", ")}. Connectors are under Settings → Smart home.
            </p>
          )}
          <div className="buttons">
            <button type="button" disabled={!data.count} onClick={() => void exportAll()}>
              Download members (CSV)
            </button>
          </div>
          <p className="muted small-print">Members are part of the box's backup. Use a passphrase on backups you keep.</p>
        </section>
      )}
    </div>
  );
}

function MemberEdit({ m, run }: { m: MemberRow; run: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [nickname, setNickname] = useState(m.nickname ?? "");
  const [handle, setHandle] = useState(m.handle ?? "");
  const [staffNote, setStaffNote] = useState(m.note ?? "");
  const [tags, setTags] = useState((m.tags ?? []).join(", "));
  const [points, setPoints] = useState("");
  const [why, setWhy] = useState("");
  const [contact, setContact] = useState<{ phone: string | null; email: string | null } | null>(null);
  return (
    <div className="stack-gap">
      <label>
        Nickname (what games show)
        <input value={nickname} maxLength={24} onChange={(e) => setNickname(e.target.value)} />
      </label>
      <label>
        Handle (unique)
        <input value={handle} maxLength={20} autoCapitalize="none" onChange={(e) => setHandle(e.target.value)} />
      </label>
      <label>
        Staff note
        <input value={staffNote} maxLength={200} onChange={(e) => setStaffNote(e.target.value)} />
      </label>
      <label>
        Tags
        <input value={tags} placeholder="regular, vip" onChange={(e) => setTags(e.target.value)} />
      </label>
      <label className="check">
        <input type="checkbox" checked={Boolean(m.ageChecked)} onChange={(e) => void run(() => api.patchMember(m.id, { ageChecked: e.target.checked }))} />
        ID seen
      </label>
      <div className="buttons">
        <button
          type="button"
          className="primary"
          onClick={() => void run(() => api.patchMember(m.id, { nickname, handle: handle.trim() || null, note: staffNote, tags: tags.split(",").map((t) => t.trim()).filter(Boolean) }), "Saved.")}
        >
          Save
        </button>
        <button type="button" onClick={() => void api.revealMember(m.id).then(setContact, () => setContact(null))}>
          Show number and email
        </button>
      </div>
      {contact && <p>{[contact.phone, contact.email].filter(Boolean).join(" · ") || "No contact on file."}</p>}
      <div className="inline">
        <input type="number" placeholder="Points (+ or −)" value={points} onChange={(e) => setPoints(e.target.value)} style={{ width: "9em" }} aria-label="Points to add or take" />
        <input placeholder="Why" value={why} maxLength={80} onChange={(e) => setWhy(e.target.value)} aria-label="Why" />
        <button
          type="button"
          disabled={!Number.isInteger(Number(points)) || Number(points) === 0}
          onClick={() =>
            void run(async () => {
              await api.memberPoints(m.id, Number(points), why);
              setPoints("");
              setWhy("");
            }, "Points changed.")
          }
        >
          Change points
        </button>
      </div>
      {(m.pointsLog?.length ?? 0) > 0 && (
        <p className="muted small-print">
          {m.pointsLog!.slice(-3).reverse().map((e) => `${e.delta > 0 ? "+" : ""}${e.delta}${e.note ? ` ${e.note}` : ""} (${e.by}, ${day(e.at)})`).join(" · ")}
        </p>
      )}
      <div className="buttons">
        {m.hasPin && (
          <button type="button" onClick={() => window.confirm(`Clear ${m.displayName}'s PIN? They can set a new one at check-in.`) && void run(() => api.clearMemberPin(m.id), "PIN cleared.")}>
            Clear PIN
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            if (m.blocked) return void run(() => api.patchMember(m.id, { blocked: false }), "Unblocked.");
            const reason = window.prompt(`Block ${m.displayName}? They can't check in or use member-only apps. Reason (optional):`);
            if (reason !== null) void run(() => api.patchMember(m.id, { blocked: { reason } }), "Blocked.");
          }}
        >
          {m.blocked ? "Unblock" : "Block"}
        </button>
        <button type="button" className="danger" onClick={() => window.confirm(`Delete ${m.displayName} for good? Their visits and points go too.`) && void run(() => api.removeMember(m.id), "Deleted.")}>
          Delete
        </button>
      </div>
    </div>
  );
}
