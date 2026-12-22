"""Bounded CodeMirror histories. Document content always comes from disk or a draft."""
from contextlib import closing
import hashlib
import json
import os
import sqlite3
import time
import zlib

import drafts
from paths import ApiError, resolve_file


def dispatch(repo, data):
    scope = os.path.normcase(str(repo))
    op, path, sid = (data.get(k, "") for k in ("op", "path", "sid"))
    text, draft = data.get("text", ""), data.get("draft", "")
    if not all(isinstance(v, str) for v in (path, sid, text, draft)):
        raise ApiError(400, "session", "无效的编辑会话")
    digest = hashlib.sha256(text.encode()).hexdigest()
    now = time.time_ns()
    drafts.DB.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(drafts.DB)) as db, db:
        db.execute("""CREATE TABLE IF NOT EXISTS edits(
            repo TEXT, path TEXT, sid TEXT, draft TEXT, digest TEXT, updated INTEGER,
            closed INTEGER, payload BLOB, PRIMARY KEY(repo,path,sid))""")
        db.execute("BEGIN IMMEDIATE")
        db.execute("DELETE FROM edits WHERE closed=1 AND updated<?", (now-86400*10**9,))
        if op == "reopen":
            rows = db.execute("SELECT path,sid,payload FROM edits WHERE repo=? AND closed=1 ORDER BY updated DESC", (scope,))
            for name, ident, packed in rows:
                if name in data.get("open", []):
                    continue
                try:
                    resolve_file(repo, name)
                    mode = json.loads(zlib.decompress(packed)).get("mode")
                except (ApiError, OSError, ValueError, zlib.error):
                    continue
                db.execute("UPDATE edits SET closed=0, updated=? WHERE repo=? AND path=? AND sid=?",
                           (now, scope, name, ident))
                return {"path": name, "sid": ident, "mode":mode if mode in ("all","unstaged","plain") else None}
            return {}
        if op == "load":
            # A closed version is a boundary: don't resurrect a previous window's
            # stale history just because it also matches the file.
            row = db.execute("""SELECT closed,payload FROM edits WHERE repo=? AND path=? AND digest=? AND draft=?
                AND (closed<>2 OR sid=?) ORDER BY (sid=? AND closed<>1) DESC, updated DESC LIMIT 1""",
                (scope, path, digest, draft, sid, sid)).fetchone()
            if row and row[0] != 1:
                try:
                    return {"state": json.loads(zlib.decompress(row[1]))}
                except (ValueError, zlib.error):
                    pass
            return {}
        if not sid or op not in ("save", "close", "discard"):
            raise ApiError(400, "session", "无效的历史操作")
        if op == "discard":
            db.execute("DELETE FROM edits WHERE repo=? AND path=? AND sid=?", (scope, path, sid))
            return {}
        state = data.get("state")
        if not isinstance(state, dict) or not (path or draft):
            raise ApiError(400, "session", "缺少历史数据")
        payload = zlib.compress(json.dumps(state, ensure_ascii=False, separators=(",", ":")).encode(), 2)
        if len(payload) > 10*1024**2:
            raise ApiError(413, "session", "历史过大")
        if op == "close":
            # Once the closed record expires, previously inherited copies
            # must not become the default on a normal open.
            db.execute("""UPDATE edits SET closed=2 WHERE repo=? AND path=? AND draft='' AND closed=0
                          AND digest=?""", (scope, path, digest))
        db.execute("INSERT OR REPLACE INTO edits VALUES(?,?,?,?,?,?,?,?)",
                   (scope, path, sid, draft, digest, now, int(op == "close"), payload))
        db.execute("""DELETE FROM edits WHERE rowid IN (SELECT rowid FROM edits WHERE repo=? AND closed=1
                      ORDER BY updated DESC LIMIT -1 OFFSET 10)""", (scope,))
        db.execute("""DELETE FROM edits WHERE rowid IN (SELECT id FROM
            (SELECT rowid id, SUM(length(payload)) OVER (ORDER BY closed,updated DESC) total FROM edits)
            WHERE total>?)""", (300*1024**2,))
        return {}
