"""Repo/file path resolution with escape checks for git-web."""
from __future__ import annotations

import os
import re
import subprocess
import sys
from pathlib import Path

GIT_ENV = {
    "GIT_TERMINAL_PROMPT": "0",
    "GCM_INTERACTIVE": "never",
}


def _protect_local_files(repo, *targets, code="local_file"):
    """Include ignored files, and check both directions of file/dir replacement."""
    def names(args):
        for item in run_git_bytes(repo, args).split(b"\0"):
            if item:
                yield item.rstrip(b"/").decode("utf-8", "surrogateescape")

    def key(name):
        return name.casefold() if os.name == "nt" or sys.platform == "darwin" else name

    def parents(name):
        while "/" in name:
            name = name.rsplit("/", 1)[0]
            yield name

    files = {key(p) for target in targets for p in names(["ls-tree", "-r", "--name-only", "-z", target])}
    dirs = {d for p in files for d in parents(p)}
    for local in names(["ls-files", "--others", "-z"]):
        name = key(local)
        if name in files or name in dirs or any(d in files for d in parents(name)):
            raise ApiError(409, code, f"操作可能覆盖本地文件或目录「{local}」，已停止。请先将它移到仓库外。")


def _worktree_command(repo, args):
    """One policy for whole-tree writes, used by both text and byte runners."""
    verb, *params = args
    if verb == "switch" and ((len(params) == 2 and params[0] in ("--", "-c"))
                             or (len(params) == 3 and params[0] == "-c"
                                 and re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", params[2]))):
        return ["switch", "--no-overwrite-ignore", *params]
    if verb == "merge" and params == ["--abort"]:
        _protect_local_files(repo, "HEAD")
        return args
    if len(params) == 2 and re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", params[1]):
        mode, target = params
        if verb == "merge" and mode in ("--ff-only", "--no-edit"):
            # A real three-way merge can ignore the native protection flag.
            _protect_local_files(repo, target)
            return ["merge", "--no-overwrite-ignore", mode, target]
        if verb == "reset" and mode == "--hard":
            _protect_local_files(repo, target, code="reset_local_file")
            return args
        if verb == "stash" and mode == "apply":
            targets = [target]
            if run_git_text_status(repo, ["rev-parse", "--verify", "-q", target + "^3"], ok_codes=(0, 1))[0] == 0:
                targets.append(target + "^3")
            _protect_local_files(repo, *targets)
            return args
    raise ApiError(409, "unchecked_update", f"未定义安全执行方式，已阻止 git {verb}")


def _git_args(repo, args):
    command = args
    while command and command[0].startswith("-"):
        if command[0] in ("--literal-pathspecs", "--no-optional-locks", "--no-lazy-fetch"):
            command = command[1:]
        elif command[0] == "-c":
            command = command[2:]
        else:
            raise ApiError(409, "unchecked_update", "未定义此 Git 全局选项的处理方式")
    verb = command[0]
    options = command[1:command.index("--")] if "--" in command else command[1:]
    if (verb in {"switch", "pull", "merge", "rebase", "cherry-pick", "revert", "clean"}
            or (verb == "checkout" and command[1:3] != ["--merge", "--"])
            or (verb == "stash" and command[1:2] not in (["list"], ["show"], ["push"], ["drop"]))
            or (verb == "reset" and any(flag in options for flag in ("--hard", "--merge", "--keep")))):
        return _worktree_command(repo, command)
    # Scope literal matching to explicit path lists. Inheriting it for a
    # pathless stash breaks Git's internal cleanup of untracked files.
    if "--" in args and args[0] not in ("grep", "--literal-pathspecs"):
        return ["--literal-pathspecs", *args]
    return args


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, detail: str = ""):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.detail = detail


def run_git_text(
    repo: Path,
    args: list[str],
    *,
    input_text: str | None = None,
    timeout: int = 30,
) -> str:
    code, out = run_git_text_status(
        repo, args, input_text=input_text, timeout=timeout, ok_codes=(0,),
    )
    return out


def run_git_text_status(
    repo: Path,
    args: list[str],
    *,
    input_text: str | None = None,
    timeout: int = 30,
    ok_codes: tuple[int, ...] = (0,),
) -> tuple[int, str]:
    """Run git and return (exit code, stdout), accepting the given exit codes.

    `git grep` uses exit 1 for "no matches", so callers that need that outcome
    must opt into it instead of treating it as an error.
    """
    env = os.environ.copy()
    env.update(GIT_ENV)
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo), *_git_args(repo, args)],
            input=input_text.encode("utf-8") if input_text is not None else None,
            capture_output=True,
            text=False,
            timeout=timeout,
            env=env,
            shell=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ApiError(504, "git_timeout", f"git 超时（{timeout}s）：{' '.join(args)}") from exc
    if proc.returncode not in ok_codes:
        detail = (proc.stderr or proc.stdout or b"").decode("utf-8", errors="replace").strip()
        raise ApiError(400, "git_failed", detail or "git 命令失败")
    # A replacement character in a machine-readable filename can identify
    # a different file. Refuse such lists rather than returning lossy paths.
    try:
        return proc.returncode, proc.stdout.decode("utf-8", errors="strict" if "-z" in args else "replace")
    except UnicodeDecodeError as exc:
        raise ApiError(409, "invalid_path_encoding", "Git 返回了无法准确识别的路径，已停止操作") from exc


