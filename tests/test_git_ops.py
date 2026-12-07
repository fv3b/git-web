from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from helpers import git, make_repo

import git_ops
from paths import ApiError


class GitOpsTests(unittest.TestCase):
    def test_tree_marks_modified_and_untracked(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            (repo / "b.txt").write_text("new\n", encoding="utf-8")
            rows = {r["path"]: r for r in git_ops.tree(repo)}
            self.assertEqual(rows["a.txt"]["status"], "M")
            self.assertEqual(rows["b.txt"]["status"], "U")

    def test_status_separates_staged_and_unstaged(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            (repo / "a.txt").write_text("one\nTHREE\nthree\n", encoding="utf-8")
            st = git_ops.status(repo)
            self.assertIn("a.txt", [x["path"] for x in st["staged"]])
            self.assertIn("a.txt", [x["path"] for x in st["unstaged"]])

    def test_repo_info_counts_unique_dirty_files(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            (repo / "b.txt").write_text("new\n", encoding="utf-8")
            info = git_ops.repo_info(repo)
            self.assertEqual(info["dirty_count"], 2)

    def test_tree_hidden_and_ignored_toggles(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / ".secret").write_text("x", encoding="utf-8")
            (repo / ".gitignore").write_text("ignored.txt\n", encoding="utf-8")
            (repo / "ignored.txt").write_text("x", encoding="utf-8")
            default = {r["path"] for r in git_ops.tree(repo)}
            self.assertNotIn(".secret", default)
            self.assertNotIn("ignored.txt", default)
            hidden = {r["path"] for r in git_ops.tree(repo, include_hidden=True)}
            self.assertIn(".secret", hidden)
            ignored = {r["path"]: r for r in git_ops.tree(repo, include_hidden=True, include_ignored=True)}
            self.assertEqual(ignored["ignored.txt"]["status"], "I")

    def test_tree_caps_ignored_files(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / ".gitignore").write_text("*.log\n", encoding="utf-8")
            (repo / "a.log").write_text("a", encoding="utf-8")
            (repo / "b.log").write_text("b", encoding="utf-8")
            old = git_ops.MAX_TREE_IGNORED
            git_ops.MAX_TREE_IGNORED = 1
            try:
                rows = git_ops.tree(repo, include_ignored=True)
            finally:
                git_ops.MAX_TREE_IGNORED = old
            self.assertTrue(rows.ignored_truncated)
            self.assertEqual(sum(1 for r in rows if r["ignored"]), 1)

    def test_read_and_save_roundtrip(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            got = git_ops.read_file(repo, "a.txt")
            self.assertEqual(got["text"], "one\ntwo\nthree\n")
            saved = git_ops.save_file(repo, "a.txt", "hello\n")
            self.assertEqual((repo / "a.txt").read_text(encoding="utf-8"), "hello\n")
            self.assertTrue(saved["sha"])

    def test_binary_file_is_not_text(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "bin.dat").write_bytes(b"\x00\x01\x02")
            got = git_ops.read_file(repo, "bin.dat")
            self.assertTrue(got["binary"])

    def test_stage_binary_file_and_unstage(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "bin.dat").write_bytes(b"\x00\x01")
            git_ops.stage_paths(repo, ["bin.dat"], "stage")
            staged = git(repo, "diff", "--cached", "--name-only")
            self.assertIn("bin.dat", staged)
            git_ops.stage_paths(repo, ["bin.dat"], "unstage")
            staged = git(repo, "diff", "--cached", "--name-only")
            self.assertNotIn("bin.dat", staged)

    def test_stat_detects_external_change(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            before = git_ops.stat_docs(repo, ["a.txt"])
            (repo / "a.txt").write_text("changed\n", encoding="utf-8")
            after = git_ops.stat_docs(repo, ["a.txt"])
            self.assertNotEqual(before["stats"]["a.txt"]["sha"], after["stats"]["a.txt"]["sha"])
            self.assertTrue(after["git"]["head"])

    def test_baselines_head_and_index(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            b = git_ops.baselines(repo, ["a.txt"])["a.txt"]
            self.assertEqual(b["index"], "one\nTWO\nthree\n")
            self.assertEqual(b["head"], "one\ntwo\nthree\n")

    def test_run_git_sets_no_prompt_env(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            with mock.patch("paths.subprocess.run") as run:
                run.return_value = mock.Mock(returncode=0, stdout="", stderr="")
                from paths import run_git_text
                run_git_text(repo, ["status"])
                env = run.call_args.kwargs["env"]
                self.assertEqual(env["GIT_TERMINAL_PROMPT"], "0")
                self.assertEqual(env["GCM_INTERACTIVE"], "never")

    def test_create_save_delete_untracked(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.create_file(repo, "new.txt", "hi\n")
            self.assertTrue((repo / "new.txt").exists())
            git_ops.delete_file(repo, "new.txt")
            self.assertFalse((repo / "new.txt").exists())

    def test_rename_tracked_uses_git_mv(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.rename_file(repo, "a.txt", "b.txt")
            out = git(repo, "status", "--porcelain")
            self.assertIn("b.txt", out)
            self.assertTrue((repo / "b.txt").exists())

    def test_path_escape_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            with self.assertRaises(ApiError) as ctx:
                git_ops.read_file(repo, "../outside")
            self.assertEqual(ctx.exception.code, "path_escape")


if __name__ == "__main__":
    unittest.main()
