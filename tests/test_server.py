from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from urllib.parse import quote

from helpers import LiveServer, make_repo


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
        self.assertEqual(data, {"ok": True, "app": "git-web"})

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

    def test_bad_repo(self):
        status, data = self.srv.request("/api/repo?repo=../nope")
        self.assertIn(status, (400, 404))
        self.assertFalse(data["ok"])


if __name__ == "__main__":
    unittest.main()
