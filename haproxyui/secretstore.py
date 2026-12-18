"""Encryption at rest for the secrets HAProxyUI keeps in its database.

Secrets (the Cloudflare API token, the ACME EAB HMAC key, the Telegram bot token, the SMTP password and the
Prometheus bearer token) are stored as "enc:v1:<Fernet token>". Fernet is AES-128-CBC with an HMAC-SHA256,
from the `cryptography` package.

The key never lives in the database, so a database dump, a Postgres volume or a HAProxyUI backup alone
doesn't reveal any secret. It comes from, in this order:
  HAPROXYUI_SECRET_KEY        the key itself (a Fernet key, or any passphrase of 16+ characters)
  HAPROXYUI_SECRET_KEY_FILE   a file holding it (Docker / Kubernetes secrets)
  <data dir>/secret.key       generated on first start with mode 0600 (the haproxyui-data volume)
Several HAProxyUI instances sharing one database must use the same key.

Values written before encryption existed are plain text; encrypt_existing() converts them at startup.
"""
import base64
import hashlib
import logging
import os
import threading

from cryptography.fernet import Fernet, InvalidToken

from . import db

log = logging.getLogger("haproxyui.secrets")

PREFIX = "enc:v1:"
SETTINGS = ["alert_telegram_token", "alert_smtp_password", "prometheus_token"]
CERT_FIELDS = ["dns_token", "eab_hmac_key"]
SERVER_FIELDS = ["ssh_password", "stats_password"]

_fernet = None
_lock = threading.Lock()


class SecretError(RuntimeError):
    pass


def key_path():
    return os.path.join(os.path.abspath(db.DATA_DIR), "secret.key")


def _as_fernet_key(raw):
    raw = raw.strip()
    try:
        if len(base64.urlsafe_b64decode(raw.encode())) == 32:
            return raw.encode()
    except Exception:
        pass
    if len(raw) < 16:
        raise SecretError("HAPROXYUI_SECRET_KEY must be a Fernet key or a passphrase of at least 16 characters")
    return base64.urlsafe_b64encode(hashlib.sha256(raw.encode()).digest())


def _load_key():
    if os.environ.get("HAPROXYUI_SECRET_KEY"):
        return _as_fernet_key(os.environ["HAPROXYUI_SECRET_KEY"])
    if os.environ.get("HAPROXYUI_SECRET_KEY_FILE"):
        with open(os.environ["HAPROXYUI_SECRET_KEY_FILE"]) as f:
            return _as_fernet_key(f.read())
    path = key_path()
    if not os.path.exists(path):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        key = Fernet.generate_key()
        try:
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)   # never overwrite an existing key
            with os.fdopen(fd, "wb") as f:
                f.write(key + b"\n")
            log.warning("generated encryption key %s for stored secrets: keep it with your backups", path)
        except FileExistsError:
            pass
    with open(path) as f:
        return _as_fernet_key(f.read())


def _f():
    global _fernet
    with _lock:
        if _fernet is None:
            _fernet = Fernet(_load_key())
        return _fernet


def is_encrypted(value):
    return isinstance(value, str) and value.startswith(PREFIX)


def encrypt(value):
    """Encrypt a secret for storage. Empty stays empty; an already encrypted value is left alone."""
    value = "" if value is None else str(value)
    if not value or is_encrypted(value):
        return value
    return PREFIX + _f().encrypt(value.encode()).decode()


def decrypt(value):
    """The plain secret. Plain text (from before encryption) passes through unchanged."""
    if not is_encrypted(value):
        return value or ""
    try:
        return _f().decrypt(value[len(PREFIX):].encode()).decode()
    except InvalidToken:
        raise SecretError("A stored secret can't be decrypted: the encryption key (secret.key or "
                          "HAPROXYUI_SECRET_KEY) is not the one it was saved with. Enter the secret again.")


def setting(key):
    return decrypt(db.setting(key))


def plain_settings(settings):
    """A copy of a settings dict with the secret ones decrypted (unreadable ones become empty)."""
    out = dict(settings)
    for k in SETTINGS:
        if out.get(k):
            try:
                out[k] = decrypt(out[k])
            except SecretError as e:
                log.error("%s: %s", k, e)
                out[k] = ""
    return out


def encrypt_existing():
    """Startup: encrypt secrets still stored as plain text."""
    n = 0
    with db.tx() as c:
        for k in SETTINGS:
            row = c.execute("SELECT value FROM settings WHERE key=?", (k,)).fetchone()
            if row and row["value"] and not is_encrypted(row["value"]):
                db.upsert_setting(c, k, encrypt(row["value"]))
                n += 1
        for r in c.execute("SELECT id, dns_token, eab_hmac_key FROM certificates").fetchall():
            for f in CERT_FIELDS:
                if r[f] and not is_encrypted(r[f]):
                    c.execute(f"UPDATE certificates SET {f}=? WHERE id=?", (encrypt(r[f]), r["id"]))
                    n += 1
        for r in c.execute("SELECT id, ssh_password, stats_password FROM servers").fetchall():
            for f in SERVER_FIELDS:
                if r[f] and not is_encrypted(r[f]):
                    c.execute(f"UPDATE servers SET {f}=? WHERE id=?", (encrypt(r[f]), r["id"]))
                    n += 1
    if n:
        log.info("encrypted %d stored secret(s)", n)
    return n
