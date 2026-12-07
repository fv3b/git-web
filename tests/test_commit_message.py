from __future__ import annotations

import unittest

from helpers import make_repo  # noqa: F401  (sets sys.path)
import commit_message


class CommitMessageTests(unittest.TestCase):
    def test_clean_message_removes_fences_and_baihua(self):
        raw = "```text\nfeat: 调整历史图\n\n- 去掉 stash 伪提交\n\n## 白话\n这次只改了历史图。\n```"
        self.assertEqual(
            commit_message.clean_message(raw),
            "feat: 调整历史图\n\n- 去掉 stash 伪提交",
        )

    def test_clean_message_limits_to_subject_and_three_bullets(self):
        raw = "subject\n\n- one\n- two\n- three\n- four\n"
        self.assertEqual(commit_message.clean_message(raw), "subject\n\n- one\n- two\n- three")

    def test_clean_message_rejects_empty(self):
        self.assertEqual(commit_message.clean_message("   \n## 白话\n没有正文"), "")
