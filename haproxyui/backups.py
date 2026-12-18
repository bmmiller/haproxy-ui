"""Scheduled and manual backups.

One backup is one .tar.gz file in the backup folder (default <data>/backups) holding:

  manifest.json                    when, why, HAProxyUI version, and per server what was saved or what failed
  servers/<name>/...               each server's HAProxy config folder: haproxy.cfg, certs/, crt-lists/,
                                   server-state, ... (not the *.bak copies made on each save)
  haproxyui/database.json          servers, certificates and settings; secrets stay encrypted (see secretstore)
  haproxyui/letsencrypt/...        certbot's account and certificate lineage, so renewals keep working after a restore

Scheduling: every N hours, daily at HH:MM or weekly on a weekday at HH:MM, in the time zone set on the
Backups page (blank = the container's TZ). The oldest backups beyond "keep" are deleted after each run.

Each backup can be compared with the one before it, and a server's config folder can be restored from one
(see main.restore_backup); a "pre-restore" backup of the current state is made first.
"""
import base64
import datetime as dt
import difflib
import hashlib
import io
import json
import logging
import os
import posixpath
import re
import shlex
import tarfile
import threading
import time
from zoneinfo import ZoneInfo, available_timezones

from . import __version__, alerts, certs, db, remote, secretstore

log = logging.getLogger("haproxyui.backups")

NAME_RE = re.compile(r"^haproxyui-backup-\d{8}-\d{6}(-manual|-prerestore)?\.tar\.gz$")
DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
SETTINGS = ("backup_enabled", "backup_frequency", "backup_every_hours", "backup_time", "backup_weekday",
            "backup_keep", "backup_dir", "backup_include_app", "timezone")
_lock = threading.Lock()


def tz():
    """The schedule's time zone: the Backups page setting, else TZ, else None (the process's local time)."""
    for name in ((db.setting("timezone") or "").strip(), os.environ.get("TZ", "").strip().lstrip(":")):
        if name:
            try:
                return ZoneInfo(name)
            except Exception:
                log.warning("unknown time zone %r", name)
    return None


def _now(ts=None):
    return dt.datetime.fromtimestamp(time.time() if ts is None else ts, tz())


def folder():
    return (db.setting("backup_dir") or "").strip() or os.path.join(os.path.abspath(db.DATA_DIR), "backups")


def _cfg():
    return {k: db.setting(k) for k in SETTINGS}


def clean_settings(body):
    """Validate a settings update; raises ValueError with a message for the user."""
    out = {}
    if "backup_enabled" in body:
        out["backup_enabled"] = "1" if body["backup_enabled"] in (True, "1", 1, "on") else "0"
    if "backup_include_app" in body:
        out["backup_include_app"] = "1" if body["backup_include_app"] in (True, "1", 1, "on") else "0"
    if "backup_frequency" in body:
        if body["backup_frequency"] not in ("hours", "daily", "weekly"):
            raise ValueError("Frequency must be every N hours, daily or weekly")
        out["backup_frequency"] = body["backup_frequency"]
    if "backup_every_hours" in body:
        h = int(body["backup_every_hours"] or 0)
        if not 1 <= h <= 168:
            raise ValueError("Hours between backups must be 1–168")
        out["backup_every_hours"] = str(h)
    if "backup_time" in body:
        if not re.fullmatch(r"([01]?\d|2[0-3]):[0-5]\d", str(body["backup_time"]).strip()):
            raise ValueError("Time must look like 03:00")
        hh, mm = str(body["backup_time"]).strip().split(":")
        out["backup_time"] = f"{int(hh):02d}:{mm}"
    if "backup_weekday" in body:
        d = int(body["backup_weekday"])
        if not 0 <= d <= 6:
            raise ValueError("Pick a day of the week")
        out["backup_weekday"] = str(d)
    if "backup_keep" in body:
        k = int(body["backup_keep"] or 0)
        if not 1 <= k <= 1000:
            raise ValueError("Keep must be 1–1000 backups")
        out["backup_keep"] = str(k)
    if "backup_dir" in body:
        d = str(body["backup_dir"] or "").strip()
        if d and not d.startswith("/") and not re.match(r"^[A-Za-z]:[\\/]", d):
            raise ValueError("The backup folder must be an absolute path, e.g. /data/backups or /mnt/nas/haproxy")
        out["backup_dir"] = d
    if "timezone" in body:
        z = str(body["timezone"] or "").strip()
        if z and z not in available_timezones():
            raise ValueError(f"Unknown time zone {z!r}: use a name like America/Chicago or Europe/London")
        out["timezone"] = z
    return out


