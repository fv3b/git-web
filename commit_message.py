"""Generate a commit message from staged changes through a real OpenCode session.

A short-lived helper session is created (and deleted afterwards) so the model
gets OpenCode's normal system prompt and can follow the repository's own commit
style.  The helper is titled ``临时：git-web 提交日志`` and the ledger scanner
also ignores archived / ``临时：git-web%`` sessions as a second line of defense.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import tempfile
import threading
import urllib.parse
from datetime import datetime
from pathlib import Path

from paths import ApiError, run_git_text

_LOCK = threading.Lock()
MAX_DIFF = 40000
MAX_EXCERPT = 6000
SESSION_TITLE_PREFIX = "临时：git-web 提交日志"
API_TIMEOUT = 60
WAIT_TIMEOUT = 240


class CommitMessageError(ApiError):
    def __init__(self, detail: str, code: str = "commit_message_failed"):
        super().__init__(502, code, detail)


def _staged_diff(repo: Path) -> tuple[str, str]:
    stat = run_git_text(repo, ["diff", "--cached", "--stat", "--no-color"])
    diff = run_git_text(repo, ["diff", "--cached", "--unified=3", "--no-color"])
    if len(diff) > MAX_DIFF:
        diff = diff[:MAX_DIFF] + "\n…（差异过长，已截断）"
    return stat, diff


def _recent_commits(repo: Path) -> str:
    try:
        return run_git_text(repo, ["log", "-15", "--format=%s", "--no-color"]).strip()
    except ApiError:
        return ""


def _clip(text: str, limit: int) -> str:
    text = (text or "").strip()
    if len(text) <= limit:
        return text
    return text[:limit].rstrip() + "\n…（已截断）"


def _change_scale(stat: str) -> str:
    files = 0
    adds = 0
    dels = 0
    m = re.search(r"(\d+) files? changed", stat or "")
    if m:
        files = int(m.group(1))
    m = re.search(r"(\d+) insertions?\(\+\)", stat or "")
    if m:
        adds = int(m.group(1))
    m = re.search(r"(\d+) deletions?\(-\)", stat or "")
    if m:
        dels = int(m.group(1))
    if not files:
        files = len([line for line in (stat or "").splitlines() if " | " in line])
    total = adds + dels
    if not files:
        return "medium"
    if files <= 3 and total <= 80:
        return "small"
    if files <= 10 and total <= 400:
        return "medium"
    return "large"


def _scale_instruction(scale: str) -> str:
    if scale == "small":
        return "本次改动很小：只写一行提交说明，不要正文、不要列表。"
    if scale == "medium":
        return "本次改动中等：最多写 3 条短列表；测试、文档、格式等配套改动合并到一条或省略。"
    return "本次改动较大：最多写 6 条，可按模块分组；每条一行，不要子列表。"


def _trim_for_scale(message: str, scale: str) -> str:
    subject, sep, body = (message or "").partition("\n\n")
    if not sep or not body.strip():
        return subject.rstrip()
    if scale == "small":
        return subject.rstrip()
    limit = 3 if scale == "medium" else 6
    kept: list[str] = []
    for line in body.splitlines():
        if not line.strip():
            continue
        kept.append(line.rstrip())
        if len(kept) >= limit:
            break
    return subject.rstrip() + ("\n\n" + "\n".join(kept) if kept else "")


def _compose_prompt(repo: Path, stat: str, diff: str, excerpt: str = "") -> str:
    log = _recent_commits(repo)
    scale = _change_scale(stat)
    parts = [
        f"项目/仓库：{repo.name}",
        "",
        "写一份提交日志。只输出提交日志本身，不要解释、不要代码围栏、不要“白话”段。",
        "优先模仿本仓库最近提交的简洁写法：能一行说清就一行，不要复述每个文件。",
        _scale_instruction(scale),
        "第一行写整体总览，概括这次改动的主要范围或主题；下面每个独立主题一行，按主次排序，每行简短。",
        "总览行尽量不超过 50 个汉字，不写成长因果句；测试/文档等配套改动不要单独占一条，除非它是主要交付。",
        "",
        "## 本仓库最近的提交",
        log or "（仓库还没有提交记录）",
        "",
    ]
    if excerpt:
        parts += [
            "## 可能相关的最近会话（无关就忽略）",
            excerpt,
            "",
        ]
    parts += [
        "## 已暂存文件",
        stat.strip(),
        "",
        "## 已暂存 diff",
        diff.strip(),
    ]
    return "\n".join(parts)


def build_prompt(repo: Path) -> str:
    stat, diff = _staged_diff(repo)
    if not stat.strip() and not diff.strip():
        raise ApiError(400, "nothing_staged", "先暂存文件再生成提交日志")
    return _compose_prompt(repo, stat, diff)


def clean_message(text: str) -> str:
    text = (text or "").strip()
    if not text:
        return ""
    text = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    text = re.split(r"\n?\s*#{1,6}\s*白话\s*[:：]?", text, maxsplit=1)[0]
    text = re.split(r"\n\s*白话\s*[:：]", text, maxsplit=1)[0]

    lines: list[str] = []
    for raw in text.splitlines():
        line = raw.rstrip()
        stripped = line.strip().strip("`").strip()
        if not stripped:
            lines.append("")
            continue
        stripped = re.sub(r"^#{1,6}\s*", "", stripped)
        stripped = re.sub(r"^(提交说明|提交信息|commit message)\s*[:：]\s*", "", stripped, flags=re.I)
        stripped = stripped.strip().strip("`").strip()
        if stripped:
            lines.append(stripped)

    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    if not lines:
        return ""

    # Keep the whole generated message. Git history can ellipsize a long subject
    # for display, but silently cutting it here loses the model's actual text.
    subject = re.sub(r"^[-*+]\s+", "", lines[0]).strip().strip("\"'“”").strip()
    if not subject:
        return ""

    body: list[str] = []
    for line in lines[1:]:
        if not line:
            if body and body[-1] != "":
                body.append("")
            continue
        body.append(line)
    while body and not body[0]:
        body.pop(0)
    while body and not body[-1]:
        body.pop()
    message = subject + ("\n\n" + "\n".join(body) if body else "")
    return message.rstrip()


def _opencode_exe() -> str | None:
    exe = shutil.which("opencode")
    if exe:
        p = Path(exe)
        if p.suffix.lower() in (".cmd", ".bat"):
            # The generated .cmd shim passes non-ASCII args through cmd.exe,
            # which mangles Chinese prompts on Windows.  Use the real binary.
            candidate = p.parent / "node_modules" / "@opencode" / "cli" / "bin" / "opencode.exe"
            if candidate.exists():
                return str(candidate)
        return exe
    # A GUI app launched from Finder gets a minimal PATH, so `which` may miss
    # a Homebrew / bun / local install even though the terminal can find it.
    for candidate in (
        Path("/opt/homebrew/bin/opencode"),
        Path("/usr/local/bin/opencode"),
        Path.home() / ".local" / "bin" / "opencode",
        Path.home() / ".bun" / "bin" / "opencode",
        Path.home() / ".opencode" / "bin" / "opencode",
    ):
        if candidate.is_file():
            return str(candidate)
    for base in (Path(os.environ.get("APPDATA", "")), Path("C:/ProgramData")):
        candidate = base / "npm" / "node_modules" / "@opencode" / "cli" / "bin" / "opencode.exe"
        if candidate.exists():
            return str(candidate)
    return None


def _api(
    method: str,
    path: str,
    body: dict | None = None,
    *,
    timeout: int = API_TIMEOUT,
) -> dict:
    exe = _opencode_exe()
    if not exe:
        raise CommitMessageError("没有找到 opencode 命令，无法调用 Agent 生成提交日志")
    cmd = [exe, "api", method, path]
    if body is not None:
        cmd += ["-d", json.dumps(body, ensure_ascii=False)]
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(Path.home()),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
            shell=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise CommitMessageError("Agent 生成超时，请重试", "commit_message_timeout") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise CommitMessageError("Agent 生成失败：" + (detail[-300:] or f"退出码 {proc.returncode}"))
    if not (proc.stdout or "").strip():
        return {}
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise CommitMessageError("Agent 返回格式无法解析") from exc
    return data if isinstance(data, dict) else {}


def _recent_session(repo: Path) -> dict | None:
    query = urllib.parse.urlencode({
        "limit": "50",
        "order": "desc",
        "archived": "false",
    })
    try:
        data = _api("GET", f"/api/session?{query}")
    except CommitMessageError:
        return None
    repo_path = repo.resolve()
    for session in data.get("data") or []:
        if not isinstance(session, dict):
            continue
        title = (session.get("title") or "").strip()
        if title.startswith(SESSION_TITLE_PREFIX):
            continue
        if session.get("parentID"):
            continue
        if not session.get("agent"):
            continue
        times = session.get("time") or {}
        if not times.get("idle") or (times.get("busy") or 0) > times.get("idle"):
            continue
        if session.get("outcome") not in ("succeeded", "interrupted"):
            continue
        location = (session.get("location") or {}).get("directory") or ""
        if not location:
            continue
        try:
            location_path = Path(location).resolve()
        except (OSError, ValueError):
            continue
        if location_path != repo_path and not location_path.is_relative_to(repo_path):
            continue
        return session
    return None


def _text_parts(message: dict) -> str:
    return "\n".join(
        part.get("text", "")
        for part in message.get("content") or []
        if part.get("type") == "text"
    ).strip()


def _session_excerpt(session: dict) -> str:
    sid = (session.get("id") or "").strip()
    if not sid:
        return ""
    try:
        data = _api("GET", f"/api/session/{sid}/context")
    except CommitMessageError:
        return ""
    messages = [m for m in data.get("data") or [] if isinstance(m, dict)]
    users = [m.get("text", "").strip() for m in messages if m.get("type") == "user" and m.get("text")]
    assistants = [_text_parts(m) for m in messages if m.get("type") == "assistant"]
    assistants = [text for text in assistants if text]

    chunks: list[str] = []
    if users:
        chunks.append("用户最初的要求：\n" + _clip(users[0], 1200))
        if len(users) > 1:
            chunks.append("用户最近的补充：\n" + _clip(users[-1], 900))
    if assistants:
        chunks.append("助手最后的说明：\n" + _clip(assistants[-1], 2800))
    return _clip("\n\n".join(chunks), MAX_EXCERPT)


def _delete_session(session_id: str) -> None:
    try:
        _api("POST", f"/api/session/{session_id}/interrupt", timeout=30)
    except CommitMessageError:
        pass
    try:
        _api("DELETE", f"/api/session/{session_id}", timeout=30)
        return
    except CommitMessageError:
        pass
    try:
        _api("PATCH", f"/api/session/{session_id}", {"archived": True}, timeout=30)
    except CommitMessageError:
        pass


def _generate_in_session(repo: Path, prompt: str, model: dict | None = None) -> str:
    # The prompt can be tens of kilobytes; Windows caps command-line arguments
    # at 32K characters, so the session reads it from a temp file instead.
    prompt_path = ""
    session_id = ""
    try:
        with tempfile.NamedTemporaryFile(
            "w", encoding="utf-8", suffix=".md", prefix="git-web-commit-", delete=False
        ) as handle:
            handle.write(prompt)
            prompt_path = handle.name

        body = {
            "title": f"{SESSION_TITLE_PREFIX} {datetime.now():%Y-%m-%d %H:%M:%S}",
            "agent": "build",
            "location": {"directory": str(repo)},
            "permissions": [
                {"action": "bash", "resource": "*", "effect": "deny"},
                {"action": "edit", "resource": "*", "effect": "deny"},
                {"action": "write", "resource": "*", "effect": "deny"},
                {"action": "read", "resource": "*", "effect": "allow"},
                {"action": "external_directory", "resource": "*", "effect": "allow"},
            ],
        }
        if model:
            body["model"] = model
        data = _api("POST", "/api/session", body)
        session_id = ((data.get("data") or {}).get("id") or "").strip()
        if not session_id:
            raise CommitMessageError("Agent 没有创建会话")

        instruction = (
            "请读取这个文件：\n"
            + prompt_path
            + "\n按文件里的要求写提交日志。只输出提交日志本身。"
        )
        _api("POST", f"/api/session/{session_id}/prompt", {"text": instruction})
        _api("POST", f"/api/experimental/session/{session_id}/wait", timeout=WAIT_TIMEOUT)
        messages = _api(
            "GET",
            f"/api/session/{session_id}/message?type=assistant&limit=1&order=desc",
        )
        for message in messages.get("data") or []:
            text = _text_parts(message)
            if text:
                return text
        raise CommitMessageError("Agent 没有返回可用的提交日志")
    finally:
        if session_id:
            _delete_session(session_id)
        if prompt_path:
            try:
                os.remove(prompt_path)
            except OSError:
                pass


def generate(repo: Path) -> dict:
    stat, diff = _staged_diff(repo)
    if not stat.strip() and not diff.strip():
        raise ApiError(400, "nothing_staged", "先暂存文件再生成提交日志")
    if not _LOCK.acquire(blocking=False):
        raise CommitMessageError("上一条提交日志还在生成，请稍后再试", "commit_message_busy")
    try:
        session = _recent_session(repo)
        excerpt = _session_excerpt(session) if session else ""
        prompt = _compose_prompt(repo, stat, diff, excerpt)
        model = session.get("model") if session else None
        raw = _generate_in_session(repo, prompt, model if isinstance(model, dict) else None)
        if "## 已暂存 diff" in raw or "## 本仓库最近的提交" in raw:
            raise CommitMessageError("Agent 返回了提示词而不是提交日志")
        message = clean_message(raw)
        if not message:
            raise CommitMessageError("Agent 没有返回可用的提交日志")
        message = _trim_for_scale(message, _change_scale(stat))
        return {"message": message, "source": "session"}
    finally:
        _LOCK.release()
