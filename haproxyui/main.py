"""HAProxyUI web app: a free, self-hosted HAProxy management panel."""
import asyncio
import base64
import hashlib
import hmac
import logging
import os
import posixpath
import re
import secrets
import shlex
import threading
import time
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.responses import FileResponse, HTMLResponse, PlainTextResponse
from fastapi.staticfiles import StaticFiles
from itsdangerous import BadSignature, URLSafeTimedSerializer
from starlette.concurrency import run_in_threadpool

from . import __version__, alerts, backups, certs, changes, db, haproxy, live, netinfo, remote, secretstore, sections, services

logging.basicConfig(level=os.environ.get("HAPROXYUI_LOG_LEVEL", "INFO"),
                    format="%(asctime)s %(levelname)s %(name)s: %(message)s")
log = logging.getLogger("haproxyui")
logging.getLogger("httpx").setLevel(logging.WARNING)

STATIC = os.path.join(os.path.dirname(__file__), "static")
SESSION_COOKIE = "haproxyui_session"
SESSION_MAX_AGE = 7 * 86400

SERVER_FIELDS = ["name", "host", "ssh_port", "ssh_user", "ssh_key_path", "ssh_password", "use_sudo",
                 "stats_url", "stats_user", "stats_password", "service_name", "docker_container", "config_path",
                 "status_cmd", "start_cmd", "stop_cmd", "restart_cmd", "reload_cmd", "validate_cmd",
                 "metrics_enabled", "checker_enabled", "autostart_enabled", "wan_addresses"]
SECRET_SERVER_FIELDS = secretstore.SERVER_FIELDS
SECRET_SETTINGS = secretstore.SETTINGS        # stored encrypted, never sent to the browser
SECRET_CERT_FIELDS = secretstore.CERT_FIELDS


# ------------------------------------------------------------------ auth ----

