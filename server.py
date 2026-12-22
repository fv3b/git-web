#!/usr/bin/env python3
"""git-web: local web Git workbench.

Run: python server.py [--port 8777]
"""
from __future__ import annotations

import argparse
import json
import os
import socketserver
import subprocess
import sys
import threading
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import commit_message  # noqa: E402
import folder_picker  # noqa: E402
import drafts
import shared_state
import edit_sessions
import text_merge
import git_ops  # noqa: E402
import local_history
from paths import ApiError, resolve_path, resolve_repo, run_git_text  # noqa: E402

WEB_ROOT = HERE / "web"
APP_NAME = "git-web"


def _json_bytes(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False).encode("utf-8")


def _repo_from(data: dict, query: dict) -> Path:
    raw = data.get("repo") or (query.get("repo") or [None])[0]
    return resolve_repo(raw)


def _int_query(query: dict, name: str, default: int) -> int:
    try:
        return int((query.get(name) or [default])[0])
    except (TypeError, ValueError):
        return default


def _flag(data: dict, query: dict, name: str) -> bool:
    raw = data.get(name)
    if raw is None:
        raw = (query.get(name) or [""])[0]
    return raw is True or raw == 1 or str(raw).lower() in ("1", "true")


def _split_path(path: str) -> tuple[str, dict]:
    parsed = urlparse(path)
    return parsed.path, parse_qs(parsed.query, keep_blank_values=True)


def _read_body(handler: BaseHTTPRequestHandler) -> dict:
    length = int(handler.headers.get("Content-Length") or 0)
    if length <= 0:
        return {}
    if length > 20 * 1024 * 1024:
        raise ApiError(413, "body_too_large", "请求体太大")
    raw = handler.rfile.read(length)
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ApiError(400, "bad_json", "请求体不是合法 JSON") from exc
    if not isinstance(data, dict):
        raise ApiError(400, "bad_json", "请求体必须是对象")
    return data


_write_locks = [threading.Lock() for _ in range(64)]
_mutations = set(("local-history save stage resolve-conflict file-create file-copy dir-create file-delete dir-delete delete-snapshot "
                  "file-rename index-restore git-block commit pull stash stash-apply stash-drop checkout "
                  "branch branch-delete merge merge-abort reset git-edit discard-snapshot discard").split())


def api_dispatch(method: str, path: str, query: dict, data: dict) -> tuple[int, dict]:
    if method == "POST" and path.removeprefix("/api/") in _mutations:
        repo = _repo_from(data, query)
        with _write_locks[hash(repo) % len(_write_locks)]:
            if path == "/api/local-history":
                return 200, {"ok": True, **local_history.dispatch(repo, data)}
            local_history.before(repo, path.removeprefix("/api/"), data)
            return _dispatch(method, path, query, data)
    return _dispatch(method, path, query, data)


