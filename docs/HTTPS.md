# HTTPS on the box

Out of the box, the box never serves HTTPS itself: Cloudflare's tunnel holds the
certificate, and the venue's network reaches the box over plain HTTP on port 80. With a
certificate on the box, it also serves HTTPS on port **443**, for two cases:

1. **Split DNS, alongside the tunnel (the main case).** The venue's router answers the
   box's public names (`play.yourbar.com`…) with the box's address on the venue network.
   Phones on the Wi-Fi then go straight to the box: the lock icon, faster than out to
   Cloudflare and back, and it keeps working when the internet is down. Phones elsewhere
   still come through the tunnel.
2. **Direct access, without the tunnel.** The router forwards port 443 (and 80) to the box,
   and the public name points at the venue's own public address.

Admin: **Settings → Internet → HTTPS on this box**. The card walks through the same steps
as below.

## 1 · The certificate

One certificate covers every name the box serves (`wanted`): the games list's name, the
admin's when it has its own, and every game's own name. These are the same names the
tunnel's DNS records are made for.

### Let's Encrypt (free, renews by itself)

Needs Cloudflare connected on the Internet page. The box proves it owns the names with a
**DNS-01** check through the Cloudflare API, using the token it already has (Zone › DNS ›
Edit). Nothing needs opening on the router for this.

