# Threat model: worker browsers and the Live browser

Scope: the browsers the workers and the Live browser page run, the dashboard API that
streams and drives them, and the container they run in. Reviewed 2026-12-04 against
commit `413eb74` and the staging deployment (`auto-browser-staging`, 10.10.20.3:21436).

Status: **mitigated** (checked), **partial**, **open**.

## What is worth protecting

| Asset | Where | Why it matters |
|---|---|---|
| Signed-in marketplace accounts (Facebook, Goofish) | browser profiles `profiles/`, saved sessions `secrets/` | Whoever drives the browser acts as that account; cookies work like a password |
| Login credentials | `secrets/credentials.json` | Account takeover |
| Dashboard admin token | server env / start-up output | Full control: workers, live browser, recordings, saved sessions |
| Listing database | `artifacts/.../marketplace-homepage.db` | Collected data, purchase history |
| Recordings | `artifacts/recordings/` | Full pages and keystrokes from operator sessions |
| The LAN behind the server | 10.10.20.0/24, Docker bridges | Router, host SSH, other services, production |

## Actors

1. **A web page the browser opens.** This is anything a worker or operator visits, including ads, embeds and redirects. It is the most likely attacker: it is untrusted content running code inside our network.
2. **Someone on the LAN** who can reach port 21435/21436.
3. **A holder of a leaked token**, read-only or admin.
4. **The operator**, who is trusted but can make mistakes.
5. **Malicious listing content**: titles, descriptions and seller names shown in the dashboard.

## Trust boundaries

```
 internet pages ──▶ Chrome (renderer) ──▶ egress guard proxy ──▶ internet only
                         │  CDP 127.0.0.1:<random>
                         ▼
                  dashboard server (Node) ──HTTP, token in URL──▶ operator's browser
                         │
                  container (root) ── bind mounts: profiles, secrets, artifacts
                         │
                  host 10.10.20.3 ── LAN 10.10.20.0/24
```

## Threats

