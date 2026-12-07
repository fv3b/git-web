"""Generate a short, human-readable commit message from staged changes.

Uses OpenCode's stateless text-generation endpoint, so no session is created
and the helper run cannot become ledger evidence.  The ledger scanner also
ignores archived / ``临时：git-web%`` sessions as a second line of defense.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
from pathlib import Path

from paths import ApiError, run_git_text

_LOCK = threading.Lock()
MAX_DIFF = 7000
MODEL_PROVIDER = os.environ.get("GIT_WEB_COMMIT_PROVIDER", "opencode-go")
MODEL_ID = os.environ.get("GIT_WEB_COMMIT_MODEL", "deepseek-v4.1-flash")


class CommitMessageError(ApiError):
    def __init__(self, detail: str, code: str = "commit_message_failed"):
        super().__init__(502, code, detail)


def _staged_diff(repo: Path) -> tuple[str, str]:
    stat = run_git_text(repo, ["diff", "--cached", "--stat", "--no-color"])
    diff = run_git_text(repo, ["diff", "--cached", "--unified=1", "--no-color"])
    if len(diff) > MAX_DIFF:
        diff = diff[:MAX_DIFF] + "\n…（差异过长，已截断）"
    return stat, diff


def build_prompt(repo: Path) -> str:
    stat, diff = _staged_diff(repo)
    if not stat.strip() and not diff.strip():
        raise ApiError(400, "nothing_staged", "先暂存文件再生成提交日志")
    return (
        "根据下面已暂存的 Git 改动，写一条中文提交说明。要求：\n"
        "- 只输出提交说明本身，不要解释、不要代码围栏、不要“白话”段。\n"
        "- 第一行不超过 50 个汉字，概括这次改动。\n"
        "- 如果涉及多个文件或要点，第一行后空一行，最多列 3 条短要点，每条不超过 40 字。\n"
        "- 不要写“本次提交”“更新代码”这种空话；优先写用户能感知的行为变化。\n"
        "- 总长度尽量不超过 6 行。\n\n"
        "已暂存文件：\n" + stat.strip() + "\n\n"
        "改动摘要：\n" + diff.strip()
    )


def clean_message(text: str) -> str:
    text = (text or "").strip()
    if not text:
        return ""
    text = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    text = re.split(r"\n?\s*#{1,3}\s*白话\s*[:：]?", text, maxsplit=1)[0]
    text = re.split(r"\n\s*白话\s*[:：]", text, maxsplit=1)[0]
    lines: list[str] = []
    for raw in text.splitlines():
        line = raw.strip().strip("`").strip()
        if not line:
            continue
        line = re.sub(r"^(提交说明|提交信息|commit message)\s*[:：]\s*", "", line, flags=re.I)
        if not line:
            continue
        lines.append(line)
        if len(lines) >= 6:
            break
    if not lines:
        return ""
    # Keep the subject short and at most three bullets after a blank line.
    subject = lines[0][:60].rstrip()
    rest = [x for x in lines[1:] if x][:3]
    message = subject + ("\n\n" + "\n".join(rest) if rest else "")
    return message[:600].rstrip()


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
    for base in (Path(os.environ.get("APPDATA", "")), Path("C:/ProgramData")):
        candidate = base / "npm" / "node_modules" / "@opencode" / "cli" / "bin" / "opencode.exe"
        if candidate.exists():
            return str(candidate)
    return None


def _generate_text(prompt: str) -> str:
    exe = _opencode_exe()
    if not exe:
        raise CommitMessageError("没有找到 opencode 命令，无法调用 Agent 生成提交日志")
    body = json.dumps({
        "prompt": prompt,
        "model": {"providerID": MODEL_PROVIDER, "id": MODEL_ID},
    }, ensure_ascii=False)
    try:
        proc = subprocess.run(
            [exe, "api", "POST", "/api/experimental/generate/text", "-d", body],
            cwd=str(Path.home()),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            shell=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise CommitMessageError("Agent 生成超时，请重试") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise CommitMessageError("Agent 生成失败：" + (detail[-300:] or f"退出码 {proc.returncode}"))
    try:
        data = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise CommitMessageError("Agent 返回格式无法解析") from exc
    text = ((data.get("data") or {}).get("text") or "").strip()
    if not text:
        raise CommitMessageError("Agent 没有返回可用的提交日志")
    return text


def generate(repo: Path) -> dict:
    prompt = build_prompt(repo)
    if not _LOCK.acquire(blocking=False):
        raise CommitMessageError("上一条提交日志还在生成，请稍后再试", "commit_message_busy")
    try:
        raw = _generate_text(prompt)
        message = clean_message(raw)
        if not message:
            raise CommitMessageError("Agent 没有返回可用的提交日志")
        return {"message": message, "source": "agent"}
    finally:
        _LOCK.release()