- Optional email: Let's Encrypt writes to it about expiry problems.
- Tick the agreement to the [Let's Encrypt Subscriber Agreement](https://letsencrypt.org/repository/),
  then **Get certificate**. It takes a minute or two; the card shows progress and errors.
- For each name, the box adds a TXT record `_acme-challenge.<name>` (TTL 60, not
  proxied), waits until it can see it (up to about 2 minutes), and deletes it again when
  the check is done, also when it fails. It deletes only the records it created in that
  run ([CLOUDFLARE.md](CLOUDFLARE.md), ownership rule).
- A new EC P-256 key for every certificate. One run at a time ("Already working on it.").
- **Renewal:** checked at startup and every 12 hours. The box renews when fewer than 30
  days are left, or when a name the box serves isn't on the certificate (a new game). After
  a failure it waits 6 hours before trying again on its own. A failure never removes a
  working certificate. **Renew now** runs it at once.
- **Needs attention** (Tonight page, from "Box") when the certificate has 14 days or less
  left, has expired, or a renewal failed. It clears when fixed.

### Your own certificate

Paste (or choose the files of) the certificate with its chain, PEM, and its private key.
The box checks:
- the key matches the certificate ("The key doesn't match the certificate.");
- it hasn't expired ("This certificate expired on …");
- the key has no passphrase ("Remove the key's passphrase first.");
- RSA and EC keys both work; a chain in another order is put leaf first.

The names come from the certificate's DNS names. Names the box serves that it doesn't
cover are listed on the card. The box doesn't renew an uploaded certificate: upload the
new one before it expires (the card and Needs attention warn at 14 days).

**Turn HTTPS off** removes the certificate and key from the box.

## 2 · Point your network at the box

### On your Wi-Fi (split DNS)

In the router's DNS settings (often called local DNS, DNS override or host names), add one
entry per name the card lists: the name → the box's address. When the box has several
addresses, use the one on the network the guests' Wi-Fi is on. **Check** asks, from the
box, where each name points: "points to this box" once the router entry works.

Routers that can't do this: leave it. The tunnel keeps working as before.

### Without the tunnel (port forwarding)

1. On the router, forward TCP **443** (and **80**, for redirects) to the box's address.
2. Point the public DNS names at the venue's public address. The box doesn't update a
   public DNS record for you yet.
3. Keep **Who can play** in mind: visitors are judged by their own address (see below).

## How the gateway listens

| Host port | Gateway | What |
|---|---|---|
| 80 | 7081 "direct", HTTP | Names the certificate covers get a 308 to `https://`. Others (the box's IP, `.local` names) are served over HTTP as before, so `http://<box IP>/` and first-run setup keep working. |
| 443 | 7443 "direct", HTTPS | The certificate from core. It can appear, change and go without a restart; with none, the TLS handshake fails and the listener stays up. |
| 7080 | 7080, HTTP | Unchanged: the tunnel, the broker's Chromium, development. The health check is here only. |

**Trust rule on the direct listeners:** `CF-Connecting-IP` means nothing there (anyone can
send it), so it's ignored for every decision and removed before the request goes on. The
visitor is the TCP peer:
- a private address is `local`, as on 7080;
- a public address is judged like a tunnel visitor: the venue's range, the whitelist, then
  open mode;
- the gateway container's own default gateway (Docker's bridge address, read from
  `/proc/net/route` at start) is **not** `local` there: with Docker's userland proxy an
  outside visitor can show up with that address. It gets in only where anyone may.

Cookies are `Secure` and `x-forwarded-proto` is `https` for requests on 443 (and, as
before, for tunnel requests on 7080).

The certificate and key reach the gateway in its config from core
(`/internal/gateway-config`, token-protected, on the stack's internal network) as `tls:
{cert, key, id}`; the gateway reloads only when `id` changes. Neither side logs it.

## What's stored, and backups

- `data/core/tls.json` (mode 0600): the source, the certificate chain, the key, the names,
  the expiry, and for Let's Encrypt the email, when the terms were agreed and the ACME
  account key; plus the last error and the last try. The admin never gets the key back.
- A settings backup includes `tls.json` **only with a passphrase**. Without one it's left
  out, and the backup says "the HTTPS certificate isn't in a backup without a passphrase".
  Restored on a new box from such a backup, HTTPS is off until you get or upload a
  certificate again. ([BACKUP.md](BACKUP.md))

## Settings

| Env (core) | Default | What |
|---|---|---|
| `ACME_DIRECTORY` | Let's Encrypt production | The ACME directory URL. A bench box can use staging: `https://acme-staging-v02.api.letsencrypt.org/directory` (browsers won't trust its certificates). |

| Env (gateway) | Default | What |
|---|---|---|
| `PORT` | 7080 | The tunnel's listener |
| `DIRECT_PORT` | 7081 | Plain HTTP, direct |
| `TLS_PORT` | 7443 | HTTPS, direct |

## API (admin)

| | |
|---|---|
| `GET /api/tls` | `{ on, source?, names?, notAfter?, daysLeft?, wanted, uncovered, lastError?, lastTry?, working, letsEncrypt: { available, reason?, email? }, lan: { addresses } }` |
| `PUT /api/tls` `{ cert, key }` | Saves your own certificate (checked first) |
| `POST /api/tls/letsencrypt` `{ email?, agree: true }` | 202; runs in the background (`GET` shows progress). 409 while one runs |
| `POST /api/tls/renew` | Let's Encrypt again now |
| `DELETE /api/tls` | HTTPS off; the file is removed |
| `GET /api/tls/check` | `[{ name, addresses, pointsHere }]`: each name looked up from the box (2 s each) |

`lan.addresses` are the box's IPv4 addresses as the Wi-Fi page shows them (the host's
`bargames-wifi` helper's status: cables and Wi-Fi adapters). Without that helper the list
is empty and the card says "this box's address on your network".

## Troubleshooting

| Problem | What to do |
|---|---|
| "The Cloudflare token can't change DNS records" | Edit the token in Cloudflare (My Profile → API Tokens): it needs Zone › DNS › Edit for your domain. |
| "Let's Encrypt's limit for new certificates was reached" | Let's Encrypt limits how many certificates a set of names gets per week. The box tries again in a few hours; don't press Renew now over and over. Test with `ACME_DIRECTORY` set to staging. |
| "… isn't inside yourbar.com" | A name the box serves is outside the Cloudflare domain (a different domain, or still `localhost`). Fix the hostnames on the Venue page, or upload your own certificate. |
| The router can't override DNS | Many home routers can't. Leave it: the tunnel keeps working. A local DNS server (Pi-hole, the venue's firewall) can do it instead. |
| Port 443 is already used on the host | Something else on the box host listens on 443 (another web server). Stop it, or the gateway can't start; compose shows "port is already allocated". |
| The lock icon is missing on the Wi-Fi | **Check** on the card: if a name doesn't point to this box, the phone still goes through the tunnel (which has its own certificate). Phones and routers also cache DNS for a while. |
