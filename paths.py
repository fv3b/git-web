"""Repo/file path resolution with escape checks for git-web."""
from __future__ import annotations

import os
import subprocess
from pathlib import Path

GIT_ENV = {
    "GIT_TERMINAL_PROMPT": "0",
    "GCM_INTERACTIVE": "never",
}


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
            ["git", "-C", str(repo), *args],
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
    return proc.returncode, proc.stdout.decode("utf-8", errors="replace")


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
            ["git", "-C", str(repo), *args],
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
        top = run_git_text(p, ["rev-parse", "--show-toplevel"]).strip()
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
    raw = str(rel).replace("\\", "/").strip()
    if raw.startswith("/") or raw.startswith("../") or "/../" in raw or raw == "..":
        raise ApiError(400, "path_escape", "文件路径越界")
    parts = [part for part in raw.split("/") if part not in ("", ".")]
    if any(part == ".." for part in parts):
        raise ApiError(400, "path_escape", "文件路径越界")
    if any(part == ".git" for part in parts):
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
