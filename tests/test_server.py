from __future__ import annotations

import json
import tempfile
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock
from urllib.parse import quote

import folder_picker
import git_ops
import server as web_server
from helpers import LiveServer, git, make_repo

PNG_A = b"\x89PNG\r\n\x1a\n" + b"A" * 32
PNG_B = b"\x89PNG\r\n\x1a\n" + b"B" * 40
PNG_C = b"\x89PNG\r\n\x1a\n" + b"C" * 48


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.srv = LiveServer()
        self.td = tempfile.TemporaryDirectory()
        self.repo = make_repo(Path(self.td.name))

    def tearDown(self):
        self.srv.close()
        self.td.cleanup()

    def q(self, path: str) -> str:
        return quote(str(path), safe="")

    def test_health(self):
        status, data = self.srv.request("/api/health")
        self.assertEqual(status, 200)
        self.assertTrue(data.get("ok"))
        self.assertEqual(data.get("app"), "git-web")
        self.assertTrue(data.get("version"))

    def test_server_bind_does_not_reverse_dns(self):
        # HTTPServer's default server_bind() calls socket.getfqdn(), which can
        # hang for a long time on macOS with VPN / mDNS.  Binding must not do it.
        with mock.patch("socket.getfqdn", side_effect=AssertionError("reverse DNS")):
            srv = web_server.Server(("127.0.0.1", 0), web_server.Handler)
            try:
                self.assertEqual(srv.server_name, "127.0.0.1")
                self.assertGreater(srv.server_port, 0)
            finally:
                srv.server_close()

    def request_with_headers(self, path: str, headers: dict):
        req = urllib.request.Request(self.srv.base + path, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_cross_origin_api_call_is_rejected(self):
        status, data = self.request_with_headers(
            "/api/health", {"Origin": "https://evil.example"}
        )
        self.assertEqual(status, 403)
        self.assertEqual(data["code"], "forbidden")

    def test_same_origin_api_call_is_allowed(self):
        port = self.srv.httpd.server_address[1]
        status, data = self.request_with_headers(
            "/api/health", {"Origin": f"http://127.0.0.1:{port}"}
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])

    def test_repo(self):
        status, data = self.srv.request(f"/api/repo?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertEqual(Path(data["root"]), self.repo.resolve())
        self.assertTrue(data["branch"])
        self.assertIn("head", data)

    def test_tree_status_file(self):
        (self.repo / "b.txt").write_text("x\n", encoding="utf-8")
        status, data = self.srv.request(f"/api/tree?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertIn("b.txt", [f["path"] for f in data["files"]])
        status, data = self.srv.request(f"/api/status?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertIn("b.txt", [x["path"] for x in data["unstaged"]])
        status, data = self.srv.request(f"/api/file?repo={self.q(self.repo)}&path=a.txt")
        self.assertEqual(status, 200)
        self.assertEqual(data["text"], "one\ntwo\nthree\n")

    def test_save_stage_stat_baselines(self):
        status, data = self.srv.request(
            "/api/save",
            method="POST",
            body={"repo": str(self.repo), "path": "a.txt", "text": "one\nTWO\nthree\n"},
        )
        self.assertEqual(status, 200)
        status, data = self.srv.request(
            "/api/stage",
            method="POST",
            body={"repo": str(self.repo), "paths": ["a.txt"], "mode": "stage"},
        )
        self.assertEqual(status, 200)
        status, data = self.srv.request(
            "/api/baselines",
            method="POST",
            body={"repo": str(self.repo), "docs": ["a.txt"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["baselines"]["a.txt"]["index"], "one\nTWO\nthree\n")
        status, data = self.srv.request(
            "/api/stat",
            method="POST",
            body={"repo": str(self.repo), "docs": ["a.txt"]},
        )
        self.assertEqual(status, 200)
        self.assertIn("a.txt", data["stats"])

    def test_file_create_delete_rename(self):
        status, data = self.srv.request(
            "/api/file-create", method="POST",
            body={"repo": str(self.repo), "path": "new.txt", "text": "x\n"},
        )
        self.assertEqual(status, 200)
        status, data = self.srv.request(
            "/api/file-rename", method="POST",
            body={"repo": str(self.repo), "old": "new.txt", "new": "renamed.txt"},
        )
        self.assertEqual(status, 200)
        self.assertTrue((self.repo / "renamed.txt").exists())
        status, data = self.srv.request(
            "/api/file-delete", method="POST",
            body={"repo": str(self.repo), "path": "renamed.txt", "confirm": True},
        )
        self.assertEqual(status, 200)

    def test_file_delete_stays_unstaged_and_snapshot_editable(self):
        status, data = self.srv.request(
            "/api/file-delete", method="POST",
            body={"repo": str(self.repo), "path": "a.txt", "confirm": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["path"], "a.txt")
        status, data = self.srv.request(f"/api/status?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertNotIn("a.txt", [x["path"] for x in data["staged"]])
        self.assertIn("a.txt", [x["path"] for x in data["unstaged"]])
        status, data = self.srv.request(
            f"/api/file?repo={self.q(self.repo)}&path=a.txt",
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["deleted"])
        self.assertEqual(data["source"], "index")
        self.assertEqual(data["text"], "one\ntwo\nthree\n")
        status, data = self.srv.request(
            "/api/save", method="POST",
            body={"repo": str(self.repo), "path": "a.txt", "text": "one\nTWO\nthree\n"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["restored"])
        status, data = self.srv.request(f"/api/status?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertEqual(data["staged"], [])
        self.assertEqual(
            [(x["path"], x["status"]) for x in data["unstaged"]],
            [("a.txt", "M")],
        )

    def test_dir_create_and_tree_dirs(self):
        status, data = self.srv.request(
            "/api/dir-create", method="POST",
            body={"repo": str(self.repo), "path": "work/new"},
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["path"], "work/new")
        self.assertTrue((self.repo / "work" / "new").is_dir())
        status, data = self.srv.request(f"/api/tree?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertIn("work/new", data["dirs"])
        status, data = self.srv.request(
            "/api/dir-create", method="POST",
            body={"repo": str(self.repo), "path": "work/new"},
        )
        self.assertNotEqual(status, 200)

    def test_dir_delete_recursive(self):
        pkg = self.repo / "pkg"
        (pkg / "sub").mkdir(parents=True)
        (pkg / "a.txt").write_text("a\n", encoding="utf-8")
        (pkg / "sub" / "b.txt").write_text("b\n", encoding="utf-8")
        git(self.repo, "add", "pkg")
        git(self.repo, "commit", "-q", "-m", "pkg")
        (pkg / "untracked.txt").write_text("u\n", encoding="utf-8")
        status, _ = self.srv.request(
            "/api/dir-delete", method="POST",
            body={"repo": str(self.repo), "path": "pkg"},
        )
        self.assertEqual(status, 400)
        status, data = self.srv.request(
            "/api/dir-delete", method="POST",
            body={"repo": str(self.repo), "path": "pkg", "confirm": True},
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["path"], "pkg")
        self.assertEqual(data["tracked"], 2)
        self.assertFalse(pkg.exists())
        status, data = self.srv.request(f"/api/status?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertEqual(data["staged"], [])
        self.assertEqual(
            {x["path"] for x in data["unstaged"]},
            {"pkg/a.txt", "pkg/sub/b.txt"},
        )

    def test_move_merge_flag(self):
        status, _ = self.srv.request(
            "/api/file-rename", method="POST",
            body={"repo": str(self.repo), "old": "a.txt", "new": "b.txt"},
        )
        self.assertEqual(status, 200)
        status, raw = self.srv.request(
            f"/api/status?repo={self.q(self.repo)}&merge_moves=0",
        )
        self.assertEqual(status, 200)
        self.assertEqual({f["path"] for f in raw["unstaged"]}, {"a.txt", "b.txt"})
        status, merged = self.srv.request(
            f"/api/status?repo={self.q(self.repo)}&merge_moves=1",
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(merged["unstaged"]), 1)
        self.assertEqual(merged["unstaged"][0]["status"], "R")
        self.assertEqual(merged["unstaged"][0]["old_path"], "a.txt")
        status, tree = self.srv.request(
            f"/api/tree?repo={self.q(self.repo)}&merge_moves=1",
        )
        self.assertEqual(status, 200)
        self.assertEqual([f["path"] for f in tree["files"]], ["b.txt"])
        status, _ = self.srv.request(
            "/api/stage", method="POST",
            body={"repo": str(self.repo), "paths": ["b.txt"], "mode": "stage", "merge_moves": 1},
        )
        self.assertEqual(status, 200)
        self.assertEqual(git(self.repo, "status", "--short").strip(), "R  a.txt -> b.txt")

    def test_push_dest_and_delete_routes(self):
        bare = Path(self.td.name) / "remote.git"
        git(Path(self.td.name), "init", "--bare", "-q", str(bare))
        git(self.repo, "remote", "add", "origin", str(bare))
        status, data = self.srv.request(
            "/api/push",
            method="POST",
            body={
                "repo": str(self.repo), "remote": "origin",
                "branch": "main", "dest": "release",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["dest"], "release")
        self.assertIn("release", git(bare, "branch"))

        git(self.repo, "branch", "feature")
        status, data = self.srv.request(
            "/api/branch-delete",
            method="POST",
            body={"repo": str(self.repo), "name": "feature"},
        )
        self.assertEqual(status, 200)
        self.assertNotIn("feature", git(self.repo, "branch"))

        git(self.repo, "tag", "v-route")
        status, data = self.srv.request(
            "/api/tag-delete",
            method="POST",
            body={"repo": str(self.repo), "name": "v-route"},
        )
        self.assertEqual(status, 200)
        self.assertNotIn("v-route", git(self.repo, "tag"))

        status, data = self.srv.request(
            "/api/remote-branch-delete",
            method="POST",
            body={"repo": str(self.repo), "remote": "origin", "branch": "release"},
        )
        self.assertEqual(status, 200)
        self.assertNotIn("release", git(bare, "branch"))

    def test_tag_routes(self):
        bare = Path(self.td.name) / "remote.git"
        git(Path(self.td.name), "init", "--bare", "-q", str(bare))
        git(self.repo, "remote", "add", "origin", str(bare))
        git(self.repo, "push", "-q", "-u", "origin", "main")
        status, data = self.srv.request(
            "/api/tag",
            method="POST",
            body={"repo": str(self.repo), "name": "v-api", "message": "release note"},
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["annotated"])
        status, data = self.srv.request(
            f"/api/tag-detail?repo={self.q(self.repo)}&name=v-api",
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["message"], "release note")

        status, data = self.srv.request(
            "/api/tag-push",
            method="POST",
            body={"repo": str(self.repo), "remote": "origin", "name": "v-api"},
        )
        self.assertEqual(status, 200)
        status, data = self.srv.request(f"/api/remote-tags?repo={self.q(self.repo)}")
        self.assertEqual(status, 200)
        self.assertIn("v-api", data["remotes"]["origin"]["tags"])

        status, data = self.srv.request(
            "/api/tag-delete",
            method="POST",
            body={"repo": str(self.repo), "name": "v-api"},
        )
        self.assertEqual(status, 200)
        self.assertNotIn("v-api", git(self.repo, "tag"))
        status, data = self.srv.request(
            "/api/tag-fetch",
            method="POST",
            body={"repo": str(self.repo), "remote": "origin", "name": "v-api"},
        )
        self.assertEqual(status, 200)
        self.assertIn("v-api", git(self.repo, "tag"))

        status, data = self.srv.request(
            "/api/remote-tag-delete",
            method="POST",
            body={"repo": str(self.repo), "remote": "origin", "name": "v-api"},
        )
        self.assertEqual(status, 200)
        status, data = self.srv.request(f"/api/remote-tags?repo={self.q(self.repo)}")
        self.assertNotIn("v-api", data["remotes"]["origin"]["tags"])

        status, data = self.srv.request(
            "/api/tag-edit",
            method="POST",
            body={
                "repo": str(self.repo), "name": "v-api",
                "new_name": "v-api-edited", "message": "edited note",
            },
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["name"], "v-api-edited")
        status, data = self.srv.request(
            f"/api/tag-detail?repo={self.q(self.repo)}&name=v-api-edited",
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["message"], "edited note")

        head = git(self.repo, "rev-parse", "HEAD").strip()
        status, data = self.srv.request(
            f"/api/remotes-with-commit?repo={self.q(self.repo)}&commit={head}",
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["remotes"][0]["contains"])
        status, data = self.srv.request(
            "/api/tags-sync",
            method="POST",
            body={"repo": str(self.repo)},
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["conflicts"], [])

    def test_blob_serves_worktree_and_index(self):
        (self.repo / "img.png").write_bytes(PNG_A)
        git(self.repo, "add", "img.png")
        git(self.repo, "commit", "-q", "-m", "img")
        (self.repo / "img.png").write_bytes(PNG_B)
        status, headers, body = self.srv.request_raw(
            f"/api/blob?repo={self.q(self.repo)}&path=img.png&mode=unstaged&side=new"
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, PNG_B)
        self.assertEqual(headers["Content-Type"], "image/png")
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        status, headers, body = self.srv.request_raw(
            f"/api/blob?repo={self.q(self.repo)}&path=img.png&mode=unstaged&side=old"
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, PNG_A)

    def test_blob_all_sides(self):
        (self.repo / "img.png").write_bytes(PNG_A)
        git(self.repo, "add", "img.png")
        git(self.repo, "commit", "-q", "-m", "img")
        (self.repo / "img.png").write_bytes(PNG_B)
        git(self.repo, "add", "img.png")
        (self.repo / "img.png").write_bytes(PNG_C)
        base = f"/api/blob?repo={self.q(self.repo)}&path=img.png&mode=all"
        self.assertEqual(self.srv.request_raw(base + "&side=old")[2], PNG_A)
        self.assertEqual(self.srv.request_raw(base + "&side=new")[2], PNG_C)

    def test_blob_staged_sides(self):
        (self.repo / "img.png").write_bytes(PNG_A)
        git(self.repo, "add", "img.png")
        git(self.repo, "commit", "-q", "-m", "img")
        (self.repo / "img.png").write_bytes(PNG_B)
        git(self.repo, "add", "img.png")
        (self.repo / "img.png").write_bytes(PNG_C)
        base = f"/api/blob?repo={self.q(self.repo)}&path=img.png"
        self.assertEqual(self.srv.request_raw(base + "&mode=staged&side=old")[2], PNG_A)
        self.assertEqual(self.srv.request_raw(base + "&mode=staged&side=new")[2], PNG_B)
        self.assertEqual(self.srv.request_raw(base + "&mode=unstaged&side=old")[2], PNG_B)
        self.assertEqual(self.srv.request_raw(base + "&mode=unstaged&side=new")[2], PNG_C)

    def test_blob_history_sides(self):
        (self.repo / "img.png").write_bytes(PNG_A)
        git(self.repo, "add", "img.png")
        git(self.repo, "commit", "-q", "-m", "one")
        first = git(self.repo, "rev-parse", "HEAD").strip()
        (self.repo / "img.png").write_bytes(PNG_B)
        git(self.repo, "add", "img.png")
        git(self.repo, "commit", "-q", "-m", "two")
        second = git(self.repo, "rev-parse", "HEAD").strip()
        base = f"/api/blob?repo={self.q(self.repo)}&path=img.png&hash={second}"
        self.assertEqual(self.srv.request_raw(base + "&side=old")[2], PNG_A)
        self.assertEqual(self.srv.request_raw(base + "&side=new")[2], PNG_B)

    def test_blob_rejects_bad_path(self):
        status, data = self.srv.request(
            f"/api/blob?repo={self.q(self.repo)}&path=../secret.png&mode=unstaged&side=new"
        )
        self.assertEqual(status, 400)
        self.assertFalse(data["ok"])

    def test_blob_rejects_bad_args(self):
        base = f"/api/blob?repo={self.q(self.repo)}&path=a.txt"
        for extra in ("&side=old", "&mode=unstaged&hash=abc&side=old", "&hash=--help&side=new"):
            status, data = self.srv.request(base + extra)
            self.assertEqual(status, 400, extra)
            self.assertFalse(data["ok"])

    def test_blob_too_large(self):
        with mock.patch.object(git_ops, "MAX_BLOB_BYTES", 8):
            status, data = self.srv.request(
                f"/api/blob?repo={self.q(self.repo)}&path=a.txt&mode=unstaged&side=new"
            )
        self.assertEqual(status, 413)
        self.assertFalse(data["ok"])

    def test_blob_svg_csp(self):
        (self.repo / "icon.svg").write_text("<svg xmlns='http://www.w3.org/2000/svg'></svg>", encoding="utf-8")
        git(self.repo, "add", "icon.svg")
        git(self.repo, "commit", "-q", "-m", "svg")
        status, headers, body = self.srv.request_raw(
            f"/api/blob?repo={self.q(self.repo)}&path=icon.svg&mode=unstaged&side=new"
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "image/svg+xml")
        self.assertIn("sandbox", headers["Content-Security-Policy"])
        self.assertEqual(headers["X-Content-Type-Options"], "nosniff")
        self.assertIn(b"<svg", body)

    def test_blob_missing_side(self):
        (self.repo / "new.png").write_bytes(PNG_A)
        git(self.repo, "add", "new.png")
        status, data = self.srv.request(
            f"/api/blob?repo={self.q(self.repo)}&path=new.png&mode=staged&side=old"
        )
        self.assertEqual(status, 404)
        self.assertFalse(data["ok"])

    def test_text_window_and_search(self):
        (self.repo / "big.txt").write_text("one\ntwo\nthree\n", encoding="utf-8")
        status, data = self.srv.request(
            f"/api/text-window?repo={self.q(self.repo)}&path=big.txt&offset=0&line=1&lines=2"
        )
        self.assertEqual(status, 200)
        self.assertEqual([x["text"] for x in data["lines"]], ["one", "two"])
        self.assertEqual(data["next_line"], 3)
        status, data = self.srv.request(
            f"/api/text-search?repo={self.q(self.repo)}&path=big.txt&q=THREE"
        )
        self.assertEqual(status, 200)
        self.assertEqual(data["results"][0]["line"], 3)

    def test_git_init(self):
        plain = Path(self.td.name) / "plain"
        plain.mkdir()
        status, data = self.srv.request(
            "/api/git-init", method="POST", body={"path": str(plain)},
        )
        self.assertEqual(status, 200)
        self.assertTrue(data["initialized"])
        status, data = self.srv.request(f"/api/repo?repo={self.q(plain)}")
        self.assertEqual(status, 200)
        self.assertEqual(data["branch"], "main")
        self.assertEqual(data["remotes"], [])

    def test_bad_repo(self):
        status, data = self.srv.request("/api/repo?repo=../nope")
        self.assertIn(status, (400, 404))
        self.assertFalse(data["ok"])

    def test_pick_folder(self):
        with mock.patch.object(folder_picker, "pick_folder", return_value=str(self.repo.resolve())) as picker:
            status, data = self.srv.request(
                "/api/pick-folder", method="POST", body={"initial": self.td.name},
            )
        self.assertEqual(status, 200)
        self.assertEqual(data["path"], str(self.repo.resolve()))
        picker.assert_called_once_with(self.td.name)

    def test_pick_folder_cancelled(self):
        with mock.patch.object(folder_picker, "pick_folder", return_value=""):
            status, data = self.srv.request("/api/pick-folder", method="POST", body={})
        self.assertEqual(status, 200)
        self.assertEqual(data["path"], "")


if __name__ == "__main__":
    unittest.main()
