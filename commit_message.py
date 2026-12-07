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
        f"项目/仓库：{repo.name}\n"
        "根据下面已暂存的 Git 改动，写一条中文提交说明。要求：\n"
        "- 先按模块/目录归类（例如 文件管理、历史图、many 示例、README 文档），不要逐文件罗列。\n"
        "- 第一行格式：`<项目名> / <模块>：<一句话行为变化>`；涉及多个模块时写最主要的 1~2 个模块。\n"
        "- 第一行不超过 50 个汉字。\n"
        "- 正文最多 3 条，每条以模块名开头，写该模块整体改了什么；同一模块的多个文件合并成一条。\n"
        "- 不要写“本次提交”“更新代码”这种空话；优先写用户能感知的行为变化。\n"
        "- 只输出提交说明本身，不要解释、不要代码围栏、不要“白话”段。\n"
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
    last_error = "Agent 生成失败"
    for _attempt in range(2):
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
        except subprocess.TimeoutExpired:
            last_error = "Agent 生成超时，请重试"
            continue
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "").strip()
            last_error = "Agent 生成失败：" + (detail[-300:] or f"退出码 {proc.returncode}")
            continue
        try:
            data = json.loads(proc.stdout)
        except json.JSONDecodeError:
            last_error = "Agent 返回格式无法解析"
            continue
        text = ((data.get("data") or {}).get("text") or "").strip()
        if text:
            return text
        last_error = "Agent 没有返回可用的提交日志"
    raise CommitMessageError(last_error)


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