| # | Threat | Actor | Status | Notes |
|---|---|---|---|---|
| T1 | A page, or the operator, reaches internal services (router, host SSH, dashboard, prod container, cloud metadata) through the browser: SSRF/CSRF into the LAN | 1, 4 | **mitigated** | Egress guard (`scripts/marketplace-egress-guard.js`): every browser started by `launchWorkerBrowser` is proxied through a filter. It resolves each host and refuses loopback, RFC 1918, Docker bridges, link-local/metadata, CGNAT, multicast and reserved ranges (IPv4 and IPv6, including v4-mapped). It connects to the vetted IP, so DNS rebinding fails. Chrome has no loopback bypass, QUIC is off and WebRTC UDP must go through the proxy. Verified with a real Chrome in the staging container: every internal target was refused, while public sites and websockets still work. |
| T2 | A page drives other browsers through their DevTools ports | 1 | **mitigated** | CDP listens on 127.0.0.1 only. Loopback now goes through the guard and is refused, and Chrome also rejects DevTools websockets from web origins. |
| T3 | Legacy launch paths skip the guard | 1 | **partial** | `marketplace-doctor.js`, `observe-web-interaction.js` and the deprecated `capture-marketplace-posts.js` / `extract-marketplace-results.js` launch Chromium without `launchWorkerBrowser`. Route them through it, or retire them. |
| T4 | Renderer exploit, then code execution in the container | 1 | **open (highest remaining)** | The container runs as root, so Chrome starts with `--no-sandbox`. A compromised renderer becomes root in the container, next to `secrets/`, the profiles and the DB. The egress guard does not contain this: code outside Chrome can reach the network directly. Fix: run as a non-root user (for example `pwuser`) with the Chrome sandbox on, and chown the bind mounts. No docker socket is mounted and the container is not privileged (checked), which limits the damage. |
| T5 | Network bypass by code running outside Chrome (after T4) | 1 | **open** | The guard lives in the worker process. A host-level egress firewall (iptables `DOCKER-USER`: container subnet → RFC 1918 dropped, except what the server needs) would add a layer that does not depend on the app. It needs a change on the host. |
| T6 | Tokens or the live stream sniffed on the LAN | 2 | **open** | The dashboard is plain HTTP on 0.0.0.0. The admin token travels in the URL, and so do the stream and keystrokes, including anything the operator types into a login form in the Live browser. Fix: TLS (a reverse proxy) or a VPN/SSH tunnel, or bind to the host interface you actually use. |
| T7 | A leaked token is valid indefinitely | 3 | **open** | Tokens sit in URLs (history, bookmarks, screenshots, shared links) and do not expire. Fix: move the token from the URL into a cookie or header after the first load, add rotation, and compare tokens with `timingSafeEqual` (today it uses `===`). Request logs already leave the query string out (checked). |
| T8 | A read-only token watches the browser | 3 | **accepted** | Read-only tokens can view the stream, which can show account pages and personal data. Recordings and saved sessions are admin only (checked). |
| T9 | Admin token = account takeover | 3 | **accepted / by design** | Control of the browser means acting as the signed-in account. Saved-session cookie values never leave the server through the API (checked). Keep the admin token for people who may hold the account. |
| T10 | Recorded pages run script in the dashboard origin | 1 | **mitigated** | Recorded HTML is served with `Content-Security-Policy: sandbox; default-src 'none'` and `nosniff` (checked). |
| T11 | Stored XSS from listing text in the dashboard | 5 | **mitigated (spot-checked)** | `app.js` and `listings-viewer.js` escape through `html()` / `escapeHtml()`, the Live page uses `textContent`, and the snapshot markdown is escaped before links are added. This was a spot check, not a full audit of every `innerHTML`. |
| T12 | SQL injection through the KQL filter | 3 | **mitigated** | Queries compile to parameterised SQL (`lite-kql-*`). |
| T13 | The address bar opens file:, chrome:, javascript: or private URLs | 4 | **mitigated** | The navigate input accepts http/https only, and refuses private and local hosts. Raw `Runtime.evaluate` input is not accepted. |
| T14 | Recordings keep sensitive input | 4 | **partial** | Password, email/phone and code fields are not recorded; other typed text (messages, addresses) is. Recordings are admin only, with no retention limit: add one. |
| T15 | Downloads land in the container | 1 | **open (low)** | Pages can trigger downloads (Playwright accepts them by default). Consider `acceptDownloads: false` for worker contexts. |
| T16 | A heavy query starves the server (stream drops, control lost) | 3, 4 | **mitigated** | The session queries now use the run index (2.6 s → 2 ms on staging), and a browser that misses one probe stays listed for a short grace period. |
| T17 | Staging changes production | 4 | **partial** | Staging and production share `/srv/auto-browser/app`. Production only picks up the code on its own restart, but an unrelated restart would ship staging code. Give each deployment its own source folder. |

## Recommended order

1. **T4**: run the container as non-root with the Chrome sandbox on. This is the biggest remaining gap.
2. **T6/T7**: put TLS in front of the dashboard, take the token out of URLs, add rotation, use a constant-time compare.
3. **T5**: add a host egress firewall for the container network, as an independent layer to the app guard.
4. **T3, T15, T14**: guard the legacy launchers, refuse downloads, add a retention limit for recordings.
5. **T17**: give staging and production separate source folders.

## How to re-check T1 on a deployment

Inside the container, start a browser with `launchWorkerBrowser` and open
`http://127.0.0.1:21435/`, `http://<host LAN IP>:<dashboard port>/`, the gateway,
`http://169.254.169.254/` and another container by name: each must show the
"Blocked: not on the public internet" page (or fail to connect), and the worker log must
show `browser_egress_blocked`. A public site must still load. The automated equivalent is
`test/marketplace-egress-guard.test.js`.