def save_settings(body):
    vals = clean_settings(body)
    before = _cfg()
    sched = ("backup_enabled", "backup_frequency", "backup_every_hours", "backup_time", "backup_weekday", "timezone")
    with db.tx() as c:
        for k, v in vals.items():
            db.upsert_setting(c, k, v)
        # A new or changed schedule counts from now: it shouldn't fire at once for a slot that already passed.
        if any(k in vals and vals[k] != before[k] for k in sched):
            db.upsert_setting(c, "_backup_since", time.time())
    return vals


# -------------------------------------------------------------- schedule ----

def _last_slot(now, c):
    """The most recent scheduled time at or before now (daily / weekly), as a datetime in local time."""
    hh, mm = (int(x) for x in (c["backup_time"] or "03:00").split(":"))
    slot = now.replace(hour=hh, minute=mm, second=0, microsecond=0)
    if c["backup_frequency"] == "weekly":
        slot -= dt.timedelta(days=(slot.weekday() - int(c["backup_weekday"] or 0)) % 7)
        if slot > now:
            slot -= dt.timedelta(days=7)
    elif slot > now:
        slot -= dt.timedelta(days=1)
    return slot


def _since():
    """Time of the last scheduled backup, or when the schedule was turned on / changed."""
    return max(db.setting("_backup_last_scheduled", float) or 0, db.setting("_backup_since", float) or 0)


def next_run(now_ts=None):
    c = _cfg()
    if c["backup_enabled"] != "1":
        return None
    now_ts = now_ts or time.time()
    since = _since() or now_ts
    if c["backup_frequency"] == "hours":
        return since + int(c["backup_every_hours"] or 24) * 3600     # in the past = due now
    now = _now(now_ts)
    slot = _last_slot(now, c)
    if slot.timestamp() > since:
        return slot.timestamp()                                       # due now
    step = dt.timedelta(days=7 if c["backup_frequency"] == "weekly" else 1)
    return (slot + step).timestamp()


def tick():
    """Called every minute by the background runner: make a scheduled backup when one is due."""
    nr = next_run()
    if nr is None or nr > time.time():
        return
    with db.tx() as c:
        db.upsert_setting(c, "_backup_last_scheduled", time.time())
    run("scheduled")


# ----------------------------------------------------------------- run ----

def _add_bytes(tar, name, data, mtime=None):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mtime = mtime or time.time()
    info.mode = 0o600
    tar.addfile(info, io.BytesIO(data))


def _server_folder(server):
    """The server's HAProxy config folder as a tar.gz (bytes), read on the server itself."""
    d = os.path.dirname(server["config_path"].rstrip("/")) or "/"
    cmd = (f"tar -czf - -C {shlex.quote(d)} --exclude='*.bak' --exclude='*.haproxyui.tmp' . | base64")
    r = remote.run(server, cmd, timeout=120)
    if not r.ok or not r.out.strip():
        raise RuntimeError((r.err or r.out or "tar failed").strip()[-300:])
    return d, base64.b64decode(r.out)


def _safe(name):
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", name).strip("._") or "server"


def run(trigger="manual", user=None):
    """Make one backup now. Returns {name, ok, servers:[...], error}. Only one runs at a time."""
    if not _lock.acquire(timeout=1):
        raise RuntimeError("A backup is already running. Wait for it to finish.")
    try:
        return _run(trigger, user)
    finally:
        _lock.release()


