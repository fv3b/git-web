"""Git operations for git-web.

All commands use argv arrays with shell=False. The functions here are the only
place that talks to git; the HTTP layer only validates and shapes JSON.
"""
from __future__ import annotations

import difflib
import threading
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import uuid
from collections import OrderedDict
from pathlib import Path

from paths import ApiError, resolve_file, resolve_path, run_git_bytes, run_git_text, run_git_text_status

BINARY_PROBE = 8000
MAX_TEXT_BYTES = 4 * 1024 * 1024
TEXT_LINE_MAX_BYTES = 4096
TEXT_LINE_SKIP_MAX_BYTES = 1024 * 1024
TEXT_WINDOW_MAX_BYTES = 4 * 1024 * 1024
TEXT_WINDOW_MAX_LINES = 5000
TEXT_SEARCH_MAX_BYTES = 32 * 1024 * 1024
CONFLICT_CODES = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}
EMPTY_BLOB = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
TEXT_SEARCH_MAX_LINES = 2_000_000
TEXT_SEARCH_MAX_RESULTS = 200
MAX_BLOB_BYTES = 20 * 1024 * 1024
LFS_POINTER_PREFIX = b"version https://git-lfs.github.com/spec/v1"
IMAGE_EXTS = {
    ".png", ".apng", ".jpg", ".jpeg", ".jfif", ".gif", ".webp", ".bmp", ".ico", ".avif",
}
IMAGE_MIME_BY_EXT = {
    ".png": "image/png", ".apng": "image/png",
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jfif": "image/jpeg",
    ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
    ".ico": "image/x-icon", ".avif": "image/avif",
}
SVG_MIME = "image/svg+xml"
PDF_MIME = "application/pdf"


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str | None:
    if not path.exists() or not path.is_file():
        return None
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _looks_binary(data: bytes) -> bool:
    return b"\x00" in data[:BINARY_PROBE]


def _parse_status(repo: Path) -> list[dict]:
    raw = run_git_text(repo, ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"])
    tokens = raw.split("\0")
    out: list[dict] = []
    i = 0
    while i < len(tokens):
        item = tokens[i]
        i += 1
        if not item or len(item) < 4:
            continue
        xy = item[:2]
        path = item[3:]
        old_path = None
        if "R" in xy or "C" in xy:
            if i < len(tokens):
                old_path = tokens[i]
                i += 1
        out.append({"xy": xy, "path": path, "old_path": old_path})
    return out


def _rel_path(value: str | None) -> str:
    raw = str(value or "")
    return (raw.replace("\\", "/") if os.name == "nt" else raw).strip("/")


def _git_dir(repo: Path) -> Path:
    try:
        return Path(run_git_text(repo, ["rev-parse", "--absolute-git-dir"]).strip())
    except ApiError:
        return repo / ".git"


def _load_move_pairs(repo: Path) -> list[dict]:
    path = _git_dir(repo) / MOVE_REGISTRY
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    if not isinstance(data, list):
        return []
    out: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for item in data:
        if not isinstance(item, dict):
            continue
        old = _rel_path(item.get("old"))
        new = _rel_path(item.get("new"))
        if not old or not new or old == new:
            continue
        key = (old, new)
        if key in seen:
            continue
        seen.add(key)
        out.append({"old": old, "new": new})
        if len(out) >= MAX_MOVE_PAIRS:
            break
    return out


def _save_move_pairs(repo: Path, pairs: list[dict]) -> None:
    path = _git_dir(repo) / MOVE_REGISTRY
    if not pairs:
        try:
            path.unlink()
        except OSError:
            pass
        return
    payload = json.dumps(pairs[:MAX_MOVE_PAIRS], ensure_ascii=False, indent=0).encode("utf-8")
    _atomic_write(path, payload)


def _load_resolved(repo: Path) -> dict[str, str | None]:
    path = _git_dir(repo) / RESOLVED_REGISTRY
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    if not isinstance(data, list):
        return {}
    out: dict[str, str | None] = {}
    for item in data:
        if not isinstance(item, dict):
            continue
        rel = _rel_path(item.get("path"))
        if not rel:
            continue
        sha = item.get("sha")
        out[rel] = sha if isinstance(sha, str) and sha else None
    return out


def _save_resolved(repo: Path, items: dict[str, str | None]) -> None:
    path = _git_dir(repo) / RESOLVED_REGISTRY
    rows = [{"path": rel, "sha": sha} for rel, sha in sorted(items.items())]
    if not rows:
        try:
            path.unlink()
        except OSError:
            pass
        return
    payload = json.dumps(rows, ensure_ascii=False, indent=0).encode("utf-8")
    _atomic_write(path, payload)


def _resolved_paths(repo: Path, unmerged: set[str] | None = None) -> set[str]:
    """Paths the user marked resolved but has not staged yet.

    A mark is only valid while the path is still unmerged and the worktree
    bytes did not change after the mark; editing the file clears it.
    """
    stored = _load_resolved(repo)
    if not stored:
        return set()
    if unmerged is None:
        unmerged = {
            e["path"] for e in _parse_status(repo) if e["xy"] in CONFLICT_CODES
        }
    out: set[str] = set()
    for rel, sha in stored.items():
        if rel not in unmerged:
            continue
        try:
            path = resolve_file(repo, rel, must_exist=False)
        except ApiError:
            continue
        if _sha256_file(path) != sha:
            continue
        out.add(rel)
    return out


def _forget_resolved(repo: Path, paths: list[str]) -> None:
    if not paths:
        return
    items = _load_resolved(repo)
    changed = False
    for rel in paths:
        if rel in items:
            items.pop(rel, None)
            changed = True
    if changed:
        _save_resolved(repo, items)


def mark_conflicts_resolved(repo: Path, paths: list[str], resolved: bool = True) -> dict:
    if not paths:
        raise ApiError(400, "no_paths", "没有要标记的文件")
    items = _load_resolved(repo)
    for rel in paths:
        path = resolve_file(repo, rel, must_exist=False)
        if resolved:
            if not _is_unmerged(repo, rel):
                raise ApiError(409, "not_conflicted", f"不是未合并文件：{rel}")
            items[rel] = _sha256_file(path)
        else:
            items.pop(rel, None)
    _save_resolved(repo, items)
    return {
        "paths": list(paths),
        "resolved": sorted(p for p in paths if p in items),
        "marked": resolved,
    }


def _active_move_pairs(repo: Path, entries: list[dict] | None = None) -> list[dict]:
    """Pairs still visible as an unstaged old deletion + untracked new path."""
    entries = _parse_status(repo) if entries is None else entries
    by_path = {e["path"]: e["xy"] for e in entries}
    renamed = {(e["old_path"], e["path"]) for e in entries if e["old_path"]}
    pairs = _load_move_pairs(repo)
    active = [
        p for p in pairs
        if (p["old"], p["new"]) in renamed
        or (
            p["old"] in by_path and p["new"] in by_path
            and "D" in by_path[p["old"]]
            and (by_path[p["new"]] == "??" or by_path[p["new"]].startswith("A"))
        )
    ]
    if active != pairs:
        _save_move_pairs(repo, active)
    return active


def _tracked_path(repo: Path, rel: str) -> bool:
    try:
        run_git_text(repo, ["ls-files", "--error-unmatch", "--", rel])
        return True
    except ApiError:
        return False


def _record_move(repo: Path, old: str, new: str, is_dir: bool = False) -> None:
    old = _rel_path(old)
    new = _rel_path(new)
    if not old or not new or old == new:
        return
    pairs = _load_move_pairs(repo)
    if is_dir:
        for pair in pairs:
            if pair["new"].startswith(old + "/"):
                pair["new"] = new + pair["new"][len(old):]
        try:
            raw = run_git_text(repo, ["ls-files", "-z", "--", old.rstrip("/") + "/"])
            for rel in raw.split("\0"):
                if not rel:
                    continue
                pairs.append({"old": rel, "new": new + rel[len(old):]})
        except ApiError:
            pass
    elif _tracked_path(repo, old):
        # Moving a tracked path (committed or staged) starts a new pair and
        # replaces any stale chain that used to end at this path.
        pairs = [p for p in pairs if p["new"] != old]
        pairs.append({"old": old, "new": new})
    else:
        for pair in pairs:
            if pair["new"] == old:
                pair["new"] = new
    out: list[dict] = []
    seen: set[tuple[str, str]] = set()
    for pair in pairs:
        key = (pair["old"], pair["new"])
        if pair["old"] == pair["new"] or key in seen:
            continue
        seen.add(key)
        out.append(pair)
    _save_move_pairs(repo, out[:MAX_MOVE_PAIRS])


def _status_code(xy: str) -> str:
    if xy in CONFLICT_CODES:
        return "C"
    if xy == "??":
        return "U"
    for ch in xy:
        if ch in "MADRCU":
            return "R" if ch == "C" else ch
    return ""


def _is_unmerged(repo: Path, rel: str) -> bool:
    """True while Git still has higher-stage entries for this path."""
    raw = run_git_text(repo, ["ls-files", "-u", "-z", "--", rel])
    return bool([p for p in raw.split("\0") if p])


def _conflict_base_spec(repo: Path, rel: str) -> str | None:
    """Best display baseline for an unmerged path.

    The right comparison depends on the conflict shape:
    - added on one side only: compare with an empty file, so it reads as new
    - deleted on one side: compare with the merge base, so the surviving
      side's edits are visible
    - both modified/added: prefer our side (stage 2), which is what HEAD and
      the working file started from.
    """
    xy = ""
    for e in _parse_status(repo):
        if e["path"] == rel and e["xy"] in CONFLICT_CODES:
            xy = e["xy"]
            break
    if xy in ("AU", "UA"):
        return EMPTY_BLOB
    order = (":1:", ":2:", ":3:", "HEAD:") if xy in ("DU", "UD", "DD") else (":2:", ":3:", ":1:", "HEAD:")
    for prefix in order:
        spec = prefix + rel
        if _rev_blob_id(repo, spec) is not None:
            return spec
    return None


def _move_merge_map(entries: list[dict], pairs: list[dict]) -> tuple[dict[str, str], set[str]]:
    by_path = {e["path"]: e["xy"] for e in entries}
    merged: dict[str, str] = {}
    hidden: set[str] = set()
    for pair in pairs:
        old, new = pair["old"], pair["new"]
        if by_path.get(old) == " D" and by_path.get(new) == "??":
            merged[new] = old
            hidden.add(old)
    return merged, hidden


def _sync_counts(repo: Path, branch: str, detached: bool) -> dict:
    upstream = ""
    configured = False
    if not detached and branch not in ("", "(empty)"):
        try:
            upstream = run_git_text(
                repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]
            ).strip()
            configured = bool(upstream)
        except ApiError:
            upstream = ""
    if not upstream and not detached and branch not in ("", "(empty)"):
        try:
            remotes = [x.strip() for x in run_git_text(repo, ["remote"]).splitlines() if x.strip()]
        except ApiError:
            remotes = []
        remotes.sort(key=lambda x: 0 if x == "origin" else 1)
        for remote in remotes:
            ref = f"refs/remotes/{remote}/{branch}"
            try:
                run_git_text(repo, ["rev-parse", "--verify", "--quiet", ref])
            except ApiError:
                continue
            upstream = f"{remote}/{branch}"
            break
    ahead = behind = 0
    if upstream:
        try:
            counts = run_git_text(
                repo, ["rev-list", "--left-right", "--count", f"HEAD...{upstream}"]
            ).split()
            if len(counts) == 2:
                ahead, behind = int(counts[0]), int(counts[1])
        except (ApiError, ValueError):
            pass
    return {
        "upstream": upstream,
        "upstream_configured": configured,
        "ahead": ahead,
        "behind": behind,
    }


def status(repo: Path, merge_moves: bool = False) -> dict:
    entries = _parse_status(repo)
    pairs = _active_move_pairs(repo, entries)
    merged, hidden = _move_merge_map(entries, pairs) if merge_moves else ({}, set())
    staged: list[dict] = []
    unstaged: list[dict] = []
    conflicts: list[str] = []
    for e in entries:
        xy = e["xy"]
        if e["path"] in hidden:
            continue
        if e["path"] in merged:
            unstaged.append({
                "path": e["path"], "status": "R",
                "old_path": merged[e["path"]], "merged": True,
            })
            continue
        if xy in CONFLICT_CODES:
            conflicts.append(e["path"])
            continue
        if xy == "??":
            unstaged.append({"path": e["path"], "status": "U"})
            continue
        x, y = xy[0], xy[1]
        if x not in (" ", "?"):
            item = {"path": e["path"], "status": _status_code(xy)}
            if e["old_path"]:
                item["old_path"] = e["old_path"]
            staged.append(item)
        if y not in (" ", "?"):
            item = {"path": e["path"], "status": _status_code(xy)}
            if e["old_path"]:
                item["old_path"] = e["old_path"]
            unstaged.append(item)
    branch = ""
    detached = False
    try:
        branch = run_git_text(repo, ["symbolic-ref", "--short", "-q", "HEAD"]).strip()
    except ApiError:
        pass
    if not branch:
        detached = True
        try:
            branch = run_git_text(repo, ["rev-parse", "--short", "HEAD"]).strip()
        except ApiError:
            branch = "(empty)"
    sync = _sync_counts(repo, branch, detached)
    unmerged = {e["path"] for e in entries if e["xy"] in CONFLICT_CODES}
    resolved = _resolved_paths(repo, unmerged)
    return {
        "branch": branch,
        "detached": detached,
        **sync,
        "staged": staged,
        "unstaged": unstaged,
        "conflicts": conflicts,
        "resolved_conflicts": [p for p in conflicts if p in resolved],
    }


def init_repo(raw_path: str | None) -> dict:
    if not raw_path or not str(raw_path).strip():
        raise ApiError(400, "path_required", "缺少目录路径")
    p = Path(str(raw_path)).expanduser()
    if not p.exists():
        raise ApiError(404, "path_not_found", f"路径不存在：{p}")
    if not p.is_dir():
        raise ApiError(400, "not_a_dir", f"不是目录：{p}")
    p = p.resolve()
    if p.parent == p:
        raise ApiError(400, "refuse_root", "不能在磁盘根目录创建仓库")
    try:
        top = run_git_text(p, ["rev-parse", "--show-toplevel"]).strip()
        root = Path(top).resolve()
        return {"path": str(root), "initialized": False, "existing": True}
    except ApiError:
        pass
    try:
        is_bare = run_git_text(p, ["rev-parse", "--is-bare-repository"]).strip() == "true"
    except ApiError:
        is_bare = False
    if is_bare:
        raise ApiError(400, "bare_repo", "这是 bare 仓库，不能直接编辑工作树")
    try:
        run_git_text(p, ["init", "-b", "main"])
    except ApiError as exc:
        raise ApiError(400, "init_failed", f"初始化失败：{exc.message}") from exc
    return {"path": str(p), "initialized": True, "branch": "main"}


def repo_info(repo: Path, merge_moves: bool = False) -> dict:
    st = status(repo, merge_moves)
    try:
        head = run_git_text(repo, ["rev-parse", "HEAD"]).strip()
    except ApiError:
        head = ""
    try:
        remotes = [line for line in run_git_text(repo, ["remote"]).splitlines() if line.strip()]
    except ApiError:
        remotes = []
    remote_urls = []
    for name in remotes:
        try:
            url = run_git_text(repo, ["remote", "get-url", name]).strip()
        except ApiError:
            url = ""
        remote_urls.append({"name": name, "url": url})
    return {
        "root": str(repo),
        "name": repo.name,
        "head": head,
        "branch": st["branch"],
        "detached": st["detached"],
        "ahead": st["ahead"],
        "behind": st["behind"],
        "upstream": st["upstream"],
        "upstream_configured": st["upstream_configured"],
        "dirty": bool(st["staged"] or st["unstaged"] or st["conflicts"]),
        "dirty_count": len({e["path"] for e in st["staged"] + st["unstaged"]} | set(st["conflicts"])),
        "remotes": remotes,
        "remote_urls": remote_urls,
        "staged_count": len(st["staged"]),
        "unstaged_count": len(st["unstaged"]),
        "conflicts": st["conflicts"],
        "resolved_conflicts": st.get("resolved_conflicts", []),
    }


def _is_hidden(rel: str, path: Path) -> bool:
    if any(part.startswith(".") for part in rel.split("/")):
        return True
    if os.name == "nt":
        try:
            attrs = path.stat().st_file_attributes
            return bool(attrs & stat.FILE_ATTRIBUTE_HIDDEN)
        except (OSError, AttributeError):
            return False
    return False


def _ignored_paths(repo: Path) -> set[str]:
    try:
        raw = run_git_text(repo, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])
        return {p for p in raw.split("\0") if p}
    except ApiError:
        return set()


MAX_TREE_IGNORED = 2000
MAX_TREE_DIRS = 500
MAX_MOVE_PAIRS = 1000
MOVE_REGISTRY = "git-web-moves.json"
RESOLVED_REGISTRY = "git-web-resolved.json"


class TreeResult(list):
    def __init__(self, rows, ignored_truncated: bool = False, dirs: list[str] | None = None):
        super().__init__(rows)
        self.ignored_truncated = ignored_truncated
        self.dirs = dirs or []


def _untracked_dirs(repo: Path, include_hidden: bool = False) -> list[str]:
    """Directories that have no tracked files, including empty folders.

    `git ls-files --others --directory` collapses a whole untracked directory
    into one entry, so walk below each root to recover nested/empty folders.
    """
    try:
        raw = run_git_text(repo, [
            "ls-files", "--others", "--exclude-standard", "--directory", "-z",
        ])
    except ApiError:
        return []
    roots = [p.rstrip("/") for p in raw.split("\0") if p]
    root_path = repo.resolve()
    out: list[str] = []
    seen: set[str] = set()

    def walk(base: Path) -> bool:
        try:
            base.resolve().relative_to(root_path)
        except (OSError, ValueError):
            return True
        for dirpath, dirnames, _files in os.walk(base):
            dirnames[:] = [
                name for name in dirnames
                if name != ".git" and (include_hidden or not name.startswith("."))
            ]
            path = Path(dirpath)
            try:
                rel = path.relative_to(repo).as_posix()
            except ValueError:
                continue
            if not rel or (not include_hidden and any(p.startswith(".") for p in rel.split("/"))):
                continue
            if rel not in seen:
                seen.add(rel)
                out.append(rel)
                if len(out) >= MAX_TREE_DIRS:
                    return False
        return True

    for root in roots:
        if not root:
            continue
        if not include_hidden and any(part.startswith(".") for part in root.split("/")):
            continue
        base = repo.joinpath(*root.split("/"))
        if base.is_dir() and not walk(base):
            break
    return out


def tree(repo: Path, include_hidden: bool = False, include_ignored: bool = False,
         merge_moves: bool = False) -> list[dict]:
    try:
        raw = run_git_text(repo, ["ls-files", "-z"])
        tracked = [p for p in raw.split("\0") if p]
    except ApiError:
        tracked = []
    entries = _parse_status(repo)
    st = {e["path"]: e["xy"] for e in entries}
    resolved = _resolved_paths(repo, {e["path"] for e in entries if e["xy"] in CONFLICT_CODES})
    rename_old = {e["path"]: e["old_path"] for e in entries if e["old_path"]}
    merged: dict[str, str] = {}
    hidden: set[str] = set()
    if merge_moves:
        merged, hidden = _move_merge_map(entries, _active_move_pairs(repo, entries))
    ignored = _ignored_paths(repo) if include_ignored else set()
    paths = (set(tracked) | set(st.keys()) | ignored) - hidden
    out: list[dict] = []
    ignored_shown = 0
    ignored_truncated = False
    for rel in sorted(paths):
        path = repo.joinpath(*rel.split("/"))
        if not include_hidden and _is_hidden(rel, path):
            continue
        is_ignored = rel in ignored
        if is_ignored:
            ignored_shown += 1
            if ignored_shown > MAX_TREE_IGNORED:
                ignored_truncated = True
                continue
        size = 0
        binary = False
        probe = b""
        if not is_ignored and path.exists() and path.is_file():
            size = path.stat().st_size
            try:
                with path.open("rb") as f:
                    probe = f.read(BINARY_PROBE)
                    binary = _looks_binary(probe)
            except OSError:
                pass
        kind = kind_for_path(rel)
        if _is_lfs_pointer(probe):
            kind = "lfs"
        large_text = bool(not binary and size > MAX_TEXT_BYTES and kind in (None, "svg"))
        xy = st.get(rel)
        old_path = merged.get(rel) or rename_old.get(rel)
        status = "R" if old_path and (rel in merged or _status_code(xy) == "R") else ("I" if is_ignored else (_status_code(xy) if xy else ""))
        row = {
            "path": rel,
            "type": "file",
            "status": status,
            "exists": path.exists(),
            "ignored": is_ignored,
            "binary": binary,
            "kind": kind,
            "large_text": large_text,
            "size": size,
        }
        if old_path:
            row["old_path"] = old_path
        if status == "C":
            row["resolved"] = rel in resolved
        out.append(row)
    return TreeResult(out, ignored_truncated, _untracked_dirs(repo, include_hidden))


