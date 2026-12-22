"""Local, per-repository editor drafts. An outdated writer cannot replace a newer revision."""
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import time
import uuid

from paths import ApiError


DB = Path.home() / ".git-web" / "drafts.sqlite3"


def dispatch(repo, data):
    key = os.path.normcase(str(repo))
    action = data.get("action")
    path = data.get("path")
    if path is not None and (not isinstance(path, str) or "\0" in path):
        raise ApiError(400, "draft_path", "草稿路径无效")
    DB.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with closing(sqlite3.connect(DB, timeout=10)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("""CREATE TABLE IF NOT EXISTS drafts (
            repo TEXT, path TEXT, id TEXT, revision TEXT, updated INTEGER,
            name TEXT, base TEXT, text TEXT, sha TEXT, eol TEXT, merged TEXT,
            PRIMARY KEY(repo,path,id))""")
        if action == "list":
            if path is None:
                rows = db.execute("SELECT id,revision,path,updated,name FROM drafts WHERE repo=? ORDER BY updated DESC", (key,))
            else:
                rows = db.execute("SELECT * FROM drafts WHERE repo=? AND path=? ORDER BY updated DESC", (key, path))
            result = [dict(row) for row in rows]
            for item in result:
                if "merged" in item:
                    item["merged"] = json.loads(item["merged"])
            return {"drafts": result}
        if path is None or action not in ("put", "remove"):
            raise ApiError(400, "draft_action", "草稿操作无效")
        ident, expected = data.get("id"), data.get("revision")
        if not isinstance(ident, str) or not ident or not isinstance(expected, str):
            raise ApiError(400, "draft_id", "草稿标识无效")
        db.execute("BEGIN IMMEDIATE")
        args = (key, path, ident, expected)
        if action == "remove":
            deleted = db.execute("DELETE FROM drafts WHERE repo=? AND path=? AND id=? AND revision=?", args)
            return {"removed": bool(deleted.rowcount)}
        if not all(isinstance(data.get(k), str) for k in ("text", "base", "name")) or (
                data.get("sha") is not None and not isinstance(data["sha"], str)) or data.get("eol") not in ("\n", "\r\n", "\r"):
            raise ApiError(400, "draft_data", "草稿内容无效")
        row = db.execute("SELECT revision,base,text,sha,eol FROM drafts WHERE repo=? AND path=? AND id=?", args[:3]).fetchone()
        if (row["revision"] if row else "") != expected:
            # A reload may replay a final write whose response never reached the old page.
            if row and all(row[k] == data.get(k) for k in ("base", "text", "sha", "eol")):
                return {"id": ident, "revision": row["revision"]}
            ident = uuid.uuid4().hex
        revision = uuid.uuid4().hex
        merged = data.get("merged", [])
        if not isinstance(merged, list) or not all(isinstance(m, dict) and isinstance(m.get("id"), str)
                                                  and isinstance(m.get("revision"), str) for m in merged):
            raise ApiError(400, "draft_refs", "无效的合并来源")
        db.execute("INSERT OR REPLACE INTO drafts VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                   (key, path, ident, revision, time.time_ns() // 1_000_000,
                    data["name"], data["base"], data["text"], data.get("sha"), data["eol"], json.dumps(merged)))
        return {"id": ident, "revision": revision}