def _run(trigger, user):
    c = _cfg()
    out_dir = folder()
    os.makedirs(out_dir, exist_ok=True)
    stamp = _now().strftime("%Y%m%d-%H%M%S")
    suffix = {"manual": "-manual", "pre-restore": "-prerestore"}.get(trigger, "")
    name = f"haproxyui-backup-{stamp}{suffix}.tar.gz"
    path = os.path.join(out_dir, name)
    n = 1
    while os.path.exists(path):                  # two in the same second (e.g. a restore right after a backup)
        n += 1
        path = os.path.join(out_dir, name.replace(".tar.gz", f"-{n}.tar.gz"))
    name = os.path.basename(path)
    manifest = {"created": time.time(), "trigger": trigger, "user": user, "version": __version__,
                "servers": [], "haproxyui": c["backup_include_app"] == "1"}
    parts = []                                  # (arcname prefix, tar.gz bytes) per server
    for s in db.query("SELECT * FROM servers ORDER BY id"):
        entry = {"id": s["id"], "name": s["name"], "folder": None, "ok": False, "error": "", "files": 0}
        try:
            entry["folder"], data = _server_folder(s)
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as t:
                entry["files"] = sum(1 for m in t.getmembers() if m.isfile())
            parts.append((f"servers/{_safe(s['name'])}", data))
            entry["ok"] = True
        except Exception as e:
            entry["error"] = str(e)
            log.warning("backup of %s failed: %s", s["name"], e)
        manifest["servers"].append(entry)

    tmp = path + ".part"
    with tarfile.open(tmp, "w:gz") as out:
        _add_bytes(out, "manifest.json", json.dumps(manifest, indent=2).encode())   # first, so listing is cheap
        for prefix, data in parts:
            with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as src:
                for m in src.getmembers():
                    rel = m.name[2:] if m.name.startswith("./") else m.name
                    if not rel or rel == ".":
                        continue
                    m.name = f"{prefix}/{rel}"
                    out.addfile(m, src.extractfile(m) if m.isfile() else None)
        if c["backup_include_app"] == "1":
            # Secrets in here stay encrypted (secretstore); the key is not included: keep secret.key safe too.
            # Internal keys (session signing key, backup bookkeeping) are left out.
            dump = {"note": "Secret fields are encrypted with HAProxyUI's secret.key / HAPROXYUI_SECRET_KEY, "
                            "which is not in this backup.",
                    "servers": db.query("SELECT * FROM servers ORDER BY id"),
                    "certificates": [{k: v for k, v in r.items() if k != "last_log"}
                                     for r in db.query("SELECT * FROM certificates ORDER BY id")],
                    "settings": {k: v for k, v in db.get_settings().items() if not k.startswith("_")},
                    "tags": db.query("SELECT * FROM tags ORDER BY id"),
                    "section_tags": db.query("SELECT * FROM section_tags ORDER BY server_id, kind, name, tag_id")}
            _add_bytes(out, "haproxyui/database.json", json.dumps(dump, indent=2, default=str).encode())
            if os.path.isdir(certs.LE_DIR):
                skip = lambda ti: None if re.search(r"(^|/)(cloudflare-[^/]*\.ini|work|logs)(/|$)", ti.name) else ti
                out.add(certs.LE_DIR, arcname="haproxyui/letsencrypt", filter=skip)
    os.chmod(tmp, 0o600)                         # holds private keys and secrets
    os.replace(tmp, path)

    failed = [e for e in manifest["servers"] if not e["ok"]]
    ok = not failed
    msg = (f"Backup {name}: {len(manifest['servers']) - len(failed)} of {len(manifest['servers'])} servers"
           + (f"; failed: {', '.join(e['name'] + ' (' + e['error'][:80] + ')' for e in failed)}" if failed else ""))
    db.log_event(None, "backup", "info" if ok else "warning", msg + (f" (by {user})" if user else f" ({trigger})"))
    if not ok and trigger == "scheduled":
        alerts.send("warning", "Backup incomplete", msg)
    with db.tx() as cx:
        db.upsert_setting(cx, "_backup_last", json.dumps({"ts": time.time(), "name": name, "ok": ok, "message": msg}))
    if trigger != "pre-restore":                 # never delete the backup a restore is about to read
        prune(int(c["backup_keep"] or 14))
    return {"name": name, "ok": ok, "message": msg, "servers": manifest["servers"]}


def prune(keep):
    # Oldest first by file time, not name: names are in the schedule's time zone, which can change.
    files = sorted((f for f in os.listdir(folder()) if NAME_RE.match(f)),
                   key=lambda f: os.path.getmtime(os.path.join(folder(), f)))
    for f in files[:-keep] if keep > 0 else []:
        try:
            os.remove(os.path.join(folder(), f))
        except OSError as e:
            log.warning("could not delete old backup %s: %s", f, e)


# ---------------------------------------------------------------- read ----

def path_of(name):
    if not NAME_RE.match(name or ""):
        raise ValueError("Not a backup name")
    p = os.path.join(folder(), name)
    if not os.path.isfile(p):
        raise FileNotFoundError(name)
    return p