def _deleted_snapshot(repo: Path, rel: str) -> tuple[str, bytes, int]:
    """Content still available for a path that is gone from the worktree.

    Prefer the index because an unstaged deletion leaves the last staged
    version there; after a staged deletion only HEAD still has it.  An
    unmerged path has no stage-0 entry, so fall back to its conflict stages.
    """
    specs = [("index", f":{rel}")]
    if _is_unmerged(repo, rel):
        specs += [
            ("ours", f":2:{rel}"),
            ("theirs", f":3:{rel}"),
            ("base", f":1:{rel}"),
        ]
    specs.append(("head", f"HEAD:{rel}"))
    for source, spec in specs:
        size = _git_blob_size(repo, spec)
        if size is None:
            continue
        if size > MAX_TEXT_BYTES:
            return source, b"", size
        data = _git_blob_bytes(repo, spec)
        if data is not None:
            return source, data, size
    raise ApiError(404, "file_not_found", f"文件不存在：{rel}")


def file_history(repo: Path, rel: str) -> list[dict]:
    if resolve_file(repo, rel, must_exist=False).is_dir():
        raise ApiError(400, "not_a_file", "请选择文件")
    code, _ = run_git_text_status(repo, ["rev-parse", "--verify", "-q", "HEAD"], ok_codes=(0, 1))
    if code:
        return []
    # Raw records carry both blob IDs even across a rename. NUL keeps paths literal.
    raw = run_git_text(repo, ["--literal-pathspecs", "log", "--follow", "-M", "--raw",
                              "--no-abbrev", "--no-color", "--no-notes", "--no-show-signature", "-z",
                              "--format=%H%x00%an%x00%aI%x00%s", "--", rel], timeout=120)
    fields = iter(raw.split("\0"))
    versions = []
    commit = next(fields, "")
    while commit:
        author, date, subject = next(fields), next(fields), next(fields)
        record = next(fields, "")
        while record.lstrip().startswith(":"):
            _, mode, old, new, status = record.split()
            previous_path = next(fields)
            path = next(fields) if status.startswith(("R", "C")) else previous_path
            if path == rel:
                if mode.startswith("100"):
                    versions.append(dict(hash=commit, author=author, date=date, subject=subject,
                                         path=path, old_path=previous_path if previous_path != path else None,
                                         blob=new, previous=old if old.strip("0") else None))
                if status.startswith(("R", "C")):
                    rel = previous_path
            record = next(fields, "")
        commit = record
    return versions


def _patch_blocks(patch: str, *, keep_context: bool = False):
    block = None
    for line in patch.split("\n"):
        match = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
        if match:
            if block:
                yield block
            block = dict(old=int(match[1]), new=int(match[2]), removed=[], added=[])
        elif block and line.startswith(("+", "-")):
            block["added" if line[0] == "+" else "removed"].append(line[1:].rstrip("\r"))
        elif keep_context and block and line.startswith(" "):
            # Reconstruct both sides including the bridge between adjacent hunks.
            # The editor realigns these lines before choosing the visible change.
            for side in ("removed", "added"):
                block[side].append(line[1:].rstrip("\r"))
    if block:
        yield block


def search_history(repo: Path, rel: str, term: str) -> dict:
    resolve_file(repo, rel, must_exist=False)
    if not isinstance(term, str) or not term.strip() or len(term) > 512 or any(c in term for c in "\0\r\n"):
        raise ApiError(400, "bad_term", "请输入不超过 512 字的单行文字")
    literal = re.sub(r'([\\.^$|?*+()[\]{}])', r'\\\1', term)
    patch = run_git_text(repo, ["--literal-pathspecs", "log", "--follow", "--no-color",
                               "--no-ext-diff", "--no-textconv", "--no-notes", "--no-show-signature",
                               "--format=%x00%H", "-U0", "-p", "-G", literal, "--", rel])
    records = []
    for entry in patch.split("\0")[1:]:
        sha, _, body = entry.partition("\n")
        hunks = []
        for block in _patch_blocks(body):
            lines = [prefix + s for prefix, key in (("-", "removed"), ("+", "added"))
                     for s in block[key] if term in s]
            if lines:
                offset = next((i for i, s in enumerate(block["added"]) if term in s), 0)
                hunks.append(dict(line=max(1, block["new"] + offset), lines=lines))
        if hunks:
            records.append(dict(hash=sha.strip(), hunks=hunks))
    return {"records": records}


def _blame_path(value: str) -> str:
    # With core.quotePath=false only control characters, quotes and slashes need unquoting.
    if value.startswith('"'):
        import ast
        return ast.literal_eval(value)
    return value


def line_source(repo: Path, data: dict) -> dict:
    rel, commit, number = data.get("path"), data.get("hash"), data.get("line")
    resolve_file(repo, rel, must_exist=False)
    text = data.get("text")
    if number is not None and (type(number) is not int or not 1 <= number <= 100_000_000):
        raise ApiError(400, "bad_line", "无效行号")
    if commit is not None:
        if not isinstance(commit, str) or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", commit):
            raise ApiError(400, "bad_commit", "无效提交")
        text = None
    elif not isinstance(text, str) or len(text.encode()) > MAX_TEXT_BYTES or "\0" in text:
        raise ApiError(400, "bad_text", "仅支持 4 MiB 以内的文本")
    args = ["-c", "core.quotePath=false", "blame", "--line-porcelain", "-M"]
    if number:
        args += ["-L", f"{number},{number}"]
    args += [commit] if commit else ["--contents", "-"]
    raw = run_git_text(repo, [*args, "--", rel], input_text=text)
    rows = []
    meta = {}
    for line in raw.split("\n"):
        if line.startswith("\t"):
            rows.append(dict(hash=sha if sha.strip("0") else None, author=meta.get("author"),
                             date=meta.get("author-time"), subject=meta.get("summary"),
                             path=_blame_path(meta["filename"]), line=int(origin)))
            content = line[1:].rstrip("\r")
        elif re.match(r"^[0-9a-f]{40,64} ", line):
            sha, origin, *_ = line.split()
            meta = {}
        else:
            key, _, value = line.partition(" ")
            meta[key] = value
    if not number:
        return {"rows": rows}
    if len(rows) != 1:
        raise ApiError(400, "no_source", "此行没有可追溯的内容")
    row = rows[0]
    previous, _, old_path = meta.get("previous", "").partition(" ")
    old_path = _blame_path(old_path)
    row.update(previous=previous or None, oldPath=old_path, content=content)
    if not previous:
        return {**row, "removed": [], "added": [content], "old": 0, "new": row["line"]}
    old_spec = f"{previous}:{old_path}"
    if row["hash"]:
        patch = run_git_text(repo, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", "-U0",
                                    "--inter-hunk-context=3",
                                    old_spec, f"{sha}:{row['path']}", "--"])
        blocks = _patch_blocks(patch, keep_context=True)
    else:
        before = run_git_text(repo, ["cat-file", "blob", old_spec]).splitlines(keepends=True)
        after = text.splitlines(keepends=True)
        def draft_blocks():
            matcher = difflib.SequenceMatcher(None, before, after)
            for group in matcher.get_grouped_opcodes(2):
                changes = [op for op in group if op[0] != "equal"]
                _, i, _, j, _ = changes[0]
                _, _, k, _, l = changes[-1]
                yield dict(old=i+1, new=j+1, removed=[s.rstrip("\r\n") for s in before[i:k]],
                           added=[s.rstrip("\r\n") for s in after[j:l]])
        blocks = draft_blocks()
    for block in blocks:
        index = row["line"] - block["new"]
        if 0 <= index < len(block["added"]) and block["added"][index] == content:
            return {**row, **block}
    raise ApiError(409, "unknown_source", "未能核实对应的修改块，请搜索历史内容")


def line_history(repo: Path, rel: str, commit: str, start: str, end: str) -> dict:
    resolve_file(repo, rel, must_exist=False)
    if (not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", commit)
            or not all(re.fullmatch(r"[1-9][0-9]{0,8}", n) for n in (start, end))
            or int(start) > int(end)):
        raise ApiError(400, "invalid_range", "请选择有效的提交和行范围")
    # -L emits only the traced ranges, including their changing line numbers.
    raw = run_git_text(repo, ["log", "--no-color", "--no-ext-diff", "--no-textconv",
                              "--no-show-signature", "--no-notes", "--format=%x00%H",
                              "-L", f"{start},{end}:{rel}", commit])
    records = []
    for entry in raw.split("\0")[1:]:
        sha, _, patch = entry.partition("\n")
        hunks = []
        for line in patch.split("\n"):
            match = re.match(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
            if match:
                hunks.append({"line": max(1, int(match[1])), "lines": []})
            elif hunks and line.startswith(("+", "-", " ")):
                hunks[-1]["lines"].append(line.rstrip("\r"))
        if hunks:
            records.append({"hash": sha.strip(), "hunks": hunks})
    return {"records": records}


def history_text(repo: Path, blob: str) -> str:
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", blob):
        raise ApiError(400, "invalid_blob", "无效的版本")
    size = _git_blob_size(repo, blob)
    if size is None or run_git_text(repo, ["cat-file", "-t", blob]).strip() != "blob":
        raise ApiError(404, "missing_blob", "找不到该文件版本")
    if size > MAX_TEXT_BYTES:
        raise ApiError(413, "large_blob", "此版本超过 4 MiB，无法预览")
    data = run_git_bytes(repo, ["cat-file", "blob", blob])
    if _looks_binary(data) or _is_lfs_pointer(data):
        raise ApiError(400, "binary_blob", "不支持预览二进制文件或 LFS 指针")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ApiError(400, "invalid_encoding", "此版本不是 UTF-8 文本") from exc


def _editable_text(data: bytes) -> str:
    if b"\0" in data:
        raise ApiError(415, "binary_text", "二进制文件不能作为文本修改")
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ApiError(415, "invalid_encoding", "文件不是有效的 UTF-8 文本，已阻止文本编辑。仍可整文件暂存。") from exc


def read_file(repo: Path, rel: str) -> dict:
    path = resolve_file(repo, rel, must_exist=False)
    if path.exists() and not path.is_file():
        raise ApiError(400, "not_a_file", f"不是文件：{rel}")
    if not path.exists():
        source, data, size = _deleted_snapshot(repo, rel)
        kind = kind_for_path(rel)
        if size > MAX_TEXT_BYTES:
            return {
                "path": rel,
                "text": None,
                "binary": True,
                "large_text": False,
                "kind": kind,
                "mime": _mime_for_kind(kind, rel),
                "size": size,
                "mtime_ns": None,
                "sha": None,
                "deleted": True,
                "source": source,
            }
        binary = _looks_binary(data)
        text = None if binary else _editable_text(data)
        if _is_lfs_pointer(data):
            kind = "lfs"
        return {
            "path": rel,
            "text": text,
            "binary": binary,
            "large_text": False,
            "kind": kind,
            "mime": _mime_for_kind(kind, rel),
            "size": len(data),
            "mtime_ns": None,
            "sha": None,
            "deleted": True,
            "source": source,
        }
    st = path.stat()
    size = st.st_size
    kind = kind_for_path(rel)
    if size > MAX_TEXT_BYTES:
        try:
            with path.open("rb") as f:
                probe = f.read(BINARY_PROBE)
        except OSError:
            probe = b""
        binary = _looks_binary(probe)
        if _is_lfs_pointer(probe):
            kind = "lfs"
        large_text = (not binary) and kind in (None, "svg")
        return {
            "path": rel,
            "text": None,
            "binary": True,
            "large_text": large_text,
            "kind": kind,
            "mime": _mime_for_kind(kind, rel),
            "size": size,
            "mtime_ns": st.st_mtime_ns,
            "sha": None,
            "deleted": False,
            "source": "worktree",
        }
    data = path.read_bytes()
    binary = _looks_binary(data)
    text = None if binary else _editable_text(data)
    if _is_lfs_pointer(data):
        kind = "lfs"
    return {
        "path": rel,
        "text": text,
        "binary": binary,
        "large_text": False,
        "kind": kind,
        "mime": _mime_for_kind(kind, rel),
        "size": len(data),
        "mtime_ns": st.st_mtime_ns,
        "sha": _sha256_bytes(data),
        "deleted": False,
        "source": "worktree",
    }


def _read_limited_line(f, max_skip: int = TEXT_LINE_SKIP_MAX_BYTES) -> dict | None:
    """Read one line, capping a single line's bytes; skip the rest of huge lines."""
    start = f.tell()
    raw = f.readline(TEXT_LINE_MAX_BYTES)
    if not raw:
        return None
    truncated = not raw.endswith(b"\n")
    incomplete = False
    skipped = 0
    if truncated:
        while True:
            more = f.readline(TEXT_LINE_MAX_BYTES)
            if not more:
                break
            skipped += len(more)
            if more.endswith(b"\n"):
                break
            if skipped >= max_skip:
                incomplete = True
                break
    return {
        "text": raw.decode("utf-8", errors="replace").rstrip("\r\n"),
        "offset": start,
        "truncated": truncated,
        "incomplete": incomplete,
    }


def _reject_binary_text(repo: Path, rel: str, path: Path) -> None:
    try:
        with path.open("rb") as f:
            probe = f.read(BINARY_PROBE)
    except OSError as exc:
        raise ApiError(404, "file_not_found", "文件不存在") from exc
    if _looks_binary(probe):
        raise ApiError(400, "not_text", "这不是文本文件")


def text_window(repo: Path, rel: str | None, offset: int = 0,
                line: int = 1, lines: int = 2000) -> dict:
    if not rel:
        raise ApiError(400, "path_required", "缺少文件路径")
    path = resolve_file(repo, rel, must_exist=True)
    _reject_binary_text(repo, rel, path)
    size = path.stat().st_size
    try:
        offset = int(offset)
        line = max(1, int(line))
        lines = max(1, min(int(lines), TEXT_WINDOW_MAX_LINES))
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "bad_window", "offset/line/lines 必须是整数") from exc
    if offset < 0 or offset > size:
        raise ApiError(400, "bad_window", "offset 越界")
    out: list[dict] = []
    next_line = line
    truncated_lines = 0
    limit_reached = False
    with path.open("rb") as f:
        f.seek(offset)
        for _ in range(lines):
            item = _read_limited_line(f)
            if item is None:
                break
            out.append({"n": next_line, "text": item["text"]})
            if item["truncated"]:
                truncated_lines += 1
            next_line += 1
            if item["incomplete"] or f.tell() - offset > TEXT_WINDOW_MAX_BYTES:
                limit_reached = True
                break
        next_offset = f.tell()
    return {
        "path": rel,
        "size": size,
        "start_line": line,
        "start_offset": offset,
        "lines": out,
        "next_line": next_line,
        "next_offset": next_offset,
        "eof": len(out) < lines and not limit_reached,
        "limit_reached": limit_reached,
        "truncated_lines": truncated_lines,
    }


def text_search(repo: Path, rel: str | None, q: str | None,
                max_results: int = TEXT_SEARCH_MAX_RESULTS) -> dict:
    if not rel:
        raise ApiError(400, "path_required", "缺少文件路径")
    query = (q or "").strip()
    if not query:
        raise ApiError(400, "query_required", "缺少搜索词")
    path = resolve_file(repo, rel, must_exist=True)
    _reject_binary_text(repo, rel, path)
    try:
        max_results = max(1, min(int(max_results), TEXT_SEARCH_MAX_RESULTS))
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "bad_search", "max_results 必须是整数") from exc
    size = path.stat().st_size
    needle = query.lower()
    results: list[dict] = []
    scanned_bytes = 0
    scanned_lines = 0
    truncated = False
    with path.open("rb") as f:
        line_no = 1
        while True:
            item = _read_limited_line(f)
            if item is None:
                break
            scanned_bytes = f.tell()
            scanned_lines = line_no
            text = item["text"]
            if needle in text.lower():
                results.append({
                    "line": line_no,
                    "offset": item["offset"],
                    "text": text[:300],
                    "truncated": item["truncated"],
                })
                if len(results) >= max_results:
                    truncated = True
                    break
            if item["incomplete"]:
                truncated = True
                break
            if scanned_bytes > TEXT_SEARCH_MAX_BYTES or line_no >= TEXT_SEARCH_MAX_LINES:
                truncated = True
                break
            line_no += 1
    return {
        "path": rel,
        "q": query,
        "size": size,
        "results": results,
        "scanned_bytes": scanned_bytes,
        "scanned_lines": scanned_lines,
        "truncated": truncated,
    }


def _search_globs(value: str | None) -> list[str]:
    return [item.strip() for item in re.split(r"[\n,]+", value or "") if item.strip()]


def _search_pathspecs(include: str | None, exclude: str | None) -> list[str]:
    out: list[str] = []
    for pattern in _search_globs(include):
        if "/" not in pattern and not pattern.startswith("**/"):
            pattern = "**/" + pattern
        out.append(f":(glob){pattern}")
    for pattern in _search_globs(exclude):
        if "/" not in pattern and not pattern.startswith("**/"):
            pattern = "**/" + pattern
        out.append(f":(exclude,glob){pattern}")
    return out


def search_repo(
    repo: Path,
    q: str | None,
    *,
    case_sensitive: bool = False,
    whole_word: bool = False,
    regex: bool = False,
    include: str | None = "",
    exclude: str | None = "",
    untracked: bool = True,
    max_matches: int = 500,
    max_files: int = 200,
) -> dict:
    query = str(q or "")
    if not query:
        raise ApiError(400, "query_required", "请输入搜索内容")
    if len(query) > 500:
        raise ApiError(400, "query_too_long", "搜索内容太长（最多 500 字符）")
    try:
        max_matches = max(1, min(int(max_matches), 1000))
        max_files = max(1, min(int(max_files), 500))
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "bad_search", "结果上限必须是整数") from exc

    args = ["grep", "-n", "-I", "--column", "-z"]
    if untracked:
        args.append("--untracked")
    if not case_sensitive:
        args.append("-i")
    if whole_word:
        args.append("-w")
    args.append("-P" if regex else "-F")
    args += ["--max-count", "50", "-e", query, "--"]
    args += _search_pathspecs(include, exclude)

    try:
        code, raw = run_git_text_status(repo, args, timeout=20, ok_codes=(0, 1))
    except ApiError as exc:
        if regex:
            raise ApiError(400, "bad_regex", "正则表达式无效，或这个 Git 不支持当前正则。", exc.message) from exc
        raise
    if code == 1 or not raw:
        return {"files": [], "total": 0, "truncated": False, "query": query}

    parts = raw.splitlines()
    files: dict[str, dict] = {}
    total = 0
    truncated = False
    for record in parts:
        if not record:
            continue
        fields = record.split("\0")
        if len(fields) < 4:
            continue
        path = fields[0]
        line_raw = fields[1]
        col_raw = fields[2]
        text = "\0".join(fields[3:])
        if not path:
            continue
        try:
            line_no = int(line_raw)
            column = int(col_raw)
        except (TypeError, ValueError):
            continue
        if path not in files:
            if len(files) >= max_files:
                truncated = True
                break
            files[path] = {"path": path, "matches": []}
        bucket = files[path]
        if len(bucket["matches"]) >= 50:
            continue
        line_text = text.rstrip("\r\n")
        col0 = max(0, column - 1)
        start = max(0, col0 - 80)
        end = min(len(line_text), col0 + 160)
        prefix = "…" if start > 0 else ""
        suffix = "…" if end < len(line_text) else ""
        snippet = prefix + line_text[start:end] + suffix
        match_start = len(prefix) + (col0 - start)
        bucket["matches"].append({
            "line": line_no,
            "column": column,
            "text": snippet,
            "match_start": max(0, match_start),
            "match_len": 0 if regex else len(query),
        })
        total += 1
        if total >= max_matches:
            truncated = True
            break

    out = [files[key] for key in sorted(files)]
    return {"files": out, "total": total, "truncated": truncated, "query": query}


def copy_path(repo: Path, src: str | None, dest: str | None) -> dict:
    source = resolve_path(repo, src, must_exist=True)
    target = resolve_path(repo, dest, must_exist=False)
    if target.exists():
        raise ApiError(409, "path_exists", f"目标已存在：{target.relative_to(repo).as_posix()}")
    if source.is_dir():
        try:
            if target == source or source in target.parents:
                raise ApiError(400, "bad_dest", "不能把文件夹复制到它自己里面")
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copytree(source, target)
            kind = "dir"
        except ApiError:
            raise
        except OSError as exc:
            raise ApiError(400, "copy_failed", f"复制文件夹失败：{exc}") from exc
    else:
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
            kind = "file"
        except OSError as exc:
            raise ApiError(400, "copy_failed", f"复制文件失败：{exc}") from exc
    return {"path": target.relative_to(repo).as_posix(), "kind": kind}


_save_lock = threading.Lock()
_unchecked = object()


