from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

from helpers import git, make_repo  # noqa: F401  (sets sys.path)
import commit_message


class CommitMessageTests(unittest.TestCase):
    def test_clean_message_removes_fences_and_baihua(self):
        raw = "```text\nfeat: 调整历史图\n\n- 去掉 stash 伪提交\n\n## 白话\n这次只改了历史图。\n```"
        self.assertEqual(
            commit_message.clean_message(raw),
            "feat: 调整历史图\n\n- 去掉 stash 伪提交",
        )

    def test_clean_message_keeps_body_bullets_and_blank_line(self):
        raw = "feat: 调整历史图\n\n- 去掉 stash 伪提交\n- 历史图补上 refs\n- 补测试\n- 文档同步\n"
        self.assertEqual(
            commit_message.clean_message(raw),
            "feat: 调整历史图\n\n- 去掉 stash 伪提交\n- 历史图补上 refs\n- 补测试\n- 文档同步",
        )

    def test_clean_message_strips_heading_and_label(self):
        raw = "## 提交说明：fix(git-web): 修复暂存\n\n说明正文"
        self.assertEqual(
            commit_message.clean_message(raw),
            "fix(git-web): 修复暂存\n\n说明正文",
        )

    def test_clean_message_strips_subject_bullet(self):
        self.assertEqual(commit_message.clean_message("- feat: 新增入口\n"), "feat: 新增入口")

    def test_clean_message_keeps_long_subject(self):
        subject = "feat: " + "把提交、拉取、推送与搜索行合并为一行" * 10
        self.assertEqual(commit_message.clean_message(subject), subject)

    def test_clean_message_keeps_long_body(self):
        body = "\n".join(f"- 第 {i} 条说明" for i in range(30))
        raw = "feat: 调整历史图\n\n" + body
        self.assertEqual(commit_message.clean_message(raw), raw)

    def test_clean_message_rejects_empty(self):
        self.assertEqual(commit_message.clean_message("   \n## 白话\n没有正文"), "")

    def test_build_prompt_includes_recent_commits_and_diff(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp))
            (repo / "a.txt").write_text("one\ntwo\nthree\nfour\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            prompt = commit_message.build_prompt(repo)
        self.assertIn("优先模仿本仓库最近提交", prompt)
        self.assertIn("本次改动很小", prompt)
        self.assertIn("只写一行提交说明", prompt)
        self.assertIn("第一行写整体总览", prompt)
        self.assertIn("每个独立主题一行", prompt)
        self.assertIn("本仓库最近的提交", prompt)
        self.assertIn("initial", prompt)
        self.assertIn("a.txt", prompt)
        self.assertIn("+four", prompt)
        self.assertNotIn("<项目名>", prompt)
        self.assertNotIn("正文按需要", prompt)

    def test_change_scale_and_trimming(self):
        self.assertEqual(commit_message._change_scale(" 1 file changed, 2 insertions(+), 0 deletions(-)"), "small")
        self.assertEqual(commit_message._change_scale(" 3 files changed, 60 insertions(+), 20 deletions(-)"), "small")
        self.assertEqual(commit_message._change_scale(" 4 files changed, 100 insertions(+), 20 deletions(-)"), "medium")
        self.assertEqual(commit_message._change_scale(" 20 files changed, 900 insertions(+), 100 deletions(-)"), "large")
        self.assertEqual(
            commit_message._trim_for_scale("feat: x\n\n- a\n- b", "small"),
            "feat: x",
        )
        self.assertEqual(
            commit_message._trim_for_scale("feat: x\n\n- a\n- b\n- c\n- d", "medium"),
            "feat: x\n\n- a\n- b\n- c",
        )

    def test_generate_drops_body_for_small_change(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp))
            (repo / "a.txt").write_text("one\ntwo\nthree\nfour\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            raw = "feat: 调整入口\n\n- 第一条\n- 第二条\n- 第三条"
            with mock.patch.object(commit_message, "_recent_session", return_value=None), \
                    mock.patch.object(commit_message, "_generate_in_session", return_value=raw):
                result = commit_message.generate(repo)
        self.assertEqual(result["message"], "feat: 调整入口")

    def test_compose_prompt_includes_session_excerpt(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp))
            prompt = commit_message._compose_prompt(repo, " a.txt | 1 +", "+x", "用户要求：加一行")
        self.assertIn("可能相关的最近会话", prompt)
        self.assertIn("用户要求：加一行", prompt)

    def test_recent_session_skips_helpers_children_and_busy(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp))
            sub = repo / "sub"
            sub.mkdir()
            now = 100
            data = {"data": [
                {
                    "id": "ses_busy", "agent": "build", "title": "working",
                    "time": {"idle": now, "busy": now + 1}, "outcome": "succeeded",
                    "location": {"directory": str(repo)},
                },
                {
                    "id": "ses_helper", "agent": "build", "title": commit_message.SESSION_TITLE_PREFIX,
                    "time": {"idle": now}, "outcome": "succeeded",
                    "location": {"directory": str(repo)},
                },
                {
                    "id": "ses_child", "agent": "build", "title": "child", "parentID": "ses_parent",
                    "time": {"idle": now}, "outcome": "succeeded",
                    "location": {"directory": str(repo)},
                },
                {
                    "id": "ses_ok", "agent": "build", "title": "work",
                    "time": {"idle": now}, "outcome": "succeeded",
                    "location": {"directory": str(sub)},
                },
            ]}
            with mock.patch.object(commit_message, "_api", return_value=data):
                found = commit_message._recent_session(repo)
        self.assertEqual(found["id"], "ses_ok")

    def test_generate_rejects_prompt_echo(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp))
            (repo / "a.txt").write_text("one\ntwo\nthree\nfour\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            with mock.patch.object(commit_message, "_recent_session", return_value=None), \
                    mock.patch.object(commit_message, "_generate_in_session", return_value="## 本仓库最近的提交\n内容"):
                with self.assertRaises(commit_message.CommitMessageError):
                    commit_message.generate(repo)

    def test_generate_keeps_long_subject(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = make_repo(Path(tmp))
            (repo / "a.txt").write_text("one\ntwo\nthree\nfour\n", encoding="utf-8")
            git(repo, "add", "a.txt")
            subject = "feat：git-web 把提交、拉取、推送与搜索行合并为一行，并压缩顶部栏、历史表头与改动块工具条以给内容让位；内嵌 OpenCode 改用侧边面板打开，不再走系统浏览器"
            with mock.patch.object(commit_message, "_recent_session", return_value=None), \
                    mock.patch.object(commit_message, "_generate_in_session", return_value=subject + "\n"):
                result = commit_message.generate(repo)
        self.assertEqual(result["message"], subject)

    def test_session_excerpt_uses_first_and_last_user_plus_last_assistant(self):
        data = {"data": [
            {"type": "user", "text": "最初要求"},
            {"type": "assistant", "content": [{"type": "text", "text": "中间说明"}]},
            {"type": "user", "text": "补充要求"},
            {"type": "assistant", "content": [
                {"type": "reasoning", "text": "思考不算"},
                {"type": "text", "text": "最后说明"},
            ]},
        ]}
        with mock.patch.object(commit_message, "_api", return_value=data):
            excerpt = commit_message._session_excerpt({"id": "ses_x"})
        self.assertIn("最初要求", excerpt)
        self.assertIn("补充要求", excerpt)
        self.assertIn("最后说明", excerpt)
        self.assertNotIn("中间说明", excerpt)
        self.assertNotIn("思考不算", excerpt)


if __name__ == "__main__":
    unittest.main()