def manifest(name):
    with tarfile.open(path_of(name), "r:gz") as t:
        m = t.next()                             # manifest.json is the first member
        if m is None or m.name != "manifest.json":
            m = t.getmember("manifest.json")
        return json.loads(t.extractfile(m).read())


def listing():
    d = folder()
    out = []
    if os.path.isdir(d):
        for f in (f for f in os.listdir(d) if NAME_RE.match(f)):
            p = os.path.join(d, f)
            item = {"name": f, "size": os.path.getsize(p), "ts": os.path.getmtime(p)}
            try:
                m = manifest(f)
                item.update(ts=m.get("created", item["ts"]), trigger=m.get("trigger"), user=m.get("user"),
                            version=m.get("version"), haproxyui=m.get("haproxyui"),
                            servers=[{k: e.get(k) for k in ("id", "name", "ok", "error", "files")} for e in m.get("servers", [])])
            except Exception as e:
                item["error"] = f"unreadable: {e}"
            out.append(item)
    out.sort(key=lambda i: i["ts"], reverse=True)
    for i, item in enumerate(out):              # how many files differ from the backup before it
        prev = out[i + 1] if i + 1 < len(out) else None
        item["previous"] = prev["name"] if prev else None
        try:
            item["changes"] = _count_changes(prev["name"], item["name"]) if prev else None
        except Exception as e:
            log.warning("could not compare %s: %s", item["name"], e)
            item["changes"] = None
    return out


def server_config(name, server_name):
    """haproxy.cfg of one server from a backup, to load into the Config editor."""
    m = manifest(name)
    entry = next((e for e in m["servers"] if e["name"] == server_name and e["ok"]), None)
    if not entry:
        raise FileNotFoundError(f"{server_name} isn't in {name}")
    server = db.one("SELECT config_path FROM servers WHERE id=?", (entry["id"],))
    cfg_name = os.path.basename(server["config_path"]) if server else "haproxy.cfg"
    with tarfile.open(path_of(name), "r:gz") as t:
        return t.extractfile(f"servers/{_safe(server_name)}/{cfg_name}").read().decode()


# ------------------------------------------------------------- compare ----

DB_JSON = "haproxyui/database.json"
KEY_EXT = (".pem", ".key", ".crt", ".der", ".p12", ".pfx", ".csr")
TEXT_EXT = (".cfg", ".crtlist", ".lst", ".map", ".acl", ".txt", ".conf", ".lua", ".http", ".errorfile")
_hash_cache = {}


def _skip(path):
    """server-state holds "seconds since last change" counters, so it differs after every reload."""
    return posixpath.basename(path).startswith("server-state")


def _members(name):
    """{path: bytes} of every file in a backup except the manifest."""
    files = {}
    with tarfile.open(path_of(name), "r:gz") as t:
        for m in t.getmembers():
            if m.isfile() and m.name != "manifest.json":
                files[m.name] = t.extractfile(m).read()
    return files


def _mask_secret(v):
    if not v:
        return v
    try:
        return f"(secret, fingerprint {hashlib.sha256(secretstore.decrypt(v).encode()).hexdigest()[:8]})"
    except Exception:
        return "(encrypted)"


def _mask_db(data):
    """database.json with secrets replaced by a fingerprint. Encrypted values get a new ciphertext on every save,
    so comparing them as stored would show changes that aren't there; and diffs must never show them."""
    d = json.loads(data)
    d.pop("note", None)
    st = d.get("settings") or {}
    for k in secretstore.SETTINGS:
        if st.get(k):
            st[k] = _mask_secret(st[k])
    for c in d.get("certificates") or []:
        for f in secretstore.CERT_FIELDS:
            if c.get(f):
                c[f] = _mask_secret(c[f])
    for s in d.get("servers") or []:
        for f in secretstore.SERVER_FIELDS:
            if s.get(f):
                s[f] = _mask_secret(s[f])
    return json.dumps(d, indent=2, sort_keys=True, default=str).encode()


def _comparable(files):
    out = {}
    for p, data in files.items():
        if _skip(p):
            continue
        out[p] = _mask_db(data) if p == DB_JSON else data
    return out


