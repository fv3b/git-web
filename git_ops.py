"""Git operations for git-web.

All commands use argv arrays with shell=False. The functions here are the only
place that talks to git; the HTTP layer only validates and shapes JSON.
"""
from __future__ import annotations

import difflib
import hashlib
import os
import re
import shutil
import stat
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
        "dirty_count": len({e["path"] for e in st["staged"] + st["unstaged"]} | set(st["conflicts"])),
        "remotes": remotes,
        "staged_count": len(st["staged"]),
        "unstaged_count": len(st["unstaged"]),
        "conflicts": st["conflicts"],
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


class TreeResult(list):
    def __init__(self, rows, ignored_truncated: bool = False):
        super().__init__(rows)
        self.ignored_truncated = ignored_truncated


def tree(repo: Path, include_hidden: bool = False, include_ignored: bool = False) -> list[dict]:
    try:
        raw = run_git_text(repo, ["ls-files", "-z"])
        tracked = [p for p in raw.split("\0") if p]
    except ApiError:
        tracked = []
    st = {e["path"]: e["xy"] for e in _parse_status(repo)}
    ignored = _ignored_paths(repo) if include_ignored else set()
    paths = set(tracked) | set(st.keys()) | ignored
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
        if not is_ignored and path.exists() and path.is_file():
            size = path.stat().st_size
            try:
                with path.open("rb") as f:
                    binary = _looks_binary(f.read(BINARY_PROBE))
            except OSError:
                pass
        xy = st.get(rel)
        out.append({
            "path": rel,
            "type": "file",
            "status": "I" if is_ignored else (_status_code(xy) if xy else ""),
            "ignored": is_ignored,
            "binary": binary,
            "size": size,
        })
    return TreeResult(out, ignored_truncated)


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


# ---------- block staging (archive semantics) ----------

def git_head_content(repo: Path, rel: str) -> str | None:
    try:
        return run_git_text(repo, ["show", f"HEAD:{rel}"])
    except ApiError:
        return None


def git_index_content(repo: Path, rel: str) -> str | None:
    try:
        return run_git_text(repo, ["show", f":{rel}"])
    except ApiError:
        return None


def git_index_mode(repo: Path, rel: str) -> str:
    try:
        out = run_git_text(repo, ["ls-files", "-s", "--", rel]).strip()
        if out:
            return out.split()[0]
    except ApiError:
        pass
    return "100644"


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


def _write_index(repo: Path, rel: str, new_text: str) -> str:
    obj = run_git_text(
        repo, ["hash-object", "-w", f"--path={rel}", "--stdin"], input_text=new_text
    ).strip()
    mode = git_index_mode(repo, rel)
    run_git_text(repo, ["update-index", "--add", "--cacheinfo", f"{mode},{obj},{rel}"])
    return obj


def git_stage_block(repo: Path, rel: str, work_text: str, from_line: int, to_line: int,
                    n_lines: int) -> str:
    work_lines = work_text.splitlines(keepends=True)
    if len(work_lines) != n_lines:
        raise ApiError(400, "line_count_mismatch", "工作稿行数与服务端不一致，请刷新后重试")
    index_text = git_index_content(repo, rel) or ""
    index_lines = index_text.splitlines(keepends=True)
    new_text, picked = rebuild_pick(index_lines, work_lines, from_line, to_line)
    if not picked:
        raise ApiError(400, "no_block", "没有在这一处找到可暂存的改动，请刷新后重试")
    if new_text == index_text:
        raise ApiError(400, "no_diff", "这一处已在暂存区（没有可暂存的差异）")
    if not new_text:
        raise ApiError(400, "no_block", "这一处没有可暂存的内容")
    return _write_index(repo, rel, new_text)


def git_unstage_block(repo: Path, rel: str, from_line: int, to_line: int,
                      n_lines: int) -> str | None:
    index_text = git_index_content(repo, rel)
    if index_text is None:
        raise ApiError(400, "nothing_staged", "这个文件没有已暂存的内容")
    head_text = git_head_content(repo, rel)
    head_lines = (head_text or "").splitlines(keepends=True)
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
    return _write_index(repo, rel, new_text)