def run_git_bytes(
    repo: Path,
    args: list[str],
    *,
    input_bytes: bytes | None = None,
    index_file: Path | None = None,
    timeout: int = 30,
) -> bytes:
    """Run git with raw stdin/stdout; avoids Windows text-mode CRLF translation."""
    env = os.environ.copy()
    env.update(GIT_ENV)
    if index_file is not None:
        env["GIT_INDEX_FILE"] = str(index_file)
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo), *_git_args(repo, args)],
            input=input_bytes,
            capture_output=True,
            timeout=timeout,
            env=env,
            shell=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ApiError(504, "git_timeout", f"git 超时（{timeout}s）：{' '.join(args)}") from exc
    if proc.returncode != 0:
        detail = proc.stderr.decode("utf-8", errors="replace").strip()
        raise ApiError(400, "git_failed", detail or "git 命令失败")
    return proc.stdout


def resolve_repo(raw: str | None) -> Path:
    if not raw or not str(raw).strip():
        raise ApiError(400, "repo_required", "缺少 repo 参数")
    p = Path(str(raw)).expanduser()
    if not p.exists():
        raise ApiError(404, "repo_not_found", f"路径不存在：{p}")
    if not p.is_dir():
        raise ApiError(400, "repo_not_dir", f"不是目录：{p}")
    p = p.resolve()
    try:
        is_bare = run_git_text(p, ["rev-parse", "--is-bare-repository"]).strip() == "true"
    except ApiError as exc:
        raise ApiError(400, "not_a_git_repo", f"不是 git 仓库：{p}") from exc
    if is_bare:
        raise ApiError(400, "bare_repo", "这是 bare 仓库，不能直接编辑工作树")
    try:
        top = run_git_text(p, ["rev-parse", "--show-toplevel"]).removesuffix("\n")
    except ApiError as exc:
        raise ApiError(400, "not_a_git_repo", f"不是 git 工作树：{p}") from exc
    root = Path(top).resolve()
    if not root.exists():
        raise ApiError(400, "repo_root_missing", f"仓库根不存在：{root}")
    return root


def resolve_file(repo: Path, rel: str | None, *, must_exist: bool = True) -> Path:
    target = resolve_path(repo, rel, must_exist=must_exist)
    if must_exist and target.exists() and not target.is_file():
        raise ApiError(400, "not_a_file", f"不是文件：{rel}")
    return target


def resolve_path(repo: Path, rel: str | None, *, must_exist: bool = True) -> Path:
    if not rel or not str(rel).strip():
        raise ApiError(400, "path_required", "缺少文件路径")
    raw = str(rel).replace("\\", "/") if os.name == "nt" else str(rel)
    if raw.startswith("/") or raw.startswith("../") or "/../" in raw or raw == "..":
        raise ApiError(400, "path_escape", "文件路径越界")
    parts = [part for part in raw.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise ApiError(400, "path_escape", "文件路径越界")
    if os.name == "nt" and any(part.endswith((" ", ".")) or ":" in part for part in parts):
        raise ApiError(400, "ambiguous_path", "Windows 无法准确识别此路径，已停止操作")
    if any(part.casefold() == ".git" for part in parts):
        raise ApiError(400, "path_escape", "不能操作 .git 内部路径")
    target = repo.joinpath(*parts)
    base = target if target.exists() else target.parent
    try:
        resolved_base = base.resolve()
        resolved_base.relative_to(repo.resolve())
    except (OSError, ValueError) as exc:
        raise ApiError(400, "path_escape", "文件路径越界") from exc
    if must_exist and not target.exists():
        raise ApiError(404, "file_not_found", f"文件不存在：{raw}")
    return target