def _dispatch(method: str, path: str, query: dict, data: dict) -> tuple[int, dict]:
    if path == "/api/health":
        return 200, {"ok": True, "app": APP_NAME}
    if path == "/api/copy-paths" and method == "POST":
        repo = _repo_from(data, query)
        paths = data.get("paths")
        if os.name != "nt" or not isinstance(paths, list) or not paths or len(paths) > 5000:
            raise ApiError(400, "copy_paths", "当前环境无法复制这些路径")
        for rel in paths:
            if not isinstance(rel, str) or any(ord(c) < 32 for c in rel):
                raise ApiError(400, "copy_paths", "无效路径")
            resolve_path(repo, rel)
        try:
            subprocess.run(
                [str(Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"),
                 "-NoProfile", "-NonInteractive", "-STA", "-Command",
                 "$ErrorActionPreference='Stop'; [Console]::InputEncoding=[Text.Encoding]::UTF8; "
                 "Set-Clipboard -Value ([Console]::In.ReadToEnd())"],
                input="\r\n".join(paths).encode("utf-8"), capture_output=True, timeout=5,
                creationflags=subprocess.CREATE_NO_WINDOW, check=True)
        except (OSError, subprocess.SubprocessError) as exc:
            raise ApiError(503, "clipboard", "写入系统剪贴板失败") from exc
        return 200, {"ok": True}
    if path == "/api/text-merge" and method == "POST":
        return 200, {"ok": True, **text_merge.merge(data.get("base"), data.get("mine"), data.get("disk"))}
    if path == "/api/edit-session" and method == "POST":
        return 200, {"ok":True, **edit_sessions.dispatch(_repo_from(data, query), data)}
    if path == "/api/state" and method == "POST":
        repo = _repo_from(data, query) if data.get("repo") else None
        return 200, {"ok": True, **shared_state.access(repo, data)}
    if path == "/api/drafts" and method == "POST":
        return 200, {"ok": True, **drafts.dispatch(_repo_from(data, query), data)}
    if path == "/api/repo" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.repo_info(repo, _flag(data, query, "merge_moves"))}
    if path == "/api/git-init" and method == "POST":
        raw = data.get("path") or (query.get("path") or [None])[0]
        return 200, {"ok": True, **git_ops.init_repo(raw)}
    if path == "/api/tree" and method == "GET":
        repo = _repo_from(data, query)
        hidden = (query.get("hidden") or ["0"])[0] in ("1", "true")
        ignored = (query.get("ignored") or ["0"])[0] in ("1", "true")
        files = git_ops.tree(repo, hidden, ignored, _flag(data, query, "merge_moves"))
        return 200, {
            "ok": True,
            "files": files,
            "dirs": getattr(files, "dirs", []),
            "ignored_truncated": bool(getattr(files, "ignored_truncated", False)),
        }
    if path == "/api/status" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.status(repo, _flag(data, query, "merge_moves"))}
    if path == "/api/file-history" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, "versions": git_ops.file_history(repo, query.get("path", [""])[0])}
    if path == "/api/line-source" and method == "POST":
        return 200, {"ok": True, **git_ops.line_source(_repo_from(data, query), data)}
    if path == "/api/history-search" and method == "POST":
        return 200, {"ok": True, **git_ops.search_history(_repo_from(data, query), data.get("path"), data.get("term"))}
    if path == "/api/line-history" and method == "GET":
        args = [query.get(key, [""])[0] for key in ("path", "hash", "start", "end")]
        return 200, {"ok": True, **git_ops.line_history(_repo_from(data, query), *args)}
    if path == "/api/file-version" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, "text": git_ops.history_text(repo, query.get("blob", [""])[0])}
    if path == "/api/file" and method == "GET":
        repo = _repo_from(data, query)
        rel = (query.get("path") or [None])[0]
        return 200, {"ok": True, **git_ops.read_file(repo, rel)}
    if path == "/api/text-window" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.text_window(
            repo,
            (query.get("path") or [None])[0],
            _int_query(query, "offset", 0),
            _int_query(query, "line", 1),
            _int_query(query, "lines", 2000),
        )}
    if path == "/api/text-search" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.text_search(
            repo,
            (query.get("path") or [None])[0],
            (query.get("q") or [None])[0],
            _int_query(query, "max_results", 200),
        )}
    if path == "/api/search" and method == "GET":
        repo = _repo_from(data, query)
        untracked = (query.get("untracked") or ["1"])[0].lower() not in ("0", "false", "no")
        return 200, {"ok": True, **git_ops.search_repo(
            repo,
            (query.get("q") or [""])[0],
            case_sensitive=_flag({}, query, "case"),
            whole_word=_flag({}, query, "word"),
            regex=_flag({}, query, "regex"),
            include=(query.get("include") or [""])[0],
            exclude=(query.get("exclude") or [""])[0],
            untracked=untracked,
            max_matches=_int_query(query, "max", 500),
        )}
    if path == "/api/save" and method == "POST":
        repo = _repo_from(data, query)
        if "expectedSha" not in data:
            raise ApiError(428, "version_required", "旧版编辑器无法安全保存，请先复制未保存内容再刷新页面")
        return 200, {"ok": True, **git_ops.save_file(
            repo, data.get("path"), data.get("text", ""), expected_sha=data["expectedSha"])}
    if path == "/api/stage" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stage_paths(
            repo, data.get("paths") or [], data.get("mode", "stage"),
            _flag(data, query, "merge_moves"),
        )}
    if path == "/api/resolve-conflict" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.mark_conflicts_resolved(
            repo, data.get("paths") or [], bool(data.get("resolved", True)),
        )}
    if path == "/api/stat" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stat_docs(repo, data.get("docs") or [], preview=data.get("preview") is True)}
    if path == "/api/baselines" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, "baselines": git_ops.baselines(repo, data.get("docs") or [])}
    if path == "/api/file-create" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.create_file(repo, data.get("path"), data.get("text", ""))}
    if path == "/api/file-copy" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.copy_path(repo, data.get("src"), data.get("dest"))}
    if path == "/api/dir-create" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.create_dir(repo, data.get("path"))}
    if path in ("/api/delete-snapshot", "/api/file-delete", "/api/dir-delete") and method == "POST":
        repo = _repo_from(data, query)
        paths = data.get("paths", [data.get("path")])
        if path == "/api/delete-snapshot":
            return 200, {"ok": True, "snapshot": git_ops.delete_snapshot(repo, paths, data.get("directory") is True)}
        if not data.get("confirm"):
            raise ApiError(400, "confirm_required", "删除需要确认")
        if not data.get("expected"):
            raise ApiError(428, "version_required", "缺少删除前的文件版本，请刷新页面后重试")
        return 200, {"ok": True, **git_ops.delete_paths(
            repo, paths, path == "/api/dir-delete", expected=data["expected"])}
    if path == "/api/file-rename" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.rename_file(repo, data.get("old"), data.get("new"))}
    if path == "/api/refs" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.refs(repo)}
    if path == "/api/index-restore" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, "history": git_ops.restore_index(repo, data.get("path"), data.get("history"))}
    if path == "/api/git-block" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.git_block(
            repo, data.get("path"), data.get("action"), data.get("from_line"),
            data.get("to_line"), data.get("n_lines"), data.get("text", ""),
            data.get("base_from"), data.get("base_to"),
            data.get("other_from"), data.get("other_to"),
            ranges=data.get("ranges"), expected=data.get("expected"),
        )}
    if path == "/api/commit-snapshot" and method == "GET":
        return 200, {"ok": True, "snapshot": commit_message.snapshot(_repo_from(data, query))}
    if path == "/api/commit" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **commit_message.commit(repo, data.get("message", ""), data.get("plan"), data.get("expected"))}
    if path == "/api/commit-message" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **commit_message.generate(repo, data.get("split") is True, str(data.get("token", "")),
                                                          expected=data.get("expected"), ids=data.get("ids"),
                                                          refine=data.get("refine") is True, model=data.get("model", "astra-low"))}
    if path == "/api/commit-message/cancel" and method == "POST":
        return 200, {"ok": True, **commit_message.cancel(_repo_from(data, query), str(data.get("token", "")))}
    if path == "/api/push" and method == "POST":
        repo = _repo_from(data, query)
        if data.get("expectedHead"):
            snap = commit_message.snapshot(repo)
            if snap["head"] != data["expectedHead"] or snap["branch"] != "refs/heads/" + data.get("branch", ""):
                raise ApiError(409, "head_changed", "提交后分支或 HEAD 已变化，已停止自动推送。")
        return 200, {"ok": True, **git_ops.push(
            repo, data.get("remote") or "origin", data.get("branch"), data.get("dest"),
        )}
    if path == "/api/pull" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.pull(repo, data.get("remote") or "origin", data.get("branch"))}
    if path == "/api/fetch" and method == "POST":
        repo = _repo_from(data, query)
        if data.get("automatic"):
            return 200, {"ok": True, **shared_state.auto_fetch(repo, data, git_ops.fetch)}
        return 200, {"ok": True, **git_ops.fetch(repo, data.get("remote") or "origin")}
    if path == "/api/branches" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.branches(repo, _flag(data, query, "merge_moves"))}
    if path == "/api/stashes" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stash_list(repo)}
    if path == "/api/stash" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stash_detail(repo, (query.get("ref") or [""])[0])}
    if path == "/api/stash-diff" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stash_diff(
            repo, (query.get("ref") or [""])[0], (query.get("path") or [""])[0],
            source=query.get("source") == ["1"],
        )}
    if path == "/api/stash" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stash_push(
            repo, data.get("message"), bool(data.get("include_untracked")), data.get("paths"),
        )}
    if path == "/api/stash-apply" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stash_apply(repo, data.get("ref"), bool(data.get("pop")), expected=data.get("hash"))}
    if path == "/api/stash-drop" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.stash_drop(repo, data.get("ref"), expected=data.get("hash"))}
    if path == "/api/checkout" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.checkout(repo, data.get("branch"))}
    if path == "/api/set-upstream" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.set_upstream(
            repo, data.get("branch"), data.get("upstream"),
        )}
    if path == "/api/branch" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.create_branch(repo, data.get("name"), data.get("at"))}
    if path == "/api/branch-delete" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.delete_branch(
            repo, data.get("name"), bool(data.get("force")),
        )}
    if path == "/api/tag-delete" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.delete_tag(repo, data.get("name"))}
    if path == "/api/tag-detail" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.tag_detail(repo, (query.get("name") or [""])[0])}
    if path == "/api/remote-tag-detail" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.remote_tag_detail(
            repo, (query.get("remote") or [""])[0], (query.get("name") or [""])[0],
        )}
    if path == "/api/remote-tags" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.remote_tags(repo)}
    if path == "/api/tags-sync" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.sync_tags(repo)}
    if path == "/api/remotes-with-commit" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.remotes_with_commit(
            repo, (query.get("commit") or [""])[0],
        )}
    if path == "/api/tag-push" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.push_tag(
            repo, data.get("remote"), data.get("name"),
        )}
    if path == "/api/tag-fetch" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.fetch_tag(
            repo, data.get("remote"), data.get("name"),
        )}
    if path == "/api/remote-tag-delete" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.delete_remote_tag(
            repo, data.get("remote"), data.get("name"),
        )}
    if path == "/api/remote-branch-delete" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.delete_remote_branch(
            repo, data.get("remote"), data.get("branch"),
        )}
    if path == "/api/merge" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.merge(repo, data.get("branch"))}
    if path == "/api/merge-abort" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.merge_abort(repo)}
    if path == "/api/reset-snapshot" and method == "GET":
        return 200, {"ok": True, "snapshot": git_ops.reset_snapshot(_repo_from(data, query))}
    if path == "/api/reset" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.reset(
            repo, data.get("commit"), data.get("mode"), bool(data.get("confirm")),
            expected=data.get("expected"),
        )}
    if path == "/api/tag" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.create_tag(
            repo, data.get("name"), data.get("commit"), data.get("message"),
        )}
    if path == "/api/tag-edit" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.edit_tag(
            repo, data.get("name"), data.get("new_name"), data.get("message"),
        )}
    if path == "/api/tag-edit-remote" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.edit_remote_tag(
            repo, data.get("remote"), data.get("name"), data.get("new_name"),
            data.get("message"), data.get("expected_sha"),
        )}
    if path == "/api/tag-edit-sync" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.edit_tag_sync(
            repo, data.get("name"), data.get("new_name"), data.get("message"),
        )}
    if path == "/api/log" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.log(
            repo,
            skip=int((query.get("skip") or ["0"])[0]),
            limit=int((query.get("limit") or ["50"])[0]),
            q=(query.get("q") or [""])[0],
            branch=(query.get("branch") or [""])[0],
            path=(query.get("path") or [""])[0],
            follow=(query.get("follow") or ["1"])[0] != "0",
        )}
    if path == "/api/commit" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.commit_detail(repo, (query.get("hash") or [""])[0])}
    if path == "/api/commit-diff" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.commit_diff(
            repo, (query.get("hash") or [""])[0], (query.get("path") or [""])[0],
        )}
    if path == "/api/hunks" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.file_hunks(
            repo, (query.get("path") or [""])[0], (query.get("mode") or ["unstaged"])[0],
            (query.get("old_path") or [None])[0], source=query.get("source") == ["1"],
        )}
    if path == "/api/commit-hunks" and method == "GET":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.commit_hunks(
            repo, (query.get("hash") or [""])[0], (query.get("path") or [""])[0],
            (query.get("old_path") or [None])[0], source=query.get("source") == ["1"],
        )}
    if path == "/api/git-edit" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.git_edit_lines(
            repo, data.get("path"), data.get("action"),
            data.get("old_lines") or [], data.get("new_lines") or [],
            ranges=data.get("ranges"), expected=data.get("expected"),
        )}
    if path == "/api/discard-snapshot" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, "snapshot": git_ops.discard_snapshot(
            repo, data.get("paths"), _flag(data, query, "merge_moves"))}
    if path == "/api/discard" and method == "POST":
        repo = _repo_from(data, query)
        if not data.get("confirm"):
            raise ApiError(400, "confirm_required", "丢弃改动需要确认")
        return 200, {"ok": True, **git_ops.discard_paths(
            repo, data.get("paths") or [], _flag(data, query, "merge_moves"),
            expected=data.get("expected"),
        )}
    if path == "/api/open-folder" and method == "POST":
        repo = _repo_from(data, query)
        return 200, {"ok": True, **git_ops.open_folder(repo, data.get("path"))}
    if path == "/api/pick-folder" and method == "POST":
        return 200, {"ok": True, "path": folder_picker.pick_folder(data.get("initial"))}
    raise ApiError(404, "not_found", f"没有这个接口：{method} {path}")