def _atomic_write(path: Path, data: bytes, *, expected_sha=_unchecked) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = path.stat().st_mode & 0o7777 if path.exists() else None
    fd, tmp = tempfile.mkstemp(prefix=".git-web-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if mode is not None:
            os.chmod(tmp, mode)
        with _save_lock:
            if expected_sha is not _unchecked and _sha256_file(path) != expected_sha:
                raise ApiError(409, "disk_changed", "磁盘版本已变化，请重新审阅")
            os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def save_file(repo: Path, rel: str, text: str, *, expected_sha: str | None) -> dict:
    path = resolve_file(repo, rel, must_exist=False)
    if path.exists() and not path.is_file():
        raise ApiError(400, "not_a_file", f"不是文件：{rel}")
    restored = not path.exists()
    if restored:
        # An open tab may still hold a deleted file's Git snapshot.  Saving it
        # recreates the same path; this does not touch the index.
        _, original, size = _deleted_snapshot(repo, rel)
        if size > MAX_TEXT_BYTES:
            raise ApiError(413, "large_blob", "无法从编辑器覆盖大文件")
        _editable_text(original)
    else:
        _editable_text(path.read_bytes())
    data = text.encode("utf-8")
    if not restored and expected_sha is not None:
        import local_history
        local_history.capture(repo, "save", [rel], expected=expected_sha)
    _atomic_write(path, data, expected_sha=expected_sha)
    _forget_resolved(repo, [rel])
    return {
        "path": rel,
        "size": len(data),
        "mtime_ns": path.stat().st_mtime_ns,
        "sha": _sha256_bytes(data),
        "restored": restored,
    }


def _index_hashes(repo: Path, paths: list[str] | None = None) -> dict[str, str]:
    try:
        args = ["ls-files", "-s", "-z"]
        if paths and sum(len(p) + 4 for p in paths) < 10000:
            args = ["--literal-pathspecs", *args, "--", *paths]
        raw = run_git_text(repo, args)
    except ApiError:
        return {}
    out: dict[str, str] = {}
    for item in raw.split("\0"):
        if not item:
            continue
        try:
            head, path = item.split("\t", 1)
            parts = head.split()
            if len(parts) >= 3 and parts[2] == "0":
                out[path] = parts[1]
        except ValueError:
            continue
    return out


def stat_docs(repo: Path, rels: list[str], *, preview: bool = False) -> dict:
    stats: dict[str, dict] = {}
    for rel in rels:
        try:
            path = resolve_file(repo, rel, must_exist=False)
        except ApiError:
            stats[rel] = {"sha": None, "size": None, "mtime_ns": None, "error": "bad_path"}
            continue
        if not path.exists() or not path.is_file():
            stats[rel] = {"sha": None, "size": None, "mtime_ns": None}
            continue
        st = path.stat()
        if preview:
            # 差异预览轮询不反复读大文件。时间戳用字符串保留纳秒精度。
            stats[rel] = {"size": st.st_size, "mtime_ns": str(st.st_mtime_ns), "ino": str(st.st_ino)}
        else:
            stats[rel] = {"sha": _sha256_file(path), "size": st.st_size, "mtime_ns": st.st_mtime_ns}
    try:
        head = run_git_text(repo, ["rev-parse", "HEAD"]).strip()
    except ApiError:
        head = ""
    index = _index_hashes(repo, rels if preview else None)
    return {"stats": stats, "git": {"head": head, "index": {rel: index.get(rel) for rel in rels}}}


def _show(repo: Path, spec: str) -> str | None:
    if spec == EMPTY_BLOB:
        return ""
    try:
        data = run_git_bytes(repo, ["show", spec])
    except ApiError:
        return None
    return _editable_text(data)


def _git_blob_size(repo: Path, spec: str) -> int | None:
    """Size in bytes of a blob-ish revision such as ``HEAD:path`` or ``:path``."""
    if spec == EMPTY_BLOB:
        return 0
    try:
        raw = run_git_text(repo, ["cat-file", "-s", spec]).strip()
        return int(raw) if raw.isdigit() else None
    except (ApiError, ValueError):
        return None


def _work_size(path: Path) -> int | None:
    try:
        return path.stat().st_size if path.is_file() else None
    except OSError:
        return None


def kind_for_path(rel: str) -> str | None:
    ext = Path(rel).suffix.lower()
    if ext in IMAGE_EXTS:
        return "image"
    if ext == ".svg":
        return "svg"
    if ext == ".pdf":
        return "pdf"
    return None


def _looks_like_svg(data: bytes) -> bool:
    head = data[:2048].decode("utf-8", errors="ignore").lstrip("\ufeff \t\r\n")
    if head.startswith("<?xml"):
        end = head.find("?>")
        if end >= 0:
            head = head[end + 2:].lstrip()
    return head.startswith("<svg") or "<svg" in head[:200]


def mime_for_data(data: bytes, rel: str) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"GIF87a") or data.startswith(b"GIF89a"):
        return "image/gif"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"BM"):
        return "image/bmp"
    if data.startswith(b"\x00\x00\x01\x00"):
        return "image/x-icon"
    if b"ftypavif" in data[:32] or b"ftypavis" in data[:32]:
        return "image/avif"
    if _looks_like_svg(data):
        return SVG_MIME
    if data.startswith(b"%PDF-"):
        return PDF_MIME
    ext = Path(rel).suffix.lower()
    return IMAGE_MIME_BY_EXT.get(ext, "application/octet-stream")


def _is_lfs_pointer(data: bytes | None) -> bool:
    if not data:
        return False
    if data.startswith(b"\xef\xbb\xbf"):
        data = data[3:]
    return data.startswith(LFS_POINTER_PREFIX)


def _git_blob_bytes(repo: Path, spec: str) -> bytes | None:
    if spec == EMPTY_BLOB:
        return b""
    try:
        return run_git_bytes(repo, ["cat-file", "blob", spec])
    except ApiError:
        return None


def _side_is_lfs(repo: Path, spec: str | None, size: int | None,
                 path: Path | None = None) -> bool:
    if size is None or size > 1024:
        return False
    try:
        data = path.read_bytes() if path is not None else _git_blob_bytes(repo, spec or "")
    except OSError:
        return False
    return _is_lfs_pointer(data)


def _rev_blob_id(repo: Path, spec: str) -> str | None:
    try:
        return run_git_text(repo, ["rev-parse", "--verify", spec]).strip() or None
    except ApiError:
        return None


def _commit_parents(repo: Path, commit_hash: str) -> list[str]:
    if not re.fullmatch(r"[0-9a-fA-F]{4,40}", commit_hash or ""):
        raise ApiError(400, "bad_commit", "提交号格式不对")
    raw = run_git_text(repo, ["rev-list", "--parents", "-n", "1", commit_hash])
    return raw.split()[1:]


def _commit_old_parent(repo: Path, commit_hash: str, rel: str) -> str | None:
    parents = _commit_parents(repo, commit_hash)
    if not parents:
        return None
    new_id = _rev_blob_id(repo, f"{commit_hash}:{rel}")
    for parent in parents:
        if _rev_blob_id(repo, f"{parent}:{rel}") != new_id:
            return parent
    return parents[0]


def _blob_ref(repo: Path, rel: str, side: str, *,
              mode: str | None, commit_hash: str | None,
              old_rel: str | None = None, stash_ref: str | None = None) -> tuple[str, str | None]:
    if side not in ("old", "new"):
        raise ApiError(400, "bad_side", "side 只能是 old 或 new")
    if sum(bool(x) for x in (mode, commit_hash, stash_ref)) != 1:
        raise ApiError(400, "bad_blob_request", "mode、hash、stash 必须三选一")
    if stash_ref:
        ref = _stash_read_ref(stash_ref)
        if side == "old":
            return ("git", f"{ref}^1:{_rel_path(old_rel) or rel}")
        new_spec = f"{ref}:{rel}"
        if _rev_blob_id(repo, new_spec) is not None:
            return ("git", new_spec)
        return ("git", f"{ref}^3:{rel}")
    if mode:
        if mode not in ("unstaged", "staged", "all"):
            raise ApiError(400, "bad_mode", "mode 只能是 unstaged/staged/all")
        old = _rel_path(old_rel) or rel
        if mode == "all":
            return ("worktree", None) if side == "new" else ("git", f"HEAD:{old}")
        if mode == "unstaged":
            if side == "new":
                return ("worktree", None)
            spec = f":{old}"
            if _rev_blob_id(repo, spec) is None and _is_unmerged(repo, old):
                spec = _conflict_base_spec(repo, old) or spec
            return ("git", spec)
        if side == "old":
            return ("git", f"HEAD:{old}")
        spec = f":{rel}"
        if _rev_blob_id(repo, spec) is None and _is_unmerged(repo, rel):
            spec = _conflict_base_spec(repo, rel) or spec
        return ("git", spec)
    parents = _commit_parents(repo, commit_hash or "")
    if side == "new":
        return ("git", f"{commit_hash}:{rel}")
    old_parent = _commit_old_parent(repo, commit_hash or "", rel)
    if not old_parent:
        raise ApiError(404, "blob_not_found", "这个提交没有父提交")
    return ("git", f"{old_parent}:{_rel_path(old_rel) or rel}")


def read_blob(repo: Path, rel: str | None, side: str, *,
              mode: str | None = None, commit_hash: str | None = None,
              old_rel: str | None = None, stash_ref: str | None = None) -> tuple[bytes, str]:
    if not rel or not str(rel).strip():
        raise ApiError(400, "path_required", "缺少文件路径")
    rel = str(rel)
    resolve_file(repo, rel, must_exist=False)
    source, spec = _blob_ref(
        repo, rel, side, mode=mode, commit_hash=commit_hash, old_rel=old_rel,
        stash_ref=stash_ref,
    )
    if source == "worktree":
        path = resolve_file(repo, rel, must_exist=False)
        if not path.exists():
            # A deleted file can still be previewed from its last Git snapshot.
            spec = f":{rel}"
            if _rev_blob_id(repo, spec) is None and _is_unmerged(repo, rel):
                spec = _conflict_base_spec(repo, rel) or spec
            if _rev_blob_id(repo, spec) is None:
                spec = f"HEAD:{rel}"
            source, spec = "git", spec
        else:
            size = _work_size(path)
            if size is None:
                raise ApiError(404, "blob_not_found", "文件不存在")
            if size > MAX_BLOB_BYTES:
                raise ApiError(413, "blob_too_large", "图片超过 20 MB")
            data = path.read_bytes()
            return data, mime_for_data(data, rel)
    sha = _rev_blob_id(repo, spec or "")
    if not sha:
        if spec == EMPTY_BLOB:
            return b"", mime_for_data(b"", rel)
        raise ApiError(404, "blob_not_found", "找不到这个文件版本")
    size = _git_blob_size(repo, sha)
    if size is None:
        raise ApiError(404, "blob_not_found", "找不到这个文件版本")
    if size > MAX_BLOB_BYTES:
        raise ApiError(413, "blob_too_large", "图片超过 20 MB")
    data = _git_blob_bytes(repo, sha)
    if data is None:
        raise ApiError(404, "blob_not_found", "找不到这个文件版本")
    return data, mime_for_data(data, rel)


def baselines(repo: Path, rels: list[str]) -> dict:
    index = _index_hashes(repo)
    out: dict[str, dict] = {}
    for rel in rels:
        head = _show(repo, f"HEAD:{rel}")
        idx = _show(repo, f":{rel}")
        conflict = _is_unmerged(repo, rel)
        # An unmerged path has no stage-0 entry.  For display, use the
        # conflict-shape baseline so markers show as a local diff instead of
        # the whole file looking newly added.
        if conflict and idx is None:
            base_spec = _conflict_base_spec(repo, rel)
            idx = _show(repo, base_spec) if base_spec else None
        try:
            head_sha = run_git_text(repo, ["rev-parse", f"HEAD:{rel}"]).strip()
        except ApiError:
            head_sha = None
        out[rel] = {
            "path": rel,
            "head": _normalize_newlines(head) if head is not None else None,
            "index": _normalize_newlines(idx) if idx is not None else None,
            "head_sha": head_sha,
            "index_sha": index.get(rel),
            "conflict": conflict,
        }
    return out


def stage_paths(repo: Path, paths: list[str], mode: str, merge_moves: bool = False) -> dict:
    if not paths:
        raise ApiError(400, "no_paths", "没有要操作的文件")
    for rel in paths:
        resolve_file(repo, rel, must_exist=False)
    entries = _parse_status(repo)
    unmerged = {e["path"] for e in entries if e["xy"] in CONFLICT_CODES}
    pairs = _active_move_pairs(repo, entries) if merge_moves else []
    if mode == "stage":
        # A merged move is one row but two index operations. Stage both paths.
        targets: list[str] = []
        for rel in paths:
            if rel not in targets:
                targets.append(rel)
            if merge_moves:
                for pair in pairs:
                    if pair["old"] == rel and pair["new"] not in targets:
                        targets.append(pair["new"])
                    elif pair["new"] == rel and pair["old"] not in targets:
                        targets.append(pair["old"])
        resolved = _resolved_paths(repo, unmerged)
        blocked = [rel for rel in targets if rel in unmerged and rel not in resolved]
        if blocked:
            raise ApiError(
                409, "conflict_not_marked",
                "冲突文件要先标记已解决，再单独暂存：" + "、".join(blocked),
            )
        # Only Git may apply configured clean filters to the index. Never
        # decode or rewrite the worktree as a side effect of staging.
        run_git_text(repo, ["add", "--", *targets])
        _forget_resolved(repo, targets)
        paths = targets
    elif mode == "unstage":
        blocked = [rel for rel in paths if rel in unmerged]
        if blocked:
            raise ApiError(
                409, "unmerged_path",
                "冲突文件不能取消暂存；请先解决或还原冲突：" + "、".join(blocked),
            )
        # A staged rename is one row in the UI, but the index holds a deletion
        # plus an addition. In merge mode reset both paths; otherwise keep the
        # raw two-step SourceTree-style behaviour.
        old_paths = {
            e["path"]: e["old_path"]
            for e in entries
            if e["old_path"] and e["xy"][:1] in ("R", "C")
        }
        targets: list[str] = []
        for rel in paths:
            if rel not in targets:
                targets.append(rel)
            if merge_moves:
                old = old_paths.get(rel)
                if old and old not in targets:
                    targets.append(old)
                for pair in pairs:
                    if pair["old"] == rel and pair["new"] not in targets:
                        targets.append(pair["new"])
                    elif pair["new"] == rel and pair["old"] not in targets:
                        targets.append(pair["old"])
        run_git_text(repo, ["reset", "-q", "--", *targets])
        if merge_moves:
            for new, old in old_paths.items():
                if new in targets:
                    _record_move(repo, old, new)
        paths = targets
    else:
        raise ApiError(400, "bad_mode", "mode 只能是 stage 或 unstage")
    return {"paths": paths, "mode": mode}


def create_file(repo: Path, rel: str, text: str = "") -> dict:
    path = resolve_file(repo, rel, must_exist=False)
    if path.exists():
        raise ApiError(409, "file_exists", f"文件已存在：{rel}")
    path.parent.mkdir(parents=True, exist_ok=True)
    _atomic_write(path, text.encode("utf-8"))
    return {"path": rel}


def _force_unlink(path: Path) -> None:
    try:
        path.unlink()
    except PermissionError:
        os.chmod(path, stat.S_IWRITE)
        path.unlink()


def create_dir(repo: Path, rel: str) -> dict:
    if not rel or not str(rel).strip():
        raise ApiError(400, "path_required", "缺少文件夹路径")
    path = resolve_file(repo, rel, must_exist=False)
    if path.exists():
        if path.is_dir():
            raise ApiError(409, "dir_exists", f"文件夹已存在：{rel}")
        raise ApiError(409, "file_exists", f"路径已存在：{rel}")
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise ApiError(400, "mkdir_failed", f"创建文件夹失败：{exc}") from exc
    return {"path": path.relative_to(repo).as_posix()}


def _path_state(path):
    try:
        st = path.lstat()
    except FileNotFoundError:
        return ("missing",)
    if getattr(path, "is_junction", lambda: False)():
        raise ApiError(409, "junction", f"不能递归操作目录联接：{path.name}")
    identity = (st.st_dev, st.st_ino, st.st_mode)
    if stat.S_ISLNK(st.st_mode):
        return ("link", *identity, os.readlink(path))
    if stat.S_ISDIR(st.st_mode):
        return ("dir", *identity)
    if not stat.S_ISREG(st.st_mode):
        raise ApiError(409, "special_file", f"不能操作特殊文件：{path.name}")
    return ("file", *identity, st.st_mtime_ns, _sha256_file(path))


def _path_snapshot(repo, action, entries):
    digest = hashlib.sha256(json.dumps([str(repo), action], sort_keys=True).encode())
    for row in run_git_bytes(repo, ["ls-files", "--stage", "-z"]).split(b"\0"):
        if row and row.split(b"\t", 1)[1].decode("utf-8", "surrogateescape") in entries:
            digest.update(row + b"\0")
    for rel, state in entries.items():
        digest.update(json.dumps([rel, state]).encode())
    return {**_checkout_identity(repo), "state": digest.hexdigest()}


def _delete_plan(repo, paths, directory):
    if (not isinstance(paths, list) or not paths or (directory and len(paths) != 1)
            or not all(isinstance(p, str) and p for p in paths) or len(set(paths)) != len(paths)):
        raise ApiError(400, "delete_paths", "请选择要删除的文件或一个目录")
    entries = {}

    def visit(path, root=False):
        rel = path.relative_to(repo).as_posix()
        state = _path_state(path)
        if state[0] == "missing":
            raise ApiError(409, "delete_changed", f"文件已不存在：{rel}")
        if root and (state[0] == "dir") != directory:
            raise ApiError(400, "not_a_dir" if directory else "not_a_file", f"目标类型不匹配：{rel}")
        if state[0] == "dir":
            for child in sorted(path.iterdir(), key=lambda p: p.name):
                if child.name.casefold() == ".git":
                    raise ApiError(409, "nested_repo", "目录中包含其他 Git 仓库，已停止删除")
                visit(child)
        entries[rel] = state

    for rel in paths:
        path = resolve_path(repo, rel, must_exist=True)
        if path == repo:
            raise ApiError(400, "cannot_delete_root", "不能删除仓库根目录")
        if path.relative_to(repo).as_posix() != rel or path.parent.resolve() != path.parent:
            raise ApiError(409, "ambiguous_path", f"无法准确确认删除路径：{rel}")
        visit(path, root=True)
    snapshot = _path_snapshot(repo, ["delete", directory, paths], entries)
    snapshot["files"] = sum(s[0] != "dir" for s in entries.values())
    return snapshot, entries


def delete_snapshot(repo, paths, directory=False):
    return _delete_plan(repo, paths, directory)[0]


def delete_paths(repo, paths, directory=False, *, expected):
    snapshot, entries = _delete_plan(repo, paths, directory)
    if expected != snapshot:
        raise ApiError(409, "delete_changed", "分支、文件或目录内容已变化，未删除任何文件，请刷新后重新确认")
    result = {"paths": paths, "path": paths[0]}
    import local_history
    local_history.capture(repo, "delete", [p for p,s in entries.items() if s[0] != "dir"], states=entries)
    if directory:
        result["tracked"] = run_git_bytes(repo, ["ls-files", "-z", "--", paths[0]]).count(b"\0")
    # Delete only confirmed names, children first. rmdir refuses a newly
    # populated directory; a second recursive walk would erase new files.
    try:
        for rel, state in entries.items():
            path = repo / rel
            if path.parent.resolve() != path.parent or _path_state(path) != state:
                raise ApiError(409, "delete_changed", f"删除期间「{rel}」发生变化，已停止，请刷新核对")
            if state[0] == "dir":
                path.rmdir()
            else:
                _force_unlink(path)
    except OSError as exc:
        raise ApiError(409, "delete_failed", f"删除已停止，请刷新核对：{exc}") from exc
    return result


def rename_file(repo: Path, old: str, new: str) -> dict:
    src = resolve_file(repo, old, must_exist=False)
    if not src.exists():
        raise ApiError(404, "file_not_found", f"文件或目录不存在：{old}")
    dst = resolve_file(repo, new, must_exist=False)
    if dst.exists():
        raise ApiError(409, "file_exists", f"目标已存在：{new}")
    if src.is_dir() and (dst == src or src in dst.parents):
        raise ApiError(400, "bad_target", "不能把目录移动到自身或子目录里")
    dst.parent.mkdir(parents=True, exist_ok=True)
    is_dir = src.is_dir()
    try:
        shutil.move(str(src), str(dst))
    except OSError as exc:
        raise ApiError(400, "move_failed", f"移动失败：{exc}") from exc
    _record_move(repo, old, new, is_dir)
    return {"old": old, "new": new}


# ---------- block staging (archive semantics) ----------

def git_head_content(repo: Path, rel: str) -> str | None:
    return _show(repo, f"HEAD:{rel}")


def git_index_content(repo: Path, rel: str) -> str | None:
    return _show(repo, f":{rel}")


def git_index_mode(repo: Path, rel: str) -> str:
    entry = _entry(repo, rel)
    return entry[0] if entry else _missing_entry_mode(repo, rel, _head_version(repo))


def _missing_entry_mode(repo, rel, head):
    if not head:
        return "100644"
    row = run_git_bytes(repo, ["--literal-pathspecs", "ls-tree", "-z", head, "--", rel])
    if not row:
        return "100644"
    mode = row.split(b" ", 1)[0].decode("ascii")
    if mode not in ("100644", "100755"):
        raise ApiError(409, "unsupported_entry", "只能按行恢复普通文件")
    return mode


def opcode_hit(j1: int, j2: int, k1: int, k2: int) -> bool:
    if j1 < j2 and k1 < k2:
        return j1 < k2 and k1 < j2
    if j1 == j2 and k1 == k2:
        return j1 == k1
    if j1 == j2:
        return k1 <= j1 <= k2
    return j1 <= k1 <= j2


