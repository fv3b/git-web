"""Machine-local, bounded preimages for GitWeb writes."""
import hashlib
import json
import os
import sqlite3
import stat
import time
import zlib
from contextlib import closing, contextmanager

import drafts
import git_ops as ops
from paths import ApiError, resolve_path

DB = None


def _db_path():
    return DB or drafts.DB.with_name("local-history.sqlite3")


LIMIT = 512 * 1024**2
MAX_FILE = 64 * 1024**2
TTL = 30 * 86400


def _crypt(raw, decrypt=False):
    if os.name == "nt":
        import win32crypt
        if decrypt:
            return win32crypt.CryptUnprotectData(raw, None, None, None, 1)[1]
        return win32crypt.CryptProtectData(raw, None, None, None, None, 1)
    from cryptography.fernet import Fernet
    key = _db_path().with_suffix(".key")
    if not key.exists() and not decrypt:
        with open(key, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as f:
            f.write(Fernet.generate_key())
    cipher = Fernet(key.read_bytes())
    return cipher.decrypt(raw) if decrypt else cipher.encrypt(raw)


def _key(repo):
    gitdir = (repo / ".git").stat()
    return hashlib.sha256(os.fsencode(os.path.normcase(str(repo))) +
                          f":{gitdir.st_dev}:{gitdir.st_ino}".encode()).digest()


@contextmanager
def database():
    try:
        path = _db_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path, timeout=15)) as db, db:
            db.execute("PRAGMA auto_vacuum=FULL")
            db.execute("""CREATE TABLE IF NOT EXISTS versions(
                id INTEGER PRIMARY KEY AUTOINCREMENT, repo BLOB, ts INTEGER,
                meta BLOB, content BLOB)""")
            db.execute("BEGIN IMMEDIATE")
            db.execute("DELETE FROM versions WHERE ts < ?", (time.time()-TTL,))
            yield db
    except ApiError:
        raise
    except Exception as exc:
        raise ApiError(503, "history_failed", "本地历史读写失败，操作已停止。请检查磁盘空间及加密环境。") from exc


def _file(repo, rel):
    path = resolve_path(repo, rel, must_exist=False)
    if (path.is_symlink() or path.resolve() != path or
            (path.exists() and not stat.S_ISREG(path.stat().st_mode))):
        raise ApiError(409, "history_type", f"不能安全留存或恢复特殊路径：{rel}")
    return path


def capture(repo, action, names, *, index=False, states=None, expected=None):
    names = set(names)
    if not names:
        return
    with database() as db:
        total = 0
        now = int(time.time())
        key = _key(repo)

        def put(rel, raw, source):
            nonlocal total
            meta = dict(path=rel, action=action, size=len(raw), source=source,
                        sha=hashlib.sha256(raw).hexdigest(), repo=key.hex())
            header = _crypt(json.dumps(meta).encode())
            blob = _crypt(zlib.compress(raw, 1))
            total += len(header) + len(blob)
            if total > LIMIT:
                raise ApiError(409, "history_full", "本次操作超过本地历史容量，已停止。请分批操作。")
            db.execute("INSERT INTO versions(repo,ts,meta,content) VALUES(?,?,?,?)",
                       (key, now, header, blob))

        for rel in sorted(names):
            path = _file(repo, rel)
            if not path.exists():
                if expected is not None or states:
                    raise ApiError(409, "disk_changed", "文件已不存在，请重新确认")
                continue
            with path.open("rb") as f:
                raw = f.read(min(path.stat().st_size, MAX_FILE)+1)
                if f.read(1):
                    raise ApiError(409, "history_large", f"文件过大或已变化，已停止：{rel}")
            if len(raw) > MAX_FILE:
                raise ApiError(409, "history_large", f"超过单文件留存上限，已停止：{rel}")
            if states and hashlib.sha256(raw).hexdigest() != states[rel][-1]:
                raise ApiError(409, "delete_changed", "留存期间文件已变化，请重新确认")
            if expected is not None and hashlib.sha256(raw).hexdigest() != expected:
                raise ApiError(409, "disk_changed", "磁盘版本已变化，请重新审阅")
            put(rel, raw, "工作区")
        if index:
            for row in ops.run_git_bytes(repo, ["ls-files", "--stage", "-z"]).split(b"\0"):
                if not row:
                    continue
                info, name = row.split(b"\t", 1)
                rel = os.fsdecode(name)
                mode, oid, stage = info.decode().split()
                if rel not in names or not mode.startswith("100"):
                    continue
                if int(ops.run_git_text(repo, ["cat-file", "-s", oid])) > MAX_FILE:
                    raise ApiError(409, "history_large", f"暂存文件过大，已停止：{rel}")
                raw = ops.run_git_bytes(repo, ["cat-file", "blob", oid])
                if hashlib.sha256(raw).hexdigest() != ops._sha256_file(_file(repo, rel)):
                    put(rel, raw, "暂存区" if stage == "0" else "冲突版本 " + stage)
        db.execute("""DELETE FROM versions WHERE id <= (
            SELECT max(id) FROM (SELECT id, sum(length(meta)+length(content))
            OVER (ORDER BY id DESC) AS used FROM versions) WHERE used > ?)""", (LIMIT,))


