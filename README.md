# HAProxyUI

A free, self-hosted web panel for HAProxy, in the spirit of Roxy-WI. It runs as a Docker container
next to the official [`haproxy`](https://hub.docker.com/_/haproxy/) image. It can also manage HAProxy on
other machines over SSH (systemd).

| Feature | What it does |
|---|---|
| **Dashboard and live stats** | Every frontend, backend and server, with status, sessions, rates, traffic, 5xx and errors |
| **Metrics** | Scrapes stats every 15 s into PostgreSQL (kept 7 days by default) and draws charts. Also exposes `/metrics` for **Prometheus/Grafana** |
| **Backend checker** | Watches each backend server's state (UP / DOWN / MAINT / DRAIN). Logs every change and alerts on it |
| **Auto start** | Watchdog that starts HAProxy again if it stops, with retry limits and a cool-down |
| **Let's Encrypt / ACME** | Issues certificates with certbot (HTTP-01 through HAProxy, or Cloudflare DNS-01 for wildcards), installs them in HAProxy **live through the Runtime API (no reload)**, and renews automatically. Works with any ACME CA (Let's Encrypt, ZeroSSL/Google with EAB, step-ca, ...) |
| **Config editor** | View the current `haproxy.cfg` (read-only, highlighted), or edit it: review the diff → upload to a temp file → validate with `haproxy -c` → back up → install → reload. Restore from backups |
| **Change log** | Every change made from the UI (config saves, server add/edit/remove, drain/maint, certificate installs) records the Runtime API and shell commands it sent and its diff of `haproxy.cfg`. Shown after each change and under **Config → Recent changes** |
| **Live backend editing** | Add, remove and re-weight servers, change their address, drain or put them in maintenance, all live through the HAProxy Runtime API with no reload. Each change is also written to `haproxy.cfg` (checked with `haproxy -c` first) |
| **Network view** | Lists the VM's IP addresses and which HAProxy `bind` lines listen on each, and flags binds on IPs the VM doesn't have |
| **State survives reloads** | Drain / maint / weight / address changes are saved to HAProxy's `server-state-file` before every reload, restart or stop |
| **Alerts** | Slack, Telegram, any JSON webhook (ntfy, n8n, …), email |
| **Backups** | Scheduled (every few hours, daily or weekly, in your time zone) and on-demand `.tar.gz` backups of each server's HAProxy config folder and HAProxyUI's own data, with retention. See what changed since the previous backup, and restore a server to a backup (validated, then reloaded) |
| **Encrypted secrets** | The Cloudflare token, EAB key, Telegram token, SMTP password, Prometheus token and servers' SSH and stats passwords are encrypted in the database with a key kept outside it |

![Dashboard](docs/screenshots/dashboard.png)

## Screenshots

| | |
|---|---|
| **Live stats**: each backend with its servers and their client connections, status at a glance, maintenance / drain actions<br>![Live stats](docs/screenshots/live-stats.png) | **Metrics**: sessions, request rate, traffic, response codes, errors, response time<br>![Metrics](docs/screenshots/metrics.png) |
| **Config**: the running haproxy.cfg, change history and backups; edit, validate, save and reload<br>![Config editor](docs/screenshots/config-editor.png) | **Certificates**: Let's Encrypt / ACME, issued, deployed and renewed automatically<br>![Certificates](docs/screenshots/certificates.png) |
| **Events**: backend state changes, auto start, config and certificate history<br>![Events](docs/screenshots/events.png) | **Frontends & backends**: pfSense-style forms. Here a shared frontend with its certificate, SNI filter, ACLs (case sensitive / Not) and actions<br>![Shared frontend editor](docs/screenshots/frontend-editor.png) |

The screenshots come from a demo setup, with generated traffic, a simulated backend outage and test
certificates for `example.test` names.

## Quick start (Docker)

```bash
cp .env.example .env        # set POSTGRES_PASSWORD (required) and HAPROXYUI_ADMIN_PASSWORD (optional)
docker compose up -d
docker compose logs haproxyui | grep password     # only if you left HAPROXYUI_ADMIN_PASSWORD blank
```

Open **http://localhost:8080** and sign in as `admin`.

The compose file starts:

* `postgres`: PostgreSQL 17, which holds all HAProxyUI data: servers, metrics, events, certificates, settings
  and users. It isn't published to the host.
