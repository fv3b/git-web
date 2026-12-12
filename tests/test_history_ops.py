from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from helpers import git, make_repo

import git_ops
from paths import ApiError


def write(path: Path, text: str):
    path.write_bytes(text.encode("utf-8"))


class HistoryOpsTests(unittest.TestCase):
    def test_log_refs_tags_and_pagination(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git(repo, "tag", "v1")
            write(repo / "b.txt", "b\n")
            git(repo, "add", "b.txt")
            git(repo, "commit", "-q", "-m", "second")
            data = git_ops.log(repo, limit=1)
            self.assertEqual(len(data["commits"]), 1)
            self.assertEqual(data["commits"][0]["files_changed"], 1)
            self.assertEqual(data["commits"][0]["additions"], 1)
            self.assertEqual(data["commits"][0]["deletions"], 0)
            self.assertTrue(data["has_more"])
            self.assertTrue(any(r["kind"] == "tag" for c in git_ops.log(repo, limit=10)["commits"] for r in c["refs"]))
            self.assertIn("v1", [t["name"] for t in git_ops.branches(repo)["tags"]])

    def test_log_search_and_path(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            write(repo / "b.txt", "b\n")
            git(repo, "add", "b.txt")
            git(repo, "commit", "-q", "-m", "add b")
            data = git_ops.log(repo, q="add b")
            self.assertEqual(len(data["commits"]), 1)
            data = git_ops.log(repo, path="b.txt")
            self.assertTrue(all(c["subject"] == "add b" for c in data["commits"]))

    def test_commit_detail_and_diff(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            write(repo / "a.txt", "one\nTWO\nthree\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "change a")
            head = git(repo, "rev-parse", "HEAD").strip()
            d = git_ops.commit_detail(repo, head)
            self.assertEqual(d["subject"], "change a")
            self.assertEqual(d["files"][0]["path"], "a.txt")
            diff = git_ops.commit_diff(repo, head, "a.txt")
            self.assertIn("TWO", diff["new_text"])
            self.assertIn("two", diff["old_text"])

    def test_commit_detail_keeps_unicode_paths_and_hunks(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            name = "AGENTS-备选条目.off.md"
            write(repo / name, "one\ntwo\n")
            git(repo, "add", name)
            git(repo, "commit", "-q", "-m", "unicode path")
            head = git(repo, "rev-parse", "HEAD").strip()
            d = git_ops.commit_detail(repo, head)
            files = {f["path"]: f for f in d["files"]}
            self.assertIn(name, files)
            self.assertEqual(files[name]["additions"], 2)
            h = git_ops.commit_hunks(repo, head, name)
            self.assertFalse(h["binary"])
            self.assertTrue(h["hunks"])

    def test_name_status_and_numstat_z_rename_rows(self):
        self.assertEqual(
            git_ops._parse_name_status_z("R100\0old\0new\0"),
            [("R", "old", "new")],
        )
        self.assertEqual(
            git_ops._parse_numstat_z("0\t0\t\0old\0new\0"),
            {"new": (0, 0)},
        )

    def test_branches_include_dirty_count(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            write(repo / "a.txt", "one\nTWO\nthree\n")
            data = git_ops.branches(repo)
            self.assertEqual(data["dirty_count"], 1)
            current = [b for b in data["local"] if b["name"] == data["current"]][0]
            self.assertEqual(current["dirty"], 1)

    def test_stash_lifecycle(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            write(repo / "a.txt", "one\nTWO\nthree\n")
            git_ops.stash_push(repo, "wip")
            stashes = git_ops.stash_list(repo)["stashes"]
            self.assertEqual(len(stashes), 1)
            self.assertIn("wip", stashes[0]["message"])
            self.assertEqual((repo / "a.txt").read_text(encoding="utf-8"), "one\ntwo\nthree\n")
            detail = git_ops.stash_detail(repo, stashes[0]["ref"])
            self.assertEqual(detail["files"][0]["path"], "a.txt")
            diff = git_ops.stash_diff(repo, stashes[0]["ref"], "a.txt")
            self.assertIn("TWO", diff["new_text"])
            self.assertIn("two", diff["old_text"])
            git_ops.stash_apply(repo, stashes[0]["ref"], pop=True)
            self.assertIn("TWO", (repo / "a.txt").read_text(encoding="utf-8"))
            self.assertEqual(git_ops.stash_list(repo)["stashes"], [])

    def test_stash_selected_paths(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            write(repo / "a.txt", "one\nTWO\nthree\n")
            write(repo / "b.txt", "new\n")
            git_ops.stash_push(repo, "only a", paths=["a.txt"])
            self.assertEqual((repo / "a.txt").read_text(encoding="utf-8"), "one\ntwo\nthree\n")
            self.assertEqual((repo / "b.txt").read_text(encoding="utf-8"), "new\n")
            ref = git_ops.stash_list(repo)["stashes"][0]["ref"]
            paths = [f["path"] for f in git_ops.stash_detail(repo, ref)["files"]]
            self.assertEqual(paths, ["a.txt"])

    def test_stash_detail_keeps_unicode_paths(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            name = "暂存-中文.txt"
            write(repo / name, "one\n")
            git(repo, "add", name)
            git(repo, "commit", "-m", "add unicode file")
            write(repo / name, "one\ntwo\n")
            git_ops.stash_push(repo, "unicode stash")
            ref = git_ops.stash_list(repo)["stashes"][0]["ref"]
            detail = git_ops.stash_detail(repo, ref)
            self.assertEqual([f["path"] for f in detail["files"]], [name])
            diff = git_ops.stash_diff(repo, ref, name)
            self.assertIn("two", diff["new_text"])
            self.assertTrue(diff["hunks"])
            self.assertIn("two", "".join(
                row.get("text", "") for row in diff["hunks"][0]["rows"]
            ))
            old_data, _ = git_ops.read_blob(repo, name, "old", stash_ref=ref)
            new_data, _ = git_ops.read_blob(repo, name, "new", stash_ref=ref)
            self.assertIn(b"one", old_data)
            self.assertIn(b"two", new_data)

    def test_stash_selected_untracked(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            write(repo / "new.txt", "new\n")
            write(repo / "other.txt", "other\n")
            git_ops.stash_push(repo, "untracked", include_untracked=True, paths=["new.txt"])
            self.assertFalse((repo / "new.txt").exists())
            self.assertTrue((repo / "other.txt").exists())
            ref = git_ops.stash_list(repo)["stashes"][0]["ref"]
            paths = [f["path"] for f in git_ops.stash_detail(repo, ref)["files"]]
            self.assertIn("new.txt", paths)
            data, _ = git_ops.read_blob(repo, "new.txt", "new", stash_ref=ref)
            self.assertEqual(data, b"new\n")
            git_ops.stash_apply(repo, ref, pop=True)

    def test_stash_include_untracked(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            write(repo / "new.txt", "new\n")
            git_ops.stash_push(repo, "with untracked", include_untracked=True)
            self.assertFalse((repo / "new.txt").exists())
            ref = git_ops.stash_list(repo)["stashes"][0]["ref"]
            git_ops.stash_apply(repo, ref, pop=True)
            self.assertTrue((repo / "new.txt").exists())

    def test_commit_only_staged_and_nothing_staged(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            with self.assertRaises(ApiError) as ctx:
                git_ops.commit(repo, "")
            self.assertEqual(ctx.exception.code, "empty_message")
            write(repo / "a.txt", "one\nTWO\nthree\n")
            git(repo, "add", "a.txt")
            write(repo / "a.txt", "one\nTHREE\nthree\n")
            res = git_ops.commit(repo, "staged version")
            self.assertEqual(res["subject"], "staged version")
            diff = git_ops.commit_diff(repo, res["hash"], "a.txt")
            self.assertIn("TWO", diff["new_text"])
            self.assertNotIn("THREE", diff["new_text"])

    def test_commit_hunks_image_merge_parent(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            a = b"\x89PNG\r\n\x1a\n" + b"A" * 32
            b = b"\x89PNG\r\n\x1a\n" + b"B" * 40
            (repo / "img.png").write_bytes(a)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "base image")
            git(repo, "switch", "-q", "-c", "feature")
            (repo / "img.png").write_bytes(b)
            git(repo, "add", "img.png")
            git(repo, "commit", "-q", "-m", "feature image")
            git(repo, "switch", "-q", "main")
            write(repo / "a.txt", "one\nMAIN\nthree\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "main text")
            git(repo, "merge", "--no-ff", "-q", "-m", "merge feature", "feature")
            merge = git(repo, "rev-parse", "HEAD").strip()
            d = git_ops.commit_hunks(repo, merge, "img.png")
            self.assertEqual(d["kind"], "image")
            self.assertTrue(d["binary"])
            self.assertEqual(d["old_size"], len(a))
            self.assertEqual(d["new_size"], len(b))

    def test_git_block_stage_and_unstage(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            edited = "one\nTWO\nthree\n"
            write(repo / "a.txt", edited)
            res = git_ops.git_block(repo, "a.txt", "stage", 2, 2, 3, edited)
            self.assertTrue(res["index_sha"])
            self.assertEqual(git_ops.git_index_content(repo, "a.txt"), edited)
            res = git_ops.git_block(repo, "a.txt", "unstage", 2, 2, 3, edited)
            self.assertEqual(git_ops.git_index_content(repo, "a.txt"), "one\ntwo\nthree\n")

    def test_fast_forward_merge_and_conflict_abort(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            git(repo, "switch", "-q", "-c", "feature")
            write(repo / "feature.txt", "feature\n")
            git(repo, "add", "feature.txt")
            git(repo, "commit", "-q", "-m", "feature")
            git(repo, "switch", "-q", "main")
            res = git_ops.merge(repo, "feature")
            self.assertEqual(res["status"], "merged")
            # conflict
            git(repo, "switch", "-q", "-c", "conflict")
            write(repo / "a.txt", "one\nCONFLICT\nthree\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "conflict side")
            git(repo, "switch", "-q", "main")
            write(repo / "a.txt", "one\nMAIN\nthree\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "main side")
            res = git_ops.merge(repo, "conflict")
            self.assertEqual(res["status"], "conflicts")
            self.assertIn("a.txt", res["conflicts"])
            git_ops.merge_abort(repo)
            self.assertEqual(git_ops.status(repo)["conflicts"], [])

    def test_reset_modes(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            first = git(repo, "rev-parse", "HEAD").strip()
            write(repo / "a.txt", "one\nTWO\nthree\n")
            git(repo, "add", "a.txt")
            git(repo, "commit", "-q", "-m", "second")
            git_ops.reset(repo, first, "soft", True)
            st = git_ops.status(repo)
            self.assertTrue(st["staged"])
            git_ops.reset(repo, first, "mixed", True)
            st = git_ops.status(repo)
            self.assertFalse(st["staged"])
            self.assertTrue(st["unstaged"])
            git_ops.reset(repo, first, "hard", True)
            st = git_ops.status(repo)
            self.assertFalse(st["staged"] or st["unstaged"])
            with self.assertRaises(ApiError) as ctx:
                git_ops.reset(repo, first, "hard", False)
            self.assertEqual(ctx.exception.code, "confirm_required")

    def test_push_and_pull_local_bare(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            repo = make_repo(base)
            bare = base / "remote.git"
            git(base, "init", "--bare", "-q", str(bare))
            git(repo, "remote", "add", "origin", str(bare))
            git_ops.push(repo, "origin", "main")
            self.assertIn("main", git(bare, "branch"))
            # pull is a no-op / fast-forward
            out = git_ops.pull(repo, "origin", "main")
            self.assertIn("branch", out)

    def test_tag_and_branch_create(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            head = git(repo, "rev-parse", "HEAD").strip()
            git_ops.create_tag(repo, "v-test", head)
            self.assertIn("v-test", [t["name"] for t in git_ops.branches(repo)["tags"]])
            git_ops.create_branch(repo, "feature", head)
            self.assertIn("feature", [b["name"] for b in git_ops.branches(repo)["local"]])

    def test_edit_local_tag_name_and_message(self):
        with tempfile.TemporaryDirectory() as td:
            repo = make_repo(Path(td))
            head = git(repo, "rev-parse", "HEAD").strip()
            git_ops.create_tag(repo, "v-edit", head, "old note")
            git_ops.edit_tag(repo, "v-edit", None, "new note")
            detail = git_ops.tag_detail(repo, "v-edit")
            self.assertTrue(detail["annotated"])
            self.assertEqual(detail["message"], "new note")

            git(repo, "tag", "v-light")
            git_ops.edit_tag(repo, "v-light", None, "light rewritten")
            light = git_ops.tag_detail(repo, "v-light")
            self.assertTrue(light["annotated"])
            self.assertEqual(light["message"], "light rewritten")

            git_ops.edit_tag(repo, "v-edit", "v-renamed", "new note")
            self.assertNotIn("v-edit", git(repo, "tag"))
            renamed = git_ops.tag_detail(repo, "v-renamed")
            self.assertEqual(renamed["message"], "new note")
            self.assertEqual(
                git(repo, "rev-parse", "refs/tags/v-renamed^{commit}").strip(), head,
            )

            git(repo, "tag", "v-taken")
            with self.assertRaises(ApiError) as ctx:
                git_ops.edit_tag(repo, "v-renamed", "v-taken", "x")
            self.assertEqual(ctx.exception.code, "tag_exists")

    def test_push_to_existing_and_new_remote_branch(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            repo = make_repo(base)
            bare = base / "remote.git"
            git(base, "init", "--bare", "-q", str(bare))
            git(repo, "remote", "add", "origin", str(bare))

            res = git_ops.push(repo, "origin", "main", "release")
            self.assertEqual(res["dest"], "release")
            self.assertIn("release", git(bare, "branch"))
            self.assertEqual(
                git(repo, "config", "--get", "branch.main.merge").strip(),
                "refs/heads/release",
            )
            # No dest follows the configured upstream.
            res = git_ops.push(repo, "origin", "main")
            self.assertEqual(res["dest"], "release")

            git(repo, "branch", "feature")
            res = git_ops.push(repo, "origin", "feature", "feature/login")
            self.assertEqual(res["dest"], "feature/login")
            self.assertIn("feature/login", git(bare, "branch"))

            with self.assertRaises(ApiError) as ctx:
                git_ops.push(repo, "origin", "main", "bad name")
            self.assertEqual(ctx.exception.code, "invalid_branch")

    def test_delete_branch_tag_and_remote_branch(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            repo = make_repo(base)
            bare = base / "remote.git"
            git(base, "init", "--bare", "-q", str(bare))
            git(repo, "remote", "add", "origin", str(bare))
            git_ops.push(repo, "origin", "main")

            git(repo, "branch", "feature")
            git_ops.delete_branch(repo, "feature")
            self.assertNotIn("feature", git(repo, "branch"))

            with self.assertRaises(ApiError) as ctx:
                git_ops.delete_branch(repo, "main")
            self.assertEqual(ctx.exception.code, "branch_current")
            git(repo, "switch", "-q", "-c", "other")
            with self.assertRaises(ApiError) as ctx:
                git_ops.delete_branch(repo, "main")
            self.assertEqual(ctx.exception.code, "branch_protected")
            git(repo, "switch", "-q", "main")
            git(repo, "branch", "-D", "other")

            git(repo, "switch", "-q", "-c", "wip")
            write(repo / "wip.txt", "wip\n")
            git(repo, "add", "wip.txt")
            git(repo, "commit", "-q", "-m", "wip")
            git(repo, "switch", "-q", "main")
            with self.assertRaises(ApiError) as ctx:
                git_ops.delete_branch(repo, "wip")
            self.assertEqual(ctx.exception.code, "branch_not_merged")
            git_ops.delete_branch(repo, "wip", force=True)
            self.assertNotIn("wip", git(repo, "branch"))

            git(repo, "tag", "v-test")
            git_ops.delete_tag(repo, "v-test")
            self.assertNotIn("v-test", git(repo, "tag"))
            with self.assertRaises(ApiError) as ctx:
                git_ops.delete_tag(repo, "v-test")
            self.assertEqual(ctx.exception.code, "tag_not_found")

            git_ops.push(repo, "origin", "main", "release")
            self.assertIn("release", git(bare, "branch"))
            git_ops.delete_remote_branch(repo, "origin", "release")
            self.assertNotIn("release", git(bare, "branch"))
            self.assertNotIn("origin/release", git(repo, "branch", "-r"))
            with self.assertRaises(ApiError) as ctx:
                git_ops.delete_remote_branch(repo, "origin", "main")
            self.assertEqual(ctx.exception.code, "branch_protected")

    def test_annotated_tag_detail_and_remote_tags(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            repo = make_repo(base)
            bare = base / "remote.git"
            git(base, "init", "--bare", "-q", str(bare))
            git(repo, "remote", "add", "origin", str(bare))

            res = git_ops.create_tag(repo, "v-note", None, "milestone\n\nlong explanation")
            self.assertTrue(res["annotated"])
            tags = {t["name"]: t for t in git_ops.refs(repo)["tags"]}
            self.assertTrue(tags["v-note"]["annotated"])
            self.assertEqual(tags["v-note"]["message"], "milestone")
            detail = git_ops.tag_detail(repo, "v-note")
            self.assertTrue(detail["annotated"])
            self.assertIn("long explanation", detail["message"])
            self.assertEqual(detail["tagger"], "Test User")

            git(repo, "tag", "v-light")
            light = git_ops.tag_detail(repo, "v-light")
            self.assertFalse(light["annotated"])
            self.assertEqual(light["message"], "")

            git(repo, "push", "-q", "origin", "--tags")
            remote = git_ops.remote_tags(repo)["remotes"]["origin"]["tags"]
            self.assertIn("v-note", remote)

            git(repo, "tag", "v-push")
            pushed = git_ops.push_tag(repo, "origin", "v-push")
            self.assertEqual(pushed["name"], "v-push")
            remote = git_ops.remote_tags(repo)["remotes"]["origin"]["tags"]
            self.assertIn("v-push", remote)
            with self.assertRaises(ApiError) as ctx:
                git_ops.push_tag(repo, "origin", "v-missing")
            self.assertEqual(ctx.exception.code, "tag_not_found")

            # Remote-only tag can be fetched back, then deleted from the remote.
            git(repo, "tag", "-d", "v-note")
            self.assertNotIn("v-note", [t["name"] for t in git_ops.refs(repo)["tags"]])
            git_ops.fetch_tag(repo, "origin", "v-note")
            self.assertIn("v-note", [t["name"] for t in git_ops.refs(repo)["tags"]])
            git_ops.delete_remote_tag(repo, "origin", "v-note")
            remote = git_ops.remote_tags(repo)["remotes"]["origin"]["tags"]
            self.assertNotIn("v-note", remote)

    def test_remotes_with_commit_and_sync_tags(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            repo = make_repo(base)
            origin = base / "origin.git"
            backup = base / "backup.git"
            git(base, "init", "--bare", "-q", str(origin))
            git(base, "init", "--bare", "-q", str(backup))
            git(repo, "remote", "add", "origin", str(origin))
            git(repo, "remote", "add", "backup", str(backup))
            git(repo, "push", "-q", "-u", "origin", "main")
            git(repo, "push", "-q", "backup", "main")

            write(repo / "b.txt", "b\n")
            git(repo, "add", "b.txt")
            git(repo, "commit", "-q", "-m", "origin only")
            head = git(repo, "rev-parse", "HEAD").strip()
            git(repo, "push", "-q", "origin", "main")
            data = git_ops.remotes_with_commit(repo, head)
            contains = {r["name"]: r["contains"] for r in data["remotes"]}
            self.assertTrue(contains["origin"])
            self.assertFalse(contains["backup"])

            clone = base / "clone"
            git(base, "clone", "-q", "-b", "main", str(origin), str(clone))
            git(clone, "config", "user.email", "other@example.com")
            git(clone, "config", "user.name", "Other")
            git(clone, "tag", "remote-only")
            git(clone, "push", "-q", "origin", "remote-only")
            self.assertNotIn("remote-only", git(repo, "tag"))
            synced = git_ops.sync_tags(repo)
            self.assertTrue(any(x["name"] == "remote-only" for x in synced["imported"]))
            self.assertIn("remote-only", git(repo, "tag"))

            git(repo, "tag", "local-only")
            synced = git_ops.sync_tags(repo)
            self.assertTrue(any(
                x["name"] == "local-only" and x["remote"] == "origin"
                for x in synced["pushed"]
            ))
            self.assertIn("local-only", git(origin, "tag"))
            self.assertNotIn("local-only", git(backup, "tag"))
            self.assertTrue(any(
                x["name"] == "local-only" and x["remote"] == "backup"
                for x in synced["skipped"]
            ))

            git(repo, "tag", "conflict")
            write(clone / "c.txt", "c\n")
            git(clone, "add", "c.txt")
            git(clone, "commit", "-q", "-m", "other")
            git(clone, "tag", "-f", "conflict")
            git(clone, "push", "-q", "-f", "origin", "conflict")
            local_before = git(repo, "rev-parse", "refs/tags/conflict").strip()
            synced = git_ops.sync_tags(repo)
            self.assertTrue(any(x["name"] == "conflict" for x in synced["conflicts"]))
            self.assertEqual(
                git(repo, "rev-parse", "refs/tags/conflict").strip(), local_before,
            )

    def test_pull_uses_configured_upstream(self):
        with tempfile.TemporaryDirectory() as td:
            base = Path(td)
            repo = make_repo(base)
            bare = base / "remote.git"
            git(base, "init", "--bare", "-q", str(bare))
            git(repo, "remote", "add", "origin", str(bare))
            git_ops.push(repo, "origin", "main")
            git_ops.push(repo, "origin", "main", "release")

            clone = base / "clone"
            git(base, "clone", "-q", "-b", "release", str(bare), str(clone))
            git(clone, "config", "user.email", "other@example.com")
            git(clone, "config", "user.name", "Other")
            write(clone / "b.txt", "b\n")
            git(clone, "add", "b.txt")
            git(clone, "commit", "-q", "-m", "remote update")
            git(clone, "push", "-q", "origin", "HEAD:release")
            expected = git(clone, "rev-parse", "HEAD").strip()

            git_ops.pull(repo, "origin", "main")
            self.assertEqual(git(repo, "rev-parse", "HEAD").strip(), expected)

            # A stale upstream config falls back to the same-name remote branch.
            git_ops.delete_remote_branch(repo, "origin", "release")
            out = git_ops.pull(repo, "origin", "main")
            self.assertIn("branch", out)


if __name__ == "__main__":
    unittest.main()
