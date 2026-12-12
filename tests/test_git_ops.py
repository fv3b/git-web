from __future__ import annotations

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from helpers import git, make_repo

import git_ops
from paths import ApiError, resolve_repo


class GitOpsTests(unittest.TestCase):
    def test_tree_marks_modified_and_untracked(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            (repo / "b.txt").write_text("new\n", encoding="utf-8")
            rows = {r["path"]: r for r in git_ops.tree(repo)}
            self.assertEqual(rows["a.txt"]["status"], "M")
            self.assertEqual(rows["b.txt"]["status"], "U")
            self.assertTrue(rows["a.txt"]["exists"])
            self.assertTrue(rows["b.txt"]["exists"])

    def test_tree_marks_missing_deleted_file(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").unlink()
            rows = {r["path"]: r for r in git_ops.tree(repo)}
            self.assertEqual(rows["a.txt"]["status"], "D")
            self.assertFalse(rows["a.txt"]["exists"])

    def test_status_separates_staged_and_unstaged(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            (repo / "a.txt").write_text("one\nTHREE\nthree\n", encoding="utf-8")
            st = git_ops.status(repo)
            self.assertIn("a.txt", [x["path"] for x in st["staged"]])
            self.assertIn("a.txt", [x["path"] for x in st["unstaged"]])

    def test_log_does_not_show_stash_internal_commits(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git(repo, "stash", "push", "-m", "snapshot")
            stash_sha = git(repo, "rev-parse", "refs/stash").strip()
            log = git_ops.log(repo, limit=100)
            hashes = [c["hash"] for c in log["commits"]]
            self.assertNotIn(stash_sha, hashes)
            self.assertFalse(any(c["subject"].startswith(("On main:", "index on main", "untracked files on main")) for c in log["commits"]))

    def test_file_hunks_groups_separate_changes(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            lines = [f"line {i}\n" for i in range(1, 21)]
            (repo / "a.txt").write_text("".join(lines), encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "long")
            lines[1] = "line two\n"
            lines[17] = "LINE eighteen\n"
            (repo / "a.txt").write_text("".join(lines), encoding="utf-8")
            data = git_ops.file_hunks(repo, "a.txt", "unstaged")
            self.assertGreaterEqual(len(data["hunks"]), 2)
            types = {row["type"] for h in data["hunks"] for row in h["rows"]}
            self.assertIn("ins", types)
            self.assertIn("del", types)

    def test_file_hunks_include_inline_change_segments(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nhello world\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            (repo / "a.txt").write_text("one\nhello brave world\nthree\n", encoding="utf-8")
            data = git_ops.file_hunks(repo, "a.txt", "unstaged")
            rows = [r for h in data["hunks"] for r in h["rows"] if r["type"] != "equal"]
            changed = [s["text"] for r in rows for s in (r.get("segments") or []) if s["changed"]]
            self.assertIn("brave ", changed)
            self.assertNotIn("hello ", changed)

    def test_git_edit_lines_stages_insertion_only(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            staged = git_ops.git_edit_lines(repo, "a.txt", "stage", [], [2])
            self.assertTrue(staged["index_sha"])
            self.assertEqual(git(repo, "show", ":a.txt"), "one\ntwo\nTWO\nthree\n")
            self.assertEqual((repo / "a.txt").read_text(encoding="utf-8"), "one\nTWO\nthree\n")
            cached = git(repo, "diff", "--cached", "--numstat")
            self.assertEqual(cached, "1\t0\ta.txt\n")

    def test_git_edit_lines_stages_deletion_only(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git_ops.git_edit_lines(repo, "a.txt", "stage", [2], [])
            self.assertEqual(git(repo, "show", ":a.txt"), "one\nthree\n")
            cached = git(repo, "diff", "--cached", "--numstat")
            self.assertEqual(cached, "0\t1\ta.txt\n")

    def test_git_edit_lines_stages_both_lines_as_replacement(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git_ops.git_edit_lines(repo, "a.txt", "stage", [2], [2])
            self.assertEqual(git(repo, "show", ":a.txt"), "one\nTWO\nthree\n")

    def test_git_edit_lines_discards_selected_line(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git_ops.git_edit_lines(repo, "a.txt", "discard", [2], [])
            self.assertEqual((repo / "a.txt").read_text(encoding="utf-8"), "one\ntwo\nthree\n")

    def test_commit_hunks_uses_parent_with_actual_diff(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git(repo, "checkout", "-q", "-b", "feature")
            (repo / "feature.txt").write_text("feature\n", encoding="utf-8")
            git(repo, "add", "feature.txt")
            git(repo, "commit", "-q", "-m", "feature")
            git(repo, "checkout", "-q", "main")
            (repo / "a.txt").write_text("one\nMAIN\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "main edit")
            git(repo, "merge", "-q", "--no-ff", "feature", "-m", "merge feature")
            merge_hash = git(repo, "rev-parse", "HEAD").strip()
            hunks = git_ops.commit_hunks(repo, merge_hash, "a.txt")["hunks"]
            self.assertTrue(hunks)
            texts = [r["text"] for h in hunks for r in h["rows"]]
            self.assertIn("MAIN", texts)

    def test_git_edit_lines_unstages_only_selected_line(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            git_ops.git_edit_lines(repo, "a.txt", "unstage", [], [2])
            # Only the added line is unstaged; the deletion is still staged.
            self.assertEqual(git(repo, "show", ":a.txt"), "one\nthree\n")
            git_ops.git_edit_lines(repo, "a.txt", "unstage", [2], [])
            self.assertEqual(git(repo, "show", ":a.txt"), "one\ntwo\nthree\n")

    def test_git_edit_lines_does_not_rewrite_whole_crlf_file(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_bytes(b"one\r\ntwo\r\nthree\r\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "crlf")
            (repo / "a.txt").write_bytes(b"one\r\nTWO\r\nthree\r\n")
            git_ops.git_edit_lines(repo, "a.txt", "stage", [2], [2])
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "1\t1\ta.txt\n")

    def test_git_edit_lines_handles_crcrlf_without_doubling_lines(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_bytes(b"one\r\r\ntwo\r\r\nthree\r\r\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "crcrlf")
            (repo / "a.txt").write_bytes(b"one\r\r\nTWO\r\r\nthree\r\r\n")
            data = git_ops.file_hunks(repo, "a.txt", "unstaged")
            self.assertEqual(len(data["hunks"]), 1)
            self.assertEqual(len(data["hunks"][0]["rows"]), 4)
            git_ops.git_edit_lines(repo, "a.txt", "stage", [2], [2])
            index = subprocess.run(
                ["git", "-C", str(repo), "cat-file", "blob", ":a.txt"],
                capture_output=True,
            ).stdout
            self.assertEqual(index, b"one\r\r\nTWO\r\r\nthree\r\r\n")
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "1\t1\ta.txt\n")
            self.assertEqual(git(repo, "diff", "--numstat"), "")

    def test_git_edit_lines_preserves_crlf_on_discard(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_bytes(b"one\r\ntwo\r\nthree\r\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "crlf")
            (repo / "a.txt").write_bytes(b"one\r\nTWO\r\nthree\r\n")
            git_ops.git_edit_lines(repo, "a.txt", "discard", [2], [2])
            self.assertEqual((repo / "a.txt").read_bytes(), b"one\r\ntwo\r\nthree\r\n")

    def test_git_edit_lines_keeps_worktree_crlf_on_discard_with_autocrlf(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git(repo, "config", "core.autocrlf", "true")
            (repo / "a.txt").write_bytes(b"one\r\nTWO\r\nthree\r\n")
            git_ops.git_edit_lines(repo, "a.txt", "discard", [2], [2])
            self.assertEqual((repo / "a.txt").read_bytes(), b"one\r\ntwo\r\nthree\r\n")

    def test_git_edit_lines_unstages_deletion_keeps_addition(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            git_ops.git_edit_lines(repo, "a.txt", "unstage", [2], [])
            self.assertEqual(git(repo, "show", ":a.txt"), "one\ntwo\nTWO\nthree\n")

    def test_git_edit_lines_unstages_one_line_in_uneven_replace(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("a\nb\nc\nd\ne\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "block")
            (repo / "a.txt").write_text("a\nX\nY\ne\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            git_ops.git_edit_lines(repo, "a.txt", "unstage", [2], [])
            self.assertEqual(git(repo, "show", ":a.txt"), "a\nb\nX\nY\ne\n")
            git_ops.git_edit_lines(repo, "a.txt", "unstage", [], [3])
            self.assertEqual(git(repo, "show", ":a.txt"), "a\nb\nY\ne\n")

    def test_git_edit_lines_aligns_worktree_eol_after_stage(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_bytes(b"one\r\ntwo\r\nthree\r\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "crlf")
            (repo / "a.txt").write_bytes(b"one\nTWO\nthree\n")
            self.assertEqual(git(repo, "diff", "--numstat"), "3\t3\ta.txt\n")
            git_ops.git_edit_lines(repo, "a.txt", "stage", [2], [2])
            self.assertIn(b"\r\n", (repo / "a.txt").read_bytes())
            self.assertEqual(git(repo, "diff", "--numstat"), "")
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "1\t1\ta.txt\n")

    def test_stage_paths_aligns_worktree_eol(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_bytes(b"one\r\ntwo\r\nthree\r\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "crlf")
            (repo / "a.txt").write_bytes(b"one\nTWO\nthree\n")
            self.assertEqual(git(repo, "diff", "--numstat"), "3\t3\ta.txt\n")
            git_ops.stage_paths(repo, ["a.txt"], "stage")
            self.assertIn(b"\r\n", (repo / "a.txt").read_bytes())
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "1\t1\ta.txt\n")
            self.assertEqual(git(repo, "diff", "--numstat"), "")

    def test_git_block_splices_only_clicked_chunk(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            lines = [f"line {i}\n" for i in range(1, 11)]
            (repo / "a.txt").write_text("".join(lines), encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "lines")
            lines[1] = "LINE two\n"
            lines[7] = "LINE eight\n"
            work = "".join(lines)
            (repo / "a.txt").write_text(work, encoding="utf-8")
            result = git_ops.git_block(
                repo, "a.txt", "stage", None, None, None, work,
                1, 2, 1, 2,
            )
            self.assertTrue(result["index_sha"])
            index = git(repo, "show", ":a.txt")
            self.assertIn("LINE two", index)
            self.assertIn("line 8", index)
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "1\t1\ta.txt\n")
            git_ops.git_block(repo, "a.txt", "unstage", None, None, None, "",
                              1, 2, 1, 2)
            self.assertEqual(git(repo, "show", ":a.txt"), "".join(
                f"line {i}\n" for i in range(1, 11)
            ))

    def test_git_block_splices_insertion_and_deletion(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            lines = [f"line {i}\n" for i in range(1, 7)]
            (repo / "a.txt").write_text("".join(lines), encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "lines")
            work_lines = lines[:2] + ["insert a\n", "insert b\n"] + lines[2:]
            work = "".join(work_lines)
            (repo / "a.txt").write_text(work, encoding="utf-8")
            git_ops.git_block(repo, "a.txt", "stage", None, None, None, work,
                              2, 2, 2, 4)
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "2\t0\ta.txt\n")
            git_ops.git_block(repo, "a.txt", "unstage", None, None, None, "",
                              2, 2, 2, 4)
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "")
            # Delete two lines from the index.
            (repo / "a.txt").write_text("".join(lines[:2] + lines[4:]), encoding="utf-8")
            git_ops.git_block(repo, "a.txt", "stage", None, None, None,
                              "".join(lines[:2] + lines[4:]),
                              2, 4, 2, 2)
            self.assertEqual(git(repo, "diff", "--cached", "--numstat"), "0\t2\ta.txt\n")

    def test_file_hunks_pairs_first_line_in_one_to_many_replace(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            head = (
                "head\n"
                "        })).then(function (rows) { return { plugins: rows.filter(Boolean), reserved: [] }; });\n"
                "tail\n"
            )
            work = (
                "head\n"
                "        })).then(function (rows) {\n"
                "          var result = { plugins: rows.filter(Boolean), reserved: [] };\n"
                "        });\n"
                "tail\n"
            )
            (repo / "a.txt").write_text(head, encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "one line")
            (repo / "a.txt").write_text(work, encoding="utf-8")
            hunks = git_ops.file_hunks(repo, "a.txt", "unstaged")["hunks"]
            rows = [r for h in hunks for r in h["rows"]]
            del_rows = [r for r in rows if r["type"] == "del"]
            ins_rows = [r for r in rows if r["type"] == "ins"]
            self.assertEqual(len(del_rows), 1)
            self.assertIn("segments", del_rows[0])
            self.assertIn("segments", ins_rows[0])
            self.assertTrue(ins_rows[1].get("segments"))
            self.assertTrue(all(s["changed"] for s in ins_rows[1]["segments"]))

    def test_file_hunks_marks_pure_added_lines_as_changed(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "one")
            (repo / "a.txt").write_text("one\nnew one\nnew two\n", encoding="utf-8")
            hunks = git_ops.file_hunks(repo, "a.txt", "unstaged")["hunks"]
            ins_rows = [r for h in hunks for r in h["rows"] if r["type"] == "ins"]
            self.assertEqual(len(ins_rows), 2)
            for row in ins_rows:
                self.assertTrue(row.get("segments"))
                self.assertTrue(all(s["changed"] for s in row["segments"]))
                self.assertEqual("".join(s["text"] for s in row["segments"]), row["text"])

    def test_file_hunks_marks_pure_deleted_lines_as_changed(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\ntwo\nthree\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "three")
            (repo / "a.txt").write_text("one\n", encoding="utf-8")
            hunks = git_ops.file_hunks(repo, "a.txt", "unstaged")["hunks"]
            del_rows = [r for h in hunks for r in h["rows"] if r["type"] == "del"]
            self.assertEqual(len(del_rows), 2)
            for row in del_rows:
                self.assertTrue(row.get("segments"))
                self.assertTrue(all(s["changed"] and s.get("whole") for s in row["segments"]))
                self.assertEqual("".join(s["text"] for s in row["segments"]), row["text"])

    def test_inline_segments_keep_words_and_cjk_tokens_intact(self):
        old = "- 联网搜索一律走已配置的 MCP 搜索工具，按 serper → tavily 顺延"
        new = "- 搜索先读 DeepSeek 正文；缺细节用 deepseek_read"
        old_parts, new_parts = git_ops._inline_segments(old, new)
        old_equal = "".join(x["text"] for x in old_parts if not x["changed"])
        old_changed = "".join(x["text"] for x in old_parts if x["changed"])
        new_equal = "".join(x["text"] for x in new_parts if not x["changed"])
        self.assertIn("搜索", old_equal)
        self.assertIn("搜索", new_equal)
        self.assertIn("联网", old_changed)
        # Never match a fragment inside an identifier (ser/per from serper).
        self.assertNotIn("ser", [x["text"] for x in old_parts if not x["changed"]])
        self.assertNotIn("per", [x["text"] for x in old_parts if not x["changed"]])

        old_parts, new_parts = git_ops._inline_segments("const x = fooBar;", "const x = fooBaz;")
        old_equal = "".join(x["text"] for x in old_parts if not x["changed"])
        old_changed = "".join(x["text"] for x in old_parts if x["changed"])
        self.assertIn("fooBa", old_equal)
        self.assertEqual(old_changed, "r")

    def test_open_folder_opens_parent_directory(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            with mock.patch.object(git_ops.os, "name", "nt"), \
                    mock.patch.object(git_ops.os, "startfile", create=True) as start, \
                    mock.patch.object(git_ops, "_activate_explorer_window") as activate:
                got = git_ops.open_folder(repo, "a.txt")
            start.assert_called_once()
            activate.assert_called_once_with(repo.resolve())
            self.assertEqual(Path(got["path"]), repo.resolve())

    def test_rename_file_supports_directories(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "sub").mkdir()
            (repo / "sub" / "x.txt").write_text("x\n", encoding="utf-8")
            git_ops.rename_file(repo, "sub", "moved")
            self.assertTrue((repo / "moved" / "x.txt").exists())
            self.assertFalse((repo / "sub").exists())

    def test_discard_paths_restores_tracked_and_removes_untracked(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("changed\n", encoding="utf-8")
            (repo / "new.txt").write_text("new\n", encoding="utf-8")
            git_ops.discard_paths(repo, ["a.txt", "new.txt"])
            self.assertEqual((repo / "a.txt").read_text(encoding="utf-8"), "one\ntwo\nthree\n")
            self.assertFalse((repo / "new.txt").exists())

            (repo / "a.txt").write_text("changed again\n", encoding="utf-8")
            result = git_ops.discard_paths(repo, ["a.txt"])
            self.assertEqual(result["clean"], ["a.txt"])
            self.assertEqual(git_ops.status(repo)["unstaged"], [])

    def test_git_edit_discard_reports_when_file_becomes_clean(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            result = git_ops.git_edit_lines(repo, "a.txt", "discard", [2], [2])
            self.assertTrue(result["clean"])
            self.assertEqual(git_ops.status(repo)["unstaged"], [])
            self.assertEqual((repo / "a.txt").read_text(encoding="utf-8"), "one\ntwo\nthree\n")

    def test_repo_info_counts_unique_dirty_files(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").write_text("one\nTWO\nthree\n", encoding="utf-8")
            (repo / "b.txt").write_text("new\n", encoding="utf-8")
            info = git_ops.repo_info(repo)
            self.assertEqual(info["dirty_count"], 2)

    def test_repo_info_remote_urls(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git(repo, "remote", "add", "origin", "https://example.com/repo.git")
            info = git_ops.repo_info(repo)
            self.assertEqual(info["remote_urls"], [{"name": "origin", "url": "https://example.com/repo.git"}])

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

    def test_image_hunks_expose_kind_and_sides(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            a = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            b = b"\x89PNG\r\n\x1a\n" + b"B" * 40
            (repo / "img.png").write_bytes(a)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "img")
            (repo / "img.png").write_bytes(b)
            d = git_ops.file_hunks(repo, "img.png", "unstaged")
            self.assertEqual(d["kind"], "image")
            self.assertEqual(d["mime"], "image/png")
            self.assertTrue(d["binary"])
            self.assertEqual(d["hunks"], [])
            self.assertEqual(d["old_size"], len(a))
            self.assertEqual(d["new_size"], len(b))
            self.assertFalse(d["old_lfs"])
            self.assertFalse(d["new_lfs"])

    def test_image_hunks_all_mode(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            a = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            b = b"\x89PNG\r\n\x1a\n" + b"B" * 40
            c = b"\x89PNG\r\n\x1a\n" + b"C" * 48
            (repo / "img.png").write_bytes(a)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "img")
            (repo / "img.png").write_bytes(b)
            git(repo, "add", "img.png")
            (repo / "img.png").write_bytes(c)
            d = git_ops.file_hunks(repo, "img.png", "all")
            self.assertEqual(d["kind"], "image")
            self.assertTrue(d["binary"])
            self.assertEqual(d["old_size"], len(a))
            self.assertEqual(d["new_size"], len(c))

    def test_tree_exposes_kind(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "img.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"A" * 32)
            (repo / "icon.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")
            (repo / "doc.pdf").write_bytes(b"%PDF-1.4\n")
            pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n"
            (repo / "lfs.png").write_bytes(pointer)
            rows = {r["path"]: r for r in git_ops.tree(repo)}
            self.assertEqual(rows["img.png"]["kind"], "image")
            self.assertEqual(rows["icon.svg"]["kind"], "svg")
            self.assertEqual(rows["doc.pdf"]["kind"], "pdf")
            self.assertEqual(rows["lfs.png"]["kind"], "lfs")

    def test_large_text_window_search_and_summary(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            content = "".join(f"line {i}\n" for i in range(300))
            (repo / "big.txt").write_text(content, encoding="utf-8")
            git(repo, "add", "big.txt")
            git(repo, "commit", "-q", "-m", "big text")
            with mock.patch.object(git_ops, "MAX_TEXT_BYTES", 512):
                with mock.patch.object(Path, "read_bytes", side_effect=AssertionError("must not read full file")):
                    r = git_ops.read_file(repo, "big.txt")
                self.assertTrue(r["large_text"])
                self.assertTrue(r["binary"])
                self.assertIsNone(r["text"])
                self.assertIsNone(r["sha"])
                rows = {x["path"]: x for x in git_ops.tree(repo)}
                self.assertTrue(rows["big.txt"]["large_text"])

                (repo / "big.txt").write_text(content.replace("line 1\n", "LINE ONE\n"), encoding="utf-8")
                d = git_ops.file_hunks(repo, "big.txt", "all")
                self.assertTrue(d["large_text"])
                self.assertTrue(d["binary"])
                self.assertEqual(d["hunks"], [])
                self.assertEqual(d["diff_summary"], {"additions": 1, "deletions": 1})

            w1 = git_ops.text_window(repo, "big.txt", 0, 1, 3)
            self.assertEqual([x["n"] for x in w1["lines"]], [1, 2, 3])
            self.assertFalse(w1["eof"])
            w2 = git_ops.text_window(repo, "big.txt", w1["next_offset"], w1["next_line"], 2)
            self.assertEqual([x["n"] for x in w2["lines"]], [4, 5])
            found = git_ops.text_search(repo, "big.txt", "line 299")
            self.assertEqual(found["results"][0]["line"], 300)
            self.assertIn("line 299", found["results"][0]["text"])

    def test_text_window_caps_runaway_line(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "min.txt").write_bytes(b"a" * (2 * 1024 * 1024) + b"\nsecond\n")
            w = git_ops.text_window(repo, "min.txt", 0, 1, 10)
            self.assertTrue(w["limit_reached"])
            self.assertEqual(len(w["lines"]), 1)
            self.assertLessEqual(len(w["lines"][0]["text"]), git_ops.TEXT_LINE_MAX_BYTES)
            found = git_ops.text_search(repo, "min.txt", "second")
            self.assertTrue(found["truncated"])
            self.assertEqual(found["results"], [])

    def test_init_repo_and_empty_repo(self):
        with tempfile.TemporaryDirectory() as td:
            plain = Path(td) / "plain"
            plain.mkdir()
            res = git_ops.init_repo(str(plain))
            self.assertTrue(res["initialized"])
            self.assertTrue((plain / ".git").exists())
            repo = resolve_repo(str(plain))
            info = git_ops.repo_info(repo)
            self.assertEqual(info["branch"], "main")
            self.assertEqual(info["head"], "")
            self.assertEqual(info["remotes"], [])
            self.assertEqual(git_ops.status(repo)["staged"], [])
            self.assertEqual(git_ops.log(repo)["commits"], [])
            self.assertEqual(git_ops.tree(repo), [])
            again = git_ops.init_repo(str(plain))
            self.assertFalse(again["initialized"])
            self.assertTrue(again["existing"])

    def test_init_repo_reuses_parent_repo(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            child = repo / "child"
            child.mkdir()
            res = git_ops.init_repo(str(child))
            self.assertTrue(res["existing"])
            self.assertFalse((child / ".git").exists())
            self.assertEqual(Path(res["path"]), repo.resolve())

    def test_deleted_image_stays_binary(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            data = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            (repo / "img.png").write_bytes(data)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "img")
            (repo / "img.png").unlink()
            d = git_ops.file_hunks(repo, "img.png", "unstaged")
            self.assertEqual(d["kind"], "image")
            self.assertTrue(d["binary"])
            self.assertEqual(d["hunks"], [])
            self.assertEqual(d["old_size"], len(data))
            self.assertIsNone(d["new_size"])

    def test_staged_deleted_image_stays_binary(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            data = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            (repo / "img.png").write_bytes(data)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "img")
            git(repo, "rm", "-q", "img.png")
            d = git_ops.file_hunks(repo, "img.png", "staged")
            self.assertEqual(d["kind"], "image")
            self.assertTrue(d["binary"])
            self.assertEqual(d["hunks"], [])
            self.assertEqual(d["old_size"], len(data))
            self.assertIsNone(d["new_size"])

    def test_lfs_pointer_side(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            data = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            pointer = b"\xef\xbb\xbfversion https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n"
            (repo / "img.png").write_bytes(data)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "img")
            (repo / "img.png").write_bytes(pointer)
            d = git_ops.file_hunks(repo, "img.png", "unstaged")
            self.assertEqual(d["kind"], "image")
            self.assertTrue(d["binary"])
            self.assertFalse(d["old_lfs"])
            self.assertTrue(d["new_lfs"])
            self.assertEqual(d["old_size"], len(data))
            self.assertEqual(d["new_size"], len(pointer))

    def test_both_lfs_pointers_are_lfs(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            first = b"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n"
            second = b"version https://git-lfs.github.com/spec/v1\noid sha256:def\nsize 13\n"
            (repo / "img.png").write_bytes(first)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "pointer")
            (repo / "img.png").write_bytes(second)
            d = git_ops.file_hunks(repo, "img.png", "unstaged")
            self.assertEqual(d["kind"], "lfs")
            self.assertTrue(d["binary"])
            self.assertTrue(d["old_lfs"])
            self.assertTrue(d["new_lfs"])

    def test_both_lfs_svg_pointers_are_lfs(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            first = b"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n"
            second = b"version https://git-lfs.github.com/spec/v1\noid sha256:def\nsize 13\n"
            (repo / "icon.svg").write_bytes(first)
            git(repo, "add", "icon.svg")
            git(repo, "commit", "-q", "-m", "pointer")
            (repo / "icon.svg").write_bytes(second)
            d = git_ops.file_hunks(repo, "icon.svg", "unstaged")
            self.assertEqual(d["kind"], "lfs")
            self.assertTrue(d["binary"])
            self.assertTrue(d["old_lfs"])
            self.assertTrue(d["new_lfs"])

    def test_svg_hunks_remain_text(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            one = "<svg xmlns='http://www.w3.org/2000/svg'><rect width='1' height='1'/></svg>"
            two = "<svg xmlns='http://www.w3.org/2000/svg'><rect width='2' height='2'/></svg>"
            (repo / "icon.svg").write_text(one, encoding="utf-8")
            git(repo, "add", "icon.svg")
            git(repo, "commit", "-q", "-m", "svg")
            (repo / "icon.svg").write_text(two, encoding="utf-8")
            d = git_ops.file_hunks(repo, "icon.svg", "unstaged")
            self.assertEqual(d["kind"], "svg")
            self.assertEqual(d["mime"], "image/svg+xml")
            self.assertFalse(d["binary"])
            self.assertTrue(d["hunks"])

    def test_renamed_image_shows_new_side(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            data = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            (repo / "a.png").write_bytes(data)
            git(repo, "add", "a.png")
            git(repo, "commit", "-q", "-m", "img")
            git(repo, "mv", "a.png", "b.png")
            d = git_ops.file_hunks(repo, "b.png", "staged")
            self.assertEqual(d["kind"], "image")
            self.assertTrue(d["binary"])
            self.assertIsNone(d["old_size"])
            self.assertEqual(d["new_size"], len(data))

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

    def test_binary_hunks_expose_sizes(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "bin.dat").write_bytes(b"\x00" * 100)
            unstaged = git_ops.file_hunks(repo, "bin.dat", "unstaged")
            self.assertTrue(unstaged["binary"])
            self.assertIsNone(unstaged["old_size"])
            self.assertEqual(unstaged["new_size"], 100)

            git_ops.stage_paths(repo, ["bin.dat"], "stage")
            staged = git_ops.file_hunks(repo, "bin.dat", "staged")
            self.assertIsNone(staged["old_size"])
            self.assertEqual(staged["new_size"], 100)
            git(repo, "commit", "-q", "-m", "add bin")
            added = git(repo, "rev-parse", "HEAD").strip()
            commit = git_ops.commit_hunks(repo, added, "bin.dat")
            self.assertTrue(commit["binary"])
            self.assertIsNone(commit["old_size"])
            self.assertEqual(commit["new_size"], 100)

            (repo / "bin.dat").write_bytes(b"\x00" * 250)
            changed = git_ops.file_hunks(repo, "bin.dat", "unstaged")
            self.assertEqual(changed["old_size"], 100)
            self.assertEqual(changed["new_size"], 250)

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
                run.return_value = mock.Mock(returncode=0, stdout=b"", stderr=b"")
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

    def test_delete_tracked_file_does_not_stage_deletion(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.delete_file(repo, "a.txt")
            self.assertFalse((repo / "a.txt").exists())
            st = git_ops.status(repo)
            self.assertEqual([x["path"] for x in st["staged"]], [])
            self.assertIn("a.txt", [x["path"] for x in st["unstaged"]])
            self.assertEqual(git_ops.git_index_content(repo, "a.txt"), "one\ntwo\nthree\n")

    def test_deleted_file_reads_index_snapshot_and_restores(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").unlink()
            snap = git_ops.read_file(repo, "a.txt")
            self.assertTrue(snap["deleted"])
            self.assertEqual(snap["source"], "index")
            self.assertEqual(snap["text"], "one\ntwo\nthree\n")
            saved = git_ops.save_file(repo, "a.txt", "one\ntwo\nthree\n")
            self.assertTrue(saved["restored"])
            self.assertTrue((repo / "a.txt").exists())
            st = git_ops.status(repo)
            self.assertEqual(st["staged"], [])
            self.assertEqual(st["unstaged"], [])

    def test_staged_deleted_file_reads_head_snapshot(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "a.txt").unlink()
            git(repo, "rm", "--cached", "a.txt")
            snap = git_ops.read_file(repo, "a.txt")
            self.assertTrue(snap["deleted"])
            self.assertEqual(snap["source"], "head")
            self.assertEqual(snap["text"], "one\ntwo\nthree\n")
            git_ops.save_file(repo, "a.txt", "one\nTWO\nthree\n")
            st = git_ops.status(repo)
            self.assertIn("a.txt", [x["path"] for x in st["staged"]])
            self.assertIn("a.txt", [x["path"] for x in st["unstaged"]])

    def test_missing_untracked_file_cannot_be_read_or_saved(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            with self.assertRaises(ApiError) as ctx:
                git_ops.read_file(repo, "ghost.txt")
            self.assertEqual(ctx.exception.status, 404)
            with self.assertRaises(ApiError) as ctx:
                git_ops.save_file(repo, "ghost.txt", "x\n")
            self.assertEqual(ctx.exception.status, 404)

    def test_restore_deleted_file_under_deleted_dir(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            pkg = repo / "pkg"
            pkg.mkdir()
            (pkg / "a.txt").write_bytes(b"pkg content\n")
            git(repo, "add", "pkg")
            git(repo, "commit", "-q", "-m", "pkg")
            git_ops.delete_dir(repo, "pkg")
            snap = git_ops.read_file(repo, "pkg/a.txt")
            self.assertTrue(snap["deleted"])
            self.assertEqual(snap["text"], "pkg content\n")
            git_ops.save_file(repo, "pkg/a.txt", "pkg content\n")
            self.assertTrue((pkg / "a.txt").exists())
            st = git_ops.status(repo)
            self.assertEqual(st["staged"], [])
            self.assertEqual(st["unstaged"], [])

    def test_deleted_image_blob_falls_back_to_snapshot(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            png = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            (repo / "img.png").write_bytes(png)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "image")
            (repo / "img.png").unlink()
            data, mime = git_ops.read_blob(repo, "img.png", "new", mode="unstaged")
            self.assertEqual(data, png)
            self.assertEqual(mime, "image/png")

    def test_delete_dir_recursive_and_guards(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            pkg = repo / "pkg"
            (pkg / "sub").mkdir(parents=True)
            (pkg / "a.txt").write_text("a\n", encoding="utf-8")
            (pkg / "sub" / "b.txt").write_text("b\n", encoding="utf-8")
            git(repo, "add", "pkg")
            git(repo, "commit", "-q", "-m", "pkg")
            (pkg / "untracked.txt").write_text("u\n", encoding="utf-8")
            (pkg / "empty").mkdir()
            out = git_ops.delete_dir(repo, "pkg")
            self.assertEqual(out["path"], "pkg")
            self.assertEqual(out["tracked"], 2)
            self.assertFalse(pkg.exists())
            st = git_ops.status(repo)
            self.assertEqual([x["path"] for x in st["staged"]], [])
            self.assertEqual(
                {x["path"] for x in st["unstaged"]},
                {"pkg/a.txt", "pkg/sub/b.txt"},
            )
            with self.assertRaises(ApiError) as ctx:
                git_ops.delete_dir(repo, ".")
            self.assertEqual(ctx.exception.code, "cannot_delete_root")
            with self.assertRaises(ApiError) as ctx:
                git_ops.delete_dir(repo, "a.txt")
            self.assertEqual(ctx.exception.code, "not_a_dir")
            only = repo / "only-untracked"
            only.mkdir()
            (only / "x.txt").write_text("x\n", encoding="utf-8")
            out = git_ops.delete_dir(repo, "only-untracked")
            self.assertEqual(out["tracked"], 0)
            self.assertFalse(only.exists())

    def test_push_error_classification(self):
        cases = [
            ("! [rejected] main -> main (fetch first)\nerror: failed to push some refs",
             "push_rejected", 409),
            ("remote: error: GH006: Protected branch update failed",
             "push_protected", 403),
            ("fatal: Authentication failed for 'https://example.com/repo.git'",
             "push_auth", 401),
            ("fatal: unable to access 'https://example.com/': Could not resolve host: example.com",
             "network_failed", 502),
            ("fatal: unable to access 'https://example.com/': schannel: failed to receive handshake",
             "network_failed", 502),
        ]
        for detail, code, status in cases:
            exc = git_ops._classify_push_error(ApiError(400, "git_failed", detail))
            self.assertEqual(exc.code, code, detail)
            self.assertEqual(exc.status, status, detail)
            self.assertEqual(exc.detail, detail)
            self.assertNotEqual(exc.message, detail)

    def test_pull_error_classification(self):
        cases = [
            ("fatal: Not possible to fast-forward, aborting.", "pull_diverged", 409),
            ("error: Your local changes to the following files would be overwritten by merge:\n\ta.txt",
             "pull_dirty", 409),
            ("fatal: refusing to merge unrelated histories", "pull_unrelated", 409),
            ("fatal: Authentication failed for 'https://example.com/repo.git'", "pull_auth", 401),
            ("fatal: unable to access 'https://example.com/': Could not resolve host: example.com",
             "network_failed", 502),
        ]
        for detail, code, status in cases:
            exc = git_ops._classify_pull_error(ApiError(400, "git_failed", detail))
            self.assertEqual(exc.code, code, detail)
            self.assertEqual(exc.status, status, detail)
            self.assertEqual(exc.detail, detail)
            self.assertNotEqual(exc.message, detail)

    def test_push_rejected_is_explained(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            remote = root / "remote.git"
            remote.mkdir()
            git(remote, "init", "--bare", "-q")
            repo = make_repo(root)
            git(repo, "remote", "add", "origin", str(remote))
            git(repo, "push", "-u", "origin", "main")

            other = root / "other"
            subprocess.run(
                ["git", "clone", "-q", str(remote), str(other)],
                check=True, capture_output=True, shell=False,
            )
            git(other, "config", "user.email", "other@example.com")
            git(other, "config", "user.name", "Other User")
            (other / "b.txt").write_text("remote\n", encoding="utf-8")
            git(other, "add", "b.txt")
            git(other, "commit", "-q", "-m", "remote change")
            git(other, "push", "origin", "main")

            (repo / "c.txt").write_text("local\n", encoding="utf-8")
            git(repo, "add", "c.txt")
            git(repo, "commit", "-q", "-m", "local change")
            with self.assertRaises(ApiError) as ctx:
                git_ops.push(repo, "origin", "main")
            self.assertEqual(ctx.exception.code, "push_rejected")
            self.assertIn("远端", ctx.exception.message)
            self.assertIn("rejected", ctx.exception.detail)

    def test_set_upstream_validates_and_sets(self):
        with tempfile.TemporaryDirectory() as td:
            remote = Path(td) / "remote.git"
            remote.mkdir()
            git(remote, "init", "--bare", "-q")
            repo = make_repo(Path(td))
            git(repo, "remote", "add", "origin", str(remote))
            git(repo, "push", "-u", "origin", "main")
            git(repo, "branch", "--unset-upstream")
            res = git_ops.set_upstream(repo, "main", "origin/main")
            self.assertEqual(res["upstream"], "origin/main")
            self.assertEqual(git(repo, "config", "--get", "branch.main.remote").strip(), "origin")
            with self.assertRaises(ApiError) as ctx:
                git_ops.set_upstream(repo, "missing", "origin/main")
            self.assertEqual(ctx.exception.code, "branch_not_found")
            with self.assertRaises(ApiError) as ctx:
                git_ops.set_upstream(repo, "main", "origin/missing")
            self.assertEqual(ctx.exception.code, "upstream_not_found")

    def test_sync_falls_back_to_matching_remote_and_push_sets_upstream(self):
        with tempfile.TemporaryDirectory() as td:
            remote = Path(td) / "remote.git"
            remote.mkdir()
            git(remote, "init", "--bare", "-q")
            repo = make_repo(Path(td))
            git(repo, "remote", "add", "origin", str(remote))
            git(repo, "push", "-u", "origin", "main")
            git(repo, "branch", "--unset-upstream")
            st = git_ops.status(repo)
            self.assertEqual(st["upstream"], "origin/main")
            self.assertFalse(st["upstream_configured"])
            self.assertEqual(st["ahead"], 0)
            (repo / "b.txt").write_text("local\n", encoding="utf-8")
            git(repo, "add", "b.txt")
            git(repo, "commit", "-q", "-m", "local")
            st = git_ops.status(repo)
            self.assertEqual(st["ahead"], 1)
            info = git_ops.repo_info(repo)
            self.assertEqual(info["upstream"], "origin/main")
            self.assertFalse(info["upstream_configured"])
            git_ops.push(repo, "origin", "main")
            self.assertEqual(git(repo, "config", "--get", "branch.main.remote").strip(), "origin")
            self.assertEqual(git(repo, "config", "--get", "branch.main.merge").strip(), "refs/heads/main")

    def test_create_dir_and_tree_lists_empty_folder(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            res = git_ops.create_dir(repo, "work/new")
            self.assertEqual(res["path"], "work/new")
            self.assertTrue((repo / "work" / "new").is_dir())
            rows = git_ops.tree(repo)
            self.assertIn("work", rows.dirs)
            self.assertIn("work/new", rows.dirs)
            with self.assertRaises(ApiError) as ctx:
                git_ops.create_dir(repo, "work/new")
            self.assertEqual(ctx.exception.code, "dir_exists")
            with self.assertRaises(ApiError) as ctx:
                git_ops.create_dir(repo, "a.txt")
            self.assertEqual(ctx.exception.code, "file_exists")

    def test_tree_hidden_empty_folder(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / ".secret").mkdir()
            self.assertNotIn(".secret", git_ops.tree(repo).dirs)
            self.assertIn(".secret", git_ops.tree(repo, include_hidden=True).dirs)

    def test_unstage_rename_resets_both_paths(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git(repo, "mv", "a.txt", "b.txt")
            st = git_ops.status(repo)
            self.assertEqual(st["staged"][0]["status"], "R")
            self.assertEqual(st["staged"][0]["old_path"], "a.txt")
            git_ops.stage_paths(repo, ["b.txt"], "unstage", merge_moves=True)
            st = git_ops.status(repo)
            self.assertEqual(st["staged"], [])
            unstaged = {f["path"]: f["status"] for f in st["unstaged"]}
            self.assertEqual(unstaged, {"a.txt": "D", "b.txt": "U"})

    def test_rename_tracked_stays_unstaged(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.rename_file(repo, "a.txt", "b.txt")
            st = git_ops.status(repo)
            self.assertEqual(st["staged"], [])
            unstaged = {f["path"]: f["status"] for f in st["unstaged"]}
            self.assertEqual(unstaged, {"a.txt": "D", "b.txt": "U"})
            git_ops.stage_paths(repo, ["a.txt"], "stage")
            git_ops.stage_paths(repo, ["b.txt"], "stage")
            st = git_ops.status(repo)
            self.assertEqual(st["staged"][0]["status"], "R")
            self.assertEqual(st["staged"][0]["path"], "b.txt")
            self.assertEqual(st["staged"][0]["old_path"], "a.txt")

    def test_merge_move_status_stage_unstage_discard(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.rename_file(repo, "a.txt", "b.txt")
            raw = git_ops.status(repo)
            self.assertEqual(raw["staged"], [])
            self.assertEqual({f["path"]: f["status"] for f in raw["unstaged"]}, {"a.txt": "D", "b.txt": "U"})
            merged = git_ops.status(repo, merge_moves=True)
            self.assertEqual(merged["staged"], [])
            self.assertEqual(len(merged["unstaged"]), 1)
            self.assertEqual(merged["unstaged"][0]["status"], "R")
            self.assertEqual(merged["unstaged"][0]["old_path"], "a.txt")
            tree = git_ops.tree(repo, merge_moves=True)
            self.assertEqual([f["path"] for f in tree], ["b.txt"])
            self.assertEqual(tree[0]["status"], "R")
            self.assertEqual(tree[0]["old_path"], "a.txt")
            git_ops.stage_paths(repo, ["b.txt"], "stage", merge_moves=True)
            staged = git_ops.status(repo, merge_moves=True)
            self.assertEqual(staged["unstaged"], [])
            self.assertEqual(staged["staged"][0]["status"], "R")
            git_ops.stage_paths(repo, ["b.txt"], "unstage", merge_moves=True)
            unstaged = git_ops.status(repo, merge_moves=True)
            self.assertEqual(unstaged["staged"], [])
            self.assertEqual(len(unstaged["unstaged"]), 1)
            self.assertEqual(unstaged["unstaged"][0]["old_path"], "a.txt")
            git_ops.discard_paths(repo, ["b.txt"], merge_moves=True)
            clean = git_ops.status(repo)
            self.assertEqual(clean["staged"], [])
            self.assertEqual(clean["unstaged"], [])
            self.assertTrue((repo / "a.txt").exists())
            self.assertFalse((repo / "b.txt").exists())

    def test_unstage_rename_without_merge_is_two_step(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git(repo, "mv", "a.txt", "b.txt")
            git_ops.stage_paths(repo, ["b.txt"], "unstage", merge_moves=False)
            st = git_ops.status(repo)
            self.assertEqual([f["path"] for f in st["staged"]], ["a.txt"])
            self.assertEqual([f["path"] for f in st["unstaged"]], ["b.txt"])
            git_ops.stage_paths(repo, ["a.txt"], "unstage", merge_moves=False)
            st = git_ops.status(repo)
            self.assertEqual(st["staged"], [])
            self.assertEqual({f["path"] for f in st["unstaged"]}, {"a.txt", "b.txt"})

    def test_chained_pending_move_uses_original_old_path(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.rename_file(repo, "a.txt", "b.txt")
            git_ops.rename_file(repo, "b.txt", "c.txt")
            st = git_ops.status(repo, merge_moves=True)
            self.assertEqual(len(st["unstaged"]), 1)
            self.assertEqual(st["unstaged"][0]["path"], "c.txt")
            self.assertEqual(st["unstaged"][0]["old_path"], "a.txt")

    def test_move_pair_survives_raw_stage_unstage(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.rename_file(repo, "a.txt", "b.txt")
            git_ops.stage_paths(repo, ["a.txt"], "stage", merge_moves=False)
            git_ops.stage_paths(repo, ["b.txt"], "stage", merge_moves=False)
            self.assertEqual(git_ops.status(repo)["staged"][0]["status"], "R")
            git_ops.stage_paths(repo, ["b.txt"], "unstage", merge_moves=False)
            st = git_ops.status(repo)
            self.assertEqual([f["path"] for f in st["staged"]], ["a.txt"])
            git_ops.stage_paths(repo, ["a.txt"], "unstage", merge_moves=False)
            merged = git_ops.status(repo, merge_moves=True)
            self.assertEqual(len(merged["unstaged"]), 1)
            self.assertEqual(merged["unstaged"][0]["old_path"], "a.txt")

    def test_file_hunks_accepts_old_path_for_move(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.rename_file(repo, "a.txt", "b.txt")
            d = git_ops.file_hunks(repo, "b.txt", "unstaged", old_rel="a.txt")
            self.assertEqual(d["old_size"], len(b"one\ntwo\nthree\n"))
            self.assertEqual(d["new_size"], len(b"one\ntwo\nthree\n"))

    def test_rename_tracked_uses_filesystem_move(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git_ops.rename_file(repo, "a.txt", "b.txt")
            out = git(repo, "status", "--porcelain")
            self.assertIn("b.txt", out)
            self.assertIn("a.txt", out)
            self.assertEqual(git_ops.status(repo)["staged"], [])
            self.assertTrue((repo / "b.txt").exists())

    def test_path_escape_rejected(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            with self.assertRaises(ApiError) as ctx:
                git_ops.read_file(repo, "../outside")
            self.assertEqual(ctx.exception.code, "path_escape")

    def test_search_repo_groups_and_scope(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "src").mkdir()
            (repo / "src" / "app.js").write_text("const needle = 1\nconst other = 2\n", encoding="utf-8")
            (repo / "src" / "util.js").write_text("needle()\nNEEDLE\n", encoding="utf-8")
            (repo / "docs").mkdir()
            (repo / "docs" / "readme.md").write_text("needle in docs\n", encoding="utf-8")
            (repo / "scratch.txt").write_text("needle untracked\n", encoding="utf-8")
            git(repo, "add", "src/app.js", "src/util.js", "docs/readme.md")
            git(repo, "commit", "-q", "-m", "search fixtures")
            (repo / ".gitignore").write_text("ignored.txt\n", encoding="utf-8")
            (repo / "ignored.txt").write_text("needle ignored\n", encoding="utf-8")

            data = git_ops.search_repo(repo, "needle", untracked=False)
            paths = {f["path"] for f in data["files"]}
            self.assertIn("src/app.js", paths)
            self.assertIn("src/util.js", paths)
            self.assertIn("docs/readme.md", paths)
            self.assertNotIn("scratch.txt", paths)
            self.assertNotIn("ignored.txt", paths)

            data = git_ops.search_repo(repo, "needle", untracked=True)
            paths = {f["path"] for f in data["files"]}
            self.assertIn("scratch.txt", paths)
            self.assertNotIn("ignored.txt", paths)

            data = git_ops.search_repo(repo, "needle", include="*.js", untracked=False)
            paths = {f["path"] for f in data["files"]}
            self.assertEqual(paths, {"src/app.js", "src/util.js"})

            data = git_ops.search_repo(repo, "needle", include="*.js", exclude="src/util.js", untracked=False)
            paths = {f["path"] for f in data["files"]}
            self.assertEqual(paths, {"src/app.js"})

            data = git_ops.search_repo(repo, "needle", case_sensitive=True, untracked=False)
            util = next(f for f in data["files"] if f["path"] == "src/util.js")
            self.assertEqual(len(util["matches"]), 1)
            self.assertEqual(util["matches"][0]["line"], 1)

            data = git_ops.search_repo(repo, r"needle\s*\(", regex=True, untracked=False)
            paths = {f["path"] for f in data["files"]}
            self.assertEqual(paths, {"src/util.js"})

    def test_search_repo_no_match_and_bad_regex(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            self.assertEqual(git_ops.search_repo(repo, "no-such-text")["total"], 0)
            with self.assertRaises(ApiError) as ctx:
                git_ops.search_repo(repo, "(", regex=True)
            self.assertEqual(ctx.exception.code, "bad_regex")

    def test_copy_file_and_directory(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "src").mkdir()
            (repo / "src" / "a.txt").write_text("copy me\n", encoding="utf-8")
            out = git_ops.copy_path(repo, "src/a.txt", "src/a-copy.txt")
            self.assertEqual(out["path"], "src/a-copy.txt")
            self.assertEqual((repo / "src" / "a-copy.txt").read_text(encoding="utf-8"), "copy me\n")
            with self.assertRaises(ApiError) as ctx:
                git_ops.copy_path(repo, "src/a.txt", "src/a-copy.txt")
            self.assertEqual(ctx.exception.code, "path_exists")
            out = git_ops.copy_path(repo, "src", "src-copy")
            self.assertEqual(out["kind"], "dir")
            self.assertTrue((repo / "src-copy" / "a.txt").is_file())

    def test_edit_remote_tag_and_sync_tag(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            remote = root / "remote.git"
            remote.mkdir()
            git(remote, "init", "--bare", "-q")
            repo = make_repo(root)
            git(repo, "remote", "add", "origin", str(remote))
            git(repo, "push", "-u", "origin", "main")
            git(repo, "tag", "-a", "v1", "-m", "one")
            git(repo, "push", "origin", "v1")

            detail = git_ops.remote_tag_detail(repo, "origin", "v1")
            self.assertTrue(detail["annotated"])
            self.assertEqual(detail["message"], "one")

            out = git_ops.edit_remote_tag(repo, "origin", "v1", "v2", "two")
            self.assertTrue(out["renamed"])
            remote_tags = git_ops.remote_tags(repo)["remotes"]["origin"]["tags"]
            self.assertIn("v2", remote_tags)
            self.assertNotIn("v1", remote_tags)
            self.assertIn("v1", git(repo, "tag").splitlines())

            out = git_ops.edit_remote_tag(repo, "origin", "v2", "v2", "two changed")
            self.assertFalse(out["renamed"])
            detail = git_ops.remote_tag_detail(repo, "origin", "v2")
            self.assertEqual(detail["message"], "two changed")

            git(repo, "tag", "-a", "sync1", "-m", "sync one")
            git(repo, "push", "origin", "sync1")
            out = git_ops.edit_tag_sync(repo, "sync1", "sync2", "sync two")
            self.assertTrue(out["renamed"])
            local_tags = git(repo, "tag").splitlines()
            self.assertIn("sync2", local_tags)
            self.assertNotIn("sync1", local_tags)
            remote_tags = git_ops.remote_tags(repo)["remotes"]["origin"]["tags"]
            self.assertIn("sync2", remote_tags)
            self.assertNotIn("sync1", remote_tags)
            self.assertEqual(git_ops.tag_detail(repo, "sync2")["message"], "sync two")

            out = git_ops.edit_tag_sync(repo, "sync2", "sync2", "sync two changed")
            self.assertFalse(out["renamed"])
            self.assertEqual(git_ops.tag_detail(repo, "sync2")["message"], "sync two changed")
            self.assertEqual(
                git_ops.remote_tag_detail(repo, "origin", "sync2")["message"],
                "sync two changed",
            )


    def _make_conflict_repo(self, td: str, ours: str, theirs: str) -> Path:
        repo = make_repo(Path(td))
        (repo / "app.md").write_text("one\ntwo\nthree\n", encoding="utf-8")
        git(repo, "add", "app.md")
        git(repo, "commit", "-q", "-m", "add app")
        git(repo, "checkout", "-q", "-b", "other")
        (repo / "app.md").write_text(f"one\n{theirs}\nthree\n", encoding="utf-8")
        git(repo, "commit", "-qam", "theirs")
        git(repo, "checkout", "-q", "main")
        (repo / "app.md").write_text(f"one\n{ours}\nthree\n", encoding="utf-8")
        git(repo, "commit", "-qam", "ours")
        with self.assertRaises(RuntimeError):
            git(repo, "merge", "other")
        return repo

    def test_conflict_status_tree_and_unstaged_hunks_use_our_side(self):
        with tempfile.TemporaryDirectory() as td:
            repo = self._make_conflict_repo(td, "two ours", "two theirs")
            st = git_ops.status(repo)
            self.assertEqual(st["conflicts"], ["app.md"])
            self.assertEqual(st["staged"], [])
            self.assertEqual(st["unstaged"], [])

            rows = {r["path"]: r for r in git_ops.tree(repo)}
            self.assertEqual(rows["app.md"]["status"], "C")

            data = git_ops.file_hunks(repo, "app.md", "unstaged")
            self.assertTrue(data["hunks"])
            header = data["hunks"][0]["header"]
            self.assertNotIn("-0,0", header)
            self.assertTrue(any(r["type"] == "equal" and r["text"] == "two ours"
                                for r in data["hunks"][0]["rows"]))
            changed = [r["text"] for r in data["hunks"][0]["rows"] if r["type"] == "ins"]
            self.assertIn("<<<<<<< HEAD", changed)
            self.assertIn("=======", changed)
            self.assertIn("two theirs", changed)
            self.assertNotIn("two ours", changed)

            bl = git_ops.baselines(repo, ["app.md"])["app.md"]
            self.assertTrue(bl["conflict"])
            self.assertIn("two ours", bl["index"])
            self.assertEqual(git_ops.file_hunks(repo, "app.md", "staged")["hunks"], [])

    def test_conflict_discard_restores_markers_and_stage_resolves(self):
        with tempfile.TemporaryDirectory() as td:
            repo = self._make_conflict_repo(td, "two ours", "two theirs")
            (repo / "app.md").write_text("one\nresolved\nthree\n", encoding="utf-8")
            git_ops.discard_paths(repo, ["app.md"])
            text = (repo / "app.md").read_text(encoding="utf-8")
            self.assertIn("<<<<<<<", text)
            self.assertIn("two ours", text)
            self.assertIn("two theirs", text)
            self.assertEqual(git_ops.status(repo)["conflicts"], ["app.md"])

            marked = git_ops.mark_conflicts_resolved(repo, ["app.md"])
            self.assertEqual(marked["resolved"], ["app.md"])
            st = git_ops.status(repo)
            self.assertEqual(st["conflicts"], ["app.md"])
            self.assertEqual(st["resolved_conflicts"], ["app.md"])
            self.assertEqual(st["staged"], [])
            self.assertTrue(git(repo, "ls-files", "-u").strip())
            rows = {r["path"]: r for r in git_ops.tree(repo)}
            self.assertTrue(rows["app.md"]["resolved"])

            git_ops.stage_paths(repo, ["app.md"], "stage")
            st = git_ops.status(repo)
            self.assertEqual(st["conflicts"], [])
            self.assertEqual(st["resolved_conflicts"], [])
            self.assertEqual([x["path"] for x in st["staged"]], ["app.md"])

    def test_conflict_stage_requires_mark_and_edit_clears_mark(self):
        with tempfile.TemporaryDirectory() as td:
            repo = self._make_conflict_repo(td, "two ours", "two theirs")
            with self.assertRaises(ApiError) as ctx:
                git_ops.stage_paths(repo, ["app.md"], "stage")
            self.assertEqual(ctx.exception.code, "conflict_not_marked")
            with self.assertRaises(ApiError) as ctx:
                git_ops.stage_paths(repo, ["app.md"], "unstage")
            self.assertEqual(ctx.exception.code, "unmerged_path")

            git_ops.mark_conflicts_resolved(repo, ["app.md"])
            self.assertEqual(git_ops.status(repo)["resolved_conflicts"], ["app.md"])
            # Editing after the mark invalidates it; the file must be reviewed
            # and marked again before staging.
            git_ops.save_file(repo, "app.md", "one\nresolved\nthree\n")
            st = git_ops.status(repo)
            self.assertEqual(st["resolved_conflicts"], [])
            with self.assertRaises(ApiError):
                git_ops.stage_paths(repo, ["app.md"], "stage")

            git_ops.mark_conflicts_resolved(repo, ["app.md"])
            git_ops.discard_paths(repo, ["app.md"])
            st = git_ops.status(repo)
            self.assertEqual(st["resolved_conflicts"], [])
            self.assertEqual(st["conflicts"], ["app.md"])

    def test_conflict_rejects_line_level_actions(self):
        with tempfile.TemporaryDirectory() as td:
            repo = self._make_conflict_repo(td, "two ours", "two theirs")
            with self.assertRaises(ApiError) as ctx:
                git_ops.git_edit_lines(repo, "app.md", "discard", [2], [])
            self.assertEqual(ctx.exception.code, "unmerged_path")
            with self.assertRaises(ApiError):
                git_ops.git_block(repo, "app.md", "stage", 1, 1, 3)

    def test_deleted_by_us_conflict_uses_merge_base_for_display(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            (repo / "app.md").write_text("one\ntwo\nthree\n", encoding="utf-8")
            git(repo, "add", "app.md")
            git(repo, "commit", "-q", "-m", "add app")
            git(repo, "checkout", "-q", "-b", "other")
            (repo / "app.md").write_text("one\ntwo theirs\nthree\n", encoding="utf-8")
            git(repo, "commit", "-qam", "theirs")
            git(repo, "checkout", "-q", "main")
            (repo / "app.md").unlink()
            git(repo, "commit", "-qam", "ours delete")
            with self.assertRaises(RuntimeError):
                git(repo, "merge", "other")

            st = git_ops.status(repo)
            self.assertEqual(st["conflicts"], ["app.md"])
            rows = {r["path"]: r for r in git_ops.tree(repo)}
            self.assertEqual(rows["app.md"]["status"], "C")

            bl = git_ops.baselines(repo, ["app.md"])["app.md"]
            self.assertTrue(bl["conflict"])
            self.assertEqual(bl["index"], "one\ntwo\nthree\n")
            hunks = git_ops.file_hunks(repo, "app.md", "unstaged")["hunks"]
            changed = [r["text"] for h in hunks for r in h["rows"] if r["type"] != "equal"]
            self.assertIn("two theirs", changed)

            # Restoring a one-sided conflict must not delete or resolve it.
            git_ops.discard_paths(repo, ["app.md"])
            self.assertTrue((repo / "app.md").exists())
            self.assertEqual(git_ops.status(repo)["conflicts"], ["app.md"])


if __name__ == "__main__":
    unittest.main()