* `haproxyui`: the panel (port 8080).
* `haproxy`: `haproxy:lts` on the **VM's own network** (`network_mode: host`), so it can listen on any IP the VM has.
  The bundled config opens ports 80, 443 and 8404 (stats page) on all of them; see [Ports](#ports).
  HAProxyUI registers it automatically on first run.

The bundled `haproxy.cfg` has an empty `app` backend. Add your servers to it in the **Config** tab, or with
**+** on a backend on the **Live stats** tab.

The containers other than HAProxy share a private network, `haproxyui` (`172.30.0.0/24`, bridge `haproxyui0`
on the VM). HAProxy reaches them, and HAProxyUI reaches HAProxy's runtime API, through its gateway `172.30.0.1`.

### Updates and versions

Every `docker compose up -d` pulls the newest image for each tag in `docker-compose.yml` (`pull_policy: always`) and
recreates only the containers whose image changed:

| Service | Image | Follows |
|---|---|---|
| `postgres` | `postgres:17` | the newest 17.x. A new major version needs `pg_upgrade`, so the major is pinned |
| `haproxy` | `haproxy:lts` | the current HAProxy LTS branch. Pin `haproxy:3.2` (for example) to stay on one branch |
| `haproxyui` | `ghcr.io/bmmiller/haproxy-ui:${HAPROXYUI_TAG:-latest}` | HAProxyUI's GitHub releases |

HAProxyUI images are built from GitHub releases, versioned `YYYY.M.N` (year, month without a leading
zero, release number in that month, e.g. `2027.1.1`). Release `2026.12.1` is published as `2026.12.1`, `2026.12` and `latest`, so `HAPROXYUI_TAG` in `.env`
picks how closely you follow: `latest`, `2026.12` (that month's releases only) or `2026.12.1` (exact).
Pre-releases (`2026.12.2-rc.1`) get only their own tag. The running version is shown
next to the logo, in `/healthz` and as `haproxyui_build_info` in `/metrics`.

To update: `docker compose up -d`. Recreating the `haproxy` container drops open connections, so do it in a quiet
period. Restarts by HAProxyUI (auto start, the Restart button) reuse the current image and never pull.

To run your own changes instead of a release, build from this folder: set `HAPROXYUI_PULL_POLICY=build` and
`HAPROXYUI_TAG=dev` in `.env`, then `docker compose up -d --build`.

### How the containers are wired

```
  LAN clients ──▶ any VM IP :80 :443 ──────────────────────────────┐
                                                                    ▼
            ./haproxy/  (haproxy.cfg + certs/)   ← bind-mounted into BOTH containers at /usr/local/etc/haproxy
                 │
 ┌───────────────┴──────────┐      docker.sock       ┌──────────────────────────┐
 │ haproxyui 172.30.0.10  │ ─────────────────────▶ │ haproxy (official)       │
 │  • writes config / certs │  start/stop/restart,   │  network_mode: host      │
 │  • docker exec haproxy -c│  reload = kill -s HUP  │  binds the VM's IPs      │
 │  • runtime API ──────────┼──── 172.30.0.1:9999 ──▶│  runtime API: bridge only│
 │  • ACME challenge answers◀─── /.well-known/acme-challenge/ forwarded ────────┤
 └──────────────────────────┘                        └──────────────────────────┘
```

* Mount the **directory** `./haproxy`, not just the file. Config saves and certificate installs replace files with a rename.
* HAProxy is reloaded with `SIGHUP`. The image runs in master-worker mode, so the reload is graceful.
  If the new config fails to load, the old worker keeps serving traffic.
* **Security:** mounting `/var/run/docker.sock` gives HAProxyUI root-level control of the Docker host.
  Don't expose port 8080 to the internet. Keep it behind a VPN or firewall, or put it behind HAProxy
  with an IP allow-list, and set `HAPROXYUI_BIND` to a management IP. Never bind the runtime API (9999) to a LAN
  IP or `0.0.0.0`.
* HAProxy starts as root so it can bind ports 80 and 443, then its workers run as the `haproxy` user inside an empty
  chroot (`user`, `group` and `chroot` in `haproxy.cfg`).

## Ports

HAProxy uses the VM's network, so its ports aren't in `docker-compose.yml`. They are the `bind` lines in
`haproxy.cfg`, and they open directly on the VM. Open them in the VM's firewall as needed.

| Port | On | Opened by | What |
|---|---|---|---|
| 80 | every VM IP (`bind *:80`) | HAProxy, `haproxy.cfg` | HTTP, and ACME HTTP-01 challenges (forwarded to HAProxyUI) |
| 443 | every VM IP (`bind *:443`) | HAProxy, `haproxy.cfg` | HTTPS, certificates from `certs/` picked by SNI |
| 8404 | every VM IP (`bind *:8404`) | HAProxy, `haproxy.cfg` | HAProxy's own stats page, `/stats` (optional: delete the `frontend stats` section to close it) |
| 8080 | `HAPROXYUI_BIND` (default every IP) | Docker, `docker-compose.yml` | HAProxyUI web UI, `/metrics`. Change the port with `HAPROXYUI_PORT` |
| 9999 | `172.30.0.1` only | HAProxy, `haproxy.cfg` | Runtime API, for HAProxyUI. Not reachable from the LAN |
| 5432 | not published | | PostgreSQL, only on the private compose network |

If something else on the VM already uses 80 or 443 (a web server, another proxy), HAProxy won't start: stop it or
change the `bind` lines.

## Using several LAN IPs

Each IP that clients connect to must be **on the VM**. Docker can't receive traffic for an address the VM doesn't have.

1. **Add the IPs to the VM.** On a cloud VM, first assign them to its network interface as secondary IPs in the
   provider's console. Then add them in the OS, for example with netplan (`/etc/netplan/50-vips.yaml`, then
   `sudo netplan apply`):
   ```yaml
   network:
     version: 2
     ethernets:
       eth0:
         addresses: [192.168.1.50/24, 192.168.1.51/24, 192.168.1.52/24]
   ```
   or for a quick test: `sudo ip addr add 192.168.1.51/24 dev eth0` (gone after a reboot).
2. **Check them in HAProxyUI:** open the server, then the **Network** tab. It lists every IP the VM has and the
   frontends listening on each.
3. **Bind each site to its own IP** in the **Config** tab: give it a frontend whose `bind` lines name that IP:
   ```
   frontend site_a
       bind 192.168.1.50:80
       bind 192.168.1.50:443 ssl crt /usr/local/etc/haproxy/certs/ alpn h2,http/1.1
       acl acme_challenge path_beg /.well-known/acme-challenge/
       use_backend haproxyui_acme if acme_challenge
       default_backend app_a

   frontend site_b
       bind 192.168.1.51:80
       bind 192.168.1.51:443 ssl crt /usr/local/etc/haproxy/certs/ alpn h2,http/1.1
       acl acme_challenge path_beg /.well-known/acme-challenge/
       use_backend haproxyui_acme if acme_challenge
       default_backend app_b
   ```
   A specific bind and a `*` bind can share a port: traffic to `192.168.1.50:443` goes to the frontend bound to
   that IP, and every other IP falls through to the `bind *:443` frontend. So you can keep `frontend web` as the
   catch-all and add specific frontends next to it. **Copy bind** on the Network tab copies a ready-made line for that IP.

Notes:

* **Floating IPs (keepalived / VRRP):** the backup node doesn't hold the VIP yet, so set
  `net.ipv4.ip_nonlocal_bind=1` on the VM (in `/etc/sysctl.d/`) so HAProxy can bind it anyway. The Network tab
  reports binds on IPs the VM doesn't have; on a backup node that's expected.
* **Subnet clash:** if your LAN already uses `172.30.0.0/24`, change the subnet and HAProxyUI's fixed address
  (`172.30.0.10`) in `docker-compose.yml`, and the matching addresses in `haproxy.cfg` (`stats socket`, `haproxyui_acme`).
* Backend servers on your LAN need nothing special: HAProxy reaches them through the VM's own routing.
* **WAN addresses:** tick the **WAN** box on the Network tab for each IP that faces the internet (the one your
  router forwards to). Frontends listening on it, either directly or through a `*` bind, get an amber
  **WAN** tag and row in Live stats and in Frontends & backends, so you can see what's exposed at a glance. Until you tick
  one, public IPv4 addresses count as WAN. You can also set the list in the server's settings (**WAN addresses**,
  space-separated, or `none`).

