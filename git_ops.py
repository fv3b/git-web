"""Git operations for git-web.

All commands use argv arrays with shell=False.  The functions here are the
only place that talks to git; the HTTP layer only validates and shapes JSON.
"""
from __future__ import annotations

import hashlib
import os
import shutil
import tempfile
from pathlib import Path

from paths import ApiError, resolve_file, run_git_text

BINARY_PROBE = 8000
MAX_TEXT_BYTES = 4 * 1024 * 1024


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


def _read_bytes(repo: Path, rel: str) -> tuple[Path, bytes]:
    path = resolve_file(repo, rel, must_exist=True)
    return path, path.read_bytes()


def _parse_status(repo: Path) -> list[dict]:
    raw = run_git_text(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all"])
    tokens = raw.split("\0")
    out: list[dict] = []
    i = 0
    while i < len(tokens):
        item = tokens[i]
        i += 1
        if not item:
            continue
        if len(item) < 4:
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


def _status_code(xy: str) -> str:
    if xy == "??":
        return "U"
    for ch in xy:
        if ch in "MADRCU":
            return "R" if ch == "C" else ch
    return ""


def status(repo: Path) -> dict:
    entries = _parse_status(repo)
    staged: list[dict] = []
    unstaged: list[dict] = []
    conflicts: list[str] = []
    for e in entries:
        xy = e["xy"]
        if xy in ("DD", "AU", "UD", "UA", "DU", "AA", "UU"):
            conflicts.append(e["path"])
            continue
        if xy == "??":
            unstaged.append({"path": e["path"], "status": "U"})
            continue
        x, y = xy[0], xy[1]
        if x not in (" ", "?"):
            staged.append({"path": e["path"], "status": _status_code(xy)})
        if y not in (" ", "?"):
            unstaged.append({"path": e["path"], "status": _status_code(xy)})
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
    ahead = behind = 0
    try:
        upstream = run_git_text(
            repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]
        ).strip()
        counts = run_git_text(repo, ["rev-list", "--left-right", "--count", f"HEAD...{upstream}"]).split()
        if len(counts) == 2:
            ahead, behind = int(counts[0]), int(counts[1])
    except (ApiError, ValueError):
        pass
    return {
        "branch": branch,
        "detached": detached,
        "ahead": ahead,
        "behind": behind,
        "staged": staged,
        "unstaged": unstaged,
        "conflicts": conflicts,
    }


def repo_info(repo: Path) -> dict:
    st = status(repo)
    try:
        head = run_git_text(repo, ["rev-parse", "HEAD"]).strip()
    except ApiError:
        head = ""
    try:
        remotes = [line for line in run_git_text(repo, ["remote"]).splitlines() if line.strip()]
    except ApiError:
        remotes = []
    return {
        "root": str(repo),
        "name": repo.name,
        "head": head,
        "branch": st["branch"],
        "detached": st["detached"],
        "ahead": st["ahead"],
        "behind": st["behind"],
        "dirty": bool(st["staged"] or st["unstaged"] or st["conflicts"]),
        "remotes": remotes,
        "staged_count": len(st["staged"]),
        "unstaged_count": len(st["unstaged"]),
        "conflicts": st["conflicts"],
    }


def tree(repo: Path) -> list[dict]:
    try:
        raw = run_git_text(repo, ["ls-files", "-z"])
        tracked = [p for p in raw.split("\0") if p]
    except ApiError:
        tracked = []
    st = {e["path"]: e["xy"] for e in _parse_status(repo)}
    paths = set(tracked) | set(st.keys())
    out: list[dict] = []
    for rel in sorted(paths):
        path = repo.joinpath(*rel.split("/"))
        size = path.stat().st_size if path.exists() and path.is_file() else 0
        binary = False
        if path.exists() and path.is_file():
            try:
                with path.open("rb") as f:
                    binary = _looks_binary(f.read(BINARY_PROBE))
            except OSError:
                pass
        xy = st.get(rel)
        out.append({
            "path": rel,
            "type": "file",
            "status": _status_code(xy) if xy else "",
            "binary": binary,
            "size": size,
        })
    return out


