"""Three-way content merge. No worktree, index or visual line pairing involved."""
from base64 import b64decode, b64encode
from pathlib import Path
import re
import subprocess
import tempfile

import drafts
from paths import ApiError


def _units(text):
    return len(text.encode("utf-16-le")) // 2


def _encode(text):
    # One opaque record per logical line. Git can add LF before a conflict
    # marker; include the *actual* terminator in the record. This also makes
    # marker-like user text unambiguous and keeps Git's comparison line-based.
    return b"".join(b64encode(m[0]) + b"\n" for m in re.finditer(rb"[^\n]*\n|[^\n]+$", text.encode()))


def _decode(records):
    return b"".join(b64decode(line, validate=True) for line in records.splitlines()).decode()


_CONFLICT = re.compile(rb"(?ms)^<<<<<<< mine\n(.*?)^\|\|\|\|\|\|\| base\n(.*?)^=======\n(.*?)^>>>>>>> disk\n")


def _positions(tmp, name, text, regions):
    """Locate each marker in one original, independently of merged text offsets."""
    proc = subprocess.run(
        ["git", "diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv",
         "--no-indent-heuristic", "-U0", "--", name, "locations"], cwd=tmp,
        capture_output=True, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=15)
    if proc.returncode != 1:
        raise ValueError("missing marker diff")
    starts = [0]
    starts.extend(m.end() for m in re.finditer("\n", text))
    if starts[-1] != len(text):
        starts.append(len(text))
    offsets = []
    line = cursor = units = 0
    for record in proc.stdout.splitlines():
        if record.startswith(b"@@ "):
            hunk = re.match(rb"@@ -(\d+)(?:,(\d+))? ", record)
            if not hunk:
                raise ValueError("invalid hunk")
            line = int(hunk[1]) - (hunk[2] != b"0")
        elif record == b"+!":
            region = regions[len(offsets)]
            # Common context usually isolates this replacement. If Git grouped
            # adjoining changes, search only forward from the hunk boundary.
            line = max(line, cursor)
            while line < len(starts) and not text.startswith(region, starts[line]):
                line += 1
            if line == len(starts):
                raise ValueError("conflict location missing")
            units += _units(text[starts[cursor]:starts[line]])
            offsets.append(units)
            cursor = line
            line += region.count("\n")
    if len(offsets) != len(regions):
        raise ValueError("missing conflict locations")
    return offsets


def merge(base, mine, disk):
    if not all(isinstance(text, str) for text in (base, mine, disk)):
        raise ApiError(400, "merge", "缺少合并正文")
    if mine == disk or base == disk or mine == base:
        return {"result": disk if mine == base else mine, "conflicts": []}
    root = drafts.DB.parent
    root.mkdir(parents=True, exist_ok=True)
    try:
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            for name, value in (("mine", mine), ("base", base), ("disk", disk)):
                (Path(tmp) / name).write_bytes(_encode(value))
            proc = subprocess.run(
                ["git", "merge-file", "-p", "--diff3", "-L", "mine", "-L", "base",
                 "-L", "disk", "mine", "base", "disk"], cwd=tmp, capture_output=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), timeout=15)
            if not 0 <= proc.returncode <= 127:
                raise ValueError("merge-file failed")
            output = proc.stdout.replace(b"\r\n", b"\n")
            matches = list(_CONFLICT.finditer(output))
            if not matches:
                if proc.returncode:
                    raise ValueError("unexpected conflict count")
                return {"result": _decode(output), "conflicts": []}
            # '!' is outside the record alphabet. Keep all surrounding context
            # so repeated lines and zero-length insertions have distinct anchors.
            regions = [tuple(map(_decode, match.groups())) for match in matches]
            positions = [[None] * len(matches) for _ in range(3)]
            try:
                (Path(tmp) / "locations").write_bytes(_CONFLICT.sub(b"!\n", output))
                for i, (name, text, column) in enumerate(zip(
                        ("mine", "base", "disk"), (mine, base, disk), zip(*regions))):
                    positions[i] = _positions(tmp, name, text, column)
            except (OSError, ValueError, IndexError, subprocess.SubprocessError):
                pass  # Navigation only. Never derive replacement ranges from this diff.
        chunks, conflicts = [], []
        offset = cursor = 0
        for match, (own, _, other), (local, start, remote) in zip(matches, regions, zip(*positions)):
            context = _decode(output[cursor:match.start()])
            offset += _units(context)
            conflicts.append({"start": start, "mineStart": local, "diskStart": remote, "from": offset,
                              "to": offset + _units(own), "own": own, "other": other})
            chunks.extend((context, own))
            offset = conflicts[-1]["to"]
            cursor = match.end()
        chunks.append(_decode(output[cursor:]))
        if min(127, len(conflicts)) != proc.returncode:
            raise ValueError("unexpected conflict count")
        return {"result": "".join(chunks), "conflicts": conflicts}
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        raise ApiError(503, "merge", "Git 无法完成三方合并，原文未写入") from exc
