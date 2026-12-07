from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from helpers import make_repo

import paths


class PathTests(unittest.TestCase):
    def test_rejects_missing_path(self):
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(paths.ApiError) as ctx:
                paths.resolve_repo(str(Path(td) / "missing"))
            self.assertEqual(ctx.exception.code, "repo_not_found")

    def test_rejects_non_git_dir(self):
        with tempfile.TemporaryDirectory() as td:
            with self.assertRaises(paths.ApiError) as ctx:
                paths.resolve_repo(td)
            self.assertEqual(ctx.exception.code, "not_a_git_repo")

    def test_rejects_bare_repo(self):
        with tempfile.TemporaryDirectory() as td:
            bare = Path(td) / "bare.git"
            import subprocess
            subprocess.run(["git", "init", "--bare", "-q", str(bare)], check=True)
            with self.assertRaises(paths.ApiError) as ctx:
                paths.resolve_repo(str(bare))
            self.assertEqual(ctx.exception.code, "bare_repo")

    def test_accepts_repo_root_and_subdir(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            self.assertEqual(paths.resolve_repo(str(repo)), repo.resolve())
            (repo / "sub").mkdir()
            self.assertEqual(paths.resolve_repo(str(repo / "sub")), repo.resolve())

    def test_file_escape_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            for rel in ("../outside", "/etc/passwd", "a/../../outside", ".git/config"):
                with self.assertRaises(paths.ApiError) as ctx:
                    paths.resolve_file(repo, rel)
                self.assertEqual(ctx.exception.code, "path_escape")


if __name__ == "__main__":
    unittest.main()