## Where data is stored

All persistent data lives in three places. To keep it somewhere else (NFS, a SAN, a backup-friendly path),
replace the mounts in `docker-compose.yml` with your own volumes or host folders.

| Mount in `docker-compose.yml` | Used by | Holds |
|---|---|---|
| `postgres-data` volume, at `/var/lib/postgresql/data` | `postgres` | the PostgreSQL database |
| `haproxyui-data` volume, at `/data` | `haproxyui` | ACME account, certbot lineage, challenge files, `secret.key`, backups (`/data/backups`) |
| `${HAPROXY_CONFIG_DIR:-./haproxy}`, at `/usr/local/etc/haproxy` | `haproxyui` **and** `haproxy` | `haproxy.cfg`, `certs/`, `server-state`, config backups |

Both containers must mount the same HAProxy folder at the same path. HAProxyUI runs as root and writes config and
certificate files there.

To use an external PostgreSQL instead of the bundled one, set `DATABASE_URL`
(`postgresql://user:pass@host:5432/db`) or `PGHOST` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` on `haproxyui`,
and remove the `postgres` service.

## Editing frontends and backends

A server's **Frontends & backends** tab lists every `frontend` and `backend` in `haproxy.cfg`, each with a form
modelled on the pfSense HAProxy package:

- **Frontend:** listen addresses (picked from the host's IPs, as on the Network tab, or typed), SSL offloading (below), access control lists with presets like
  *Host matches* or *Path starts with*, actions (pfSense's list: use backend, allow / deny / tarpit / auth, redirect,
  Lua actions and services, header add / set / delete / replace, set method / path / query / uri / status, for
  `http-request`, `http-response` and `http-after-response`, plus `tcp-request` / `tcp-response` accept, reject
  and close; *Custom* takes any other rule) with their ACL conditions, default backend, error files and common options.
- **Backend:** server list (active / backup / disabled, Encrypt (SSL), SSL checks, weight), load balancing
  algorithm, timeouts and retries, health checking for all servers (method or None, frequency), cookie and stick-table persistence, ACLs and actions.
- **Shared frontend:** a site that shares another frontend's IP:port, like pfSense's shared frontends. Its ACLs
  and actions are stored inside the primary frontend as a marked block:

  ```
  frontend web
      bind *:443 ssl crt /usr/local/etc/haproxy/certs/ alpn h2,http/1.1
      # shared-frontend: organizr-LAN Organizr on the LAN
      acl organizr hdr(host) -i organizr.example.com
      use_backend organizr_pool if organizr
      # end shared-frontend: organizr-LAN
      default_backend app
  ```

**SSL offloading** works per frontend and per shared frontend, as in pfSense: tick the SSL offloading checkbox in the section heading (unticked, the site has no certificates), then pick a certificate (a single `.pem`
or a whole folder; the list shows each certificate's name and expiry) and any additional certificates. Every SSL
listen address of a frontend loads its own certificates plus those of its shared frontends (one `crt` each; a
file already inside a loaded folder isn't added twice), and HAProxy picks one by SNI. **Add ACL for certificate
CommonName / Subject Alternative Names** generates an ACL matching the Host header against the certificate's
names (`*.example.com` matches any subdomain) and adds it to every action of that site, so its rules only apply
to its own host names:

```
    # shared-frontend: organizr-LAN
    # haproxyui-certificate-acl: cn san
    # haproxyui-certificate: /usr/local/etc/haproxy/certs/organizr.pem
    acl aclcrt_organizr-LAN req.hdr(host),field(1,:) -i organizr.example.com
    acl aclcrt_organizr-LAN req.hdr(host),field(1,:) -i -m end .organizr.example.com
    use_backend organizr_pool if aclcrt_organizr-LAN organizr
    # end shared-frontend: organizr-LAN