def hash_pw(pw, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", pw.encode(), salt.encode(), 200_000).hex()
    return f"{salt}${digest}"


def check_pw(pw, stored):
    salt, _ = stored.split("$", 1)
    return hmac.compare_digest(hash_pw(pw, salt), stored)


def _secret_key():
    env = os.environ.get("HAPROXYUI_SECRET")
    if env:
        return env
    row = db.one("SELECT value FROM settings WHERE key='_secret_key'")
    if row:
        return row["value"]
    key = secrets.token_hex(32)
    db.execute("INSERT INTO settings(key, value) VALUES ('_secret_key', ?) ON CONFLICT (key) DO NOTHING", (key,))
    key = db.one("SELECT value FROM settings WHERE key='_secret_key'")["value"]  # another instance may have won
    return key


def _seed_server():
    """First run: register a server from HAPROXYUI_SEED_* env vars (used by docker-compose)."""
    name = os.environ.get("HAPROXYUI_SEED_NAME")
    if not name or db.one("SELECT id FROM servers"):
        return
    env = lambda k, d="": os.environ.get(f"HAPROXYUI_SEED_{k}", d)
    data = {
        "name": name, "host": env("HOST", "local"),
        "docker_container": env("DOCKER_CONTAINER"), "stats_url": env("STATS_URL"),
        "stats_user": env("STATS_USER"), "stats_password": secretstore.encrypt(env("STATS_PASSWORD")),
        "config_path": env("CONFIG_PATH", "/usr/local/etc/haproxy/haproxy.cfg"),
        "metrics_enabled": 1, "checker_enabled": 1,
        "autostart_enabled": 1 if env("AUTOSTART", "1") == "1" else 0, "created_at": time.time(),
    }
    db.insert("servers", data)
    log.info("seeded server '%s' from environment", name)


def _ensure_default_config():
    """First run with an empty config volume: install the bundled haproxy.cfg so HAProxy can start."""
    src = os.environ.get("HAPROXYUI_DEFAULT_CONFIG", "")
    dest = os.environ.get("HAPROXYUI_SEED_CONFIG_PATH", "/usr/local/etc/haproxy/haproxy.cfg")
    if not src or not os.path.isfile(src) or not os.path.isdir(os.path.dirname(dest)) or os.path.exists(dest):
        return
    with open(src, "rb") as f:
        data = f.read()
    with open(dest, "xb") as f:   # "x": never overwrite a config that appeared in the meantime
        f.write(data)
    os.chmod(dest, 0o644)
    log.info("installed default HAProxy config %s", dest)


def _ensure_admin():
    if db.one("SELECT username FROM users"):
        return
    pw = os.environ.get("HAPROXYUI_ADMIN_PASSWORD") or secrets.token_urlsafe(12)
    db.execute("INSERT INTO users(username, pw_hash) VALUES (?, ?) ON CONFLICT (username) DO NOTHING", ("admin", hash_pw(pw)))
    if not os.environ.get("HAPROXYUI_ADMIN_PASSWORD"):
        banner = "=" * 60
        log.warning("\n%s\n  First run: created user 'admin' with password: %s\n  Change it under Settings.\n%s",
                    banner, pw, banner)


serializer = None


def require_user(request: Request):
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise HTTPException(401, "Not logged in")
    try:
        user = serializer.loads(token, max_age=SESSION_MAX_AGE)
    except BadSignature:
        raise HTTPException(401, "Session expired")
    if not db.one("SELECT username FROM users WHERE username=?", (user,)):
        raise HTTPException(401, "Unknown user")
    return user


# ------------------------------------------------------------------- app ----

@asynccontextmanager
async def lifespan(app):
    global serializer
    old = sorted(k for k in os.environ if k.startswith("VIBEPROXYUI_"))
    if old:   # settings from before the rename to HAProxyUI are ignored
        log.warning("ignoring %s: rename them to HAPROXYUI_… (see README → Upgrading from VibeProxyUI)", ", ".join(old))
    db.init()
    secretstore.encrypt_existing()          # secrets saved by older versions in plain text
    certs.remove_plain_credentials()        # and the Cloudflare .ini files they left on disk
    serializer = URLSafeTimedSerializer(_secret_key(), salt="session")
    _ensure_admin()
    _seed_server()
    try:
        _ensure_default_config()
    except OSError as e:
        log.warning("could not install default HAProxy config: %s", e)
    try:
        certs.ensure_default_cert(os.environ.get("HAPROXYUI_DEFAULT_CERT_DIR", ""))
    except OSError as e:
        log.warning("could not create fallback certificate: %s", e)
    db.log_event(None, "system", "info", "HAProxyUI started")
    services.start_all()
    yield
    services.stop_all()


app = FastAPI(title="HAProxyUI", version=__version__, lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


def _asset_version():
    """Cache-busting token for /static links: the release version, or for a source build ("dev") a hash of the
    static files, so browsers fetch new CSS / JS whenever either changes."""
    if __version__ != "dev":
        return __version__
    h = hashlib.sha256()
    for name in sorted(os.listdir(STATIC)):
        if not os.path.isfile(os.path.join(STATIC, name)):
            continue
        with open(os.path.join(STATIC, name), "rb") as f:
            h.update(name.encode() + b"\0" + f.read())
    return h.hexdigest()[:12]


_index_cache = {}


@app.get("/")
def index():
    """index.html with versioned asset links (style.css?v=…). The page itself is never cached, so a new version's
    links are seen on the next load; the assets can then be cached until the version changes."""
    v = _asset_version()
    if v not in _index_cache:
        with open(os.path.join(STATIC, "index.html"), encoding="utf-8") as f:
            html = f.read()
        _index_cache.clear()
        _index_cache[v] = re.sub(r'((?:href|src)="/static/[^"?]+\.(?:css|js))"', rf'\1?v={v}"', html)
    return HTMLResponse(_index_cache[v], headers={"Cache-Control": "no-cache"})


@app.get("/healthz")
def healthz():
    return {"ok": True, "version": __version__}


@app.post("/api/login")
async def login(request: Request, response: Response):
    body = await request.json()
    row = db.one("SELECT * FROM users WHERE username=?", (body.get("username", ""),))
    if not row or not check_pw(body.get("password", ""), row["pw_hash"]):
        await asyncio.sleep(0.5)
        raise HTTPException(401, "Wrong username or password")
    secure = request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https"
    response.set_cookie(SESSION_COOKIE, serializer.dumps(row["username"]), max_age=SESSION_MAX_AGE,
                        httponly=True, samesite="strict", secure=secure)
    return {"username": row["username"]}


@app.post("/api/logout")
def logout(response: Response):
    response.delete_cookie(SESSION_COOKIE)
    return {"ok": True}


@app.get("/api/me")
def me(user=Depends(require_user)):
    return {"username": user, "version": __version__}


@app.post("/api/password")
async def change_password(request: Request, user=Depends(require_user)):
    body = await request.json()
    row = db.one("SELECT * FROM users WHERE username=?", (user,))
    if not check_pw(body.get("current", ""), row["pw_hash"]):
        raise HTTPException(400, "Current password is wrong")
    new = body.get("new", "")
    if len(new) < 8:
        raise HTTPException(400, "New password must be at least 8 characters")
    db.execute("UPDATE users SET pw_hash=? WHERE username=?", (hash_pw(new), user))
    return {"ok": True}


# --------------------------------------------------------------- servers ----

def _get_server(server_id):
    s = db.one("SELECT * FROM servers WHERE id=?", (server_id,))
    if not s:
        raise HTTPException(404, "Server not found")
    return s


def _public_server(s):
    out = dict(s)
    for f in SECRET_SERVER_FIELDS:
        out[f"has_{f}"] = bool(out.get(f))
        out[f] = ""
    return out


def _clean_server_body(body, existing=None):
    data = {}
    for f in SERVER_FIELDS:
        if f not in body:
            continue
        v = body[f]
        if f in SECRET_SERVER_FIELDS and existing is not None and v in ("", None):
            continue  # blank means "keep the stored secret"
        if f in ("ssh_port",):
            v = int(v or 22)
        elif f in ("use_sudo", "metrics_enabled", "checker_enabled", "autostart_enabled"):
            v = 1 if v in (True, 1, "1", "true", "on") else 0
        elif f == "wan_addresses":
            try:
                v = netinfo.clean_wan(v)
            except ValueError as e:
                raise HTTPException(400, str(e))
        else:
            v = "" if v is None else str(v).strip()
            if f in SECRET_SERVER_FIELDS and v:
                v = secretstore.encrypt(v)          # stored encrypted, like the other secrets
        data[f] = v
    if existing is None and not data.get("name"):
        raise HTTPException(400, "Name is required")
    return data


@app.get("/api/servers")
def list_servers(user=Depends(require_user)):
    return [_public_server(s) for s in db.query("SELECT * FROM servers ORDER BY name")]


@app.post("/api/servers")
async def create_server(request: Request, user=Depends(require_user)):
    data = _clean_server_body(await request.json())
    data["created_at"] = time.time()
    cols = ", ".join(data)
    sid = db.insert("servers", data)
    db.log_event(sid, "system", "info", f"Server '{data['name']}' added by {user}")
    return _public_server(_get_server(sid))


@app.put("/api/servers/{server_id}")
async def update_server(server_id: int, request: Request, user=Depends(require_user)):
    existing = _get_server(server_id)
    data = _clean_server_body(await request.json(), existing)
    if data:
        sets = ", ".join(f"{k}=?" for k in data)
        db.execute(f"UPDATE servers SET {sets} WHERE id=?", (*data.values(), server_id))
    return _public_server(_get_server(server_id))


@app.delete("/api/servers/{server_id}")
def delete_server(server_id: int, user=Depends(require_user)):
    s = _get_server(server_id)
    with db.tx() as c:
        c.execute("DELETE FROM servers WHERE id=?", (server_id,))
        c.execute("DELETE FROM metrics WHERE server_id=?", (server_id,))
        c.execute("DELETE FROM backend_state WHERE server_id=?", (server_id,))
        c.execute("DELETE FROM config_changes WHERE server_id=?", (server_id,))
        c.execute("DELETE FROM section_tags WHERE server_id=?", (server_id,))
    services.LATEST.pop(server_id, None)
    db.log_event(None, "system", "info", f"Server '{s['name']}' removed by {user}")
    return {"ok": True}


@app.post("/api/servers/{server_id}/test")
async def test_server(server_id: int, user=Depends(require_user)):
    s = _get_server(server_id)
    out = {}
    res = await run_in_threadpool(remote.run, s, remote.service_cmd(s, "status"), 20)
    out["service"] = res.as_dict() | {"command": remote.service_cmd(s, "status")}
    try:
        rows = await run_in_threadpool(haproxy.fetch_stats, s)
        out["stats"] = {"ok": True, "rows": len(rows)}
    except haproxy.StatsError as e:
        out["stats"] = {"ok": False, "error": str(e)}
    return out


# ----------------------------------------------------------------- stats ----

async def _latest(server, max_age=30):
    snap = services.LATEST.get(server["id"])
    if not snap or time.time() - snap["ts"] > max_age:
        await run_in_threadpool(services.fetch, server)
        snap = services.LATEST.get(server["id"])
    return snap


@app.get("/api/overview")
async def overview(user=Depends(require_user)):
    result = []
    for s in db.query("SELECT * FROM servers ORDER BY name"):
        snap = await _latest(s, max_age=60)
        asst = services.autostart_status(s["id"])
        result.append({
            "server": _public_server(s),
            "summary": haproxy.summarize(snap["rows"]) if snap and snap["rows"] else None,
            "error": snap["error"] if snap else None,
            "updated": snap["ts"] if snap else None,
            "service_down_since": asst["down_since"] if asst else None,
            "autostart_attempts": asst["attempts"] if asst else 0,
        })
    return {"servers": result, "services": services.STATE}


@app.get("/api/servers/{server_id}/stats")
async def server_stats(server_id: int, refresh: bool = False, clients: bool = False, user=Depends(require_user)):
    """Stats rows; with clients=1 also the current client connections (runtime API `show sess`)."""
    s = _get_server(server_id)
    snap = await _latest(s, max_age=0 if refresh else 15)
    states = {(r["proxy"], r["svname"]): r["changed_at"] for r in db.query(
        "SELECT proxy, svname, changed_at FROM backend_state WHERE server_id=?", (server_id,))}
    rows = [r | {"changed_at": states.get((r["proxy"], r["svname"]))} for r in snap["rows"]]
    sessions = await run_in_threadpool(haproxy.fetch_sessions, s) if clients and not snap["error"] else []
    return {"ts": snap["ts"], "error": snap["error"], "rows": rows, "sessions": sessions,
            "summary": haproxy.summarize(snap["rows"]) if snap["rows"] else None,
            "runtime_enabled": (s["stats_url"] or "").startswith("socket:")}


_VERSIONS = {}  # server id -> (time, result); HAProxy's version rarely changes, so ask at most every 5 minutes


@app.get("/api/servers/{server_id}/version")
async def server_version(server_id: int, refresh: bool = False, user=Depends(require_user)):
    """Version of the HAProxy that runs on this server (not HAProxyUI's)."""
    s = _get_server(server_id)
    hit = _VERSIONS.get(server_id)
    if hit and not refresh and time.time() - hit[0] < 300 and hit[1].get("key") == (s["stats_url"], s["docker_container"]):
        return hit[1]
    try:
        out = await run_in_threadpool(haproxy.fetch_version, s)
    except haproxy.StatsError as e:
        out = {"version": "", "error": str(e)}
    out["key"] = (s["stats_url"], s["docker_container"])
    _VERSIONS[server_id] = (time.time(), out)
    return out


@app.get("/api/servers/{server_id}/network")
async def server_network(server_id: int, user=Depends(require_user)):
    """IP addresses of the host HAProxy runs on, and the bind lines that listen on each."""
    s = _get_server(server_id)
    try:
        return await run_in_threadpool(netinfo.summary, s)
    except netinfo.NetError as e:
        raise HTTPException(502, f"Couldn't read the host's addresses: {e}")


@app.get("/api/servers/{server_id}/metrics")
def server_metrics(server_id: int, range: int = 3600, proxy: str = "", user=Depends(require_user)):
    _get_server(server_id)
    range = max(300, min(range, 30 * 86400))
    since = int(time.time()) - range
    interval = db.setting("metrics_interval", int)
    bucket = max(interval, range // 240)
    # Client-side fields (sessions, rates, traffic, responses) come from FRONTEND rows; HAProxy only reports
    # server-side fields (connection/response errors, response time, queue) on BACKEND rows.
    if proxy:
        has_front = db.one("SELECT 1 AS x FROM metrics WHERE server_id=? AND proxy=? AND svname='FRONTEND' LIMIT 1",
                           (server_id, proxy))
        front_sv = "FRONTEND" if has_front else "BACKEND"
        where, args = "proxy=? AND svname IN ('FRONTEND','BACKEND')", [proxy]
    else:
        front_sv = "FRONTEND"
        where, args = "svname IN ('FRONTEND','BACKEND')", []
    F = f"svname='{front_sv}'"
    B = "svname='BACKEND'"
    rows = db.query(f"""
        WITH per_ts AS (
            SELECT ts,
                   SUM(CASE WHEN {F} THEN scur END)::float8 scur, SUM(CASE WHEN {F} THEN req_rate END)::float8 req_rate,
                   SUM(CASE WHEN {F} THEN rate END)::float8 rate, SUM(CASE WHEN {F} THEN bin END)::float8 bin,
                   SUM(CASE WHEN {F} THEN bout END)::float8 bout, SUM(CASE WHEN {F} THEN hrsp_2xx END)::float8 h2,
                   SUM(CASE WHEN {F} THEN hrsp_4xx END)::float8 h4, SUM(CASE WHEN {F} THEN hrsp_5xx END)::float8 h5,
                   SUM(CASE WHEN {B} THEN econ END)::float8 econ, SUM(CASE WHEN {B} THEN eresp END)::float8 eresp,
                   AVG(CASE WHEN {B} AND stot > 0 THEN rtime END)::float8 rtime, SUM(CASE WHEN {B} THEN qcur END)::float8 qcur
            FROM metrics WHERE server_id=? AND ts>=? AND {where} GROUP BY ts)
        SELECT (ts/{bucket})*{bucket} AS t, AVG(scur)::float8 scur, AVG(req_rate)::float8 req_rate, AVG(rate)::float8 rate,
               MAX(bin)::float8 bin, MAX(bout)::float8 bout, MAX(h2)::float8 h2, MAX(h4)::float8 h4, MAX(h5)::float8 h5,
               MAX(econ)::float8 econ, MAX(eresp)::float8 eresp, AVG(rtime)::float8 rtime, AVG(qcur)::float8 qcur
        FROM per_ts GROUP BY t ORDER BY t""", (server_id, since, *args))
    out = {k: [] for k in ("t", "sessions", "req_rate", "conn_rate", "in_bps", "out_bps",
                           "rsp_2xx", "rsp_4xx", "rsp_5xx", "errors", "rtime", "queue")}
    prev = None
    for r in rows:
        out["t"].append(r["t"])
        out["sessions"].append(round(r["scur"] or 0, 2))
        out["req_rate"].append(round(r["req_rate"] or 0, 2))
        out["conn_rate"].append(round(r["rate"] or 0, 2))
        out["rtime"].append(round(r["rtime"] or 0, 1))
        out["queue"].append(round(r["qcur"] or 0, 2))

        def rate(key, mult=1):
            if prev is None or r[key] is None or prev[key] is None:
                return 0
            d = r[key] - prev[key]
            return round(max(d, 0) * mult / max(r["t"] - prev["t"], 1), 2)  # counter reset -> 0
        out["in_bps"].append(rate("bin", 8))
        out["out_bps"].append(rate("bout", 8))
        out["rsp_2xx"].append(rate("h2"))
        out["rsp_4xx"].append(rate("h4"))
        out["rsp_5xx"].append(rate("h5"))
        out["errors"].append(round(rate("econ") + rate("eresp"), 2))
        prev = r
    proxies = [r["proxy"] for r in db.query(
        "SELECT DISTINCT proxy FROM metrics WHERE server_id=? AND ts>=? AND svname IN ('FRONTEND','BACKEND') ORDER BY proxy",
        (server_id, since))]
    return out | {"bucket": bucket, "proxies": proxies}


@app.post("/api/servers/{server_id}/runtime")
async def runtime_action(server_id: int, request: Request, user=Depends(require_user)):
    """Put a backend server into ready / drain / maint via the runtime API."""
    s = _get_server(server_id)
    body = await request.json()
    state = body.get("state")
    if state not in ("ready", "drain", "maint"):
        raise HTTPException(400, "state must be ready, drain or maint")
    target = f"{body.get('proxy', '')}/{body.get('svname', '')}"
    if not all(c.isalnum() or c in "-_./:" for c in target):
        raise HTTPException(400, "Invalid backend/server name")
    cmd = f"set server {target} state {state}"

    def work():
        with live.tracking() as cmds:
            try:
                res = haproxy.runtime_cmd(s, cmd)
            except haproxy.StatsError as e:
                raise HTTPException(400, str(e))
            ok = res.ok and not res.out.strip()
            live.note_cmd(cmd, ok, res.out or res.err)
            state_msg = live.save_server_state(s)[1] if ok else ""
            change = changes.record(server_id, user, "server state", f"{target} → {state}", ok, commands=list(cmds),
                                    note="haproxy.cfg not changed. " + (state_msg[:1].upper() + state_msg[1:] + "." if state_msg else "")
                                    + (" The state is reloaded from that file after a reload or restart." if ok else ""))
        return res, ok, state_msg, change

    res, ok, state_msg, change = await run_in_threadpool(work)
    db.log_event(server_id, "action", "info" if ok else "warning",
                 f"{user} set {target} to {state}: {'ok' if ok else (res.out or res.err).strip()}"
                 + (f"; {state_msg}" if state_msg else ""))
    await run_in_threadpool(services.fetch, s)
    return res.as_dict() | {"ok": ok, "state": state_msg, "change": change}


@app.post("/api/servers/{server_id}/backend-server")
async def backend_server(server_id: int, request: Request, user=Depends(require_user)):
    """Add / update / delete a backend server live (runtime API) and persist it to haproxy.cfg."""
    s = _get_server(server_id)
    b = await request.json()
    op = b.get("op")
    if op not in ("add", "update", "delete"):
        raise HTTPException(400, "op must be add, update or delete")
    weight = b.get("weight")
    weight = None if weight in (None, "") else int(weight)
    port = b.get("port")
    port = None if port in (None, "") else int(port)
    host = (b.get("host") or "").strip() or None
    target = f"{b.get('backend')}/{b.get('name')}"
    verb = dict(add="add", update="update", delete="remove")[op]

    def work():
        with live.tracking() as cmds:
            try:
                steps, old, new = live.change_backend_server(s, op, b.get("backend", ""), b.get("name", ""),
                                                             host, port, weight, bool(b.get("check")))
            except live.LiveError as e:
                change = changes.record(server_id, user, "backend server", f"{verb} {target}", False,
                                        commands=list(cmds), note=f"{e}")
                return False, getattr(e, "steps", []), change, str(e)
            note = next((st["detail"] for st in steps if st["step"] == "persist"), "")
            change = changes.record(server_id, user, "backend server", f"{verb} {target}", True, old, new,
                                    list(cmds), note=f"Applied live, no reload. {note}")
            return True, steps, change, ""

    try:
        ok, steps, change, err = await run_in_threadpool(work)
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not ok:
        db.log_event(server_id, "action", "warning", f"{user} {op} server {target} failed: {err}")
        return {"ok": False, "error": err, "steps": steps, "change": change}
    db.log_event(server_id, "action", "info", f"{user} {dict(add='added', update='updated', delete='removed')[op]} server {b.get('backend')}/{b.get('name')} live"
                 + (f" ({host}:{port})" if host else "") + (f" weight {weight}" if weight is not None else ""))
    await run_in_threadpool(services.fetch, s)
    return {"ok": True, "steps": steps, "change": change}


# --------------------------------------------------------------- actions ----

@app.post("/api/servers/{server_id}/action/{action}")
async def service_action(server_id: int, action: str, user=Depends(require_user)):
    if action not in ("start", "stop", "restart", "reload", "status"):
        raise HTTPException(400, "Unknown action")
    s = _get_server(server_id)
    cmd = remote.service_cmd(s, action)
    res, state_msg = await run_in_threadpool(live.service_with_state, s, action)
    if action != "status":
        db.log_event(server_id, "action", "info" if res.ok else "warning",
                     f"{user} ran {action} on {s['name']}: {'ok' if res.ok else (res.err or res.out).strip()[:300]}"
                     + (f"; {state_msg}" if state_msg else ""))
    return res.as_dict() | {"command": cmd, "state": state_msg}


# ---------------------------------------------------------------- config ----

@app.get("/api/servers/{server_id}/config")
async def get_config(server_id: int, user=Depends(require_user)):
    s = _get_server(server_id)
    res = await run_in_threadpool(remote.read_file, s, s["config_path"])
    if not res.ok:
        raise HTTPException(502, f"Could not read {s['config_path']}: {res.err.strip()}")
    return {"path": s["config_path"], "content": res.out, "sha": _sha(res.out)}


def _sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


@app.get("/api/servers/{server_id}/stats-pages")
async def get_stats_pages(server_id: int, user=Depends(require_user)):
    """HAProxy's own stats web pages configured in haproxy.cfg, for a link in the UI."""
    s = _get_server(server_id)
    res = await run_in_threadpool(remote.read_file, s, s["config_path"])
    return {"pages": sections.stats_pages(res.out) if res.ok else []}


@app.get("/api/servers/{server_id}/config/sha")
async def get_config_sha(server_id: int, user=Depends(require_user)):
    """Fingerprint of haproxy.cfg, polled by open pages so they notice changes made elsewhere."""
    s = _get_server(server_id)
    res = await run_in_threadpool(remote.read_file, s, s["config_path"])
    if not res.ok:
        raise HTTPException(502, f"Could not read {s['config_path']}: {res.err.strip()}")
    return {"sha": _sha(res.out)}


# One save at a time per server: the "unchanged since you loaded it" check and the write must not interleave.
_save_locks: dict[int, threading.Lock] = {}


def _validate_at(server, path):
    tmp_server = dict(server, config_path=path)
    cmd = remote.service_cmd(tmp_server, "validate")
    return remote.run(server, cmd, 30), cmd


def _apply_config(s, content, mode, files=None, base_sha=""):
    """Upload content to a temp file, validate it, back up the old config, swap it in, then optionally
    reload or restart. Returns (ok, steps, old config text). Callers hold _save_locks[server id]."""
    path = s["config_path"]
    tmp = f"{path}.haproxyui.tmp"
    steps = []
    old = remote.read_file(s, path)
    old = old.out if old.ok else None
    if base_sha and (old is None or _sha(old) != base_sha):
        steps.append({"step": "check", "ok": False, "stdout": "", "conflict": True,
                      "stderr": "haproxy.cfg changed since you loaded it (another tab, browser or user saved a change). "
                                "Nothing was saved, so that change is kept. Load the latest config and redo your edit."})
        return False, steps, old
    # Generated crt-list files are named by their content, so writing them never changes what the running
    # HAProxy loads; the config that uses them is validated next.
    if files:
        d = _crt_list_dir(s)
        r = remote.run(s, f"mkdir -p {shlex.quote(d)}")
        for fp, text in files.items():
            if r.ok:
                r = remote.write_file(s, fp, text)
        steps.append({"step": "crt-list", "command": f"write {', '.join(files)}", **r.as_dict()})
        if not r.ok:
            return False, steps, old
    w = remote.write_file(s, tmp, content)
    steps.append({"step": "upload", **w.as_dict()})
    if not w.ok:
        return False, steps, old
    v, cmd = _validate_at(s, tmp)
    steps.append({"step": "validate", "command": cmd, **v.as_dict()})
    if not v.ok or mode == "validate":
        remote.run(s, f"rm -f {shlex.quote(tmp)}")
        return v.ok, steps, old
    backup = f"{path}.{time.strftime('%Y%m%d-%H%M%S')}.bak"
    b = remote.run(s, f"cp -p {shlex.quote(path)} {shlex.quote(backup)} 2>/dev/null; mv {shlex.quote(tmp)} {shlex.quote(path)}")
    steps.append({"step": "install", "backup": backup, **b.as_dict()})
    if not b.ok:
        return False, steps, old
    _prune_crt_lists(s, content)
    if mode in ("save_reload", "save_restart"):
        action = "reload" if mode == "save_reload" else "restart"
        r, state_msg = live.service_with_state(s, action)
        if state_msg:
            steps.append({"step": "server state", "ok": state_msg.startswith("server state saved"),
                          "stdout": state_msg, "stderr": ""})
        steps.append({"step": action, "command": remote.service_cmd(s, action), **r.as_dict()})
        return r.ok, steps, old
    return True, steps, old


@app.post("/api/servers/{server_id}/config")
async def save_config(server_id: int, request: Request, user=Depends(require_user)):
    """Write to a temp file, validate it, back up the old config, swap it in, then optionally reload."""
    s = _get_server(server_id)
    body = await request.json()
    content = body.get("content", "")
    if not content.endswith("\n"):
        content += "\n"
    mode = body.get("mode", "save_reload")  # validate | save | save_reload | save_restart
    source = "form" if body.get("source") == "form" else "editor"
    what = str(body.get("summary") or "").strip()[:120]          # e.g. "Edited backend app" from the form editor
    base_sha = str(body.get("base_sha") or "")                   # the file the edit was made against, if known
    path = s["config_path"]
    files = _crt_list_files(s, body.get("files"))

    def work():
        return _apply_config(s, content, mode, files, base_sha)

    def work_logged():
        with _save_locks.setdefault(server_id, threading.Lock()), live.tracking() as cmds:
            ok, steps, old = work()
            change = None
            if mode != "validate" and any(st["step"] == "install" for st in steps):
                shell = [{"kind": "shell", "step": st["step"], "cmd": st.get("command") or
                          ("mv <temp file> " + path if st["step"] == "install" else ""),
                          "ok": st.get("ok", True), "out": ((st.get("stderr") or st.get("stdout") or "")).strip()[-400:]}
                         for st in steps if st["step"] in ("validate", "install", "reload", "restart")]
                label = {"save": "Saved config", "save_reload": "Saved config and reloaded",
                         "save_restart": "Saved config and restarted"}.get(mode, mode)
                if what:
                    label = what + {"save_reload": ", reloaded", "save_restart": ", restarted"}.get(mode, "")
                change = changes.record(server_id, user, source, label, ok, old, content,
                                        list(cmds) + shell,
                                        note=next((f"Backup: {st['backup']}" for st in steps if st.get("backup")), ""))
        return ok, steps, change

    ok, steps, change = await run_in_threadpool(work_logged)
    if mode != "validate":
        db.log_event(server_id, "config", "info" if ok else "warning",
                     f"{user} {'applied' if ok else 'failed to apply'} config on {s['name']} ({mode})")
    return {"ok": ok, "steps": steps, "change": change}


def _crt_list_dir(s):
    """Where generated crt-list files go: crt-lists/ next to haproxy.cfg."""
    return posixpath.join(posixpath.dirname(s["config_path"]), "crt-lists")


CRT_LIST_NAME = re.compile(r"^[A-Za-z0-9_.:-]+\.crtlist$")


def _crt_list_files(s, files):
    """The generated crt-list files a save may write: only *.crtlist in the crt-lists folder, made by HAProxyUI."""
    if not files:
        return {}
    if not isinstance(files, dict):
        raise HTTPException(400, "files must be an object")
    out = {}
    for fp, text in files.items():
        if posixpath.dirname(fp) != _crt_list_dir(s) or not CRT_LIST_NAME.match(posixpath.basename(fp)):
            raise HTTPException(400, f"Not a crt-list file HAProxyUI writes: {fp}")
        if not isinstance(text, str) or len(text) > 1_000_000 or not text.startswith(sections.CRTLIST_MARK):
            raise HTTPException(400, f"Not a generated crt-list: {fp}")
        out[fp] = text
    return out


def _prune_crt_lists(s, content):
    """Delete generated crt-lists the installed config no longer uses."""
    d = _crt_list_dir(s)
    res = remote.run(s, f"ls {shlex.quote(d)} 2>/dev/null")
    for name in res.out.split() if res.ok else []:
        fp = posixpath.join(d, name)
        if CRT_LIST_NAME.match(name) and fp not in content:
            remote.run(s, f"rm -f {shlex.quote(fp)}")


@app.get("/api/servers/{server_id}/sections")
async def get_sections(server_id: int, user=Depends(require_user)):
    """Frontends, backends and shared frontends of haproxy.cfg as form fields."""
    s = _get_server(server_id)
    res = await run_in_threadpool(remote.read_file, s, s["config_path"])
    if not res.ok:
        raise HTTPException(502, f"Could not read {s['config_path']}: {res.err.strip()}")
    parsed = sections.parse(res.out)
    folders, _ = await run_in_threadpool(certs.scan_installed, s, _crt_paths(parsed))
    return {"path": s["config_path"], "cert_folders": folders, "sha": _sha(res.out), **parsed}


def _crt_paths(parsed):
    """Every certificate file / folder the config's frontends and shared frontends load."""
    out = []
    for fe in parsed["frontends"]:
        out += fe["certificates"]
        for b in fe["bind"]:
            out += b.get("crts") or []
    for sh in parsed["shared"]:
        out += sh["certificates"]
    return list(dict.fromkeys(out))


@app.post("/api/servers/{server_id}/sections/reorder")
async def reorder_sections(server_id: int, request: Request, user=Depends(require_user)):
    """The whole config with the frontends or backends in a new order, and its diff (saved through POST /config)."""
    s = _get_server(server_id)
    body = await request.json()
    kind, order = body.get("kind"), body.get("order")
    if not isinstance(order, list) or not all(isinstance(n, str) for n in order):
        raise HTTPException(400, "order missing")
    cur = await run_in_threadpool(remote.read_file, s, s["config_path"])
    if not cur.ok:
        raise HTTPException(502, f"Could not read {s['config_path']}: {cur.err.strip()}")
    try:
        content = sections.reorder(cur.out, kind, order)
    except live.LiveError as e:
        raise HTTPException(400, str(e))
    d = changes.diff(cur.out, content)
    lines = d.splitlines()
    return {"content": content, "diff": d, "summary": f"Reordered {kind}s: {', '.join(order)}",
            "base_sha": hashlib.sha256(cur.out.encode()).hexdigest(), "files": {},
            "added": sum(1 for l in lines if l.startswith("+") and not l.startswith("+++")),
            "removed": sum(1 for l in lines if l.startswith("-") and not l.startswith("---"))}


@app.post("/api/servers/{server_id}/sections/preview")
async def preview_section(server_id: int, request: Request, user=Depends(require_user)):
    """The whole config with one frontend / backend / shared frontend added, changed or deleted, and its diff.
    Saving goes through POST /config like the text editor, so it is validated, backed up and logged the same way."""
    s = _get_server(server_id)
    body = await request.json()
    kind, original, model = body.get("kind"), body.get("original") or None, body.get("model")
    if body.get("delete"):
        model = None
        if not original:
            raise HTTPException(400, "Nothing to delete")
    elif not isinstance(model, dict):
        raise HTTPException(400, "model missing")
    cur = await run_in_threadpool(remote.read_file, s, s["config_path"])
    if not cur.ok:
        raise HTTPException(502, f"Could not read {s['config_path']}: {cur.err.strip()}")
    certinfo = {}
    if kind in ("frontend", "shared"):   # host names for certificate ACLs, and folder contents for crt-lists
        wanted = _crt_paths(sections.parse(cur.out)) + list((model or {}).get("certificates") or [])
        _, certinfo = await run_in_threadpool(certs.scan_installed, s, list(dict.fromkeys(wanted)))
    crtlists = {"base": _crt_list_dir(s), "files": {}}
    try:
        content = sections.apply(cur.out, kind, original, model, certinfo, crtlists)
    except live.LiveError as e:
        raise HTTPException(400, str(e))
    if not content.endswith("\n"):
        content += "\n"
    label = {"frontend": "frontend", "backend": "backend", "shared": "shared frontend"}.get(kind, kind)
    name = str((model or {}).get("name") or original).strip()
    if model is None:
        summary = f"Deleted {label} {original}"
    elif not original:
        summary = f"Added {label} {name}"
    elif original != name:
        summary = f"Renamed {label} {original} to {name}"
    else:
        summary = f"Edited {label} {name}"
    d = changes.diff(cur.out, content)
    lines = d.splitlines()
    return {"content": content, "diff": d, "summary": summary, "base_sha": hashlib.sha256(cur.out.encode()).hexdigest(),
            "added": sum(1 for l in lines if l.startswith("+") and not l.startswith("+++")),
            "removed": sum(1 for l in lines if l.startswith("-") and not l.startswith("---")),
            "references": sections.references(cur.out, original) if kind == "backend" and model is None else [],
            "files": crtlists["files"]}


@app.post("/api/servers/{server_id}/config/diff")
async def config_diff(server_id: int, request: Request, user=Depends(require_user)):
    """Diff of the editor's text against the file on the server, to review before saving."""
    s = _get_server(server_id)
    content = (await request.json()).get("content", "")
    if not content.endswith("\n"):
        content += "\n"
    cur = await run_in_threadpool(remote.read_file, s, s["config_path"])
    if not cur.ok:
        raise HTTPException(502, f"Could not read {s['config_path']}: {cur.err.strip()}")
    d = changes.diff(cur.out, content)
    lines = d.splitlines()
    return {"diff": d, "added": sum(1 for l in lines if l.startswith("+") and not l.startswith("+++")),
            "removed": sum(1 for l in lines if l.startswith("-") and not l.startswith("---"))}


@app.get("/api/servers/{server_id}/changes")
def config_changes(server_id: int, limit: int = 50, user=Depends(require_user)):
    _get_server(server_id)
    return {"changes": changes.recent(server_id, max(1, min(limit, 500)))}


@app.get("/api/servers/{server_id}/config/backups")
async def list_backups(server_id: int, user=Depends(require_user)):
    s = _get_server(server_id)
    res = await run_in_threadpool(remote.run, s, f"ls -1t {shlex.quote(s['config_path'])}.*.bak 2>/dev/null | head -20")
    return {"backups": [l for l in res.out.splitlines() if l.strip()]}


@app.get("/api/servers/{server_id}/config/backup")
async def read_backup(server_id: int, path: str, user=Depends(require_user)):
    s = _get_server(server_id)
    if not (path.startswith(s["config_path"] + ".") and path.endswith(".bak") and "/.." not in path):
        raise HTTPException(400, "Not a backup of this config")
    res = await run_in_threadpool(remote.read_file, s, path)
    if not res.ok:
        raise HTTPException(502, res.err.strip())
    return {"path": path, "content": res.out}


# ------------------------------------------------------------------ acme ----

@app.get("/.well-known/acme-challenge/{token}", response_class=PlainTextResponse)
def acme_challenge(token: str):
    """HTTP-01 answers. HAProxy forwards this path from :80 to HAProxyUI. No login (the CA calls it)."""
    path = certs.challenge_path(token)
    if not path:
        raise HTTPException(404, "Not found")
    with open(path) as f:
        return f.read().strip()


def _public_cert(c):
    out = dict(c)
    for f in SECRET_CERT_FIELDS:
        out[f"has_{f}"] = bool(out.get(f))
        out[f] = ""
    out["domains"] = [d for d in c["domains"].split(",") if d]
    out["days_left"] = int((c["expires_at"] - time.time()) // 86400) if c["expires_at"] else None
    out["has_log"] = bool(out.pop("last_log", "")) or certs.is_running(c["id"])
    out["running"] = certs.is_running(c["id"])
    return out


@app.get("/api/certificates")
def list_certs(user=Depends(require_user)):
    rows = db.query("SELECT c.*, s.name AS server_name FROM certificates c LEFT JOIN servers s ON s.id=c.server_id ORDER BY c.name")
    return {"certificates": [_public_cert(c) for c in rows], "acme_servers": certs.ACME_SERVERS,
            "default_email": db.setting("acme_default_email")}


def _clean_cert_body(body, existing=None):
    data = {}
    if "name" in body or existing is None:
        name = (body.get("name") or "").strip()
        if not certs.NAME_RE.match(name):
            raise HTTPException(400, "Name: letters, digits, dot, dash, underscore")
        data["name"] = name
    if "domains" in body or existing is None:
        raw = body.get("domains") or ""
        raw = raw if isinstance(raw, list) else re.split(r"[\s,]+", raw)
        try:
            data["domains"] = ",".join(certs.validate_domains(raw))
        except ValueError as e:
            raise HTTPException(400, str(e))
    for f in ("email", "cert_dir", "challenge", "acme_server", "eab_kid", "key_type", "dns_token", "eab_hmac_key"):
        if f in body:
            v = str(body[f] or "").strip()
            if f in SECRET_CERT_FIELDS and existing is not None and not v:
                continue
            data[f] = secretstore.encrypt(v) if f in SECRET_CERT_FIELDS else v
    if "server_id" in body:
        _get_server(int(body["server_id"]))
        data["server_id"] = int(body["server_id"])
    elif existing is None:
        raise HTTPException(400, "Pick the HAProxy server to deploy to")
    if "auto_renew" in body:
        data["auto_renew"] = 1 if body["auto_renew"] in (True, 1, "1", "true", "on") else 0
    if data.get("challenge", "http") not in ("http", "dns-cloudflare"):
        raise HTTPException(400, "challenge must be http or dns-cloudflare")
    if data.get("key_type", "ecdsa") not in ("ecdsa", "rsa"):
        raise HTTPException(400, "key_type must be ecdsa or rsa")
    acme = data.get("acme_server")
    if acme is not None and acme not in certs.ACME_SERVERS and not acme.startswith("https://"):
        raise HTTPException(400, "ACME server must be a known name or an https:// directory URL")
    merged = (existing or {}) | data
    if any(d.startswith("*.") for d in merged.get("domains", "").split(",")) and merged.get("challenge", "http") == "http":
        raise HTTPException(400, "Wildcard domains need the DNS (Cloudflare) challenge")
    if existing is None and not body.get("agree_tos"):
        raise HTTPException(400, "You must accept the ACME server's terms of service")
    return data


@app.post("/api/certificates")
async def create_cert(request: Request, user=Depends(require_user)):
    data = _clean_cert_body(await request.json())
    if db.one("SELECT id FROM certificates WHERE name=?", (data["name"],)):
        raise HTTPException(400, "A certificate with that name exists")
    data["created_at"] = time.time()
    cid = db.insert("certificates", data)
    db.log_event(data["server_id"], "acme", "info", f"{user} added certificate '{data['name']}' ({data['domains']})")
    return _public_cert(db.one("SELECT * FROM certificates WHERE id=?", (cid,)))


@app.put("/api/certificates/{cert_id}")
async def update_cert(cert_id: int, request: Request, user=Depends(require_user)):
    existing = db.one("SELECT * FROM certificates WHERE id=?", (cert_id,))
    if not existing:
        raise HTTPException(404, "Certificate not found")
    body = await request.json()
    body.pop("name", None)  # renaming would orphan certbot's lineage
    data = _clean_cert_body(body, existing)
    if data:
        db.execute(f"UPDATE certificates SET {', '.join(f'{k}=?' for k in data)} WHERE id=?", (*data.values(), cert_id))
    return _public_cert(db.one("SELECT * FROM certificates WHERE id=?", (cert_id,)))


@app.delete("/api/certificates/{cert_id}")
async def delete_cert(cert_id: int, remove_file: bool = False, user=Depends(require_user)):
    c = db.one("SELECT * FROM certificates WHERE id=?", (cert_id,))
    if not c:
        raise HTTPException(404, "Certificate not found")
    if remove_file:
        s = db.one("SELECT * FROM servers WHERE id=?", (c["server_id"],))
        if s:
            target = f"{c['cert_dir'] or certs.default_cert_dir(s)}/{c['name']}.pem"
            await run_in_threadpool(remote.run, s, f"rm -f {shlex.quote(target)}")
    db.execute("DELETE FROM certificates WHERE id=?", (cert_id,))
    db.log_event(c["server_id"], "acme", "info", f"{user} removed certificate '{c['name']}'")
    return {"ok": True}


@app.post("/api/certificates/{cert_id}/issue")
async def issue_cert(cert_id: int, force: bool = False, user=Depends(require_user)):
    """Start certbot in the background. Follow it with GET /api/certificates/{id}/log."""
    if not db.one("SELECT id FROM certificates WHERE id=?", (cert_id,)):
        raise HTTPException(404, "Certificate not found")
    if not certs.start_issue(cert_id, force, user):
        busy = certs.running_cert()
        if busy == cert_id:
            raise HTTPException(409, "certbot is already running for this certificate")
        other = db.one("SELECT name FROM certificates WHERE id=?", (busy,)) if busy else None
        raise HTTPException(409, "certbot can only run for one certificate at a time"
                            + (f", and it is running for '{other['name']}' now" if other else "")
                            + ". Wait for it to finish, then try again.")
    return {"started": True}


@app.get("/api/certificates/{cert_id}/log")
def cert_log(cert_id: int, since: int = 0, user=Depends(require_user)):
    """certbot output of the current run (lines from `since` on), or of the last run."""
    if not db.one("SELECT id FROM certificates WHERE id=?", (cert_id,)):
        raise HTTPException(404, "Certificate not found")
    return certs.live_log(cert_id, since)


@app.post("/api/certificates/{cert_id}/deploy")
async def deploy_cert(cert_id: int, user=Depends(require_user)):
    c = db.one("SELECT * FROM certificates WHERE id=?", (cert_id,))
    if not c:
        raise HTTPException(404, "Certificate not found")
    ok, detail = await run_in_threadpool(certs.deploy, c, True, user)
    db.log_event(c["server_id"], "acme", "info" if ok else "warning", f"{user} deployed '{c['name']}': {detail}")
    return {"ok": ok, "output": detail}


# ---------------------------------------------------------------- events ----

@app.get("/api/events")
def events(limit: int = 200, server_id: int = 0, source: str = "", user=Depends(require_user)):
    sql, args = "SELECT e.*, s.name AS server_name FROM events e LEFT JOIN servers s ON s.id=e.server_id WHERE 1=1", []
    if server_id:
        sql += " AND e.server_id=?"; args.append(server_id)
    if source:
        sql += " AND e.source=?"; args.append(source)
    sql += " ORDER BY e.id DESC LIMIT ?"; args.append(min(limit, 1000))
    return db.query(sql, args)


# -------------------------------------------------------------- settings ----

@app.get("/api/settings")
def get_settings(user=Depends(require_user)):
    s = {k: v for k, v in db.get_settings().items() if not k.startswith("_")}
    for k in SECRET_SETTINGS:
        s[f"has_{k}"] = bool(s.get(k))
        s[k] = ""
    return s


@app.put("/api/settings")
async def put_settings(request: Request, user=Depends(require_user)):
    body = await request.json()
    with db.tx() as c:
        for k, v in body.items():
            if k not in db.DEFAULT_SETTINGS:
                continue
            if k in SECRET_SETTINGS and v in ("", None) and not body.get(f"clear_{k}"):
                continue
            db.upsert_setting(c, k, secretstore.encrypt(v) if k in SECRET_SETTINGS else v)
    return get_settings(user)


# --------------------------------------------------------------- backups ----

@app.get("/api/backups")
def list_backups_api(user=Depends(require_user)):
    return {"settings": {k: db.setting(k) for k in backups.SETTINGS}, "backups": backups.listing(),
            "default_dir": os.path.join(os.path.abspath(db.DATA_DIR), "backups"), **backups.status()}


@app.put("/api/backups/settings")
async def save_backup_settings(request: Request, user=Depends(require_user)):
    try:
        backups.save_settings(await request.json())
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e))
    return list_backups_api(user)


@app.post("/api/backups/run")
async def run_backup(user=Depends(require_user)):
    try:
        return await run_in_threadpool(backups.run, "manual", user)
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    except OSError as e:
        raise HTTPException(500, f"Could not write the backup to {backups.folder()}: {e}")


def _backup_path(name):
    try:
        return backups.path_of(name)
    except ValueError as e:
        raise HTTPException(400, str(e))
    except FileNotFoundError:
        raise HTTPException(404, "No such backup")


@app.get("/api/backups/{name}/download")
def download_backup(name: str, user=Depends(require_user)):
    return FileResponse(_backup_path(name), media_type="application/gzip", filename=name)


@app.delete("/api/backups/{name}")
def delete_backup(name: str, user=Depends(require_user)):
    os.remove(_backup_path(name))
    db.log_event(None, "backup", "info", f"{user} deleted backup {name}")
    return {"ok": True}


@app.get("/api/backups/{name}/config")
def backup_config(name: str, server: str, user=Depends(require_user)):
    _backup_path(name)
    try:
        return {"content": backups.server_config(name, server)}
    except (FileNotFoundError, KeyError) as e:
        raise HTTPException(404, str(e))


@app.get("/api/backups/{name}/changes")
def backup_changes(name: str, user=Depends(require_user)):
    """What changed since the backup before this one."""
    _backup_path(name)
    return backups.changes(name)


def _backup_server(name, server_name):
    _backup_path(name)
    try:
        entry, files = backups.server_files(name, server_name)
    except (FileNotFoundError, KeyError) as e:
        raise HTTPException(404, str(e))
    s = db.one("SELECT * FROM servers WHERE id=?", (entry["id"],)) or \
        db.one("SELECT * FROM servers WHERE name=?", (server_name,))
    if not s:
        raise HTTPException(404, f"Server {server_name} no longer exists in HAProxyUI")
    return s, files


@app.get("/api/backups/{name}/restore")
async def restore_preview(name: str, server: str, user=Depends(require_user)):
    """What restoring this server's config folder from the backup would change."""
    s, _ = _backup_server(name, server)
    try:
        return await run_in_threadpool(backups.restore_preview, name, s, server)
    except RuntimeError as e:
        raise HTTPException(502, f"Could not read the current files on {s['name']}: {e}")


def _extract(s, files):
    """Write {relative path: bytes} into the server's config folder."""
    d = posixpath.dirname(s["config_path"])
    data = base64.b64encode(backups.tar_of(files)).decode()
    r = remote.run(s, f"base64 -d | tar -xzf - -C {shlex.quote(d)}", timeout=120, stdin_data=data)
    return r, f"extract {len(files)} file(s) into {d}: {', '.join(sorted(files))[:300]}"


@app.post("/api/backups/{name}/restore")
async def restore_backup(name: str, request: Request, user=Depends(require_user)):
    """Restore one server's HAProxy config folder from a backup, then reload.

    haproxy.cfg goes through the usual save path (validate with haproxy -c, keep a .bak, install, reload).
    Other files (crt-lists, maps, ...) are written first so the new config can find them; certificates only
    when asked. If the config doesn't validate, those files are put back as they were. A "pre-restore"
    backup of everything is made first, so a restore can itself be undone."""
    body = await request.json()
    server_name = str(body.get("server") or "")
    with_certs = bool(body.get("certs"))
    s, files = _backup_server(name, server_name)
    cfg_name = posixpath.basename(s["config_path"])
    if cfg_name not in files:
        raise HTTPException(404, f"{cfg_name} isn't in this backup for {server_name}")
    content = files[cfg_name].decode()
    extra = {k: v for k, v in files.items()
             if k != cfg_name and not backups._skip(k) and (with_certs or not backups.is_cert_file(k))}

    def work():
        steps = []
        current = backups.live_files(s)
        try:
            pre = backups.run("pre-restore", user)
            steps.append({"step": "backup current state", "ok": True, "stdout": pre["name"], "stderr": ""})
        except Exception as e:
            steps.append({"step": "backup current state", "ok": False, "stdout": "", "stderr": str(e)})
            return False, steps, None, None
        changed = {k: v for k, v in extra.items() if current.get(k) != v}
        if changed:
            r, cmd = _extract(s, changed)
            steps.append({"step": "restore files", "command": cmd, **r.as_dict()})
            if not r.ok:
                return False, steps, None, pre["name"]
        ok, st, old = _apply_config(s, content, "save_reload")
        steps += st
        if changed and not any(x["step"] == "install" for x in st):
            # The config wasn't installed: put the other files back the way they were.
            back = {k: current[k] for k in changed if k in current}
            new_only = [k for k in changed if k not in current]
            msgs, rb_ok = [], True
            if back:
                r, cmd = _extract(s, back)
                rb_ok = r.ok
                msgs.append(cmd)
            if new_only:
                d = posixpath.dirname(s["config_path"])
                r = remote.run(s, "rm -f " + " ".join(shlex.quote(posixpath.join(d, k)) for k in new_only))
                rb_ok = rb_ok and r.ok
                # Folders the restore created (e.g. maps/): remove them again if now empty, deepest first.
                dirs = sorted({posixpath.dirname(k) for k in new_only if posixpath.dirname(k)}, key=len, reverse=True)
                if dirs:
                    remote.run(s, "; ".join(f"rmdir {shlex.quote(posixpath.join(d, x))} 2>/dev/null" for x in dirs) + "; true")
                msgs.append("remove " + ", ".join(new_only))
            steps.append({"step": "undo restored files", "ok": rb_ok, "stdout": "; ".join(msgs), "stderr": ""})
        return ok, steps, old, pre["name"]

    def work_logged():
        with _save_locks.setdefault(s["id"], threading.Lock()), live.tracking() as cmds:
            ok, steps, old, pre = work()
            change = None
            if any(st["step"] == "install" for st in steps):
                shell = [{"kind": "shell", "step": st["step"], "cmd": st.get("command") or st["step"],
                          "ok": st.get("ok", True), "out": ((st.get("stderr") or st.get("stdout") or "")).strip()[-400:]}
                         for st in steps if st["step"] in ("restore files", "validate", "install", "reload")]
                change = changes.record(s["id"], user, "backup", f"Restored from {name}, reloaded", ok, old, content,
                                        list(cmds) + shell, note=f"Undo: restore {pre}" if pre else "")
        return ok, steps, change, pre

    ok, steps, change, pre = await run_in_threadpool(work_logged)
    db.log_event(s["id"], "config", "info" if ok else "warning",
                 f"{user} {'restored' if ok else 'failed to restore'} {s['name']} from backup {name}"
                 + (" (with certificates)" if with_certs else ""))
    return {"ok": ok, "steps": steps, "change": change, "pre_restore": pre}


@app.post("/api/alerts/test")
async def test_alert(user=Depends(require_user)):
    res = await run_in_threadpool(alerts.send, "info", "Test alert", f"Test alert sent by {user} from HAProxyUI.")
    return {"results": [{"channel": c, "ok": ok, "detail": d} for c, ok, d in res]}


# ------------------------------------------------------------------ tags ----
# Colored labels for grouping frontends, shared frontends and backends. Defined once for all servers;
# assigned per server and section name. Stored in HAProxyUI's database, never in haproxy.cfg.

TAG_KINDS = ("frontend", "shared", "backend")
TAG_COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


def _tag_body(body):
    name = str(body.get("name") or "").strip()
    color = str(body.get("color") or "").strip()
    if not name or len(name) > 40:
        raise HTTPException(400, "A tag needs a name (up to 40 characters)")
    if not TAG_COLOR.match(color):
        raise HTTPException(400, "Pick a color")
    return name, color.lower()


@app.get("/api/tags")
def list_tags(user=Depends(require_user)):
    return db.query("SELECT id, name, color FROM tags ORDER BY lower(name)")


@app.post("/api/tags")
async def create_tag(request: Request, user=Depends(require_user)):
    name, color = _tag_body(await request.json())
    if db.one("SELECT 1 FROM tags WHERE lower(name)=lower(?)", (name,)):
        raise HTTPException(400, f"There is already a tag called {name}")
    return {"id": db.insert("tags", {"name": name, "color": color}), "name": name, "color": color}


@app.put("/api/tags/{tag_id}")
async def update_tag(tag_id: int, request: Request, user=Depends(require_user)):
    name, color = _tag_body(await request.json())
    if db.one("SELECT 1 FROM tags WHERE lower(name)=lower(?) AND id<>?", (name, tag_id)):
        raise HTTPException(400, f"There is already a tag called {name}")
    db.execute("UPDATE tags SET name=?, color=? WHERE id=?", (name, color, tag_id))
    return {"ok": True}


@app.delete("/api/tags/{tag_id}")
def delete_tag(tag_id: int, user=Depends(require_user)):
    db.execute("DELETE FROM tags WHERE id=?", (tag_id,))   # assignments go with it (ON DELETE CASCADE)
    return {"ok": True}


@app.get("/api/servers/{server_id}/tags")
def server_tags(server_id: int, user=Depends(require_user)):
    """{"frontend/web": [tag ids], "backend/app": [...], ...} for this server."""
    out = {}
    for r in db.query("SELECT kind, name, tag_id FROM section_tags WHERE server_id=? ORDER BY tag_id", (server_id,)):
        out.setdefault(f"{r['kind']}/{r['name']}", []).append(r["tag_id"])
    return out


@app.put("/api/servers/{server_id}/tags")
async def set_section_tags(server_id: int, request: Request, user=Depends(require_user)):
    """Replace one section's tags: {kind, name, tags: [ids]}."""
    _get_server(server_id)
    body = await request.json()
    kind, name, ids = body.get("kind"), str(body.get("name") or ""), body.get("tags") or []
    if kind not in TAG_KINDS or not name or not isinstance(ids, list) or not all(isinstance(i, int) for i in ids):
        raise HTTPException(400, "kind, name and tags are needed")
    with db.tx() as c:
        c.execute("DELETE FROM section_tags WHERE server_id=? AND kind=? AND name=?", (server_id, kind, name))
        for i in dict.fromkeys(ids):
            c.execute("INSERT INTO section_tags(server_id, kind, name, tag_id) SELECT ?, ?, ?, id FROM tags WHERE id=?",
                      (server_id, kind, name, i))
    return {"ok": True}


@app.post("/api/servers/{server_id}/tags/rename")
async def rename_section_tags(server_id: int, request: Request, user=Depends(require_user)):
    """A section was renamed ({kind, from, to}) or deleted (to empty): its tags follow it or go."""
    body = await request.json()
    kind, old, new = body.get("kind"), str(body.get("from") or ""), str(body.get("to") or "")
    if kind not in TAG_KINDS or not old:
        raise HTTPException(400, "kind and from are needed")
    with db.tx() as c:
        if new and new != old:
            c.execute("DELETE FROM section_tags WHERE server_id=? AND kind=? AND name=?", (server_id, kind, new))
            c.execute("UPDATE section_tags SET name=? WHERE server_id=? AND kind=? AND name=?", (new, server_id, kind, old))
        elif not new:
            c.execute("DELETE FROM section_tags WHERE server_id=? AND kind=? AND name=?", (server_id, kind, old))
    return {"ok": True}


@app.get("/api/services")
def service_state(user=Depends(require_user)):
    # "enabled" comes from the setting itself: a service's loop only notices a change when it next wakes,
    # which for certificate renewal can be an hour away.
    return {k: {**v, "enabled": db.setting(f"svc_{k}", str) != "0"} for k, v in services.STATE.items()}


# ------------------------------------------------------------ prometheus ----

def _label(v):
    return str(v).replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ")


@app.get("/metrics", response_class=PlainTextResponse)
def prometheus(request: Request):
    token = secretstore.setting("prometheus_token")
    if token:
        auth = request.headers.get("authorization", "")
        if not hmac.compare_digest(auth, f"Bearer {token}"):
            raise HTTPException(401, "Bad token")
    lines = []

    def metric(name, typ, help_):
        lines.append(f"# HELP {name} {help_}")
        lines.append(f"# TYPE {name} {typ}")

    metric("haproxyui_build_info", "gauge", "HAProxyUI version (always 1)")
    lines.append(f'haproxyui_build_info{{version="{_label(__version__)}"}} 1')

    servers = {s["id"]: s for s in db.query("SELECT id, name FROM servers")}
    snaps = {sid: services.LATEST.get(sid) for sid in servers}

    metric("haproxyui_stats_up", "gauge", "1 if the HAProxy stats source answered on the last poll")
    for sid, s in servers.items():
        snap = snaps[sid]
        lines.append(f'haproxyui_stats_up{{instance_name="{_label(s["name"])}"}} {0 if not snap or snap["error"] else 1}')

    metric("haproxyui_service_running", "gauge", "1 if the HAProxy service is running (auto start watchdog only)")
    for sid, s in servers.items():
        st = services.autostart_status(sid)
        if st is not None:
            lines.append(f'haproxyui_service_running{{instance_name="{_label(s["name"])}"}} {0 if st["down_since"] else 1}')

    gauges = [("scur", "current_sessions", "gauge", "Current sessions"),
              ("qcur", "current_queue", "gauge", "Current queued requests"),
              ("rate", "session_rate", "gauge", "Sessions per second over the last second"),
              ("req_rate", "request_rate", "gauge", "HTTP requests per second over the last second"),
              ("rtime", "response_time_ms", "gauge", "Average response time (ms, last 1024 requests)"),
              ("stot", "sessions_total", "counter", "Total sessions"),
              ("bin", "bytes_in_total", "counter", "Bytes in"),
              ("bout", "bytes_out_total", "counter", "Bytes out"),
              ("econ", "connection_errors_total", "counter", "Backend connection errors"),
              ("eresp", "response_errors_total", "counter", "Response errors"),
              ("chkfail", "check_failures_total", "counter", "Failed health checks")]
    for field, name, typ, help_ in gauges:
        metric(f"haproxyui_{name}", typ, help_)
        for sid, s in servers.items():
            snap = snaps[sid]
            for r in (snap or {}).get("rows", []):
                if r.get(field) is None:
                    continue
                lines.append(f'haproxyui_{name}{{instance_name="{_label(s["name"])}",proxy="{_label(r["proxy"])}",'
                             f'sv="{_label(r["svname"])}"}} {r[field]}')

    metric("haproxyui_http_responses_total", "counter", "HTTP responses by class")
    for sid, s in servers.items():
        for r in (snaps[sid] or {}).get("rows", []):
            for code in ("2xx", "4xx", "5xx"):
                v = r.get(f"hrsp_{code}")
                if v is not None:
                    lines.append(f'haproxyui_http_responses_total{{instance_name="{_label(s["name"])}",'
                                 f'proxy="{_label(r["proxy"])}",sv="{_label(r["svname"])}",code="{code}"}} {v}')

    metric("haproxyui_server_up", "gauge", "1 if the backend server / backend is UP (or OPEN)")
    for sid, s in servers.items():
        for r in (snaps[sid] or {}).get("rows", []):
            if r["svname"] == "FRONTEND":
                continue
            st = services.normalize_status(r["status"])
            lines.append(f'haproxyui_server_up{{instance_name="{_label(s["name"])}",proxy="{_label(r["proxy"])}",'
                         f'sv="{_label(r["svname"])}",status="{st}"}} {1 if st in ("UP", "OPEN", "NOCHECK") else 0}')
    metric("haproxyui_certificate_expiry_timestamp_seconds", "gauge", "Unix time the ACME certificate expires")
    for c in db.query("SELECT name, domains, expires_at FROM certificates WHERE expires_at IS NOT NULL"):
        lines.append(f'haproxyui_certificate_expiry_timestamp_seconds{{cert="{_label(c["name"])}",'
                     f'domains="{_label(c["domains"])}"}} {int(c["expires_at"])}')
    return "\n".join(lines) + "\n"


def run():
    import uvicorn
    uvicorn.run("haproxyui.main:app", host=os.environ.get("HAPROXYUI_HOST", "0.0.0.0"),
                port=int(os.environ.get("HAPROXYUI_PORT", "8080")), proxy_headers=True)


if __name__ == "__main__":
    run()
