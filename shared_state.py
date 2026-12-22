"""Shared preferences and revision-checked work in progress."""
from contextlib import closing
import json
import os
import sqlite3
import threading
import time
import uuid

import drafts
from paths import ApiError


def access(repo, data):
    scope = os.path.normcase(str(repo)) if repo else ""
    name = data.get("name")
    if repo and (not isinstance(name, str) or not name):
        raise ApiError(400, "state_name", "缺少状态名称")
    drafts.DB.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(drafts.DB)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS workspace(scope TEXT, name TEXT, value TEXT, rev TEXT, PRIMARY KEY(scope,name))")
        db.execute("BEGIN IMMEDIATE")
        if not repo:
            for field in ("seed", "changes"):
                values = data.get(field, {})
                if not isinstance(values, dict):
                    raise ApiError(400, "preferences", "无效偏好")
                for k, v in values.items():
                    if not k.startswith("git-web.") or not isinstance(v, str):
                        raise ApiError(400, "preferences", "无效偏好")
                    mode = "IGNORE" if field == "seed" else "REPLACE"
                    db.execute(f"INSERT OR {mode} INTO workspace VALUES('',?,?, '')", (k, v))
            return {"values": dict(db.execute("SELECT name,value FROM workspace WHERE scope=''"))}
        args = (scope, name)
        row = db.execute("SELECT value,rev FROM workspace WHERE scope=? AND name=?", args).fetchone()
        rev = row[1] if row else ""
        if "value" not in data:
            return {"value": json.loads(row[0]) if row else None, "revision": rev}
        if name not in ("tabs", "status-file") and data.get("revision") != rev:
            raise ApiError(409, "state_changed", "另一窗口已更新，请保留当前内容并检查另一窗口")
        # After a completed save other windows can start a new review.
        # A stale writer holding an old nonempty revision still cannot resume it.
        rev = uuid.uuid4().hex if data["value"] is not None else ""
        db.execute("INSERT OR REPLACE INTO workspace VALUES(?,?,?,?)", (*args, json.dumps(data["value"], ensure_ascii=False), rev))
        return {"revision": rev}


_lock = threading.Lock()
_last = {}
_running = set()


def auto_fetch(repo, data, fetch):
    remote = data.get("remote") or "origin"
    key = (os.path.normcase(str(repo)), str(remote))
    prefs = access(None, {})["values"]
    minutes = prefs.get("git-web.autoFetchMinutes", "1")
    delay = 60 * int(minutes if minutes in ("1", "5", "10", "30") else "1")
    with _lock:
        if key in _running or (not data.get("force") and (
                prefs.get("git-web.autoFetch") == "0" or time.monotonic() - _last.get(key, -delay) < delay)):
            return {"skipped": True}
        _running.add(key)
        _last[key] = time.monotonic()
    try:
        return fetch(repo, remote)
    finally:
        with _lock:
            _running.remove(key)