def hashes(name):
    p = path_of(name)
    st = os.stat(p)
    key = (name, st.st_mtime, st.st_size)
    if key not in _hash_cache:
        _hash_cache[key] = {k: hashlib.sha256(v).hexdigest() for k, v in _comparable(_members(name)).items()}
    return _hash_cache[key]


def _count_changes(old_name, new_name):
    a, b = hashes(old_name), hashes(new_name)
    return sum(1 for p in set(a) | set(b) if a.get(p) != b.get(p))


def _is_key_material(path, data):
    return (path.lower().endswith(KEY_EXT) or path.startswith("haproxyui/letsencrypt/")
            or "/certs/" in f"/{path}" or (data is not None and b"PRIVATE KEY" in data))


def _text(data):
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        return None


def compare(old, new, old_label="before", new_label="after"):
    """What changed between two {path: bytes} file sets: [{path, status, diff | note}].
    Certificates, keys and certbot's files are listed but never shown."""
    old, new = _comparable(old), _comparable(new)
    out = []
    for p in sorted(set(old) | set(new)):
        a, b = old.get(p), new.get(p)
        if a == b:
            continue
        e = {"path": p, "status": "added" if a is None else "removed" if b is None else "changed"}
        if _is_key_material(p, a) or _is_key_material(p, b):
            e["note"] = "contents not shown (certificate / key)"
        else:
            ta, tb = _text(a or b""), _text(b or b"")
            if ta is None or tb is None or len(ta) + len(tb) > 2_000_000:
                e["note"] = "binary or very large file"
            else:
                e["diff"] = "".join(difflib.unified_diff(ta.splitlines(True), tb.splitlines(True),
                                                         f"{p} ({old_label})", f"{p} ({new_label})", n=3))
        out.append(e)
    return out


def changes(name):
    """Compare a backup with the one before it."""
    items = listing()
    item = next((i for i in items if i["name"] == name), None)
    if not item:
        raise FileNotFoundError(name)
    prev = item.get("previous")
    if not prev:
        return {"name": name, "previous": None, "files": []}
    return {"name": name, "previous": prev,
            "files": compare(_members(prev), _members(name), "previous backup", "this backup")}


# ------------------------------------------------------------- restore ----

def is_cert_file(rel):
    return rel.startswith("certs/") or rel.lower().endswith(KEY_EXT)


def server_files(name, server_name):
    """(manifest entry, {path relative to the config folder: bytes}) for one server in a backup."""
    m = manifest(name)
    entry = next((e for e in m["servers"] if e["name"] == server_name and e["ok"]), None)
    if not entry:
        raise FileNotFoundError(f"{server_name} isn't in {name}")
    prefix = f"servers/{_safe(server_name)}/"
    return entry, {p[len(prefix):]: v for p, v in _members(name).items() if p.startswith(prefix)}


def live_files(server):
    """{path relative to the config folder: bytes} as the server has them now (same exclusions as a backup)."""
    _, data = _server_folder(server)
    files = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as t:
        for m in t.getmembers():
            if m.isfile():
                rel = m.name[2:] if m.name.startswith("./") else m.name
                files[rel] = t.extractfile(m).read()
    return files


def tar_of(files):
    """tar.gz bytes of {relative path: bytes}, files mode 600 except crt-lists and configs (644)."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as t:
        for rel, data in sorted(files.items()):
            info = tarfile.TarInfo(rel)
            info.size = len(data)
            info.mtime = time.time()
            info.mode = 0o600 if is_cert_file(rel) else 0o644
            t.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def restore_preview(name, server, server_name):
    """What restoring this server from the backup would change, compared with the server now."""
    _, files = server_files(name, server_name)
    live = live_files(server)
    diff = compare(live, files, "now", "backup")
    return {"config": [d for d in diff if not is_cert_file(d["path"])],
            "certs": [d for d in diff if is_cert_file(d["path"])]}


def status():
    last = db.setting("_backup_last")
    z = tz()
    now = dt.datetime.now(z) if z else dt.datetime.now().astimezone()
    env_tz = os.environ.get("TZ", "").strip().lstrip(":")
    return {"last": json.loads(last) if last else None, "next": next_run(), "folder": folder(),
            "now": time.time(), "tz": now.strftime("%Z") or "local", "utc_offset": now.strftime("%z"),
            "tz_name": getattr(z, "key", "") or env_tz, "container_tz": env_tz or now.strftime("%Z") or "UTC",
            "running": _lock.locked()}