def read_file(repo: Path, rel: str) -> dict:
    path, data = _read_bytes(repo, rel)
    binary = _looks_binary(data) or len(data) > MAX_TEXT_BYTES
    text = None if binary else data.decode("utf-8", errors="replace")
    return {
        "path": rel,
        "text": text,
        "binary": binary,
        "size": len(data),
        "mtime_ns": path.stat().st_mtime_ns,
        "sha": _sha256_bytes(data),
    }


def _atomic_write(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    mode = path.stat().st_mode & 0o7777 if path.exists() else None
    fd, tmp = tempfile.mkstemp(prefix=".git-web-", dir=str(path.parent))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        if mode is not None:
            os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


def save_file(repo: Path, rel: str, text: str) -> dict:
    path = resolve_file(repo, rel, must_exist=True)
    data = text.encode("utf-8")
    _atomic_write(path, data)
    return {
        "path": rel,
        "size": len(data),
        "mtime_ns": path.stat().st_mtime_ns,
        "sha": _sha256_bytes(data),
    }


def _index_hashes(repo: Path) -> dict[str, str]:
    try:
        raw = run_git_text(repo, ["ls-files", "-s", "-z"])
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


def stat_docs(repo: Path, rels: list[str]) -> dict:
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
        stats[rel] = {"sha": _sha256_file(path), "size": st.st_size, "mtime_ns": st.st_mtime_ns}
    try:
        head = run_git_text(repo, ["rev-parse", "HEAD"]).strip()
    except ApiError:
        head = ""
    index = _index_hashes(repo)
    return {"stats": stats, "git": {"head": head, "index": {rel: index.get(rel) for rel in rels}}}


def _show(repo: Path, spec: str) -> str | None:
    try:
        return run_git_text(repo, ["show", spec])
    except ApiError:
        return None


def baselines(repo: Path, rels: list[str]) -> dict:
    index = _index_hashes(repo)
    out: dict[str, dict] = {}
    for rel in rels:
        head = _show(repo, f"HEAD:{rel}")
        idx = _show(repo, f":{rel}")
        try:
            head_sha = run_git_text(repo, ["rev-parse", f"HEAD:{rel}"]).strip()
        except ApiError:
            head_sha = None
        out[rel] = {
            "path": rel,
            "head": head,
            "index": idx,
            "head_sha": head_sha,
            "index_sha": index.get(rel),
        }
    return out


def stage_paths(repo: Path, paths: list[str], mode: str) -> dict:
    if not paths:
        raise ApiError(400, "no_paths", "没有要操作的文件")
    for rel in paths:
        resolve_file(repo, rel, must_exist=False)
    if mode == "stage":
        run_git_text(repo, ["add", "--", *paths])
    elif mode == "unstage":
        run_git_text(repo, ["reset", "-q", "--", *paths])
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


def delete_file(repo: Path, rel: str) -> dict:
    path = resolve_file(repo, rel, must_exist=True)
    try:
        run_git_text(repo, ["ls-files", "--error-unmatch", "--", rel])
        tracked = True
    except ApiError:
        tracked = False
    if tracked:
        run_git_text(repo, ["rm", "-f", "--", rel])
    else:
        path.unlink()
    return {"path": rel}


def rename_file(repo: Path, old: str, new: str) -> dict:
    src = resolve_file(repo, old, must_exist=True)
    dst = resolve_file(repo, new, must_exist=False)
    if dst.exists():
        raise ApiError(409, "file_exists", f"目标已存在：{new}")
    dst.parent.mkdir(parents=True, exist_ok=True)
    try:
        run_git_text(repo, ["ls-files", "--error-unmatch", "--", old])
        tracked = True
    except ApiError:
        tracked = False
    if tracked:
        run_git_text(repo, ["mv", "--", old, new])
    else:
        shutil.move(str(src), str(dst))
    return {"old": old, "new": new}