def rebuild_pick(base_lines: list, other_lines: list, from_line: int, to_line: int,
                 click: str = "other", canvas: str = "base"):
    if from_line < 1 or to_line < from_line:
        raise ValueError("行号参数不合法")
    k1, k2 = from_line - 1, to_line
    sm = difflib.SequenceMatcher(a=base_lines, b=other_lines, autojunk=False)
    out, picked = [], False
    for _tag, i1, i2, j1, j2 in sm.get_opcodes():
        hit = opcode_hit(i1, i2, k1, k2) if click == "base" else opcode_hit(j1, j2, k1, k2)
        if hit:
            out.extend(base_lines[i1:i2] if canvas == "other" else other_lines[j1:j2])
            picked = True
        else:
            out.extend(other_lines[j1:j2] if canvas == "other" else base_lines[i1:i2])
    return "".join(out), picked


_NEWLINE_RE = re.compile(r"\r+\n?")


def _normalize_newlines(text: str) -> str:
    """Collapse every run of CR/LF into one LF.

    Tools on Windows can produce CRCRLF (a CR plus a CRLF).  The old
    ``replace(CRLF, LF).replace(CR, LF)`` turned it into two line breaks,
    doubling every line and making partial staging rewrite the whole file.
    """
    return _NEWLINE_RE.sub("\n", text)


def _uniform_eol(data: bytes) -> str | None:
    breaks = re.findall(rb"\r+\n|\r(?!\n)|\n", data)
    if not breaks:
        return None
    first = breaks[0]
    if all(item == first for item in breaks):
        return first.decode("ascii")
    return None


def _canonical_eol(repo: Path, rel: str) -> str:
    # HEAD is the committed form; keep the index consistent with it.  Falling
    # back to the index/worktree keeps new files in their own style.  A mixed
    # file returns None from _uniform_eol, so try the next source.
    for spec in (f"HEAD:{rel}", f":{rel}"):
        try:
            data = run_git_bytes(repo, ["show", spec])
        except ApiError:
            continue
        eol = _uniform_eol(data)
        if eol:
            return eol
    path = resolve_file(repo, rel, must_exist=False)
    if path.exists() and path.is_file():
        try:
            eol = _uniform_eol(path.read_bytes())
        except OSError:
            eol = None
        if eol:
            return eol
    return "\n"


def _git_normalizes_eol(repo: Path, rel: str) -> bool:
    try:
        autocrlf = run_git_text(repo, ["config", "--get", "core.autocrlf"]).strip().lower()
    except ApiError:
        autocrlf = ""
    if autocrlf in ("true", "input"):
        return True
    try:
        attrs = run_git_text(repo, ["check-attr", "text", "eol", "--", rel])
    except ApiError:
        return False
    for line in attrs.splitlines():
        parts = line.split(":", 2)
        if len(parts) == 3 and parts[2].strip() not in ("unspecified", "unset"):
            return True
    return False


def _index_blob(repo: Path, rel: str, new_text: str, *, raw: bool = False,
                eol: str | None = None) -> str:
    # Write raw bytes; Windows text mode would turn every LF into CRLF.  Use
    # the committed EOL (not the possibly-contaminated index) so a bad index
    # created by an older version gets cleaned up on the next stage.
    if raw:
        payload = new_text
    else:
        if eol is None:
            eol = _canonical_eol(repo, rel)
        text = _normalize_newlines(new_text)
        payload = text.replace("\n", eol) if eol != "\n" else text
    obj = run_git_bytes(
        repo,
        ["hash-object", "-w", f"--path={rel}", "--stdin"],
        input_bytes=payload.encode("utf-8"),
    ).decode("utf-8", errors="replace").strip()
    return obj


def _write_index(repo: Path, rel: str, new_text: str, *, raw: bool = False,
                 eol: str | None = None) -> str:
    obj = _index_blob(repo, rel, new_text, raw=raw, eol=eol)
    mode = git_index_mode(repo, rel)
    run_git_text(repo, ["update-index", "--add", "--cacheinfo", f"{mode},{obj},{rel}"])
    return obj


def git_stage_block(repo: Path, rel: str, work_text: str, from_line: int, to_line: int,
                    n_lines: int) -> str:
    work_lines = _normalize_newlines(work_text).splitlines(keepends=True)
    if len(work_lines) != n_lines:
        raise ApiError(400, "line_count_mismatch", "工作稿行数与服务端不一致，请刷新后重试")
    index_text = _normalize_newlines(git_index_content(repo, rel) or "")
    index_lines = index_text.splitlines(keepends=True)
    new_text, picked = rebuild_pick(index_lines, work_lines, from_line, to_line)
    if not picked:
        raise ApiError(400, "no_block", "没有在这一处找到可暂存的改动，请刷新后重试")
    if new_text == index_text:
        raise ApiError(400, "no_diff", "这一处已在暂存区（没有可暂存的差异）")
    if not new_text:
        raise ApiError(400, "no_block", "这一处没有可暂存的内容")
    eol = _canonical_eol(repo, rel)
    sha = _write_index(repo, rel, new_text, eol=eol)
    return sha


def git_unstage_block(repo: Path, rel: str, from_line: int, to_line: int,
                      n_lines: int) -> str | None:
    index_raw = git_index_content(repo, rel)
    if index_raw is None:
        raise ApiError(400, "nothing_staged", "这个文件没有已暂存的内容")
    index_text = _normalize_newlines(index_raw)
    head_text = git_head_content(repo, rel)
    head_lines = _normalize_newlines(head_text or "").splitlines(keepends=True)
    if len(head_lines) != n_lines:
        raise ApiError(400, "line_count_mismatch", "HEAD 版本行数不一致（HEAD 可能已变），请刷新后重试")
    new_text, picked = rebuild_pick(
        head_lines, index_text.splitlines(keepends=True), from_line, to_line,
        click="base", canvas="other",
    )
    if not picked:
        raise ApiError(400, "no_block", "没有在这一处找到已暂存的内容，请刷新后重试")
    if new_text == index_text:
        raise ApiError(400, "no_diff", "这一处没有已暂存的内容可取消")
    if not new_text and head_text is None:
        try:
            run_git_text(repo, ["rm", "--cached", "--", rel])
        except ApiError:
            run_git_text(repo, ["update-index", "--force-remove", "--", rel])
        return None
    eol = _canonical_eol(repo, rel)
    sha = _write_index(repo, rel, new_text, eol=eol)
    return sha


def _splice_range(value, name: str, total: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "bad_range", f"{name} 不是整数") from exc
    if number < 0 or number > total:
        raise ApiError(400, "bad_range", f"{name} 行范围不合法")
    return number


# Only the server can issue a history handle. Store object references, never
# file bodies. A restore must match the exact path, HEAD and current entry.
_index_history = OrderedDict()
_history_lock = threading.Lock()


def _entry(repo, rel, index_file=None):
    data = run_git_bytes(repo, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", rel],
                         index_file=index_file)
    if not data:
        return None
    mode, oid, stage = data.split(b"\t", 1)[0].decode("ascii").split()
    if data.count(b"\0") != 1 or stage != "0" or mode not in ("100644", "100755"):
        raise ApiError(409, "unsupported_entry", "只支持无冲突的普通文件")
    return mode, oid


def _index_snapshot(repo, rel):
    index = Path(run_git_text(repo, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).strip())
    snapshot = index.read_bytes() if index.exists() else None
    return index, snapshot, _entry(repo, rel), _head_version(repo)


def _head_version(repo):
    return run_git_text_status(repo, ["rev-parse", "--verify", "--quiet", "HEAD"], ok_codes=(0, 1))[1].strip()


def _publish_entry(repo, rel, state, target):
    index, snapshot, before, head = state
    lock = index.with_name(index.name + ".lock")
    # Prepare a private index, then compare and publish under Git's own lock.
    # An unrelated external write during preparation also cancels this edit.
    with tempfile.TemporaryDirectory(dir=index.parent) as tmp:
        draft = Path(tmp) / "index"
        if snapshot is not None:
            draft.write_bytes(snapshot)
        if _entry(repo, rel, draft) != before:
            raise ApiError(409, "stale_diff", "暂存区已经变化，请刷新后重试")
        args = (["--add", "--cacheinfo", f"{target[0]},{target[1]},{rel}"]
                if target else ["--force-remove", "--", rel])
        run_git_bytes(repo, ["update-index", *args], index_file=draft)
        if _entry(repo, rel, draft) != target:
            raise ApiError(409, "entry_mismatch", "暂存条目与目标不一致，未写入")
        try:
            out = lock.open("xb")
        except FileExistsError:
            raise ApiError(409, "index_busy", "Git 正在更新暂存区，请稍后再试")
        try:
            with out:
                if (index.read_bytes() if index.exists() else None) != snapshot or _head_version(repo) != head:
                    raise ApiError(409, "stale_diff", "暂存区或当前提交已经变化，请刷新后重试")
                out.write(draft.read_bytes())
            os.replace(lock, index)
        except BaseException:
            lock.unlink(missing_ok=True)
            raise
    token = uuid.uuid4().hex
    with _history_lock:
        _index_history[token] = (repo, rel, head, target, before)
        if len(_index_history) > 1024:
            _index_history.popitem(last=False)
    return token


def restore_index(repo, rel, token):
    resolve_file(repo, rel, must_exist=False)
    with _history_lock:
        record = _index_history.get(str(token))
    state = _index_snapshot(repo, rel)
    if not record or record[:4] != (repo, rel, state[3], state[2]):
        raise ApiError(409, "stale_history", "暂存历史已过期或文件已变化，未覆盖当前内容")
    target = record[4]
    if target:
        run_git_bytes(repo, ["cat-file", "-e", target[1]])
    return _publish_entry(repo, rel, state, target)


def _splice_index(repo: Path, rel: str, action: str, ranges, text: str,
                  expected=None) -> tuple[str | None, str | None, str | None]:
    """Validate every half-open range against one snapshot, then write once."""
    path = resolve_file(repo, rel, must_exist=False)
    state = _index_snapshot(repo, rel) if expected is not None else None
    index_text = git_index_content(repo, rel)
    head_text = git_head_content(repo, rel)
    if expected is not None:
        if (not isinstance(expected, dict)
                or expected.get("index") != _normalize_newlines(index_text or "")
                or expected.get("head") != _normalize_newlines(head_text or "")):
            raise ApiError(409, "stale_diff", "暂存区或当前提交已经变化，请刷新后重新选择")
    if action == "stage":
        base_text = index_text or ""
        work = _normalize_newlines(text) if text is not None else ""
        other_text = work
    else:
        base_text = head_text or ""
        other_text = index_text or ""
    result = _splice_text(action, base_text, other_text, ranges)
    if expected is not None and "result" in expected and result != expected["result"]:
        raise ApiError(409, "result_mismatch", "实际暂存结果与预览不一致，未写入，请刷新后重试")
    if result == _normalize_newlines(index_text or ""):
        raise ApiError(400, "no_diff", "这一处没有可操作的差异（可能已被处理）")
    if state:
        entry = state[2]
        if ("indexSha" in expected and expected["indexSha"] != (entry[1] if entry else None)):
            raise ApiError(409, "stale_diff", "暂存版本已经变化，请刷新后重试")
        if "work" in expected and expected["work"] != _normalize_newlines(_editable_text(path.read_bytes() if path.is_file() else b"")):
            raise ApiError(409, "stale_diff", "工作区已变化，请刷新后重新选择")
        remove = not result and (head_text is None if action == "unstage" else not path.exists())
        obj = None
        target = None
        if not remove:
            obj = _index_blob(repo, rel, result)
            actual = run_git_bytes(repo, ["cat-file", "blob", obj])
            if actual.replace(b"\r\n", b"\n") != result.encode("utf-8"):
                raise ApiError(409, "filtered_content", "Git 转换后的内容与预览不一致，未更新暂存区，请检查文件属性")
            target = (entry[0] if entry else _missing_entry_mode(repo, rel, state[3]), obj)
        return obj, None, _publish_entry(repo, rel, state, target)
    if action == "unstage" and not result and head_text is None:
        _remove_from_index(repo, rel)
        return None, _sha256_file(path), None
    if action == "stage" and not result and not path.exists():
        _remove_from_index(repo, rel)
        return None, None, None
    eol = _canonical_eol(repo, rel)
    sha = _write_index(repo, rel, result, eol=eol)
    return sha, None, None


def _splice_text(action: str, base_text: str, other_text: str, ranges: list) -> str:
    # CodeMirror counts LF only (not Unicode paragraph separators).
    base = re.findall(r"[^\n]*\n|[^\n]+$", _normalize_newlines(base_text))
    other = re.findall(r"[^\n]*\n|[^\n]+$", _normalize_newlines(other_text))
    if not isinstance(ranges, list) or not ranges:
        raise ApiError(400, "bad_range", "缺少改动范围")
    parts = []
    be = oe = 0
    for item in ranges:
        if not isinstance(item, dict):
            raise ApiError(400, "bad_range", "改动范围格式不正确")
        bs = _splice_range(item.get("a1"), "base_from", len(base))
        os_ = _splice_range(item.get("b1"), "other_from", len(other))
        if bs < be or os_ < oe:
            raise ApiError(400, "bad_range", "改动范围重叠或顺序不正确")
        parts.extend(base[be:bs] if action == "stage" else other[oe:os_])
        be = _splice_range(item.get("a2"), "base_to", len(base))
        oe = _splice_range(item.get("b2"), "other_to", len(other))
        if bs > be or os_ > oe:
            raise ApiError(400, "bad_range", "行范围起止颠倒")
        parts.extend(other[os_:oe] if action == "stage" else base[bs:be])
    parts.extend(base[be:] if action == "stage" else other[oe:])
    # An unterminated final line is valid only at EOF. Checking the assembled
    # sequence also covers dependencies between multiple selected ranges.
    result = "".join(parts)
    if result.count("\n") + int(bool(result) and not result.endswith("\n")) != len(parts):
        raise ApiError(409, "line_boundary", "此操作会拼接两行，请连同依赖的换行和相邻改动一起处理")
    return result


def git_block(repo: Path, rel: str | None, action: str | None, from_line: int | None,
              to_line: int | None, n_lines: int | None, text: str = "",
              base_from=None, base_to=None, other_from=None, other_to=None, *,
              ranges=None, expected=None) -> dict:
    if action not in ("stage", "unstage"):
        raise ApiError(400, "bad_action", "action 只能是 stage 或 unstage")
    if not rel:
        raise ApiError(400, "bad_request", "缺少 path")
    if _is_unmerged(repo, rel):
        raise ApiError(
            409, "unmerged_path",
            "冲突文件不能按块暂存；请编辑后整体标记冲突已解决",
        )
    path = resolve_file(repo, rel, must_exist=False)
    work = _editable_text(path.read_bytes()) if path.is_file() else ""
    if ranges is None and None not in (base_from, base_to, other_from, other_to):
        ranges = [dict(a1=base_from, a2=base_to, b1=other_from, b2=other_to)]
    if ranges is not None:
        obj, work_sha, history = _splice_index(repo, rel, action, ranges, text, expected)
        return {"path": rel, "action": action, "index_sha": obj, "work_sha": work_sha,
                "history": history}
    if from_line is None or to_line is None or n_lines is None:
        raise ApiError(400, "bad_request", "缺少 path/行号/n_lines")
    try:
        from_line, to_line, n_lines = int(from_line), int(to_line), int(n_lines)
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "bad_range", "行号参数不是整数") from exc
    if from_line < 1 or to_line < from_line:
        raise ApiError(400, "bad_range", "行号参数不合法")
    if action == "stage":
        work_text = text if text != "" else _normalize_newlines(work)
        obj = git_stage_block(repo, rel, work_text, from_line, to_line, n_lines)
    else:
        obj = git_unstage_block(repo, rel, from_line, to_line, n_lines)
    path = resolve_file(repo, rel, must_exist=False)
    return {"path": rel, "action": action, "index_sha": obj,
            "work_sha": _sha256_file(path)}


# ---------- commit / remotes / refs ----------

def _add_tag_times(repo: Path, tags: list[dict]) -> None:
    targets = {t.get("commit") or t.get("sha") for t in tags}
    ids = [s for s in targets if s and re.fullmatch(r"[0-9a-f]{40}([0-9a-f]{24})?", s)]
    if not ids:
        return
    try:
        raw = run_git_bytes(repo, [
            "--no-lazy-fetch", "log", "--no-walk=unsorted", "--ignore-missing",
            "--no-show-signature", "--format=%H %ct", "--stdin",
        ], input_bytes=("\n".join(ids) + "\n").encode("ascii"))
    except ApiError:
        return
    times = {sha: int(ts) for sha, ts in (line.split() for line in raw.decode().splitlines())}
    for tag in tags:
        tag["commit_time"] = times.get(tag.get("commit") or tag.get("sha"))


def refs(repo: Path) -> dict:
    try:
        raw = run_git_text(repo, [
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00%(*objectname)%00%(objecttype)%00%(contents:subject)%00%(committerdate:unix)%(*committerdate:unix)",
            "refs/heads", "refs/remotes", "refs/tags",
        ])
    except ApiError:
        return {"local": [], "remote": [], "tags": [], "current": ""}
    local, remote, tags = [], [], []
    current = ""
    for line in raw.splitlines():
        parts = line.split("\0")
        if len(parts) < 5:
            continue
        ref, sha, head, upstream, track = parts[:5]
        peeled = parts[5] if len(parts) > 5 else ""
        objecttype = parts[6] if len(parts) > 6 else ""
        subject = parts[7] if len(parts) > 7 else ""
        if head.strip() == "*":
            current = ref.replace("refs/heads/", "")
        annotated = ref.startswith("refs/tags/") and objecttype == "tag"
        if ref.startswith("refs/tags/") and peeled:
            sha = peeled
        item = {
            "name": ref, "sha": sha, "object_sha": parts[1],
            "upstream": upstream, "track": track,
            "annotated": annotated,
            "message": subject.strip() if annotated else "",
        }
        ahead = re.search(r"ahead (\d+)", track or "")
        behind = re.search(r"behind (\d+)", track or "")
        item["ahead"] = int(ahead.group(1)) if ahead else 0
        item["behind"] = int(behind.group(1)) if behind else 0
        if ref.startswith("refs/heads/"):
            item["name"] = ref[len("refs/heads/"):]
            local.append(item)
        elif ref.startswith("refs/remotes/"):
            item["name"] = ref[len("refs/remotes/"):]
            remote.append(item)
        elif ref.startswith("refs/tags/"):
            item["name"] = ref[len("refs/tags/"):]
            item["commit_time"] = int(parts[8]) if len(parts) > 8 and parts[8] else None
            tags.append(item)
    return {"local": local, "remote": remote, "tags": tags, "current": current}


def branches(repo: Path, merge_moves: bool = False) -> dict:
    data = refs(repo)
    st = status(repo, merge_moves)
    dirty = len({e["path"] for e in st["staged"] + st["unstaged"]} | set(st["conflicts"]))
    data["dirty_count"] = dirty
    for item in data["local"]:
        if item["name"] == data["current"]:
            item["dirty"] = dirty
            item["ahead"] = st["ahead"]
            item["behind"] = st["behind"]
            break
    return data


def checkout(repo: Path, branch: str | None) -> dict:
    if not branch:
        raise ApiError(400, "branch_required", "缺少 branch")
    run_git_text(repo, ["switch", "--", branch])
    return {"branch": branch}


def set_upstream(repo: Path, branch: str | None, upstream: str | None) -> dict:
    if not branch or not str(branch).strip():
        raise ApiError(400, "branch_required", "缺少本地分支")
    if not upstream or not str(upstream).strip():
        raise ApiError(400, "upstream_required", "缺少远程分支")
    branch = str(branch).strip()
    upstream = str(upstream).strip().strip("/")
    try:
        run_git_text(repo, ["rev-parse", "--verify", f"refs/heads/{branch}"])
    except ApiError as exc:
        raise ApiError(404, "branch_not_found", f"本地分支不存在：{branch}") from exc
    try:
        run_git_text(repo, ["rev-parse", "--verify", f"refs/remotes/{upstream}"])
    except ApiError as exc:
        raise ApiError(404, "upstream_not_found", f"远程分支不存在：{upstream}") from exc
    run_git_text(repo, ["branch", f"--set-upstream-to={upstream}", branch])
    return {"branch": branch, "upstream": upstream}


def create_branch(repo: Path, name: str | None, at: str | None = None) -> dict:
    if not name or not name.strip():
        raise ApiError(400, "branch_required", "缺少分支名")
    name = name.strip()
    cmd = ["switch", "-c", name]
    if at:
        cmd.append(run_git_text(repo, ["rev-parse", "--verify", "--end-of-options", at + "^{commit}"]).strip())
    run_git_text(repo, cmd)
    return {"branch": name}


def create_tag(repo: Path, name: str | None, commit: str | None = None,
               message: str | None = None) -> dict:
    if not name or not name.strip():
        raise ApiError(400, "tag_required", "缺少标签名")
    tag = name.strip()
    note = (message or "").strip()
    if note:
        cmd = ["tag", "-a", tag, "-m", note]
    else:
        cmd = ["tag", tag]
    if commit:
        cmd.append(commit)
    run_git_text(repo, cmd)
    return {"tag": tag, "annotated": bool(note)}


