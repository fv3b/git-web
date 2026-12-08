"""Native folder picker for the local git-web UI."""
from __future__ import annotations

import threading
from pathlib import Path

from paths import ApiError

_LOCK = threading.Lock()


def pick_folder(initial: str | None = None) -> str:
    """Open the OS folder picker and return the selected absolute path.

    The server is local-only (127.0.0.1), so the dialog belongs to the same
    machine as the person using the page.  An empty string means cancelled.
    """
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