def git_block(repo: Path, rel: str | None, action: str | None, from_line: int | None,
              to_line: int | None, n_lines: int | None, text: str = "") -> dict:
    if action not in ("stage", "unstage"):
        raise ApiError(400, "bad_action", "action 只能是 stage 或 unstage")
    if not rel or from_line is None or to_line is None or n_lines is None:
        raise ApiError(400, "bad_request", "缺少 path/行号/n_lines")
    try:
        from_line, to_line, n_lines = int(from_line), int(to_line), int(n_lines)
    except (TypeError, ValueError) as exc:
        raise ApiError(400, "bad_range", "行号参数不是整数") from exc
    if from_line < 1 or to_line < from_line:
        raise ApiError(400, "bad_range", "行号参数不合法")
    if action == "stage":
        work_text = text if text != "" else resolve_file(repo, rel).read_text(encoding="utf-8", errors="replace")
        obj = git_stage_block(repo, rel, work_text, from_line, to_line, n_lines)
    else:
        obj = git_unstage_block(repo, rel, from_line, to_line, n_lines)
    return {"path": rel, "action": action, "index_sha": obj}


# ---------- commit / remotes / refs ----------

def refs(repo: Path) -> dict:
    try:
        raw = run_git_text(repo, [
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(HEAD)%00%(upstream:short)%00%(upstream:track)%00%(*objectname)",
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
        if head.strip() == "*":
            current = ref.replace("refs/heads/", "")
        if ref.startswith("refs/tags/") and peeled:
            sha = peeled
        item = {"name": ref, "sha": sha, "upstream": upstream, "track": track}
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
            tags.append(item)
    return {"local": local, "remote": remote, "tags": tags, "current": current}


def branches(repo: Path) -> dict:
    data = refs(repo)
    st = status(repo)
    dirty = len({e["path"] for e in st["staged"] + st["unstaged"]} | set(st["conflicts"]))
    data["dirty_count"] = dirty
    for item in data["local"]:
        if item["name"] == data["current"]:
            item["dirty"] = dirty
            break
    return data


def checkout(repo: Path, branch: str | None) -> dict:
    if not branch:
        raise ApiError(400, "branch_required", "缺少 branch")
    run_git_text(repo, ["switch", branch])
    return {"branch": branch}


def create_branch(repo: Path, name: str | None, at: str | None = None) -> dict:
    if not name or not name.strip():
        raise ApiError(400, "branch_required", "缺少分支名")
    name = name.strip()
    cmd = ["switch", "-c", name]
    if at:
        cmd.append(at)
    run_git_text(repo, cmd)
    return {"branch": name}


def create_tag(repo: Path, name: str | None, commit: str | None = None) -> dict:
    if not name or not name.strip():
        raise ApiError(400, "tag_required", "缺少标签名")
    tag = name.strip()
    cmd = ["tag", tag]
    if commit:
        cmd.append(commit)
    run_git_text(repo, cmd)
    return {"tag": tag}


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
    run_git_text(repo, args)
    return {"stashes": stash_list(repo)["stashes"]}


def _stash_show(repo: Path, flag: str, ref: str) -> str:
    try:
        return run_git_text(repo, ["stash", "show", "--include-untracked", flag, ref])
    except ApiError:
        return run_git_text(repo, ["diff-tree", "--root", "--no-commit-id", flag, "-r", f"{ref}^1", ref])


def stash_detail(repo: Path, ref: str | None) -> dict:
    ref = _stash_ref(ref)
    raw = run_git_text(repo, ["show", "-s", "--format=%H%x00%s%x00%aI", ref])
    parts = [p.strip() for p in raw.split("\x00")]
    if len(parts) < 3:
        raise ApiError(404, "stash_not_found", "找不到这个贮藏")
    sha, subject, date = parts[:3]
    name_status = _stash_show(repo, "--name-status", ref)
    numstat = _stash_show(repo, "--numstat", ref)
    adds: dict[str, tuple[int | None, int | None]] = {}
    for line in numstat.splitlines():
        cols = line.split("\t")
        if len(cols) >= 3:
            a, d, p = cols[0], cols[1], cols[2]
            adds[p] = (int(a) if a.isdigit() else None, int(d) if d.isdigit() else None)
    files = []
    seen: set[str] = set()
    for line in name_status.splitlines():
        cols = line.split("\t")
        if len(cols) >= 4 and cols[0].startswith("R"):
            status, old, path = "R", cols[1], cols[2]
        elif len(cols) >= 2:
            status, old, path = cols[0][:1], None, cols[-1]
        else:
            continue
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


def stash_diff(repo: Path, ref: str | None, path: str | None) -> dict:
    ref = _stash_ref(ref)
    if not path:
        raise ApiError(400, "path_required", "缺少文件路径")
    old_text = ""
    try:
        old_text = run_git_text(repo, ["show", f"{ref}^1:{path}"])
    except ApiError:
        old_text = ""
    try:
        new_text = run_git_text(repo, ["show", f"{ref}:{path}"])
    except ApiError:
        try:
            new_text = run_git_text(repo, ["show", f"{ref}^3:{path}"])
        except ApiError:
            new_text = ""
    binary = _looks_binary(old_text.encode("utf-8", errors="replace")) or _looks_binary(new_text.encode("utf-8", errors="replace"))
    return {
        "path": path,
        "old_text": None if binary else old_text,
        "new_text": None if binary else new_text,
        "binary": binary,
    }


def stash_apply(repo: Path, ref: str | None, pop: bool = False) -> dict:
    ref = _stash_ref(ref)
    run_git_text(repo, ["stash", "pop" if pop else "apply", ref])
    return {"ref": ref, "popped": bool(pop)}


def stash_drop(repo: Path, ref: str | None) -> dict:
    ref = _stash_ref(ref)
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


def push(repo: Path, remote: str = "origin", branch: str | None = None) -> dict:
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    ref = branch or _current_branch(repo)
    out = run_git_text(repo, ["push", remote, ref], timeout=30)
    return {"remote": remote, "branch": ref, "output": out.strip()}


def pull(repo: Path, remote: str = "origin", branch: str | None = None) -> dict:
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    ref = branch or _current_branch(repo)
    try:
        out = run_git_text(repo, ["pull", "--ff-only", remote, ref], timeout=30)
    except ApiError as exc:
        raise ApiError(409, "pull_not_ff", "本地与远程已分叉，请先处理；本工具不会自动 merge") from exc
    return {"remote": remote, "branch": ref, "output": out.strip()}


def fetch(repo: Path, remote: str = "origin") -> dict:
    if not _remote_exists(repo, remote):
        raise ApiError(400, "no_remote", f"没有配置远程 {remote}")
    out = run_git_text(repo, ["fetch", remote], timeout=30)
    return {"remote": remote, "output": out.strip()}


def merge(repo: Path, branch: str | None) -> dict:
    if not branch:
        raise ApiError(400, "branch_required", "缺少要合并的分支")
    try:
        run_git_text(repo, ["merge", "--no-edit", branch], timeout=30)
        return {"status": "merged", "conflicts": []}
    except ApiError as exc:
        st = status(repo)
        if st["conflicts"]:
            return {"status": "conflicts", "conflicts": st["conflicts"]}
        raise exc


def merge_abort(repo: Path) -> dict:
    run_git_text(repo, ["merge", "--abort"])
    return {"status": "aborted"}


def reset(repo: Path, commit_hash: str | None, mode: str | None, confirm: bool = False) -> dict:
    if not commit_hash:
        raise ApiError(400, "commit_required", "缺少目标提交")
    if mode not in ("soft", "mixed", "hard"):
        raise ApiError(400, "bad_mode", "mode 只能是 soft/mixed/hard")
    if mode == "hard" and not confirm:
        raise ApiError(400, "confirm_required", "强行合并会丢弃未提交改动，需要确认")
    flag = {"soft": "--soft", "mixed": "--mixed", "hard": "--hard"}[mode]
    run_git_text(repo, ["reset", flag, commit_hash])
    return {"commit": commit_hash, "mode": mode}


# ---------- history ----------

LOG_FORMAT = "%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1e"


def _parse_log(raw: str) -> list[dict]:
    out = []
    for rec in raw.split("\x1e"):
        rec = rec.strip("\n\r")
        if not rec:
            continue
        parts = rec.split("\x1f")
        if len(parts) < 6:
            continue
        sha, parents, author, email, date, subject = parts[:6]
        out.append({
            "hash": sha,
            "parents": [p for p in parents.split() if p],
            "author": author,
            "email": email,
            "date": date,
            "subject": subject,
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
        path: str = "") -> dict:
    skip = max(0, int(skip))
    limit = max(1, min(int(limit), 1000))
    args = ["log", "--date-order", "--parents", f"--format={LOG_FORMAT}"]
    if branch:
        args.append(branch)
    else:
        args.append("--all")
    if path:
        args.extend(["--", path])
    try:
        raw = run_git_text(repo, args, timeout=60)
    except ApiError:
        return {"commits": [], "has_more": False, "total": 0}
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
    return {"commits": page, "has_more": skip + limit < total, "total": total}


def commit_detail(repo: Path, commit_hash: str | None) -> dict:
    if not commit_hash:
        raise ApiError(400, "commit_required", "缺少 hash")
    fmt = "%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b"
    raw = run_git_text(repo, ["show", "-s", f"--format={fmt}", commit_hash])
    parts = raw.split("\x1f")
    if len(parts) < 7:
        raise ApiError(404, "commit_not_found", "找不到这个提交")
    sha, parents, author, email, date, subject, body = parts[:7]
    name_status = run_git_text(repo, ["diff-tree", "--root", "--no-commit-id", "--name-status", "-r", "-m", commit_hash])
    numstat = run_git_text(repo, ["diff-tree", "--root", "--no-commit-id", "--numstat", "-r", "-m", commit_hash])
    adds: dict[str, tuple[int | None, int | None]] = {}
    for line in numstat.splitlines():
        cols = line.split("\t")
        if len(cols) >= 3:
            a, d, p = cols[0], cols[1], cols[2]
            adds[p] = (int(a) if a.isdigit() else None, int(d) if d.isdigit() else None)
    files = []
    seen: set[str] = set()
    for line in name_status.splitlines():
        cols = line.split("\t")
        if len(cols) >= 4 and cols[0].startswith("R"):
            status, old, p = "R", cols[1], cols[2]
        elif len(cols) >= 2:
            status, old, p = cols[0][:1], None, cols[-1]
        else:
            continue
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


def commit_diff(repo: Path, commit_hash: str | None, path: str | None) -> dict:
    if not commit_hash or not path:
        raise ApiError(400, "commit_required", "缺少 hash/path")
    try:
        parents = run_git_text(repo, ["rev-list", "--parents", "-n", "1", commit_hash]).split()
    except ApiError as exc:
        raise ApiError(404, "commit_not_found", "找不到这个提交") from exc
    old_text = ""
    if len(parents) > 1:
        try:
            old_text = run_git_text(repo, ["show", f"{parents[1]}:{path}"])
        except ApiError:
            old_text = ""
    try:
        new_text = run_git_text(repo, ["show", f"{commit_hash}:{path}"])
    except ApiError:
        new_text = ""
    binary = _looks_binary(old_text.encode("utf-8", errors="replace")) or _looks_binary(new_text.encode("utf-8", errors="replace"))
    return {
        "path": path,
        "old_text": None if binary else old_text,
        "new_text": None if binary else new_text,
        "binary": binary,
    }