def _validate_branch_name(repo: Path, name: str | None, what: str = "分支名") -> str:
    name = str(name or "").strip()
    if not name:
        raise ApiError(400, "branch_required", f"缺少{what}")
    if name.startswith("-"):
        raise ApiError(400, "invalid_branch", f"{what}不合法：{name}")
    try:
        run_git_text(repo, ["check-ref-format", "--branch", name])
    except ApiError as exc:
        raise ApiError(400, "invalid_branch", f"{what}不合法：{name}") from exc
    return name


def _current_branch_or_empty(repo: Path) -> str:
    try:
        return run_git_text(repo, ["symbolic-ref", "--short", "-q", "HEAD"]).strip()
    except ApiError:
        return ""


def _validate_tag_name(repo: Path, name: str | None) -> str:
    name = str(name or "").strip()
    if not name:
        raise ApiError(400, "tag_required", "缺少标签名")
    if name.startswith("-"):
        raise ApiError(400, "invalid_tag", f"标签名不合法：{name}")
    try:
        run_git_text(repo, ["check-ref-format", f"refs/tags/{name}"])
    except ApiError as exc:
        raise ApiError(400, "invalid_tag", f"标签名不合法：{name}") from exc
    return name


def _temp_tag_name() -> str:
    return "git-web-edit-" + uuid.uuid4().hex[:12]


def _tag_ref_info(repo: Path, ref: str) -> dict | None:
    fmt = "%(objecttype)%00%(objectname)%00%(*objectname)%00%(contents)%00%(taggername)%00%(taggerdate:iso-strict)"
    try:
        raw = run_git_text(repo, ["for-each-ref", f"--format={fmt}", ref])
    except ApiError:
        return None
    if not raw.strip():
        return None
    parts = raw.split("\0", 5)
    objecttype = parts[0].strip() if len(parts) > 0 else ""
    sha = parts[1].strip() if len(parts) > 1 else ""
    commit = parts[2].strip() if len(parts) > 2 else ""
    if not commit:
        commit = sha
    annotated = objecttype == "tag"
    message = parts[3].rstrip("\r\n") if annotated and len(parts) > 3 else ""
    tagger = parts[4].strip() if annotated and len(parts) > 4 else ""
    date = parts[5].strip() if annotated and len(parts) > 5 else ""
    return {
        "sha": sha, "commit": commit, "annotated": annotated,
        "message": message, "tagger": tagger, "date": date,
    }


def _tag_info_by_sha(repo: Path, sha: str | None) -> dict | None:
    sha = str(sha or "").strip()
    if not sha:
        return None
    try:
        run_git_text(repo, ["cat-file", "-e", sha])
    except ApiError:
        return None
    temp = _temp_tag_name()
    try:
        run_git_text(repo, ["update-ref", f"refs/tags/{temp}", sha])
        return _tag_ref_info(repo, f"refs/tags/{temp}")
    except ApiError:
        return None
    finally:
        _delete_temp_tag(repo, temp)


def _remote_tags_one(repo: Path, remote: str) -> dict:
    raw = run_git_text(repo, ["ls-remote", "--tags", remote], timeout=20)
    tags: dict[str, dict] = {}
    for line in raw.splitlines():
        if "\t" not in line:
            continue
        sha, ref = line.split("\t", 1)
        if not ref.startswith("refs/tags/"):
            continue
        name = ref[len("refs/tags/"):]
        peeled = name.endswith("^{}")
        if peeled:
            name = name[:-3]
        item = tags.setdefault(name, {})
        if peeled:
            item["commit"] = sha
        else:
            item["sha"] = sha
    return tags


def _fetch_remote_tag_temp(repo: Path, remote: str, name: str) -> str:
    temp = _temp_tag_name()
    try:
        run_git_text(
            repo, ["fetch", remote, f"refs/tags/{name}:refs/tags/{temp}"], timeout=30,
        )
    except ApiError as exc:
        _delete_temp_tag(repo, temp)
        raise ApiError(404, "remote_tag_not_found", f"抓不到远程标签 {remote}/{name}") from exc
    return temp


def _delete_temp_tag(repo: Path, name: str) -> None:
    if not name:
        return
    try:
        run_git_text(repo, ["tag", "-d", name])
    except ApiError:
        pass


def _create_temp_tag(repo: Path, commit: str, message: str) -> tuple[str, dict]:
    temp = _temp_tag_name()
    cmd = ["tag", "-a", temp, "-m", message, commit] if message else ["tag", temp, commit]
    run_git_text(repo, cmd)
    info = _tag_ref_info(repo, f"refs/tags/{temp}")
    if not info:
        _delete_temp_tag(repo, temp)
        raise ApiError(500, "tag_create_failed", "创建新标签对象失败")
    return temp, info


def _push_tag_ref(repo: Path, remote: str, src: str, dest: str,
                  *, force_lease: tuple[str, str] | None = None,
                  delete: str | None = None, atomic: bool = False) -> None:
    args = ["push"]
    if atomic:
        args.append("--atomic")
    if force_lease:
        args.append(f"--force-with-lease=refs/tags/{force_lease[0]}:{force_lease[1]}")
    args.append(remote)
    if src:
        args.append(f"{src}:refs/tags/{dest}")
    if delete:
        args.append(f":refs/tags/{delete}")
    run_git_text(repo, args, timeout=30)


def remote_tag_detail(repo: Path, remote: str | None, name: str | None) -> dict:
    remote = str(remote or "").strip()
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    name = _validate_tag_name(repo, name)
    entry = _remote_tags_one(repo, remote).get(name)
    if not entry:
        raise ApiError(404, "remote_tag_not_found", f"远程标签不存在：{remote}/{name}")
    info = _tag_info_by_sha(repo, entry.get("sha") or "")
    if info:
        return {"name": name, "remote": remote, **info}
    temp = _fetch_remote_tag_temp(repo, remote, name)
    try:
        info = _tag_ref_info(repo, f"refs/tags/{temp}")
    finally:
        _delete_temp_tag(repo, temp)
    if not info:
        raise ApiError(404, "remote_tag_not_found", f"读不到远程标签：{remote}/{name}")
    return {"name": name, "remote": remote, **info}


def _branch_upstream_parts(repo: Path, branch: str) -> tuple[str, str]:
    try:
        remote = run_git_text(repo, ["config", "--get", f"branch.{branch}.remote"]).strip()
        merge = run_git_text(repo, ["config", "--get", f"branch.{branch}.merge"]).strip()
    except ApiError:
        return "", ""
    prefix = "refs/heads/"
    if remote and merge.startswith(prefix):
        return remote, merge[len(prefix):]
    return "", ""


def edit_tag(repo: Path, name: str | None, new_name: str | None,
             message: str | None = None) -> dict:
    name = _validate_tag_name(repo, name)
    target = _validate_tag_name(repo, new_name or name)
    try:
        commit = run_git_text(
            repo, ["rev-parse", "--verify", f"refs/tags/{name}^{{commit}}"],
        ).strip()
    except ApiError as exc:
        raise ApiError(404, "tag_not_found", f"标签不存在：{name}") from exc
    note = (message or "").strip()
    if target != name:
        try:
            run_git_text(repo, ["rev-parse", "--verify", "--quiet", f"refs/tags/{target}"])
        except ApiError:
            pass
        else:
            raise ApiError(409, "tag_exists", f"标签已存在：{target}")
        cmd = ["tag", "-a", target, "-m", note, commit] if note else ["tag", target, commit]
        run_git_text(repo, cmd)
        try:
            run_git_text(repo, ["tag", "-d", name])
        except ApiError:
            try:
                run_git_text(repo, ["tag", "-d", target])
            except ApiError:
                pass
            raise
    else:
        cmd = (["tag", "-f", "-a", name, "-m", note, commit] if note
               else ["tag", "-f", name, commit])
        run_git_text(repo, cmd)
    return {"old_name": name, "name": target, "annotated": bool(note)}


def edit_remote_tag(
    repo: Path, remote: str | None, name: str | None, new_name: str | None,
    message: str | None = None, expected_sha: str | None = None,
) -> dict:
    remote = str(remote or "").strip()
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    name = _validate_tag_name(repo, name)
    target = _validate_tag_name(repo, new_name or name)
    tags = _remote_tags_one(repo, remote)
    entry = tags.get(name)
    if not entry:
        raise ApiError(404, "remote_tag_not_found", f"远程标签不存在：{remote}/{name}")
    old_sha = entry.get("sha") or ""
    old_commit = entry.get("commit") or old_sha
    if expected_sha and expected_sha != old_sha:
        raise ApiError(409, "tag_changed", "远程标签已经变化，请刷新后再编辑。")

    temp = _fetch_remote_tag_temp(repo, remote, name)
    extra_temp = ""
    try:
        old_info = _tag_ref_info(repo, f"refs/tags/{temp}")
        if not old_info:
            raise ApiError(404, "remote_tag_not_found", f"读不到远程标签：{remote}/{name}")
        old_message = old_info["message"] if old_info["annotated"] else ""
        note = (message or "").strip()
        if target == name and note == old_message.strip():
            return {
                "remote": remote, "old_name": name, "name": name,
                "sha": old_info["sha"], "commit": old_commit,
                "annotated": old_info["annotated"], "renamed": False, "noop": True,
            }

        if target != name and target in tags:
            raise ApiError(409, "tag_exists", f"远程标签已存在：{remote}/{target}")

        if target == name:
            extra_temp, new_info = _create_temp_tag(repo, old_commit, note)
            _push_tag_ref(
                repo, remote, f"refs/tags/{extra_temp}", target,
                force_lease=(name, old_sha),
            )
            return {
                "remote": remote, "old_name": name, "name": name,
                "sha": new_info["sha"], "commit": old_commit,
                "annotated": bool(note), "renamed": False, "noop": False,
            }

        if note == old_message.strip():
            src = f"refs/tags/{temp}"
            new_info = old_info
        else:
            extra_temp, new_info = _create_temp_tag(repo, old_commit, note)
            src = f"refs/tags/{extra_temp}"
        _push_tag_ref(repo, remote, src, target, delete=name, atomic=True)
        return {
            "remote": remote, "old_name": name, "name": target,
            "sha": new_info["sha"], "commit": old_commit,
            "annotated": new_info["annotated"], "renamed": True, "noop": False,
        }
    finally:
        _delete_temp_tag(repo, temp)
        _delete_temp_tag(repo, extra_temp)


def edit_tag_sync(
    repo: Path, name: str | None, new_name: str | None, message: str | None = None,
) -> dict:
    name = _validate_tag_name(repo, name)
    target = _validate_tag_name(repo, new_name or name)
    old_ref = f"refs/tags/{name}"
    old_info = _tag_ref_info(repo, old_ref)
    if not old_info:
        raise ApiError(404, "tag_not_found", f"标签不存在：{name}")
    old_message = old_info["message"] if old_info["annotated"] else ""
    commit = old_info["commit"]
    note = (message or "").strip()
    if target == name and note == old_message.strip():
        return {
            "old_name": name, "name": name, "sha": old_info["sha"],
            "commit": commit, "annotated": old_info["annotated"],
            "renamed": False, "noop": True, "remotes": [], "old_remaining": [],
        }

    targets = []
    for remote in _remote_names(repo):
        entry = _remote_tags_one(repo, remote).get(name)
        if not entry:
            continue
        remote_commit = entry.get("commit") or entry.get("sha")
        if remote_commit != commit:
            raise ApiError(
                409, "tag_conflict",
                f"远程 {remote} 的同名标签指向不同提交，先处理冲突再编辑。",
                f"{remote}: {entry.get('sha')} / {remote_commit}, local: {old_info['sha']} / {commit}",
            )
        targets.append({"remote": remote, "sha": entry.get("sha") or ""})

    if not targets:
        return {**edit_tag(repo, name, target, note), "remotes": [], "old_remaining": []}

    if target == name:
        temp, new_info = _create_temp_tag(repo, commit, note)
        updated: list[dict] = []
        try:
            for item in targets:
                remote = item["remote"]
                _push_tag_ref(
                    repo, remote, f"refs/tags/{temp}", name,
                    force_lease=(name, item["sha"]),
                )
                updated.append(item)
            try:
                run_git_text(repo, ["update-ref", old_ref, new_info["sha"]])
            except ApiError:
                for item in updated:
                    try:
                        _push_tag_ref(
                            repo, item["remote"], old_ref, name,
                            force_lease=(name, new_info["sha"]),
                        )
                    except ApiError:
                        pass
                raise
            return {
                "old_name": name, "name": name, "sha": new_info["sha"],
                "commit": commit, "annotated": bool(note), "renamed": False,
                "noop": False, "remotes": [x["remote"] for x in updated],
                "old_remaining": [],
            }
        except ApiError as exc:
            rollback_errors = []
            for item in updated:
                try:
                    _push_tag_ref(
                        repo, item["remote"], old_ref, name,
                        force_lease=(name, new_info["sha"]),
                    )
                except ApiError as rollback:
                    rollback_errors.append(f"{item['remote']}：{rollback.message}")
            detail = exc.message
            if rollback_errors:
                detail += "\n回滚未完成：" + "；".join(rollback_errors)
            raise ApiError(409, "tag_edit_partial", "更新远程标签失败，已尽量回滚。", detail) from exc
        finally:
            _delete_temp_tag(repo, temp)

    try:
        run_git_text(repo, ["rev-parse", "--verify", "--quiet", f"refs/tags/{target}"])
    except ApiError:
        pass
    else:
        raise ApiError(409, "tag_exists", f"标签已存在：{target}")
    for item in targets:
        if target in _remote_tags_one(repo, item["remote"]):
            raise ApiError(409, "tag_exists", f"远程标签已存在：{item['remote']}/{target}")

    temp = ""
    try:
        if note == old_message.strip():
            src = old_ref
            new_info = old_info
        else:
            temp, new_info = _create_temp_tag(repo, commit, note)
            src = f"refs/tags/{temp}"
        created: list[dict] = []
        try:
            for item in targets:
                _push_tag_ref(repo, item["remote"], src, target)
                created.append(item)
        except ApiError as exc:
            for item in created:
                try:
                    run_git_text(repo, ["push", item["remote"], "--delete", f"refs/tags/{target}"], timeout=30)
                except ApiError:
                    pass
            raise ApiError(409, "tag_edit_partial", "创建远程新标签失败，旧标签保持不变。", exc.message) from exc

        try:
            run_git_text(repo, ["update-ref", f"refs/tags/{target}", new_info["sha"]])
        except ApiError as exc:
            for item in created:
                try:
                    run_git_text(repo, ["push", item["remote"], "--delete", f"refs/tags/{target}"], timeout=30)
                except ApiError:
                    pass
            raise ApiError(409, "tag_edit_partial", "创建本地新标签失败，旧标签保持不变。", exc.message) from exc

        local_delete_error = ""
        try:
            run_git_text(repo, ["tag", "-d", name])
        except ApiError as exc:
            local_delete_error = exc.message
        old_remaining = []
        if local_delete_error:
            old_remaining = [
                {"remote": item["remote"], "message": "本地旧标签未删除，旧远程未删除"}
                for item in targets
            ]
        else:
            for item in targets:
                try:
                    run_git_text(repo, ["push", item["remote"], "--delete", f"refs/tags/{name}"], timeout=30)
                except ApiError as exc:
                    old_remaining.append({"remote": item["remote"], "message": exc.message})
        return {
            "old_name": name, "name": target, "sha": new_info["sha"],
            "commit": commit, "annotated": new_info["annotated"], "renamed": True,
            "noop": False, "remotes": [x["remote"] for x in created],
            "old_remaining": old_remaining, "local_delete_error": local_delete_error,
        }
    finally:
        _delete_temp_tag(repo, temp)


def delete_branch(repo: Path, name: str | None, force: bool = False) -> dict:
    name = _validate_branch_name(repo, name)
    current = _current_branch_or_empty(repo)
    if current and name == current:
        raise ApiError(400, "branch_current", f"不能删除当前分支：{name}")
    if name == "main":
        raise ApiError(400, "branch_protected", "main 是主分支，不能删除")
    try:
        run_git_text(repo, ["rev-parse", "--verify", "--quiet", f"refs/heads/{name}"])
    except ApiError as exc:
        raise ApiError(404, "branch_not_found", f"分支不存在：{name}") from exc
    if not force:
        merged = run_git_text(repo, ["branch", "--merged", "HEAD", "--format=%(refname:short)"])
        if name not in {line.strip() for line in merged.splitlines()}:
            raise ApiError(409, "branch_not_merged", f"分支 {name} 还有未合并的提交")
    run_git_text(repo, ["branch", "-D" if force else "-d", name])
    return {"name": name, "forced": bool(force)}


def delete_tag(repo: Path, name: str | None) -> dict:
    name = _validate_tag_name(repo, name)
    try:
        run_git_text(repo, ["rev-parse", "--verify", "--quiet", f"refs/tags/{name}"])
    except ApiError as exc:
        raise ApiError(404, "tag_not_found", f"标签不存在：{name}") from exc
    run_git_text(repo, ["tag", "-d", name])
    return {"name": name}


def tag_detail(repo: Path, name: str | None) -> dict:
    name = _validate_tag_name(repo, name)
    try:
        raw = run_git_text(repo, [
            "for-each-ref",
            "--format=%(objecttype)%00%(contents)%00%(taggername)%00%(taggerdate:iso-strict)",
            f"refs/tags/{name}",
        ])
    except ApiError as exc:
        raise ApiError(404, "tag_not_found", f"标签不存在：{name}") from exc
    if not raw.strip():
        raise ApiError(404, "tag_not_found", f"标签不存在：{name}")
    parts = raw.split("\0", 3)
    objecttype = parts[0].strip() if parts else ""
    annotated = objecttype == "tag"
    message = parts[1].rstrip("\r\n") if annotated and len(parts) > 1 else ""
    tagger = parts[2].strip() if annotated and len(parts) > 2 else ""
    date = parts[3].strip() if annotated and len(parts) > 3 else ""
    return {
        "name": name, "annotated": annotated, "message": message,
        "tagger": tagger, "date": date,
    }


def _remote_names(repo: Path) -> list[str]:
    try:
        return [x.strip() for x in run_git_text(repo, ["remote"]).splitlines() if x.strip()]
    except ApiError:
        return []


def remote_tags(repo: Path) -> dict:
    out = {}
    for remote in _remote_names(repo):
        try:
            raw = run_git_text(repo, ["ls-remote", "--tags", remote], timeout=20)
            tags = {}
            for line in raw.splitlines():
                if "\t" not in line:
                    continue
                sha, ref = line.split("\t", 1)
                if not ref.startswith("refs/tags/"):
                    continue
                name = ref[len("refs/tags/"):]
                peeled = name.endswith("^{}")
                if peeled:
                    name = name[:-3]
                item = tags.setdefault(name, {})
                if peeled:
                    item["commit"] = sha
                else:
                    item["sha"] = sha
            out[remote] = {"tags": tags}
        except ApiError as exc:
            out[remote] = {"tags": {}, "error": exc.message}
    _add_tag_times(repo, [t for data in out.values() for t in data["tags"].values()])
    return {"remotes": out}


def sync_tags(repo: Path) -> dict:
    data = remote_tags(repo)
    try:
        raw = run_git_text(repo, [
            "for-each-ref",
            "--format=%(refname:short)%00%(objectname)%00%(*objectname)",
            "refs/tags",
        ])
    except ApiError:
        raw = ""
    local = {}
    for line in raw.splitlines():
        parts = line.split("\0")
        if len(parts) < 2 or not parts[0]:
            continue
        peeled = parts[2] if len(parts) > 2 and parts[2] else ""
        local[parts[0]] = {"sha": parts[1], "commit": peeled or parts[1]}
    imported, conflicts, errors = [], [], []
    pushed, skipped = [], []
    conflict_keys = set()
    for remote, info in data["remotes"].items():
        if info.get("error"):
            errors.append({"remote": remote, "message": info["error"]})
            continue
        for name, entry in sorted((info.get("tags") or {}).items()):
            sha = entry.get("sha")
            if not sha:
                continue
            if name in local:
                if local[name]["sha"] != sha:
                    conflicts.append({
                        "remote": remote, "name": name,
                        "local": local[name]["sha"], "remote_sha": sha,
                    })
                    conflict_keys.add((remote, name))
                continue
            try:
                run_git_text(
                    repo, ["fetch", remote, f"refs/tags/{name}:refs/tags/{name}"],
                    timeout=30,
                )
                local[name] = {
                    "sha": sha,
                    "commit": entry.get("commit") or sha,
                }
                imported.append({"remote": remote, "name": name})
            except ApiError as exc:
                errors.append({"remote": remote, "name": name, "message": exc.message})

    contains_cache = {}
    for name, info in sorted(local.items()):
        commit = info["commit"]
        for remote, remote_info in data["remotes"].items():
            if remote_info.get("error"):
                continue
            entry = (remote_info.get("tags") or {}).get(name)
            if entry:
                if entry.get("sha") != info["sha"] and (remote, name) not in conflict_keys:
                    conflicts.append({
                        "remote": remote, "name": name,
                        "local": info["sha"], "remote_sha": entry.get("sha"),
                    })
                    conflict_keys.add((remote, name))
                continue
            if commit not in contains_cache:
                try:
                    result = remotes_with_commit(repo, commit)
                except ApiError as exc:
                    errors.append({
                        "remote": remote, "name": name,
                        "message": f"无法判断远程是否包含该提交：{exc.message}",
                    })
                    continue
                contains_cache[commit] = {
                    item["name"]: item["contains"] for item in result["remotes"]
                }
            if not contains_cache[commit].get(remote, False):
                skipped.append({"remote": remote, "name": name})
                continue
            try:
                run_git_text(repo, ["push", remote, f"refs/tags/{name}"], timeout=30)
                pushed.append({"remote": remote, "name": name})
            except ApiError as exc:
                errors.append({"remote": remote, "name": name, "message": exc.message})
    return {
        "imported": imported, "pushed": pushed, "skipped": skipped,
        "conflicts": conflicts, "errors": errors,
    }


