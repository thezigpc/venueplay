import { useEffect, useState } from "react";
import { api, type CfHost, type CfStatus, type CfZone, type TlsCheck, type TlsView } from "../api";
import { useAction, useLoad } from "../useLoad";

const PATTERNS = ["{game}.{domain}", "{game}-{venue}.{domain}", "{game}.internal.{domain}", "{game}.{venue}.{domain}"];
const TOKEN_URL = "https://dash.cloudflare.com/profile/api-tokens";

/**
 * Cloudflare setup, as a guided walk-through:
 * 1 domain in Cloudflare · 2 API token · 3 pick domain + addresses · 4 connect · status.
 */
function CloudflareSection() {
  const st = useLoad(api.cloudflare, 15_000);
  if (!st.data) return <div className="card">{st.error || "Loading…"}</div>;
  return st.data.connected ? <Connected status={st.data} reload={st.reload} /> : <Wizard status={st.data} reload={st.reload} />;
}

function Wizard({ status, reload }: { status: CfStatus; reload: () => unknown }) {
  const [error, setError] = useState("");
  const { busy, run } = useAction(reload, setError);
  const [token, setToken] = useState("");
  const [zones, setZones] = useState<CfZone[]>();
  const [zoneId, setZoneId] = useState("");
  const [pattern, setPattern] = useState("{game}.{domain}");
  const [adminRemote, setAdminRemote] = useState(false);
  const [plan, setPlan] = useState<{ hosts: CfHost[]; warnings: string[] }>();

  // A saved token: load its domains straight away.
  useEffect(() => {
    if (status.hasToken && !zones) api.cloudflareZones().then(setZones).catch((e: Error) => setError(e.message));
  }, [status.hasToken, zones]);
  useEffect(() => {
    if (zones?.length === 1) setZoneId(zones[0].id);
  }, [zones]);
  useEffect(() => {
    setPlan(undefined);
    if (!zoneId) return;
    api.cloudflarePlan(zoneId, pattern).then(setPlan).catch((e: Error) => setError(e.message));
  }, [zoneId, pattern]);

  const conflicts = plan?.hosts.filter((h) => h.status === "conflict") ?? [];

  return (
    <div className="grid">
      <section className="card wide">
        <h2>Put the games online with Cloudflare</h2>
        <p>
          Guests reach the games at addresses on your own domain (like <b>play.yourbar.com</b>). The box makes a private Cloudflare Tunnel, so nothing on
          your router needs opening, and only people on the venue's Wi-Fi (or with the venue PIN) get in. You need a free Cloudflare account and a
          domain. This takes about five minutes.
        </p>
      </section>

      <section className="card">
        <h2>1 · Your domain in Cloudflare</h2>
        <ol className="steps">
          <li>
            Sign in at <a href="https://dash.cloudflare.com" target="_blank" rel="noreferrer">dash.cloudflare.com</a> (or create a free account).
          </li>
          <li>
            If your domain isn't there yet: <b>Add a domain</b>, choose the <b>Free</b> plan, then change the domain's nameservers at your registrar
            (GoDaddy, Namecheap…) to the two Cloudflare shows you.
          </li>
          <li>Wait until Cloudflare shows the domain as <b>Active</b>. That's usually minutes, sometimes a few hours.</li>
        </ol>
        <p className="muted">Already using the domain for a website or email? That's fine. The box only adds its own addresses and never changes your existing records.</p>
      </section>

      <section className="card">
        <h2>2 · An API token for the box {status.hasToken && <small>✓ saved ({status.tokenHint})</small>}</h2>
        <ol className="steps">
          <li>
            Open <a href={TOKEN_URL} target="_blank" rel="noreferrer">My Profile → API Tokens</a> and click <b>Create Token</b>, then{" "}
            <b>Create Custom Token</b> (at the bottom).
          </li>
          <li>Name it <code>Bar Games box</code>.</li>
          <li>
            Add these three permissions (click <b>+ Add more</b> between them):
            <table className="perm">
              <tbody>
                <tr><td>Account</td><td>Cloudflare Tunnel</td><td>Edit</td></tr>
                <tr><td>Zone</td><td>DNS</td><td>Edit</td></tr>
                <tr><td>Zone</td><td>Zone</td><td>Read</td></tr>
              </tbody>
            </table>
          </li>
          <li>
            <b>Account Resources:</b> Include → your account. <b>Zone Resources:</b> Include → Specific zone → your domain.
          </li>
          <li>
            Click <b>Continue to summary</b> → <b>Create Token</b>, copy it (Cloudflare shows it only once) and paste it here.
          </li>
        </ol>
        <div className="inline">
          <input type="password" placeholder={status.hasToken ? "Paste a new token to replace it" : "Paste the API token"} value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" />
          <button
            className="primary"
            disabled={busy || !token}
            onClick={() =>
              run(async () => {
                setZones((await api.cloudflareToken(token)).zones);
                setToken("");
              })
            }
          >
            Check token
          </button>
        </div>
        <p className="muted">The token is stored only on this box and is never shown again.</p>
      </section>

      {zones && (
        <section className="card wide">
          <h2>3 · Domain and addresses</h2>
          <div className="inline">
            <label>
              Domain
              <select value={zoneId} onChange={(e) => setZoneId(e.target.value)}>
                <option value="">Choose…</option>
                {zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name}
                    {z.status !== "active" ? ` (${z.status})` : ""}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Address style
              <select value={pattern} onChange={(e) => setPattern(e.target.value)}>
                {PATTERNS.map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
          </div>
          {plan && (
            <>
              <p>The box will use these addresses:</p>
              <ul className="hosts">
                {plan.hosts.map((h) => (
                  <li key={h.host} className={h.status === "conflict" ? "error" : ""}>
                    <b>{h.host}</b> {h.status === "ok" ? "✓ already set up" : h.status === "create" ? "· will be created" : `✗ ${h.detail}`}
                  </li>
                ))}
              </ul>
              {plan.warnings.map((w) => (
                <p key={w} className="warn">
                  {w}
                </p>
              ))}
              {conflicts.length > 0 && (
                <p className="warn">
                  Some names are already used on your domain. Pick another address style, or rename the admin/landing page labels on the Venue tab. You can
                  connect anyway; those addresses just won't work until fixed.
                </p>
              )}
              <label className="switch">
                <input type="checkbox" checked={adminRemote} onChange={(e) => setAdminRemote(e.target.checked)} />
                Let staff open the admin page from outside the venue (it still needs the admin password)
              </label>
            </>
          )}
        </section>
      )}

      {plan && (
        <div className="wide">
          <h2>4 · Connect</h2>
          <button className="primary big" disabled={busy} onClick={() => run(() => api.cloudflareConnect(zoneId, pattern, adminRemote))}>
            {busy ? "Connecting… (creating the tunnel and addresses)" : "Connect to Cloudflare"}
          </button>
        </div>
      )}
      {error && <p className="error wide">{error}</p>}
    </div>
  );
}

function Connected({ status, reload }: { status: CfStatus; reload: () => unknown }) {
  const [error, setError] = useState("");
  const { busy, run } = useAction(reload, setError);
  const healthy = status.tunnel?.status === "healthy";
  const sync = status.lastSync;
  return (
    <div className="grid">
      <section className="card">
        <h2>
          <span className={`dot ${healthy ? "on" : "warn"}`} /> Online via Cloudflare
        </h2>
        <p>
          Domain <b>{status.zone}</b> · account {status.account}
        </p>
        <p>
          Tunnel <b>{status.tunnel?.name}</b>: {status.tunnel?.status}
          {status.tunnel ? ` · ${status.tunnel.connections} connection${status.tunnel.connections === 1 ? "" : "s"}` : ""}
        </p>
        <p>Connector on this box: {status.connector}</p>
        {!healthy && (
          <p className="warn">
            Not healthy yet. Right after connecting this takes up to a minute. If it stays this way, check that the box has internet access.
          </p>
        )}
      </section>

      <section className="card">
        <h2>Addresses {sync && <small>checked {new Date(sync.at).toLocaleTimeString()}</small>}</h2>
        <ul className="hosts">
          {(sync?.hosts ?? []).map((h) => (
            <li key={h.host} className={h.status === "conflict" ? "error" : ""}>
              {h.status === "ok" ? (
                <a href={`https://${h.host}`} target="_blank" rel="noreferrer">
                  {h.host}
                </a>
              ) : (
                <b>{h.host}</b>
              )}{" "}
              {h.status === "ok" ? "✓" : `✗ ${h.detail ?? ""}`}
            </li>
          ))}
        </ul>
        {sync?.errors.map((e) => (
          <p key={e} className="error">
            {e}
          </p>
        ))}
        <p className="muted">New games and renamed addresses are added automatically within a few seconds.</p>
        <button disabled={busy} onClick={() => run(api.cloudflareSync)}>
          Check again
        </button>
      </section>

      <section className="card wide">
        <h2>Disconnect</h2>
        <p className="muted">
          Stops the tunnel and removes the addresses the box created. Your other records on {status.zone} are not touched. Games stay reachable on the
          venue network at this box's IP.
        </p>
        <button
          className="danger"
          disabled={busy}
          onClick={() => confirm(`Take the games offline and remove the box's addresses from ${status.zone}?`) && run(api.cloudflareDisconnect)}
        >
          Disconnect from Cloudflare
        </button>
      </section>
      {error && <p className="error wide">{error}</p>}
    </div>
  );
}

export function InternetPage() {
  return (
    <>
      <CloudflareSection />
      <div className="grid" style={{ marginTop: 16 }}>
        <HttpsCard />
        <RemoteSupportCard />
      </div>
    </>
  );
}

const LE_TERMS = "https://letsencrypt.org/repository/";

/**
 * Box HTTPS (docs/HTTPS.md), guided like the Cloudflare setup above: what it's for and how
 * it stands, 1 the certificate (Let's Encrypt or the venue's own), 2 pointing the network at
 * the box (split DNS on the router, or port forwarding without the tunnel).
 */
function HttpsCard() {
  const st = useLoad(api.tls);
  const [error, setError] = useState("");
  const { busy, run } = useAction(st.reload, setError);
  const working = Boolean(st.data?.working);
  // While Let's Encrypt works: every 5 s until it's done (names appear or it fails).
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => void st.reload(), 5000);
    return () => clearInterval(t);
  }, [working, st.reload]);
  const v = st.data;
  if (!v) return <section className="card wide">{st.error || "Loading…"}</section>;
  return (
    <section className="card wide">
      <h2>HTTPS on this box</h2>
      <p>
        Lets phones on your Wi-Fi reach the games directly, with the lock icon, even when the internet is down. Also needed if you forward a port to this
        box instead of using the Cloudflare tunnel.
      </p>
      <HttpsStatus v={v} />

      <h3>1 · The certificate</h3>
      <div className="grid">
        <LetsEncryptChoice v={v} busy={busy} run={run} />
        <OwnCertificateChoice busy={busy} run={run} />
      </div>
      {v.on && (
        <p>
          <button
            className="danger"
            disabled={busy}
            onClick={() => confirm("Turn HTTPS off? Phones going straight to the box use plain HTTP again; the Cloudflare tunnel isn't affected.") && run(api.tlsOff)}
          >
            Turn HTTPS off
          </button>
        </p>
      )}

      {v.on && <PointNetwork v={v} />}
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function HttpsStatus({ v }: { v: TlsView }) {
  if (!v.on)
    return (
      <>
        <p>
          <span className="dot" /> <b>Off</b>
        </p>
        {v.lastError && <p className="error">{v.lastError}</p>}
      </>
    );
  const soon = (v.daysLeft ?? 0) <= 14;
  const expires = v.notAfter ? new Date(v.notAfter).toLocaleDateString() : "?";
  return (
    <>
      <p className={soon ? "warn" : undefined}>
        <span className={`dot ${soon ? "warn" : "on"}`} /> <b>On</b> · {v.source === "letsencrypt" ? "Let's Encrypt" : "your own certificate"} · covers{" "}
        {(v.names ?? []).join(", ")} · expires {expires} ({v.daysLeft} day{v.daysLeft === 1 ? "" : "s"})
      </p>
      {v.uncovered.length > 0 && (
        <p className="warn">
          Not covered by the certificate: {v.uncovered.join(", ")}.{" "}
          {v.source === "letsencrypt" ? "The box adds them at its next renewal, or press Renew now." : "Upload a certificate that includes them."}
        </p>
      )}
      {v.lastError && <p className="error">{v.lastError}</p>}
    </>
  );
}

type Run = (fn: () => Promise<unknown>) => Promise<void>;

function LetsEncryptChoice({ v, busy, run }: { v: TlsView; busy: boolean; run: Run }) {
  const [email, setEmail] = useState(v.letsEncrypt.email ?? "");
  const [agree, setAgree] = useState(false);
  const mine = v.on && v.source === "letsencrypt";
  return (
    <div>
      <h3>Let's Encrypt (free, renews by itself)</h3>
      {!v.letsEncrypt.available ? (
        <p className="muted">{v.letsEncrypt.reason ?? "Needs Cloudflare connected."}</p>
      ) : v.working ? (
        <p className="warn">Working on it… this takes a minute or two.</p>
      ) : mine ? (
        <>
          <p className="muted">The box renews it by itself about a month before it expires.</p>
          <button disabled={busy} onClick={() => run(api.tlsRenew)}>
            Renew now
          </button>
        </>
      ) : (
        <>
          <p className="muted">The box proves it owns your names through Cloudflare's DNS, using the token you already gave it.</p>
          <label>
            Email (optional, for expiry warnings from Let's Encrypt)
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" />
          </label>
          <label className="switch">
            <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} />I agree to the{" "}
            <a href={LE_TERMS} target="_blank" rel="noreferrer">
              Let's Encrypt Subscriber Agreement
            </a>
          </label>
          <button className="primary" disabled={busy || !agree} onClick={() => run(() => api.tlsLetsEncrypt(email.trim() || undefined, agree))}>
            Get certificate
          </button>
        </>
      )}
    </div>
  );
}

function OwnCertificateChoice({ busy, run }: { busy: boolean; run: Run }) {
  const [cert, setCert] = useState("");
  const [key, setKey] = useState("");
  const load = (set: (s: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (f) void f.text().then(set);
    e.target.value = "";
  };
  return (
    <div>
      <h3>Use my own certificate</h3>
      <label>
        Certificate, with its chain (PEM)
        <textarea rows={4} value={cert} onChange={(e) => setCert(e.target.value)} placeholder="-----BEGIN CERTIFICATE-----" spellCheck={false} />
      </label>
      <input type="file" accept=".pem,.crt,.cer,.txt" onChange={load(setCert)} aria-label="Choose the certificate file" />
      <label>
        Private key (PEM)
        <textarea rows={4} value={key} onChange={(e) => setKey(e.target.value)} placeholder="-----BEGIN PRIVATE KEY-----" spellCheck={false} autoComplete="off" />
      </label>
      <input type="file" accept=".pem,.key,.txt" onChange={load(setKey)} aria-label="Choose the private key file" />
      <p>
        <button
          className="primary"
          disabled={busy || !cert.trim() || !key.trim()}
          onClick={() =>
            run(async () => {
              await api.tlsUpload(cert, key);
              setKey("");
            })
          }
        >
          Save
        </button>
      </p>
      <p className="muted">The key stays on this box and is never shown again.</p>
    </div>
  );
}

function PointNetwork({ v }: { v: TlsView }) {
  const [check, setCheck] = useState<TlsCheck[]>();
  const [checking, setChecking] = useState(false);
  const addrs = v.lan.addresses;
  const runCheck = async () => {
    setChecking(true);
    try {
      setCheck(await api.tlsCheck());
    } catch {
      setCheck([]);
    } finally {
      setChecking(false);
    }
  };
  return (
    <>
      <h3>2 · Point your network at the box</h3>
      <details className="remote">
        <summary>On your Wi-Fi (split DNS)</summary>
        <p>In your router's DNS settings (often called local DNS, DNS override or host names), add one entry per name:</p>
        <table className="perm">
          <tbody>
            {v.wanted.map((n) => (
              <tr key={n}>
                <td>
                  <code>{n}</code>
                </td>
                <td>→</td>
                <td>{addrs.length ? addrs.map((a) => <code key={a}>{a} </code>) : "this box's address on your network"}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {addrs.length > 1 && <p className="muted">The box has more than one address: use the one on the network your guests' Wi-Fi is on.</p>}
        <button disabled={checking} onClick={() => void runCheck()}>
          {checking ? "Checking…" : "Check"}
        </button>
        {check && (
          <ul className="hosts">
            {check.map((c) =>
              c.pointsHere ? (
                <li key={c.name} className="ok">
                  <b>{c.name}</b> ✓ points to this box
                </li>
              ) : (
                <li key={c.name} className="muted">
                  <b>{c.name}</b> doesn't point to this box from here
                </li>
              ),
            )}
          </ul>
        )}
        {check?.some((c) => !c.pointsHere) && (
          <p className="muted">That's normal until the router entry is added. Routers that can't do this: leave it, the tunnel keeps working.</p>
        )}
      </details>
      <details className="remote">
        <summary>Without the tunnel (port forwarding)</summary>
        <ol className="steps">
          <li>
            On your router, forward TCP port <b>443</b> (and <b>80</b>, for redirects) to this box's address{addrs.length ? ` (${addrs.join(" or ")})` : ""}.
          </li>
          <li>Point the public DNS name{v.wanted.length === 1 ? "" : "s"} ({v.wanted.join(", ")}) at the venue's public address.</li>
          <li>
            Keep <b>Who can play</b> in mind: visitors are then judged by their own address, so only the venue's network (or the PIN, or open mode) gets in.
          </li>
        </ol>
        <p className="muted">The box doesn't update a public DNS record for you yet.</p>
      </details>
    </>
  );
}

/**
 * STUB (planned): Tailscale from the venue's point of view. Today Tailscale is only the
 * operator's management and remote-support channel (docs/NATIVE-CLIENTS.md). Nothing here
 * does anything yet; core's GET /api/tailscale answers { built: false }.
 */
function RemoteSupportCard() {
  const [built, setBuilt] = useState<boolean | undefined>();
  useEffect(() => {
    api.tailscale().then(
      (t) => setBuilt(t.built),
      () => setBuilt(false),
    );
  }, []);
  return (
    <section className="card wide">
      <h2>
        Remote support (Tailscale) <small>coming soon</small>
      </h2>
      <p className="muted">
        Lets your Bar Games support team reach this box securely to help you, without opening anything to the internet. Players and TVs never use it.
      </p>
      <ul className="plain muted">
        <li>Status: {built ? "" : "not available yet"} (connected or not, this box's support address, when access was last used)</li>
        <li>Allow remote support: on / pause (planned)</li>
        <li>Your own Tailscale plan: connect Venuebox screens at other sites (planned, for venues with a paid Tailscale plan)</li>
      </ul>
      <div className="buttons">
        <button disabled>Pause remote support</button>
        <button disabled>Use our own Tailscale account</button>
      </div>
    </section>
  );
}