def before(repo, action, data):
    if action == "git-edit" and data.get("action") == "discard":
        if data.get("path"):
            capture(repo, action, [data["path"]])
    elif action in ("checkout", "branch", "merge", "merge-abort", "pull", "reset", "stash", "stash-apply"):
        if action == "reset" and data.get("mode") == "soft":
            return
        names = [r["path"] for r in ops._parse_status(repo)
                 if r["xy"] != "??" or (action == "stash" and data.get("include_untracked"))]
        if action == "stash" and data.get("paths"):
            names = [n for n in names if any(n == p or n.startswith(p + "/") for p in data["paths"])]
        capture(repo, action, names, index=True)


def dispatch(repo, data):
    key = _key(repo)
    action = data.get("action")
    with database() as db:
        if action == "list":
            rows = db.execute("""SELECT id,ts,meta FROM versions WHERE repo=? AND id<?
                ORDER BY id DESC LIMIT 101""", (key, data.get("before") or 2**63-1))
            items = [dict(json.loads(_crypt(meta, True)), id=i, ts=t) for i,t,meta in rows]
            return dict(items=items[:100], more=len(items)>100)
        row = db.execute("SELECT meta,content FROM versions WHERE repo=? AND id=?",
                         (key, data.get("id"))).fetchone()
        if not row:
            raise ApiError(404, "history_missing", "版本已不存在，请刷新")
        meta = json.loads(_crypt(row[0], True))
        raw = zlib.decompress(_crypt(row[1], True))
        if meta["repo"] != key.hex() or hashlib.sha256(raw).hexdigest() != meta["sha"]:
            raise ApiError(409, "history_invalid", "版本校验失败")
    rel = meta["path"]
    path = _file(repo, rel)
    expected = dict(**ops._checkout_identity(repo), sha=ops._sha256_file(path), id=data["id"])
    if action == "preview":
        try:
            text = raw[:65536].decode("utf8") if b"\0" not in raw[:65536] else None
        except UnicodeError:
            text = None
        return dict(text=text, truncated=len(raw)>65536, expected=expected)
    if action != "restore" or data.get("expected") != expected or data.get("confirm") is not True:
        raise ApiError(409, "history_changed", "恢复目标已变化，请重新预览")
    capture(repo, "restore", [rel], expected=expected["sha"])
    if ops._checkout_identity(repo) != {k:expected[k] for k in ("branch", "head")}:
        raise ApiError(409, "history_changed", "分支已变化，请重新预览")
    ops._atomic_write(_file(repo, rel), raw, expected_sha=expected["sha"])
    return dict(path=rel)