def remotes_with_commit(repo: Path, commit: str | None) -> dict:
    commit = str(commit or "").strip()
    if not commit:
        raise ApiError(400, "commit_required", "缺少提交")
    try:
        sha = run_git_text(repo, ["rev-parse", "--verify", f"{commit}^{{commit}}"]).strip()
    except ApiError as exc:
        raise ApiError(404, "commit_not_found", f"提交不存在：{commit}") from exc
    try:
        raw = run_git_text(repo, [
            "branch", "-r", "--contains", sha, "--format=%(refname:short)",
        ])
    except ApiError:
        raw = ""
    branches = [line.strip() for line in raw.splitlines() if line.strip()]
    remotes = _remote_names(repo)
    found = set()
    for branch in branches:
        for remote in sorted(remotes, key=len, reverse=True):
            if branch.startswith(remote + "/"):
                found.add(remote)
                break
    return {
        "commit": sha,
        "remotes": [{"name": remote, "contains": remote in found} for remote in remotes],
    }


def push_tag(repo: Path, remote: str | None, name: str | None) -> dict:
    remote = str(remote or "").strip()
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    name = _validate_tag_name(repo, name)
    try:
        run_git_text(repo, ["rev-parse", "--verify", "--quiet", f"refs/tags/{name}"])
    except ApiError as exc:
        raise ApiError(404, "tag_not_found", f"标签不存在：{name}") from exc
    out = run_git_text(repo, ["push", remote, f"refs/tags/{name}"], timeout=30)
    return {"remote": remote, "name": name, "output": out.strip()}


def fetch_tag(repo: Path, remote: str | None, name: str | None) -> dict:
    remote = str(remote or "").strip()
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    name = _validate_tag_name(repo, name)
    out = run_git_text(
        repo, ["fetch", remote, f"refs/tags/{name}:refs/tags/{name}"], timeout=30,
    )
    return {"remote": remote, "name": name, "output": out.strip()}


def delete_remote_tag(repo: Path, remote: str | None, name: str | None) -> dict:
    remote = str(remote or "").strip()
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    name = _validate_tag_name(repo, name)
    out = run_git_text(
        repo, ["push", remote, "--delete", f"refs/tags/{name}"], timeout=30,
    )
    return {"remote": remote, "name": name, "output": out.strip()}


def delete_remote_branch(repo: Path, remote: str | None, branch: str | None) -> dict:
    remote = str(remote or "").strip()
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    branch = _validate_branch_name(repo, branch, "远程分支名")
    if branch in ("main", "HEAD"):
        raise ApiError(400, "branch_protected", f"{branch} 受保护，不能删除")
    out = run_git_text(repo, ["push", remote, "--delete", f"refs/heads/{branch}"], timeout=30)
    try:
        run_git_text(repo, ["update-ref", "-d", f"refs/remotes/{remote}/{branch}"])
    except ApiError:
        pass
    return {"remote": remote, "branch": branch, "output": out.strip()}


def commit(repo: Path, message: str | None) -> dict:
    msg = (message or "").strip("\r\n")
    if not msg.strip():
        raise ApiError(400, "empty_message", "提交说明不能为空")
    st = status(repo)
    if not st["staged"]:
        raise ApiError(400, "nothing_staged", "没有已暂存的改动")
    run_git_text(repo, ["commit", "-F", "-"], input_text=message)
    sha = run_git_text(repo, ["rev-parse", "HEAD"]).strip()
    subject = run_git_text(repo, ["log", "-1", "--format=%s"]).strip()
    return {"hash": sha, "subject": subject}


# ---------- stash ----------

_STASH_REF_RE = re.compile(r"^stash@\{\d+\}$")


def _stash_ref(ref: str | None) -> str:
    ref = (ref or "").strip()
    if not _STASH_REF_RE.match(ref):
        raise ApiError(400, "bad_stash_ref", "贮藏引用不合法")
    return ref


def _stash_read_ref(ref):
    if re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", ref or ""):
        return ref
    return _stash_ref(ref)


def stash_list(repo: Path) -> dict:
    try:
        raw = run_git_text(repo, ["stash", "list", "--format=%gd%x00%gs%x00%aI%x00%H"])
    except ApiError:
        return {"stashes": []}
    out = []
    for line in raw.splitlines():
        parts = line.split("\x00")
        if len(parts) < 4:
            continue
        ref, message, date, sha = (p.strip() for p in parts[:4])
        m = re.search(r"\{(\d+)\}", ref)
        out.append({
            "ref": ref,
            "index": int(m.group(1)) if m else len(out),
            "message": message,
            "date": date,
            "hash": sha,
        })
    return {"stashes": out}


def _stash_selected(repo, args, selected):
    # Git includes the entire index in a path-limited stash. Isolate other
    # staged entries, and only publish the selected reset after stash succeeds.
    index = Path(run_git_text(repo, ["rev-parse", "--path-format=absolute", "--git-path", "index"]).strip())
    lock = index.with_name(index.name + ".lock")
    try:
        out = lock.open("xb")
    except FileExistsError:
        raise ApiError(409, "index_busy", "Git 正在更新暂存区，请稍后再试")
    published = False
    try:
        with out, tempfile.TemporaryDirectory(dir=index.parent) as tmp:
            staged = run_git_bytes(repo, ["diff", "--cached", "--no-renames", "--name-only", "-z"])
            chosen = {p.encode() for p in selected}
            entries = set(staged.split(b"\0")) - {b""}
            other = entries - chosen
            if other:
                draft = Path(tmp) / "selected"
                shutil.copyfile(index, draft)
                reset = ["--literal-pathspecs", "reset", "-q", "--pathspec-from-file=-", "--pathspec-file-nul"]
                run_git_bytes(repo, reset, index_file=draft, input_bytes=b"\0".join(other) + b"\0")
                if entries & chosen:
                    final = Path(tmp) / "final"
                    shutil.copyfile(index, final)
                    run_git_bytes(repo, reset, index_file=final, input_bytes=b"\0".join(entries & chosen) + b"\0")
                    out.write(final.read_bytes())
                    out.flush()
                run_git_bytes(repo, args, index_file=draft)
        if other and entries & chosen:
            os.replace(lock, index)
            published = True
    finally:
        if not published:
            lock.unlink(missing_ok=True)
    if not other:
        run_git_text(repo, args)


def stash_push(repo: Path, message: str | None, include_untracked: bool = False,
               paths: list[str] | None = None) -> dict:
    st = status(repo)
    if not (st["staged"] or st["unstaged"] or st["conflicts"]):
        raise ApiError(400, "nothing_to_stash", "没有可贮藏的改动")
    selected = [str(p) for p in (paths or []) if str(p).strip()]
    if paths is not None and not selected:
        raise ApiError(400, "no_paths", "没有选择要贮藏的文件")
    args = ["stash", "push"]
    if include_untracked:
        args.append("--include-untracked")
    msg = (message or "").strip()
    if msg:
        args.extend(["-m", msg])
    if selected:
        args.append("--")
        args.extend(selected)
        _stash_selected(repo, args, selected)
    else:
        run_git_text(repo, args)
    return {"stashes": stash_list(repo)["stashes"]}


def _stash_show(repo: Path, flag: str, ref: str) -> str:
    try:
        return run_git_text(repo, ["stash", "show", "--include-untracked", "-z", flag, ref])
    except ApiError:
        return run_git_text(repo, ["diff-tree", "--root", "--no-commit-id", flag, "-r", "-z", f"{ref}^1", ref])


def stash_detail(repo: Path, ref: str | None) -> dict:
    ref = _stash_ref(ref)
    raw = run_git_text(repo, ["show", "-s", "--format=%H%x00%s%x00%aI", ref])
    parts = [p.strip() for p in raw.split("\x00")]
    if len(parts) < 3:
        raise ApiError(404, "stash_not_found", "找不到这个贮藏")
    sha, subject, date = parts[:3]
    name_status = _stash_show(repo, "--name-status", ref)
    numstat = _stash_show(repo, "--numstat", ref)
    _checked_stash(repo, ref, sha)
    adds = _parse_numstat_z(numstat)
    files = []
    seen: set[str] = set()
    for status, old, path in _parse_name_status_z(name_status):
        if path in seen:
            continue
        seen.add(path)
        a, d = adds.get(path, (None, None))
        files.append({"path": path, "old_path": old, "status": status, "additions": a, "deletions": d})
    return {
        "ref": ref,
        "hash": sha,
        "message": subject,
        "date": date,
        "files": files,
    }


def stash_diff(repo: Path, ref: str | None, path: str | None, *, source=False) -> dict:
    ref = _stash_read_ref(ref)
    if not path:
        raise ApiError(400, "path_required", "缺少文件路径")
    rel = _rel_path(path)
    resolve_file(repo, rel, must_exist=False)
    old_spec = f"{ref}^1:{rel}"
    new_spec = f"{ref}:{rel}"
    if _rev_blob_id(repo, new_spec) is None:
        new_spec = f"{ref}^3:{rel}"
    old_size = _git_blob_size(repo, old_spec)
    new_size = _git_blob_size(repo, new_spec)
    old_data = _read_side_bytes(repo, old_spec, None, old_size)
    new_data = _read_side_bytes(repo, new_spec, None, new_size)
    kind = kind_for_path(rel)
    old_lfs = _side_is_lfs(repo, old_spec, old_size)
    new_lfs = _side_is_lfs(repo, new_spec, new_size)
    if old_lfs or new_lfs:
        if kind in (None, "svg"):
            kind = "lfs"
    large = (
        kind in (None, "svg")
        and (
            (old_size is not None and old_size > MAX_TEXT_BYTES)
            or (new_size is not None and new_size > MAX_TEXT_BYTES)
        )
    )
    binary = (
        kind in ("image", "pdf", "lfs")
        or _looks_binary(old_data or b"")
        or _looks_binary(new_data or b"")
    )
    if binary or large:
        return {
            "path": rel,
            "old_text": None,
            "new_text": None,
            "binary": True,
            "kind": kind,
            "mime": _mime_for_kind(kind, rel),
            "old_size": old_size,
            "new_size": new_size,
            "old_lfs": old_lfs,
            "new_lfs": new_lfs,
            "large_text": large,
            "hunks": [],
            "diff_summary": None,
        }
    old_text = _decode_bytes(old_data)
    new_text = _decode_bytes(new_data)
    return {
        "path": rel,
        "old_text": old_text,
        "new_text": new_text,
        "binary": False,
        "kind": kind,
        "mime": _mime_for_kind(kind, rel),
        "old_size": old_size,
        "new_size": new_size,
        "old_lfs": old_lfs,
        "new_lfs": new_lfs,
        "large_text": False,
        "hunks": [] if source else diff_hunks(old_text, new_text),
        "diff_summary": None,
    }


def _checked_stash(repo, ref, expected):
    ref = _stash_ref(ref)
    if not expected or run_git_text(repo, ["rev-parse", "--verify", ref]).strip() != expected:
        raise ApiError(409, "stash_changed", "贮藏列表已变化，请刷新后重新选择")
    return ref


def stash_apply(repo: Path, ref: str | None, pop: bool = False, *, expected=None) -> dict:
    ref = _checked_stash(repo, ref, expected)
    run_git_text(repo, ["stash", "apply", expected])
    if pop:
        try:
            stash_drop(repo, ref, expected=expected)
        except ApiError as exc:
            raise ApiError(409, "stash_retained", "已应用，但未能删除贮藏，请刷新核对，勿重复应用") from exc
    return {"ref": ref, "popped": bool(pop)}


def stash_drop(repo: Path, ref: str | None, *, expected=None) -> dict:
    ref = _checked_stash(repo, ref, expected)
    run_git_text(repo, ["stash", "drop", ref])
    return {"ref": ref}


def _current_branch(repo: Path) -> str:
    try:
        return run_git_text(repo, ["symbolic-ref", "--short", "-q", "HEAD"]).strip()
    except ApiError as exc:
        raise ApiError(400, "detached", "当前是 detached HEAD，不能做分支操作") from exc


def _remote_exists(repo: Path, remote: str) -> bool:
    try:
        return remote in [x.strip() for x in run_git_text(repo, ["remote"]).splitlines()]
    except ApiError:
        return False


def _remote_text(exc: ApiError) -> str:
    return (exc.message or "").strip()


def _has_any(text: str, needles: tuple[str, ...]) -> bool:
    low = text.lower()
    return any(needle in low for needle in needles)


_PUSH_REJECTED = (
    "non-fast-forward", "fetch first", "updates were rejected",
)
_PUSH_STALE = (
    "cannot lock ref", "stale info",
)
_PUSH_PROTECTED = (
    "protected branch", "pre-receive hook declined", "gh006",
    "you are not allowed to push code to protected branches",
)
_AUTH_FAILED = (
    "authentication failed", "could not read username", "could not read password",
    "permission denied", "access denied", "invalid username or password",
    "invalid credentials", "repository not found",
    "the requested url returned error: 401", "the requested url returned error: 403",
)
_NETWORK_FAILED = (
    "could not resolve host", "could not resolve", "connection timed out",
    "connection refused", "failed to connect", "unable to access",
    "network is unreachable", "temporary failure in name resolution",
    "ssl certificate", "ssl_error", "ssl routines", "ssl connect",
    "tls connect", "tls handshake", "tls error", "schannel",
    "rpc failed", "early eof", "recv failure", "the remote end hung up",
    "connection reset",
)
_PULL_DIVERGED = (
    "not possible to fast-forward", "non-fast-forward", "diverging branches",
    "need to specify how to reconcile divergent branches",
)
_PULL_DIRTY = (
    "your local changes", "would be overwritten by merge",
    "please commit your changes or stash them", "uncommitted changes",
    "unstaged changes",
)
_PULL_UNRELATED = ("refusing to merge unrelated histories",)
_PULL_NO_UPSTREAM = (
    "there is no tracking information for the current branch",
    "but did not specify a branch",
)


def _classify_push_error(exc: ApiError) -> ApiError:
    detail = _remote_text(exc)
    if exc.code == "git_timeout":
        return ApiError(504, "network_failed", "推送超时，远端没有响应。检查网络后再试。", detail)
    if _has_any(detail, _PUSH_REJECTED):
        return ApiError(
            409, "push_rejected",
            "远端有你本地没有的提交，推送被拒绝。先拉取或合并后再推；本工具不会强推。",
            detail,
        )
    if _has_any(detail, _PUSH_STALE):
        return ApiError(
            409, "push_stale",
            "远端引用正在被其他操作更新，这次推送没有抢到。稍后重试。",
            detail,
        )
    if _has_any(detail, _PUSH_PROTECTED):
        return ApiError(
            403, "push_protected",
            "远端分支受保护，不能直接推送。请换一个分支，或先在远端解除保护。",
            detail,
        )
    if "failed to push some refs" in detail.lower():
        return ApiError(
            409, "push_rejected",
            "远端拒绝了这次推送。先抓取并检查本地与远端的差异，再决定拉取或合并。",
            detail,
        )
    if _has_any(detail, _AUTH_FAILED):
        return ApiError(
            401, "push_auth",
            "远端认证失败。请先在终端确认已登录，或检查远程地址和凭据。",
            detail,
        )
    if _has_any(detail, _NETWORK_FAILED):
        return ApiError(
            502, "network_failed",
            "连不上远端（网络、代理或 TLS 问题）。检查网络后再试。",
            detail,
        )
    return ApiError(400, "push_failed", "推送没有完成。", detail)


def _classify_pull_error(exc: ApiError) -> ApiError:
    detail = _remote_text(exc)
    if exc.code == "git_timeout":
        return ApiError(504, "network_failed", "拉取超时，远端没有响应。检查网络后再试。", detail)
    if _has_any(detail, _PULL_UNRELATED):
        return ApiError(
            409, "pull_unrelated",
            "本地与远端的历史不相交，不能直接拉取。需要先确认如何处理这两段历史。",
            detail,
        )
    if _has_any(detail, _PULL_NO_UPSTREAM):
        return ApiError(
            400, "pull_no_upstream",
            "当前分支没有可用的远程跟踪分支。先关联远程分支，再拉取。",
            detail,
        )
    if _has_any(detail, _PULL_DIVERGED):
        return ApiError(
            409, "pull_diverged",
            "本地与远端已分叉，不能快进拉取。请先合并或处理本地提交；本工具不会自动 merge。",
            detail,
        )
    if _has_any(detail, _PULL_DIRTY):
        return ApiError(
            409, "pull_dirty",
            "本地有未提交的改动，拉取会覆盖它们。先提交或贮藏再拉取。",
            detail,
        )
    if _has_any(detail, ("you have not concluded your merge", "unmerged files")):
        return ApiError(
            409, "pull_merge_pending",
            "上一次合并还没有结束，先处理冲突或中止合并，再拉取。",
            detail,
        )
    if _has_any(detail, _AUTH_FAILED):
        return ApiError(
            401, "pull_auth",
            "远端认证失败。请先在终端确认已登录，或检查远程地址和凭据。",
            detail,
        )
    if _has_any(detail, _NETWORK_FAILED):
        return ApiError(
            502, "network_failed",
            "连不上远端（网络、代理或 TLS 问题）。检查网络后再试。",
            detail,
        )
    return ApiError(400, "pull_failed", "拉取没有完成。", detail)


def push(
    repo: Path, remote: str = "origin", branch: str | None = None, dest: str | None = None,
) -> dict:
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    ref = _validate_branch_name(repo, branch or _current_branch(repo), "本地分支名")
    if dest is None:
        up_remote, up_branch = _branch_upstream_parts(repo, ref)
        dest = up_branch if up_remote == remote and up_branch else ref
    dest = _validate_branch_name(repo, dest, "远程分支名")
    try:
        out = run_git_text(
            repo,
            ["push", "-u", remote, f"refs/heads/{ref}:refs/heads/{dest}"],
            timeout=30,
        )
    except ApiError as exc:
        raise _classify_push_error(exc) from exc
    return {"remote": remote, "branch": ref, "dest": dest, "output": out.strip()}


def pull(repo: Path, remote: str = "origin", branch: str | None = None) -> dict:
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    identity = _checkout_identity(repo)
    ref = branch or _current_branch(repo)
    if identity["branch"] != f"refs/heads/{ref}":
        raise ApiError(409, "pull_changed", "当前分支已变化，请刷新后重新拉取")
    up_remote, up_branch = _branch_upstream_parts(repo, ref)
    if up_remote and up_branch:
        try:
            run_git_text(
                repo, ["rev-parse", "--verify", "--quiet", f"refs/remotes/{up_remote}/{up_branch}"],
            )
        except ApiError:
            up_remote, up_branch = "", ""
    source, source_branch = (up_remote, up_branch) if up_remote and up_branch else (remote, ref)
    target = f"{source}/{source_branch}"
    # git pull cannot forward --no-overwrite-ignore. Pin our fetch separately
    # so an automatic or external fetch cannot replace the selected commit.
    temporary = "refs/git-web/pull/" + uuid.uuid4().hex
    try:
        run_git_text(repo, ["fetch", "--no-write-fetch-head", "--", source,
                            f"refs/heads/{source_branch}:{temporary}"], timeout=30)
        commit = run_git_text(repo, ["rev-parse", "--verify", temporary + "^{commit}"]).strip()
    except ApiError as exc:
        raise _classify_pull_error(exc) from exc
    finally:
        run_git_text(repo, ["update-ref", "-d", temporary])
    if _checkout_identity(repo) != identity:
        raise ApiError(409, "pull_changed", "抓取期间分支或提交发生变化，未合并，请刷新后重试")
    try:
        out = run_git_text(repo, ["merge", "--ff-only", commit], timeout=30)
    except ApiError as exc:
        if exc.code == "local_file":
            raise
        raise _classify_pull_error(exc) from exc
    return {"remote": remote, "branch": ref, "upstream": target, "output": out.strip()}


def fetch(repo: Path, remote: str = "origin") -> dict:
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    out = run_git_text(repo, ["fetch", remote], timeout=30)
    return {"remote": remote, "output": out.strip()}


def merge(repo: Path, branch: str | None) -> dict:
    if not branch:
        raise ApiError(400, "branch_required", "缺少要合并的分支")
    target = run_git_text(repo, ["rev-parse", "--verify", "--end-of-options", branch + "^{commit}"]).strip()
    try:
        run_git_text(repo, ["merge", "--no-edit", target], timeout=30)
        return {"status": "merged", "conflicts": []}
    except ApiError as exc:
        if exc.code == "local_file":
            raise
        st = status(repo)
        if st["conflicts"]:
            return {"status": "conflicts", "conflicts": st["conflicts"]}
        raise exc


