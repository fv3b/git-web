"""Native folder picker for the local git-web UI."""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path

from paths import ApiError

_LOCK = threading.Lock()

_MACOS_SCRIPT = """
on run argv
  set startPath to item 1 of argv
  try
    set startFolder to POSIX file startPath as alias
  on error
    set startFolder to POSIX file (POSIX path of (path to home folder)) as alias
  end try
  -- osascript is a background process; without activating Finder first the
  -- choose folder panel can be created behind the app and look like a failure.
  try
    tell application "Finder" to activate
  end try
  try
    set chosen to choose folder with prompt "选择 Git 仓库" default location startFolder
  on error number -128
    return ""
  end try
  return POSIX path of chosen
end run
"""


def _macos_helper() -> Path | None:
    """Prefer a bundled native NSOpenPanel helper, else compile the source.

    The helper is a real AppKit process: it activates itself and centers the
    panel.  `osascript choose folder` can open behind the app (or partly
    off-screen) and is only a fallback now.
    """
    here = Path(__file__).resolve().parent
    bundled = here / "folder-picker"
    if bundled.is_file() and os.access(bundled, os.X_OK):
        return bundled

    source = here / "folder_picker.swift"
    if not source.is_file():
        source = here / "macos" / "folder_picker.swift"
    if not source.is_file():
        return None

    cache_dir = Path.home() / "Library" / "Caches" / "git-web"
    helper = cache_dir / "folder-picker"
    try:
        if helper.is_file() and helper.stat().st_mtime >= source.stat().st_mtime:
            return helper
        swiftc = shutil.which("swiftc")
        if not swiftc:
            return None
        cache_dir.mkdir(parents=True, exist_ok=True)
        proc = subprocess.run(
            [swiftc, "-O", str(source), "-o", str(helper)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=90,
            shell=False,
        )
        if proc.returncode == 0 and helper.is_file():
            return helper
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _pick_macos(initial: str | None) -> str:
    start = str(Path.home())
    if initial:
        try:
            candidate = Path(initial).expanduser()
            if candidate.is_dir():
                start = str(candidate)
        except (OSError, ValueError):
            pass

    helper = _macos_helper()
    if helper is not None:
        try:
            proc = subprocess.run(
                [str(helper), start],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=600,
                shell=False,
            )
            if proc.returncode == 0:
                selected = (proc.stdout or "").strip()
                return str(Path(selected)) if selected else ""
        except (OSError, subprocess.SubprocessError):
            pass

    try:
        proc = subprocess.run(
            ["osascript", "-e", _MACOS_SCRIPT, start],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=600,
            shell=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise ApiError(504, "picker_timeout", "文件夹选择器等待超时") from exc
    except OSError as exc:
        raise ApiError(501, "picker_unavailable", f"无法打开系统文件夹选择器：{exc}") from exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip()
        raise ApiError(500, "picker_failed", detail or "打开文件夹选择器失败")
    selected = (proc.stdout or "").strip()
    if not selected:
        return ""
    # osascript returns a trailing slash for folders; normalize it so the path
    # can be compared with normal Python paths and used as a repo argument.
    return str(Path(selected))


def pick_folder(initial: str | None = None) -> str:
    """Open the OS folder picker and return the selected absolute path.

    The server is local-only (127.0.0.1), so the dialog belongs to the same
    machine as the person using the page.  An empty string means cancelled.
    """
    if sys.platform == "darwin":
        # Tk is not part of the Python runtime bundled with the macOS app.  The
        # native `choose folder` dialog needs no extra dependency and looks
        # like a normal macOS panel, so prefer it on macOS.
        if not _LOCK.acquire(timeout=2):
            raise ApiError(409, "picker_busy", "文件夹选择器已经打开")
        try:
            return _pick_macos(initial)
        finally:
            _LOCK.release()

    try:
        import tkinter as tk
        from tkinter import filedialog
    except Exception as exc:  # Tk is missing in some minimal Python builds.
        raise ApiError(501, "picker_unavailable", "当前环境无法打开文件夹选择器") from exc

    if not _LOCK.acquire(timeout=2):
        raise ApiError(409, "picker_busy", "文件夹选择器已经打开")

    root = None
    try:
        root = tk.Tk()
        root.withdraw()
        try:
            root.attributes("-topmost", True)
            root.update_idletasks()
        except tk.TclError:
            pass

        start = None
        if initial:
            try:
                candidate = Path(initial).expanduser()
                if candidate.is_dir():
                    start = str(candidate)
            except (OSError, ValueError):
                start = None
        if not start:
            start = str(Path.home())

        selected = filedialog.askdirectory(
            parent=root,
            title="选择 Git 仓库",
            initialdir=start,
            mustexist=True,
        )
        return selected or ""
    except ApiError:
        raise
    except Exception as exc:
        raise ApiError(500, "picker_failed", f"打开文件夹选择器失败：{exc}") from exc
    finally:
        if root is not None:
            try:
                root.destroy()
            except Exception:
                pass
        _LOCK.release()