```

The `# haproxyui-…` comments record the form's choices; the ACL lines are rebuilt from the certificate on every
save. The additional certificates have their own CommonName / SAN checkboxes, as in pfSense.

**SNI filter, OCSP stapling and certificate-specific SSL options** (pfSense's crt-list settings) are set per site
too. When any site of a frontend uses one, the frontend's SSL listen addresses load a generated crt-list instead of
`crt` options. It lives in `crt-lists/` next to haproxy.cfg, is named after its content, and is shown in the save
dialog; the `# haproxyui-certificate…` comments stay the source of truth, so don't edit the file by hand.
Folders are expanded to one line per certificate, and a certificate HAProxyUI later issues into that folder is
added to the crt-list (and loaded live through the Runtime API). Unused generated crt-lists are deleted after a
successful save. For example, to serve one certificate only for `protect.example.com` with HTTP/2:

```
    bind *:443 ssl crt-list /usr/local/etc/haproxy/crt-lists/web-3f2a9c01d4.crtlist
    # haproxyui-certificate: /usr/local/etc/haproxy/certs/
    # shared-frontend: protect-LAN
    # haproxyui-certificate-sni: protect.example.com
    # haproxyui-certificate-ssl-options: alpn h2,http/1.1
    # haproxyui-certificate: /usr/local/etc/haproxy/certs/example.com.pem
```

A crt-list line only takes certificate options (`alpn`, `ciphers`, `ssl-min-ver`, …). Options for the whole
listener, such as `no-sslv3 no-tlsv10 no-tlsv11 no-tls-tickets`, go in the frontend's **Advanced SSL options**
(pfSense's "Advanced ssl options"): they are added to every SSL listen address and recorded as
`# haproxyui-ssl-bind-options:`.

**ACL "Not"** negates an ACL everywhere its name is used in a condition (`!name`), like pfSense's Not checkbox;
`CS` is case sensitive. To fix two frontends that both `bind *:443` (HAProxy then splits connections between
them at random), turn the second one into a shared frontend of the first: one listener, with each site chosen
by SNI and Host.

The green ✓ on an ACL or action row saves the form (after the diff review) without reloading HAProxy; it turns
solid green on rows you have changed. A form only rewrites the lines whose value changed. Comments, blank lines and directives the form doesn't model
stay where they are; the form shows those under **Advanced**. Every save shows the diff first and goes through
the same `haproxy -c` check, backup and reload as the Config tab, and it is recorded in the change log.
**Copy** on a frontend, shared frontend or backend opens a new one with the same settings, named `<name>_COPY`
(`_COPY2`, … if taken), to edit before saving. A copied frontend gets the same listen addresses, so change them
(or disable it) first; a copied shared frontend's ACLs get `_COPY` too, since its primary already has the originals.
To reorder frontends or backends in haproxy.cfg, drag them by the ⠿ handle on the Frontends & backends tab (or
focus the handle and use ↑ ↓), then **Save order…**. Each section moves with its shared frontends and the comment
lines right above it. The order doesn't change routing, so it's saved without a reload.
Renaming a backend also updates the `use_backend` / `default_backend` lines that point at it. `listen` sections
are edited on the Config tab.
**Tags** group frontends, shared frontends and backends: the tag button on each row picks colored tags (or makes
new ones), and the tag bar above the list, here and on Live stats, shows only the tags you click or groups the
lists by tag. Tags live in HAProxyUI's database, not in haproxy.cfg; they follow a rename made in HAProxyUI and are
included in app backups. Drag to reorder is off while the list is filtered or grouped.

## Live changes through the Runtime API

HAProxyUI changes as much as it can through the HAProxy Runtime API, so most changes need no reload:

| Change | How |
|---|---|
| Drain / maint / ready | `set server … state …`, then server state saved |
| Add a server | `add server`, `enable health`, `enable server`, then the `server` line is added to `haproxy.cfg` |
| Weight / address | `set server … weight`, `set server … addr`, then the `server` line is updated in `haproxy.cfg` |
| Remove a server | maint, `shutdown sessions`, `del server`, then the `server` line is removed from `haproxy.cfg` |
| Certificate issue / renew | `new ssl cert`, `set ssl cert`, `commit ssl cert`, `add ssl crt-list` |
| Anything else in the Config tab | validate, then reload (server state is saved first) |

Each change is listed under **Config → Recent changes** with the commands it sent and its diff of `haproxy.cfg`
(certificate contents are never stored). The last 500 changes per server are kept.

For a backend change, the updated `haproxy.cfg` is validated before anything is applied. If HAProxy refuses the
runtime command, the file is left unchanged. Live editing needs a `socket:` stats source (a runtime API socket with
`level admin`). To keep server state across reloads, `haproxy.cfg` needs these two lines, which the bundled config
already has:

```
global
    server-state-file /usr/local/etc/haproxy/server-state
defaults
    load-server-state-from-file global
```

## Let's Encrypt / ACME

1. Point your domain's DNS at the HAProxy host. Make sure ports 80 and 443 are reachable from the internet.
2. **Certificates → New certificate**: enter a name and the domains, then pick the CA (`letsencrypt`, or `letsencrypt-staging` while you test).
   Accept the CA's terms, then click **Issue**.
3. HAProxyUI runs certbot, which answers the HTTP-01 challenge. The bundled `haproxy.cfg` forwards
   `/.well-known/acme-challenge/` to HAProxyUI. HAProxyUI then writes `certs/<name>.pem` (full chain + key),
   gives it to the container's `haproxy` user, and loads it into HAProxy live through the Runtime API.
   If that isn't possible (no runtime socket, or the cert folder isn't used by a `bind`), it validates and reloads instead.
   certbot runs in the background, and the Certificates page shows its output live as it runs, including the
   install step. **Log** shows the last run of a certificate (also after a restart), and a renewal started by the
   Cert renewal service appears there while it runs.
4. The **Cert renewal** service renews certificates when they have fewer than 30 days left. Failures send an alert
   and retry every 6 hours. Prometheus gets `haproxyui_certificate_expiry_timestamp_seconds`.

HAProxy loads every `.pem` in `certs/` and picks one by SNI (`bind *:443 ssl crt /usr/local/etc/haproxy/certs/`).
On first start, HAProxyUI puts a self-signed `00-default.pem` there because HAProxy won't start with an empty folder.
Once your certificate works, uncomment the HTTPS redirect line in `haproxy.cfg`.

* **Wildcards** (`*.example.com`) need **DNS-01 via Cloudflare**. Use an API token with *Zone → DNS → Edit*.
* **Other CAs**: choose `zerossl`, `google` or `buypass`, or enter a custom ACME directory URL (step-ca, an internal CA).
  Fill in the EAB key ID and HMAC key if the CA requires them.
* Certificate records live in PostgreSQL. The ACME account and certbot's lineage are files in the `haproxyui-data`
  volume (`/data/letsencrypt`).

## Prometheus / Grafana

```yaml
scrape_configs:
  - job_name: haproxyui
    static_configs: [{ targets: ["haproxyui:8080"] }]
    # if you set a token under Settings:
    # authorization: { credentials: "<token>" }
```

Metrics: `haproxyui_stats_up`, `haproxyui_service_running`, `haproxyui_server_up{proxy,sv,status}`,
`haproxyui_current_sessions`, `haproxyui_request_rate`, `haproxyui_bytes_in_total` / `_out_total`,
`haproxyui_http_responses_total{code}`, `haproxyui_response_time_ms`, `haproxyui_connection_errors_total`,
`haproxyui_check_failures_total`, `haproxyui_certificate_expiry_timestamp_seconds`.

## Managing other HAProxy hosts

Under **Servers → Add server**, set **Host** to the machine's IP and add SSH details (key path or password,
optional `sudo -n`). Leave *Docker container* blank to use `systemctl`, or fill it in if HAProxy runs in Docker on that host.
For the stats source, use the HTTP stats page (`http://10.0.0.5:8404/stats`) or the runtime socket
(`socket:/run/haproxy/admin.sock`, which needs `socat` on that host). Every command can be overridden per server.
Mount SSH keys into the container, for example `- ./keys:/keys:ro`.