def merge_abort(repo: Path) -> dict:
    run_git_text(repo, ["merge", "--abort"])
    return {"status": "aborted"}


def _checkout_identity(repo):
    branch = run_git_text_status(repo, ["symbolic-ref", "-q", "HEAD"], ok_codes=(0, 1))[1].strip()
    return {"branch": branch, "head": _head_version(repo)}


def reset_snapshot(repo):
    identity = _checkout_identity(repo)
    digest = hashlib.sha256(run_git_bytes(repo, ["ls-files", "--stage", "-z"]))
    for row in _parse_status(repo):
        path = repo / row["path"]
        content = os.readlink(path) if path.is_symlink() else _sha256_file(path)
        digest.update(json.dumps([row, content], sort_keys=True).encode())
    return {**identity, "state": digest.hexdigest()}


def reset(repo: Path, commit_hash: str | None, mode: str | None, confirm: bool = False, *, expected=None) -> dict:
    if not commit_hash:
        raise ApiError(400, "commit_required", "缺少目标提交")
    if mode not in ("soft", "mixed", "hard"):
        raise ApiError(400, "bad_mode", "mode 只能是 soft/mixed/hard")
    if mode == "hard" and not confirm:
        raise ApiError(400, "confirm_required", "硬重置会丢弃未提交改动，需要确认")
    if not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", commit_hash):
        raise ApiError(400, "bad_commit", "需要完整的目标提交哈希")
    if not expected or reset_snapshot(repo) != expected:
        raise ApiError(409, "reset_changed", "分支、提交、暂存区或工作区已变化，请刷新后重新确认")
    flag = {"soft": "--soft", "mixed": "--mixed", "hard": "--hard"}[mode]
    run_git_text(repo, ["reset", flag, commit_hash])
    return {"commit": commit_hash, "mode": mode}


# ---------- history ----------

LOG_FORMAT = "%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s"


def _parse_shortstat(text: str) -> dict:
    files = 0
    additions = 0
    deletions = 0
    m = re.search(r"(\d+) files? changed", text or "")
    if m:
        files = int(m.group(1))
    m = re.search(r"(\d+) insertions?\(\+\)", text or "")
    if m:
        additions = int(m.group(1))
    m = re.search(r"(\d+) deletions?\(-\)", text or "")
    if m:
        deletions = int(m.group(1))
    return {"files_changed": files, "additions": additions, "deletions": deletions}


def _parse_log(raw: str) -> list[dict]:
    out = []
    for rec in raw.split("\x1e"):
        rec = rec.strip("\n\r")
        if not rec:
            continue
        header, _, changes = rec.partition("\n")
        parts = header.rstrip("\0\r").split("\x1f")
        if len(parts) < 6:
            continue
        sha, parents, author, email, date, subject = parts[:6]
        fields = changes.split("\0")
        stat = _parse_shortstat(fields[-1])
        tracked = {}
        if changes.startswith(":"):
            rename = fields[0].split()[-1].startswith(("R", "C"))
            tracked["path"] = fields[2 if rename else 1]
            if rename:
                tracked["old_path"] = fields[1]
        out.append({
            "hash": sha,
            "parents": [p for p in parents.split() if p],
            "author": author,
            "email": email,
            "date": date,
            "subject": subject,
            **tracked,
            **stat,
        })
    return out


def _ref_map(repo: Path) -> dict[str, list[dict]]:
    r = refs(repo)
    out: dict[str, list[dict]] = {}
    for kind, key in (("branch", "local"), ("remote", "remote"), ("tag", "tags")):
        for item in r[key]:
            out.setdefault(item["sha"], []).append({"kind": kind, "name": item["name"]})
    return out


def log(repo: Path, skip: int = 0, limit: int = 50, q: str = "", branch: str = "",
        path: str = "", follow: bool = True) -> dict:
    skip = max(0, int(skip))
    limit = max(1, min(int(limit), 1000))
    args = [
        "--literal-pathspecs", "log", "--date-order", "--parents", "--shortstat",
        "--exclude=refs/stash", "--exclude=refs/stash/*",
        f"--format={LOG_FORMAT}",
    ]
    if path and follow and not resolve_file(repo, path, must_exist=False).is_dir():
        args.extend(["--follow", "-M", "--raw", "-z"])
    else:
        args.append("--no-follow")
    # 从起点追踪，避免 --skip 越过改名节点。多取一条判断是否还有下一页。
    if not q.strip():
        args.append(f"--max-count={skip + limit + 1}")
    if branch:
        args.append(branch)
    else:
        args.append("--all")
    if path:
        args.extend(["--", path])
    raw = run_git_text(repo, args, timeout=120)
    commits = _parse_log(raw)
    refmap = _ref_map(repo)
    needle = q.strip().lower()
    if needle:
        commits = [
            c for c in commits
            if needle in c["subject"].lower()
            or needle in c["author"].lower()
            or needle in c["hash"].lower()
        ]
    total = len(commits)
    page = commits[skip:skip + limit]
    for c in page:
        c["refs"] = refmap.get(c["hash"], [])
    more = skip + limit < total
    return {"commits": page, "has_more": more, "total": None if more and not needle else total}


def _parse_name_status_z(raw: str) -> list[tuple[str, str | None, str]]:
    """Parse `git diff-tree --name-status -z` output.

    With -z, normal rows are ``status\\0path\\0`` and rename/copy rows are
    ``Rxxx\\0old\\0new\\0``; paths are raw UTF-8 instead of C-quoted octal.
    """
    items = raw.split("\0")
    out: list[tuple[str, str | None, str]] = []
    i = 0
    while i < len(items):
        status = items[i]
        i += 1
        if not status:
            continue
        if status[0] in ("R", "C"):
            if i + 1 >= len(items):
                break
            old, new = items[i], items[i + 1]
            i += 2
            out.append((status[0], old, new))
        else:
            if i >= len(items):
                break
            out.append((status[0], None, items[i]))
            i += 1
    return out


def _parse_numstat_z(raw: str) -> dict[str, tuple[int | None, int | None]]:
    """Parse `git diff-tree --numstat -z` output.

    Normal rows are ``adds\\tdeletes\\tpath\\0``; rename/copy rows are
    ``adds\\tdeletes\\t\\0old\\0new\\0`` and are keyed by the new path.
    """
    items = raw.split("\0")
    out: dict[str, tuple[int | None, int | None]] = {}
    i = 0
    while i < len(items):
        item = items[i]
        i += 1
        if not item:
            continue
        cols = item.split("\t")
        if len(cols) < 3:
            continue
        a = int(cols[0]) if cols[0].isdigit() else None
        d = int(cols[1]) if cols[1].isdigit() else None
        path = "\t".join(cols[2:])
        if path == "":
            if i + 1 >= len(items):
                break
            new = items[i + 1]
            i += 2
            out[new] = (a, d)
        else:
            out[path] = (a, d)
    return out


def commit_detail(repo: Path, commit_hash: str | None) -> dict:
    if not commit_hash:
        raise ApiError(400, "commit_required", "缺少 hash")
    fmt = "%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b"
    raw = run_git_text(repo, ["show", "-s", f"--format={fmt}", commit_hash])
    parts = raw.split("\x1f")
    if len(parts) < 7:
        raise ApiError(404, "commit_not_found", "找不到这个提交")
    sha, parents, author, email, date, subject, body = parts[:7]
    name_status = run_git_text(repo, [
        "diff-tree", "--root", "--no-commit-id", "--name-status", "-M", "-r", "-m", "-z", commit_hash,
    ])
    numstat = run_git_text(repo, [
        "diff-tree", "--root", "--no-commit-id", "--numstat", "-M", "-r", "-m", "-z", commit_hash,
    ])
    adds = _parse_numstat_z(numstat)
    files = []
    seen: set[str] = set()
    for status, old, p in _parse_name_status_z(name_status):
        if p in seen:
            continue
        seen.add(p)
        a, d = adds.get(p, (None, None))
        files.append({"path": p, "old_path": old, "status": status, "additions": a, "deletions": d})
    return {
        "hash": sha,
        "parents": [p for p in parents.split() if p],
        "author": author,
        "email": email,
        "date": date,
        "subject": subject,
        "body": body,
        "refs": _ref_map(repo).get(sha, []),
        "files": files,
    }


def commit_diff(repo: Path, commit_hash: str | None, path: str | None, old_path: str | None = None) -> dict:
    if not commit_hash or not path:
        raise ApiError(400, "commit_required", "缺少 hash/path")
    try:
        _commit_parents(repo, commit_hash)
    except ApiError as exc:
        raise ApiError(404, "commit_not_found", "找不到这个提交") from exc
    kind = kind_for_path(path)
    new_spec = f"{commit_hash}:{path}"
    new_size = _git_blob_size(repo, new_spec)
    new_lfs = _side_is_lfs(repo, new_spec, new_size)
    old_parent = _commit_old_parent(repo, commit_hash, path)
    old_spec = f"{old_parent}:{_rel_path(old_path) or path}" if old_parent else None
    old_size = _git_blob_size(repo, old_spec) if old_spec else None
    old_lfs = _side_is_lfs(repo, old_spec, old_size)
    if old_lfs and new_lfs:
        kind = "lfs"
    elif kind is None and (old_lfs or new_lfs):
        kind = "lfs"
    if kind in ("image", "pdf", "lfs"):
        if old_lfs and new_lfs:
            kind = "lfs"
        return {
            "path": path,
            "old_text": None,
            "new_text": None,
            "binary": True,
            "kind": kind,
            "mime": _mime_for_kind(kind, path),
            "old_size": old_size,
            "new_size": new_size,
            "old_lfs": old_lfs,
            "new_lfs": new_lfs,
        }
    if kind == "svg":
        if (old_size is not None and old_size > MAX_TEXT_BYTES) or (
            new_size is not None and new_size > MAX_TEXT_BYTES
        ):
            return {
                "path": path, "old_text": None, "new_text": None, "binary": True,
                "kind": "svg", "mime": SVG_MIME, "old_size": old_size, "new_size": new_size,
                "old_lfs": old_lfs, "new_lfs": new_lfs,
                "large_text": True, "diff_summary": _numstat_for_commit(repo, commit_hash, path),
            }
        old_data = None if old_lfs else _read_side_bytes(repo, old_spec, None, old_size)
        new_data = None if new_lfs else _read_side_bytes(repo, new_spec, None, new_size)
        return {
            "path": path,
            "old_text": "" if old_lfs else _decode_bytes(old_data),
            "new_text": "" if new_lfs else _decode_bytes(new_data),
            "binary": False,
            "kind": "svg",
            "mime": SVG_MIME,
            "old_size": old_size,
            "new_size": new_size,
            "old_lfs": old_lfs,
            "new_lfs": new_lfs,
        }
    old_data = _read_side_bytes(repo, old_spec, None, old_size)
    new_data = _read_side_bytes(repo, new_spec, None, new_size)
    binary = (
        (old_size is not None and old_size > MAX_TEXT_BYTES)
        or (new_size is not None and new_size > MAX_TEXT_BYTES)
        or _looks_binary(old_data or b"")
        or _looks_binary(new_data or b"")
    )
    large = kind is None and (
        (old_size is not None and old_size > MAX_TEXT_BYTES)
        or (new_size is not None and new_size > MAX_TEXT_BYTES)
    )
    return {
        "path": path,
        "old_text": None if binary else _decode_bytes(old_data),
        "new_text": None if binary else _decode_bytes(new_data),
        "binary": binary,
        "kind": None,
        "mime": None,
        "old_size": old_size,
        "new_size": new_size,
        "old_lfs": old_lfs,
        "new_lfs": new_lfs,
        "large_text": large,
        "diff_summary": _numstat_for_commit(repo, commit_hash, path) if large else None,
    }


# ---------- hunk / line editing for the compact diff panel ----------

_TOKEN_RE = re.compile(r"[A-Za-z0-9_]+|\s+|.", re.S)


def _inline_segments(old_text: str, new_text: str) -> tuple[list[dict], list[dict]]:
    """Highlights for one paired delete/add line.

    Diff whole words / identifiers / CJK characters instead of raw bytes.
    Raw character LCS would match ``ser`` inside ``serper`` with unrelated
    path text, producing meaningless fragments; word-level tokens keep
    identifiers intact, while a token with a small edit still gets a
    character-level refinement.
    """
    if len(old_text) * len(new_text) > 200_000:
        return [{"text": old_text, "changed": True}], [{"text": new_text, "changed": True}]
    old_tokens = _TOKEN_RE.findall(old_text)
    new_tokens = _TOKEN_RE.findall(new_text)
    sm = difflib.SequenceMatcher(a=old_tokens, b=new_tokens, autojunk=False)
    old_parts: list[dict] = []
    new_parts: list[dict] = []

    def add(parts: list[dict], text: str, changed: bool) -> None:
        if not text:
            return
        if parts and parts[-1]["changed"] == changed:
            parts[-1]["text"] += text
        else:
            parts.append({"text": text, "changed": changed})

    def add_char_pair(old: str, new: str) -> None:
        cs = difflib.SequenceMatcher(a=old, b=new, autojunk=False)
        for tag, i1, i2, j1, j2 in cs.get_opcodes():
            if tag == "equal":
                add(old_parts, old[i1:i2], False)
                add(new_parts, new[j1:j2], False)
            else:
                if tag in ("replace", "delete"):
                    add(old_parts, old[i1:i2], True)
                if tag in ("replace", "insert"):
                    add(new_parts, new[j1:j2], True)

    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            add(old_parts, "".join(old_tokens[i1:i2]), False)
            add(new_parts, "".join(new_tokens[j1:j2]), False)
            continue
        if tag == "replace" and (i2 - i1) == (j2 - j1):
            pairs = list(zip(old_tokens[i1:i2], new_tokens[j1:j2]))
            similar = pairs and all(
                difflib.SequenceMatcher(a=a, b=b, autojunk=False).ratio() >= 0.5
                for a, b in pairs
            )
            if similar:
                for a, b in pairs:
                    add_char_pair(a, b)
                continue
        if tag in ("replace", "delete"):
            add(old_parts, "".join(old_tokens[i1:i2]), True)
        if tag in ("replace", "insert"):
            add(new_parts, "".join(new_tokens[j1:j2]), True)

    def merge_space_gaps(parts: list[dict]) -> list[dict]:
        # A deleted phrase often has spaces between its words.  Leaving the
        # spaces unhighlighted makes the line look striped; merge them when
        # changed text is on both sides.
        i = 1
        while i < len(parts) - 1:
            part = parts[i]
            if (not part["changed"] and part["text"].strip() == ""
                    and parts[i - 1]["changed"] and parts[i + 1]["changed"]):
                parts[i - 1]["text"] += part["text"] + parts[i + 1]["text"]
                del parts[i:i + 2]
                continue
            i += 1
        return parts

    return merge_space_gaps(old_parts), merge_space_gaps(new_parts)


def _align_replace_lines(old_lines: list[str], new_lines: list[str]) -> list[tuple[int, int]]:
    """Monotonic line pairing for replace blocks of unequal length."""
    n, m = len(old_lines), len(new_lines)
    if n == 0 or m == 0:
        return []
    if n == m:
        return [(i, i) for i in range(n)]

    def similarity(a: str, b: str) -> float:
        return difflib.SequenceMatcher(a=a, b=b, autojunk=False).ratio()

    # A one-to-many block is usually one line split into several.  Pair the
    # first line, then treat the rest as pure additions; the old DP would
    # sometimes pair a later line and paint meaningless character fragments.
    if n == 1 or m == 1:
        return [(0, 0)]

    if n * m > 4000:
        return [(i, i) for i in range(min(n, m))]

    score = [[0.0] * (m + 1) for _ in range(n + 1)]
    choice = [[""] * (m + 1) for _ in range(n + 1)]
    for i in range(1, n + 1):
        for j in range(1, m + 1):
            pair = score[i - 1][j - 1] + similarity(old_lines[i - 1], new_lines[j - 1]) - 0.35
            up = score[i - 1][j]
            left = score[i][j - 1]
            if pair >= up and pair >= left:
                score[i][j] = pair
                choice[i][j] = "pair"
            elif up >= left:
                score[i][j] = up
                choice[i][j] = "up"
            else:
                score[i][j] = left
                choice[i][j] = "left"
    pairs: list[tuple[int, int]] = []
    i, j = n, m
    while i > 0 and j > 0:
        c = choice[i][j]
        if c == "pair":
            pairs.append((i - 1, j - 1))
            i -= 1
            j -= 1
        elif c == "up":
            i -= 1
        else:
            j -= 1
    pairs.reverse()
    return pairs


def _full_segments(text: str, whole: bool = False) -> list[dict]:
    return [{"text": text, "changed": True, "whole": whole}] if text else []


def diff_hunks(old_text: str, new_text: str, context: int = 3) -> list[dict]:
    old = _normalize_newlines(old_text).splitlines()
    new = _normalize_newlines(new_text).splitlines()
    sm = difflib.SequenceMatcher(a=old, b=new, autojunk=False)
    rows: list[dict] = []
    changed: list[int] = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                rows.append({"type": "equal", "old": i1 + k + 1, "new": j1 + k + 1, "text": old[i1 + k]})
            continue
        start = len(rows)
        if tag == "replace":
            old_block = old[i1:i2]
            new_block = new[j1:j2]
            pairs = _align_replace_lines(old_block, new_block)
            oi = nj = 0
            for pi, pj in pairs:
                while oi < pi:
                    rows.append({"type": "del", "old": i1 + oi + 1, "new": None,
                                 "text": old_block[oi], "segments": _full_segments(old_block[oi], True)})
                    oi += 1
                while nj < pj:
                    rows.append({"type": "ins", "old": None, "new": j1 + nj + 1,
                                 "text": new_block[nj], "segments": _full_segments(new_block[nj])})
                    nj += 1
                old_segs, new_segs = _inline_segments(old_block[pi], new_block[pj])
                rows.append({"type": "del", "old": i1 + pi + 1, "new": None,
                             "text": old_block[pi], "segments": old_segs})
                rows.append({"type": "ins", "old": None, "new": j1 + pj + 1,
                             "text": new_block[pj], "segments": new_segs})
                oi = pi + 1
                nj = pj + 1
            while oi < len(old_block):
                rows.append({"type": "del", "old": i1 + oi + 1, "new": None,
                             "text": old_block[oi], "segments": _full_segments(old_block[oi], True)})
                oi += 1
            while nj < len(new_block):
                rows.append({"type": "ins", "old": None, "new": j1 + nj + 1,
                             "text": new_block[nj], "segments": _full_segments(new_block[nj])})
                nj += 1
        else:
            for k in range(i2 - i1):
                rows.append({"type": "del", "old": i1 + k + 1, "new": None,
                             "text": old[i1 + k], "segments": _full_segments(old[i1 + k], True)})
            for k in range(j2 - j1):
                rows.append({"type": "ins", "old": None, "new": j1 + k + 1,
                             "text": new[j1 + k], "segments": _full_segments(new[j1 + k])})
        changed.extend(range(start, len(rows)))
    if not changed:
        return []
    groups: list[list[int]] = []
    for idx in changed:
        start = max(0, idx - context)
        end = min(len(rows), idx + context + 1)
        if not groups or start > groups[-1][1] + context:
            groups.append([start, end])
        else:
            groups[-1][1] = max(groups[-1][1], end)
    out: list[dict] = []
    for start, end in groups:
        chunk = rows[start:end]
        old_nums = [r["old"] for r in chunk if r["old"] is not None]
        new_nums = [r["new"] for r in chunk if r["new"] is not None]
        old_start = old_nums[0] if old_nums else 0
        new_start = new_nums[0] if new_nums else 0
        old_count = len(old_nums)
        new_count = len(new_nums)
        out.append({
            "old_start": old_start,
            "old_count": old_count,
            "new_start": new_start,
            "new_count": new_count,
            "header": f"@@ -{old_start},{old_count} +{new_start},{new_count} @@",
            "rows": chunk,
        })
    return out


def _text_or_empty(text: str | None) -> str:
    return text or ""


def _decode_bytes(data: bytes | None) -> str:
    if not data:
        return ""
    return _normalize_newlines(data.decode("utf-8", errors="replace"))


def _mime_for_kind(kind: str | None, rel: str) -> str | None:
    if kind == "image":
        return IMAGE_MIME_BY_EXT.get(Path(rel).suffix.lower(), "application/octet-stream")
    if kind == "svg":
        return SVG_MIME
    if kind == "pdf":
        return PDF_MIME
    return None


def _read_side_bytes(repo: Path, spec: str | None, path: Path | None,
                     size: int | None) -> bytes | None:
    if size is None or size > MAX_TEXT_BYTES:
        return None
    if path is not None:
        try:
            return path.read_bytes()
        except OSError:
            return None
    return _git_blob_bytes(repo, spec or "")