class Handler(BaseHTTPRequestHandler):
    server_version = "git-web/0.1"

    def log_message(self, fmt, *args):
        if sys.stderr is not None:
            sys.stderr.write("[git-web] " + self.command + " " + self.path.split("?",1)[0] + "\n")

    def _send(self, status: int, body: bytes, ctype: str = "application/json; charset=utf-8", headers: dict | None = None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def _send_json(self, status: int, obj: dict):
        self._send(status, _json_bytes(obj))

    def _send_error(self, exc: ApiError):
        payload = {"ok": False, "code": exc.code, "error": exc.message}
        if getattr(exc, "detail", ""):
            payload["detail"] = exc.detail
        self._send_json(exc.status, payload)

    def _serve_blob(self, query: dict):
        repo = _repo_from({}, query)
        rel = (query.get("path") or [None])[0]
        side = (query.get("side") or [None])[0]
        mode = (query.get("mode") or [None])[0]
        commit_hash = (query.get("hash") or [None])[0]
        data, ctype = git_ops.read_blob(
            repo, rel, side or "", mode=mode, commit_hash=commit_hash,
            old_rel=(query.get("old_path") or [None])[0],
            stash_ref=(query.get("stash") or [None])[0],
        )
        headers = {"X-Content-Type-Options": "nosniff"}
        if ctype == "image/svg+xml":
            headers["Content-Security-Policy"] = (
                "sandbox; default-src 'none'; style-src 'unsafe-inline'"
            )
        self._send(200, data, ctype, headers)

    def _serve_static(self, path: str) -> bool:
        if path == "/":
            target = WEB_ROOT / "index.html"
        elif path.startswith("/web/"):
            target = WEB_ROOT / unquote(path[len("/web/"):])
        elif path.startswith("/vendor/"):
            target = WEB_ROOT / "vendor" / unquote(path[len("/vendor/"):])
        else:
            return False
        try:
            target = target.resolve()
            target.relative_to(WEB_ROOT.resolve())
        except (OSError, ValueError):
            self._send_json(400, {"ok": False, "code": "bad_path", "error": "静态路径越界"})
            return True
        if not target.exists() or not target.is_file():
            self._send_json(404, {"ok": False, "code": "not_found", "error": "文件不存在"})
            return True
        ctype = {
            ".html": "text/html; charset=utf-8",
            ".js": "text/javascript; charset=utf-8",
            ".css": "text/css; charset=utf-8",
            ".json": "application/json; charset=utf-8",
            ".png": "image/png",
            ".svg": "image/svg+xml",
            ".ico": "image/x-icon",
        }.get(target.suffix.lower(), "application/octet-stream")
        self._send(200, target.read_bytes(), ctype)
        return True

    def _local_request(self):
        host = self.headers.get("Host","")
        port = self.server.server_port
        origin = self.headers.get("Origin")
        if host not in (f"127.0.0.1:{port}",f"localhost:{port}") or (
                origin and origin!="http://"+host) or self.headers.get("Sec-Fetch-Site")=="cross-site":
            self._send_json(403,{"ok":False,"error":"仅限本机同源请求"})
            return False
        return True

    def do_GET(self):
        if not self._local_request():
            return
        path, query = _split_path(self.path)
        try:
            if path == "/api/blob":
                self._serve_blob(query)
                return
            if path.startswith("/api/"):
                status, payload = api_dispatch("GET", path, query, {})
                self._send_json(status, payload)
                return
            if self._serve_static(path):
                return
            self._send_json(404, {"ok": False, "code": "not_found", "error": "没有这个页面"})
        except ApiError as exc:
            self._send_error(exc)
        except Exception:
            traceback.print_exc()
            self._send_json(500, {"ok": False, "code": "internal", "error": "服务内部错误"})

    def do_POST(self):
        if not self._local_request():
            return
        path, query = _split_path(self.path)
        if path == "/api/copy-paths" and self.headers.get("Origin") != "http://" + self.headers.get("Host", ""):
            self._send_json(403, {"ok": False, "error": "仅限本机页面复制路径"})
            return
        try:
            if not path.startswith("/api/"):
                self._send_json(404, {"ok": False, "code": "not_found", "error": "没有这个接口"})
                return
            data = _read_body(self)
            status, payload = api_dispatch("POST", path, query, data)
            self._send_json(status, payload)
        except ApiError as exc:
            self._send_error(exc)
        except Exception:
            traceback.print_exc()
            self._send_json(500, {"ok": False, "code": "internal", "error": "服务内部错误"})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self):
        # HTTPServer.server_bind() does a reverse DNS lookup on macOS (VPN /
        # mDNS can block it for tens of seconds).  The capsule only waits a
        # few seconds for the personal git-web service, so bind without it.
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


def main() -> int:
    parser = argparse.ArgumentParser(description="git-web local Git workbench")
    parser.add_argument("--port", type=int, default=int(os.environ.get("GIT_WEB_PORT", "8777")))
    args = parser.parse_args()
    try:
        httpd = Server(("127.0.0.1", args.port), Handler)
    except OSError as exc:
        print(f"git-web: 端口 {args.port} 无法监听：{exc}", file=sys.stderr)
        return 1
    print(f"git-web: http://127.0.0.1:{args.port}/", flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