For HTTP-01 certificates on a remote HAProxy, forward `/.well-known/acme-challenge/` from that HAProxy to HAProxyUI's
address on port 8080. The certificate is copied over SSH.

## Backups

**Backups** in the sidebar. Turn on **Make backups automatically** and pick every N hours, daily or weekly at a time
of day, in the **Time zone** picked there (by default the container's `TZ`, UTC unless set; see below).
**Back up now** makes one at any time. The newest *N* are kept (14 by default) and older ones deleted after each run.

Each backup is one `haproxyui-backup-<date>-<time>.tar.gz` holding:

* `servers/<name>/`: each server's HAProxy config folder: `haproxy.cfg`, `certs/`, `crt-lists/`, `server-state`
  (not the `.bak` copies made on each save)
* `haproxyui/database.json`: servers, certificate settings and app settings, with secrets still encrypted
  (if **Include HAProxyUI's own data** is on)
* `haproxyui/letsencrypt/`: certbot's account and certificate lineage, so renewals keep working after a restore
* `manifest.json`: when, by whom, and which servers succeeded

The archives contain private keys, so they are written with mode 600. They go to `/data/backups` by default, which is
on the same host. To keep copies elsewhere, mount a NAS share into the `haproxyui` container and set it as the
**Backup folder**. A scheduled backup that fails for any server sends an alert.

**Changes**: each backup shows how many files differ from the backup before it. Click it to see which, with a diff
of each config file. Certificates, keys and certbot's files are listed but never shown. `server-state` isn't compared:
HAProxy rewrites it on every reload. Secrets in HAProxyUI's data are compared by fingerprint, so re-saving the same
token doesn't count as a change.

**Restoring** a server: click **restore…** next to it in a backup. HAProxyUI compares the backup with what's on the
server now and shows the differences. **Restore and reload** then:

1. makes a backup of every server's current state (listed as *before a restore*), so the restore can be undone
   the same way
2. writes the backup's other files (crt-lists, maps, ...) into the config folder. Certificate files only if you tick
   **Also restore certificate files**: an older backup may hold certificates older than ones renewed since.
3. saves `haproxy.cfg` the usual way: `haproxy -c` check, `.bak` copy, install, reload. It shows under
   **Config → Recent changes**.

If the check fails, the files from step 2 are put back as they were and nothing changes. A restore covers the
server's HAProxy config folder only. HAProxyUI's own data (servers, certificate settings, app settings) isn't
restored from the UI: it's in `haproxyui/database.json` in the archive.

To edit a backed-up config before using it, click **open haproxy.cfg**: it opens in the Config editor, and nothing
is saved until you save it there.

### Time zone

Set `TZ` in `.env` to an IANA name such as `America/Chicago`. `docker-compose.yml` passes it to all three containers:
HAProxyUI (backup schedules, its logs), HAProxy (log timestamps; the VM's `/usr/share/zoneinfo` is mounted, since the
haproxy image has no time zone data) and PostgreSQL. The Backups page can set a different zone for the schedule.

## Stored secrets

The Cloudflare API token, ACME EAB HMAC key, Telegram bot token, SMTP password, Prometheus bearer token, and each
server's SSH password and stats-page password are
encrypted in PostgreSQL (Fernet: AES-128-CBC with HMAC-SHA256). The key is not in the database, so a database dump,
the Postgres volume or a HAProxyUI backup alone reveals none of them. HAProxyUI takes the key from:

1. `HAPROXYUI_SECRET_KEY`: a Fernet key, or any passphrase of 16+ characters
2. `HAPROXYUI_SECRET_KEY_FILE`: a file holding it (Docker or Kubernetes secrets)
3. otherwise `/data/secret.key`, generated on first start with mode 600

**Keep a copy of the key** apart from your backups. Without it, restored secrets can't be decrypted and must be
entered again. Several HAProxyUI instances sharing one database need the same key.

Secrets saved by older versions in plain text are encrypted on first start. certbot's Cloudflare plugin only reads
its token from a file, so HAProxyUI writes one just for the run: in memory (`/dev/shm`), mode 600, and deletes it
when certbot finishes. The `cloudflare-<id>.ini` files older versions left in `/data/letsencrypt` are deleted at
startup.

## Configuration

| Env var | Default | |
|---|---|---|
| `POSTGRES_PASSWORD` | **required** (in `.env`) | password for the bundled PostgreSQL |
| `HAPROXYUI_ADMIN_PASSWORD` | random, printed once | initial `admin` password |
| `HAPROXYUI_TAG` | `latest` | HAProxyUI image tag: `latest`, `1`, `1.2` or `1.2.3` |
| `HAPROXYUI_PULL_POLICY` | `always` | `always` pulls the tag on every `docker compose up`; `build` builds from this folder |
| `HAPROXYUI_PORT` | `8080` | web UI port on the VM |
| `HAPROXYUI_BIND` | `0.0.0.0` | VM IP the web UI listens on; set a management IP to keep it off your public-facing IPs |
| `DATABASE_URL` | | `postgresql://user:pass@host:5432/db`. If unset, the libpq variables `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` are used (the compose file sets these) |
| `HAPROXYUI_DB_POOL` | `10` | max database connections |
| `HAPROXYUI_DATA_DIR` | `/data` | ACME/certbot files |
| `HAPROXYUI_SECRET` | generated | session signing key |
| `HAPROXYUI_SECRET_KEY` / `HAPROXYUI_SECRET_KEY_FILE` | `/data/secret.key` | key that encrypts stored secrets (see [Stored secrets](#stored-secrets)) |
| `TZ` | `UTC` | time zone of all containers, and the default for backup schedules (see [Time zone](#time-zone)) |
| `HAPROXYUI_DEFAULT_CERT_DIR` | `/usr/local/etc/haproxy/certs` | where the fallback cert is created |
| `HAPROXYUI_AUTOSTART_GRACE` | `60` | seconds after start before the watchdog acts |
| `HAPROXYUI_SEED_*` | | registers one server on first run (see compose file) |

Intervals, retention, alert channels and service on/off switches are under **Settings** in the UI.

## Running without Docker

```bash
pip install -r requirements.txt
DATABASE_URL=postgresql://haproxyui:secret@localhost:5432/haproxyui python -m haproxyui
```

## Upgrading from VibeProxyUI

HAProxyUI was called VibeProxyUI up to release 2026.12.2. The image moved to `ghcr.io/bmmiller/haproxy-ui`, and the
compose file's names changed with it: the database and its user (`vibeproxyui` → `haproxyui`), the data volume
(`vibeproxyui-data` → `haproxyui-data`), the network and its bridge (`vibeproxy-ui` / `vibeproxyui0` →
`haproxy-ui` / `haproxyui0`), the containers (`0-vibeproxyui*` → `0-haproxyui*`) and the settings
(`VIBEPROXYUI_*` → `HAPROXYUI_*`). An existing install moves over once; HAProxy is down for the minute between
steps 3 and 6.

1. Stop the UI (Komodo: stop just that service, or `docker stop 0-vibeproxyui`) so nothing uses the database.
2. Rename the database and its user, through a temporary superuser (a user can't rename itself). Use your
   `POSTGRES_PASSWORD` in the third command:

   ```bash
   docker exec 0-vibeproxyui-db psql -U vibeproxyui -d postgres -c "CREATE ROLE rename_tmp SUPERUSER LOGIN"
   docker exec 0-vibeproxyui-db psql -U rename_tmp -d postgres \
     -c "ALTER DATABASE vibeproxyui RENAME TO haproxyui" -c "ALTER ROLE vibeproxyui RENAME TO haproxyui"
   docker exec 0-vibeproxyui-db psql -U rename_tmp -d postgres -c "ALTER ROLE haproxyui PASSWORD '<POSTGRES_PASSWORD>'"
   docker exec 0-vibeproxyui-db psql -U haproxyui -d postgres -c "DROP ROLE rename_tmp"
   ```

3. `docker compose down` with the **old** compose file (Komodo: destroy the stack). Containers and the network
   go; volumes stay. The old network must go first: the new one uses the same subnet.
4. Copy the data volume (ACME account, certbot certificates). Compose prefixes volume names with the project
   (stack) name, so look the real names up with `docker volume ls | grep vibeproxyui-data`:

   ```bash
   docker volume create <project>_haproxyui-data
   docker run --rm -v <project>_vibeproxyui-data:/from -v <project>_haproxyui-data:/to alpine cp -a /from/. /to/
   ```

5. Take the new `docker-compose.yml`, and rename `VIBEPROXYUI_` to `HAPROXYUI_` in your `.env` (or the stack's
   environment in Komodo). Settings still named `VIBEPROXYUI_*` are ignored, with a warning in the log.
6. `docker compose up -d` (Komodo: deploy the stack).

What carries over by itself: haproxy.cfg's `# vibeproxyui-…` comments are still read and become `# haproxyui-…`
the next time that frontend or backend is saved, and generated crt-lists are rewritten on the next save. A
`backend vibeproxyui_acme` in your haproxy.cfg keeps working; its name is only a label. Not carried over:
Prometheus metrics are now `haproxyui_*` (update Grafana queries), and everyone signs in again once. Once all
is well, `docker volume rm <project>_vibeproxyui-data` frees the old volume.

## Releasing

Push a `vYYYY.M.N` tag such as `v2026.12.1` or `v2027.1.1`, without leading zeros (N starts at 1 each month):

```sh
git tag -m v2027.1.1 v2027.1.1 && git push origin v2027.1.1
```

The `Release image` workflow builds the image for `linux/amd64`, stamps the version into it, pushes the tags to
`ghcr.io/bmmiller/haproxy-ui`, then publishes the GitHub release with the commits since the previous tag as its notes.
A tag with a suffix (`v2027.1.2-rc.1`) becomes a pre-release and doesn't move `latest`. Creating the tag on GitHub
(Releases → Draft a new release) also works; the release you publish there is kept.

## License

MIT, see [LICENSE](LICENSE).