def _hunk_result(rel: str, mode: str, *, kind: str | None, binary: bool,
                 old_size: int | None, new_size: int | None,
                 old_lfs: bool, new_lfs: bool, hunks: list[dict],
                 large_text: bool = False, diff_summary: dict | None = None) -> dict:
    return {
        "path": rel,
        "mode": mode,
        "binary": binary,
        "hunks": hunks,
        "kind": kind,
        "mime": _mime_for_kind(kind, rel),
        "old_size": old_size,
        "new_size": new_size,
        "old_lfs": old_lfs,
        "new_lfs": new_lfs,
        "large_text": large_text,
        "diff_summary": diff_summary,
    }


def _parse_numstat(raw: str) -> dict | None:
    for line in raw.splitlines():
        parts = line.split("\t")
        if len(parts) >= 2 and parts[0].isdigit() and parts[1].isdigit():
            return {"additions": int(parts[0]), "deletions": int(parts[1])}
    return None


def _numstat_for_mode(repo: Path, rel: str, mode: str) -> dict | None:
    try:
        unmerged = _is_unmerged(repo, rel)
        if mode == "staged":
            if unmerged:
                return None
            raw = run_git_text(repo, ["diff", "--cached", "--numstat", "--", rel])
        elif mode == "all" or (mode == "unstaged" and unmerged):
            raw = run_git_text(repo, ["diff", "--numstat", "HEAD", "--", rel])
        else:
            raw = run_git_text(repo, ["diff", "--numstat", "--", rel])
    except ApiError:
        return None
    return _parse_numstat(raw)


def _numstat_for_commit(repo: Path, commit_hash: str, rel: str) -> dict | None:
    try:
        parent = _commit_old_parent(repo, commit_hash, rel)
        if parent:
            raw = run_git_text(repo, ["diff", "--numstat", parent, commit_hash, "--", rel])
        else:
            raw = run_git_text(repo, ["show", "--numstat", "--format=", commit_hash, "--", rel])
    except ApiError:
        return None
    return _parse_numstat(raw)


def file_hunks(repo: Path, rel: str | None, mode: str = "unstaged",
               old_rel: str | None = None, *, source=False) -> dict:
    if not rel:
        raise ApiError(400, "path_required", "缺少文件路径")
    if mode not in ("unstaged", "staged", "all"):
        raise ApiError(400, "bad_mode", "mode 只能是 unstaged/staged/all")
    path = resolve_file(repo, rel, must_exist=False)
    old_real = _rel_path(old_rel)
    if old_real:
        resolve_file(repo, old_real, must_exist=False)
    kind = kind_for_path(rel)
    conflict_base = None
    if _is_unmerged(repo, old_real or rel):
        conflict_base = _conflict_base_spec(repo, old_real or rel)
    if mode == "all":
        old_spec, new_spec = f"HEAD:{old_real or rel}", None
        old_path, new_path = None, path
    elif mode == "unstaged":
        if old_real:
            old_spec = f"HEAD:{old_real}"
        elif conflict_base:
            old_spec = conflict_base
        else:
            old_spec = f":{rel}"
        new_spec, old_path, new_path = None, None, path
    else:
        if conflict_base:
            old_spec = new_spec = conflict_base
        else:
            old_spec, new_spec = f"HEAD:{old_real or rel}", f":{rel}"
        old_path = new_path = None
    old_size = _work_size(path) if old_spec is None else _git_blob_size(repo, old_spec)
    new_size = _work_size(path) if new_spec is None else _git_blob_size(repo, new_spec)
    old_lfs = _side_is_lfs(repo, old_spec, old_size, path=old_path)
    new_lfs = _side_is_lfs(repo, new_spec, new_size, path=new_path)
    if old_lfs and new_lfs:
        kind = "lfs"
    elif kind is None and (old_lfs or new_lfs):
        kind = "lfs"
    if kind in ("image", "pdf", "lfs"):
        if old_lfs and new_lfs:
            kind = "lfs"
        return _hunk_result(
            rel, mode, kind=kind, binary=True, old_size=old_size, new_size=new_size,
            old_lfs=old_lfs, new_lfs=new_lfs, hunks=[],
        )
    if kind == "svg":
        if (old_size is not None and old_size > MAX_TEXT_BYTES) or (
            new_size is not None and new_size > MAX_TEXT_BYTES
        ):
            return _hunk_result(
                rel, mode, kind="svg", binary=True, old_size=old_size, new_size=new_size,
                old_lfs=old_lfs, new_lfs=new_lfs, hunks=[],
                large_text=True, diff_summary=_numstat_for_mode(repo, rel, mode),
            )
        old_data = None if old_lfs else _read_side_bytes(repo, old_spec, old_path, old_size)
        new_data = None if new_lfs else _read_side_bytes(repo, new_spec, new_path, new_size)
    else:
        old_data = _read_side_bytes(repo, old_spec, old_path, old_size)
        new_data = _read_side_bytes(repo, new_spec, new_path, new_size)
    if ((old_size is not None and old_size > MAX_TEXT_BYTES)
            or (new_size is not None and new_size > MAX_TEXT_BYTES)
            or _looks_binary(old_data or b"")
            or _looks_binary(new_data or b"")):
        large = kind is None and (
            (old_size is not None and old_size > MAX_TEXT_BYTES)
            or (new_size is not None and new_size > MAX_TEXT_BYTES)
        )
        return _hunk_result(
            rel, mode, kind=None, binary=True, old_size=old_size, new_size=new_size,
            old_lfs=old_lfs, new_lfs=new_lfs, hunks=[],
            large_text=large,
            diff_summary=_numstat_for_mode(repo, rel, mode) if large else None,
        )
    old_text = _normalize_newlines(_editable_text(old_data or b""))
    new_text = _normalize_newlines(_editable_text(new_data or b""))
    result = _hunk_result(
        rel, mode, kind=kind, binary=False, old_size=old_size, new_size=new_size,
        old_lfs=old_lfs, new_lfs=new_lfs,
        hunks=[] if source else diff_hunks(old_text, new_text),
    )
    if source:
        result.update(old_text=old_text, new_text=new_text)
    return result


def commit_hunks(repo: Path, commit_hash: str | None, path: str | None, old_path: str | None = None, *, source=False) -> dict:
    d = commit_diff(repo, commit_hash, path, old_path)
    meta = {
        key: d.get(key)
        for key in ("kind", "mime", "old_size", "new_size", "old_lfs", "new_lfs", "large_text", "diff_summary")
    }
    if d["binary"]:
        return {"path": path, "binary": True, "hunks": [], **meta}
    if source:
        return {"path": path, "binary": False, "old_text": d["old_text"] or "",
                "new_text": d["new_text"] or "", **meta}
    return {
        "path": path,
        "binary": False,
        "hunks": diff_hunks(d["old_text"] or "", d["new_text"] or ""),
        **meta,
    }


def _line_set(values) -> set[int]:
    out: set[int] = set()
    for v in values or []:
        try:
            n = int(v)
        except (TypeError, ValueError):
            continue
        if n > 0:
            out.add(n)
    return out


def _selected_change_lines(base: list[str], other: list[str],
                           old_lines: set[int], new_lines: set[int],
                           action: str) -> str:
    """Apply or revert only the selected old/new lines of a diff.

    ``stage`` copies selected changes from other (worktree) into base (index).
    ``unstage`` moves selected changes from other (index) back toward base (HEAD).
    ``discard`` moves selected changes from other (worktree) back to base (index).
    """
    stage = action == "stage"
    discard = action == "discard"
    base_plain = [x.rstrip("\r\n") for x in base]
    other_plain = [x.rstrip("\r\n") for x in other]
    sm = difflib.SequenceMatcher(a=base_plain, b=other_plain, autojunk=False)
    out: list[str] = []

    def old_selected(i: int) -> bool:
        return (i + 1) in old_lines

    def new_selected(j: int) -> bool:
        return (j + 1) in new_lines

    def emit_old(i: int) -> None:
        selected = old_selected(i)
        if discard:
            if selected:
                out.append(base[i])
        elif stage:
            if not selected:
                out.append(base[i])
        elif selected:  # unstage: put the deleted line back
            out.append(base[i])

    def emit_new(j: int) -> None:
        selected = new_selected(j)
        if discard:
            if not selected:
                out.append(other[j])
        elif stage:
            if selected:
                out.append(other[j])
        elif not selected:  # unstage: keep additions that are still staged
            out.append(other[j])

    def emit_pair(i: int, j: int) -> None:
        old_hit = old_selected(i)
        new_hit = new_selected(j)
        if discard:
            out.append(base[i] if (old_hit or new_hit) else other[j])
        elif stage:
            if old_hit and new_hit:
                out.append(other[j])
            elif old_hit:
                pass  # stage the deletion only
            elif new_hit:
                # Stage the insertion only: keep the old line and add the new
                # one, so Git sees an addition rather than a replacement.
                out.append(base[i])
                out.append(other[j])
            else:
                out.append(base[i])
        else:  # unstage
            if old_hit and new_hit:
                out.append(base[i])
            elif old_hit:
                # Restore the deleted line but keep the still-staged addition.
                out.append(base[i])
                out.append(other[j])
            elif new_hit:
                pass  # remove the added line; the deletion stays staged
            else:
                out.append(other[j])

    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            out.extend(base[i1:i2] if stage else other[j1:j2])
            continue
        if tag == "replace":
            pairs = _align_replace_lines(base_plain[i1:i2], other_plain[j1:j2])
            oi = nj = 0
            for pi, pj in pairs:
                while oi < pi:
                    emit_old(i1 + oi)
                    oi += 1
                while nj < pj:
                    emit_new(j1 + nj)
                    nj += 1
                emit_pair(i1 + pi, j1 + pj)
                oi = pi + 1
                nj = pj + 1
            while oi < i2 - i1:
                emit_old(i1 + oi)
                oi += 1
            while nj < j2 - j1:
                emit_new(j1 + nj)
                nj += 1
            continue
        if tag == "delete":
            for k in range(i1, i2):
                emit_old(k)
        elif tag == "insert":
            for k in range(j1, j2):
                emit_new(k)
    return "".join(out)


def _remove_from_index(repo: Path, rel: str) -> None:
    try:
        run_git_text(repo, ["rm", "--cached", "--", rel])
    except ApiError:
        run_git_text(repo, ["update-index", "--force-remove", "--", rel])


def git_edit_lines(repo: Path, rel: str | None, action: str | None,
                   old_lines, new_lines, *, ranges=None, expected=None) -> dict:
    if not rel:
        raise ApiError(400, "path_required", "缺少文件路径")
    if action not in ("stage", "unstage", "discard"):
        raise ApiError(400, "bad_action", "action 只能是 stage/unstage/discard")
    if _is_unmerged(repo, rel):
        raise ApiError(
            409, "unmerged_path",
            "冲突文件不能按行暂存或丢弃；请编辑后整体标记冲突已解决",
        )
    old_sel = _line_set(old_lines)
    new_sel = _line_set(new_lines)
    if ranges is None and not old_sel and not new_sel:
        raise ApiError(400, "no_lines", "没有选择行")
    path = resolve_file(repo, rel, must_exist=False)
    raw_work = _editable_text(path.read_bytes()) if path.is_file() else ""
    work = _normalize_newlines(raw_work)
    index = git_index_content(repo, rel)
    head = git_head_content(repo, rel)
    eol = _canonical_eol(repo, rel)
    if action in ("stage", "discard"):
        base_text = _text_or_empty(index)
        other_text = work
    else:
        base_text = _text_or_empty(head)
        other_text = _text_or_empty(index)
        if index is None:
            raise ApiError(400, "nothing_staged", "这个文件没有已暂存的内容")
    base = _normalize_newlines(base_text).splitlines(keepends=True)
    other = _normalize_newlines(other_text).splitlines(keepends=True)
    if ranges is not None:
        if (action != "discard" or not isinstance(expected, dict)
                or expected.get("work") != work
                or expected.get("index") != _normalize_newlines(index or "")):
            raise ApiError(409, "stale_diff", "文件或暂存区已变化，请重新选择")
        result = _splice_text("unstage", base_text, other_text, ranges)
        if result != expected.get("result"):
            raise ApiError(409, "result_mismatch", "丢弃结果与预览不一致")
    else:
        result = _selected_change_lines(base, other, old_sel, new_sel, action)
    if action == "discard":
        if not result and index is None:
            try:
                path.unlink()
            except OSError:
                pass
        else:
            work_eol = eol
            try:
                raw_bytes = path.read_bytes()
                work_eol = _uniform_eol(raw_bytes) or eol
            except OSError:
                pass
            # With autocrlf/text attributes Git compares normalized text, so
            # keep the worktree's own style; otherwise align it to HEAD so
            # the discard does not leave a whole-file EOL diff.
            if _git_normalizes_eol(repo, rel):
                write_eol = work_eol
            else:
                write_eol = eol
            out_text = _normalize_newlines(result)
            if write_eol != "\n":
                out_text = out_text.replace("\n", write_eol)
            _atomic_write(path, out_text.encode("utf-8"))
        clean = _normalize_newlines(result) == _normalize_newlines(_text_or_empty(index))
        if not result and index is None:
            clean = not path.exists()
        return {"path": rel, "action": action, "clean": clean,
                "work_sha": _sha256_file(path)}
    if action == "stage" and not result and not path.exists():
        _remove_from_index(repo, rel)
        return {"path": rel, "action": action, "index_sha": None, "work_sha": None}
    if not result and action == "unstage" and head is None:
        _remove_from_index(repo, rel)
        return {"path": rel, "action": action, "index_sha": None,
                "work_sha": _sha256_file(path)}
    sha = _write_index(repo, rel, result, eol=eol)
    return {"path": rel, "action": action, "index_sha": sha,
            "work_sha": _sha256_file(path)}


def _discard_file(repo, rel):
    path = resolve_file(repo, rel, must_exist=False)
    if path.is_dir() or path.relative_to(repo).as_posix() != rel:
        raise ApiError(409, "discard_path", f"文件路径已变化，请刷新：{rel}")
    return path


def _restore_head_file(repo, head, rel):
    path = _discard_file(repo, rel)
    # Git may unlink the worktree file before a required smudge filter fails.
    with tempfile.TemporaryDirectory() as tmp:
        copy = Path(tmp) / "original"
        if path.is_file() and not path.is_symlink():
            shutil.copy2(path, copy)
        try:
            run_git_text(repo, ["restore", "--source=" + head, "--staged", "--worktree", "--", rel])
        except ApiError:
            if copy.exists() and not os.path.lexists(path):
                shutil.copy2(copy, path)
            raise


def _discard_added(repo, rel, path):
    indexed = run_git_bytes(repo, ["ls-files", "-z", "--", rel])
    if indexed:
        if indexed != rel.encode() + b"\0":
            raise ApiError(409, "discard_path", f"暂存路径不匹配：{rel}")
        run_git_text(repo, ["update-index", "--force-remove", "--", rel])
    path.unlink(missing_ok=True)


def _discard_plan(repo, paths, merge_moves):
    if not isinstance(paths, list) or not paths or not all(isinstance(p, str) and p for p in paths):
        raise ApiError(400, "no_paths", "没有要丢弃的文件")
    targets = set(paths)
    pairs = [p for p in _active_move_pairs(repo) if p["old"] in targets or p["new"] in targets] if merge_moves else []
    for pair in pairs:
        targets.update((pair["old"], pair["new"]))
    entries = {rel: _path_state(_discard_file(repo, rel)) for rel in sorted(targets)}
    return _path_snapshot(repo, ["discard", paths, merge_moves, pairs], entries), pairs


def discard_snapshot(repo, paths, merge_moves=False):
    return _discard_plan(repo, paths, merge_moves)[0]


def discard_paths(repo: Path, paths: list[str], merge_moves: bool = False, *, expected) -> dict:
    """Restore selected tracked files to HEAD and delete untracked files."""
    snapshot, pairs = _discard_plan(repo, paths, merge_moves)
    if expected != snapshot:
        raise ApiError(409, "discard_changed", "分支、提交、文件或暂存区已变化，未丢弃任何文件，请刷新后重新确认")
    by_new = {p["new"]: p for p in pairs}
    by_old = {p["old"]: p for p in pairs}
    removed: set[tuple[str, str]] = set()
    import local_history
    local_history.capture(repo, "discard", set(paths) | set(by_new) | set(by_old), index=True)
    if discard_snapshot(repo, paths, merge_moves) != expected:
        raise ApiError(409, "discard_changed", "留存期间文件已变化，请重新确认")
    done: list[str] = []
    head = snapshot["head"]
    for rel in paths:
        path = _discard_file(repo, rel)
        pair = by_new.get(rel) or by_old.get(rel)
        if pair:
            old, new = pair["old"], pair["new"]
            if (old, new) in removed:
                continue
            new_path = _discard_file(repo, new)
            if not head or run_git_bytes(repo, ["ls-tree", "-z", head, "--", new]):
                raise ApiError(409, "discard_move", "移动目标已存在于提交中，请刷新核对")
            _restore_head_file(repo, head, old)
            _discard_added(repo, new, new_path)
            removed.add((old, new))
            done.append(rel)
            continue
        stages = run_git_bytes(repo, ["ls-files", "-u", "-z", "--", rel])
        if stages:
            # A delete/modify conflict lacks one side. Select the surviving
            # stage explicitly; never reinterpret a checkout error as deletion.
            available = {row.split(b"\t", 1)[0].split()[-1] for row in stages.split(b"\0") if row}
            if {b"2", b"3"} <= available:
                run_git_text(repo, ["checkout", "--merge", "--", rel])
            else:
                stage = next(s for s in ("2", "3", "1") if s.encode() in available)
                run_git_text(repo, ["checkout-index", "-f", f"--stage={stage}", "--", rel])
            done.append(rel)
            continue
        entry = run_git_bytes(repo, ["ls-tree", "-z", head, "--", rel]) if head else b""
        if entry:
            if not entry.startswith(b"100") and not entry.startswith(b"120000 "):
                raise ApiError(409, "discard_type", f"不能按普通文件丢弃：{rel}")
            _restore_head_file(repo, head, rel)
        else:
            _discard_added(repo, rel, path)
        done.append(rel)
    if removed:
        kept = [
            p for p in _load_move_pairs(repo)
            if (p["old"], p["new"]) not in removed
        ]
        _save_move_pairs(repo, kept)
    _forget_resolved(repo, paths)
    remaining = {row["path"]: row["xy"] for row in _parse_status(repo)}
    if any(rel in remaining and remaining[rel] not in CONFLICT_CODES for rel in done):
        raise ApiError(409, "discard_incomplete", "丢弃后仍有改动，请刷新核对")
    return {"paths": done, "clean": [rel for rel in done if rel not in remaining]}


def _force_foreground(hwnd: int) -> None:
    import win32con
    import win32gui
    import win32process

    try:
        if win32gui.IsIconic(hwnd):
            win32gui.ShowWindow(hwnd, win32con.SW_RESTORE)
    except Exception:
        pass
    fg = win32gui.GetForegroundWindow()
    if fg == hwnd:
        return
    attached = False
    fg_tid = target_tid = 0
    try:
        fg_tid, _ = win32process.GetWindowThreadProcessId(fg)
        target_tid, _ = win32process.GetWindowThreadProcessId(hwnd)
        if fg_tid and target_tid and fg_tid != target_tid:
            win32process.AttachThreadInput(fg_tid, target_tid, True)
            attached = True
        win32gui.BringWindowToTop(hwnd)
        win32gui.SetForegroundWindow(hwnd)
    except Exception:
        pass
    finally:
        if attached:
            try:
                win32process.AttachThreadInput(fg_tid, target_tid, False)
            except Exception:
                pass


def _activate_explorer_window(target: Path, timeout: float = 1.5) -> None:
    """Bring the Explorer window for *target* to the foreground.

    Windows often lets a folder opened by a background server appear behind
    the browser.  Shell.Application exposes every Explorer window together
    with its folder path and HWND, so activate the exact window instead of
    relying on Explorer's default focus behaviour.
    """
    if os.name != "nt":
        return
    try:
        import pythoncom
        from win32com.client import Dispatch
    except Exception:
        return
    try:
        pythoncom.CoInitialize()
    except Exception:
        pass
    try:
        shell = Dispatch("Shell.Application")
        wanted = os.path.normcase(os.path.normpath(str(target)))
        deadline = time.monotonic() + timeout
        while True:
            try:
                windows = shell.Windows()
            except Exception:
                windows = []
            for window in windows:
                try:
                    folder = window.Document.Folder
                    path = folder.Self.Path
                except Exception:
                    continue
                if not path:
                    continue
                got = os.path.normcase(os.path.normpath(str(path)))
                if got != wanted:
                    continue
                try:
                    hwnd = int(window.HWND)
                except Exception:
                    hwnd = 0
                if hwnd:
                    _force_foreground(hwnd)
                    return
            if time.monotonic() >= deadline:
                return
            time.sleep(0.08)
    except Exception:
        return
    finally:
        try:
            pythoncom.CoUninitialize()
        except Exception:
            pass


def open_folder(repo: Path, rel: str | None = None) -> dict:
    target = repo
    if rel:
        p = resolve_file(repo, rel, must_exist=False)
        target = p if p.is_dir() else p.parent
        if not target.exists():
            target = repo
    target = target.resolve()
    target.relative_to(repo.resolve())
    if os.name == "nt":
        os.startfile(str(target))  # type: ignore[attr-defined]
        _activate_explorer_window(target)
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(target)])
    else:
        subprocess.Popen(["xdg-open", str(target)])
    return {"path": str(target)}
