# GitWeb

阅读量约 300 字 · 低

本机网页 Git 工作台，支持查看历史、逐行暂存、编辑文件、处理冲突和管理贮藏。

安装 Git 和 Python 3.11+，在项目目录按顺序运行：

- macOS / Linux：`python3 -m venv .venv`、`.venv/bin/python -m pip install cryptography`、`.venv/bin/python server.py`
- Windows：`py -3 -m pip install pywin32`、`py -3 server.py`

打开 http://127.0.0.1:8777/，选择可信的本地仓库。按 Ctrl+C 停止服务。

在「本地历史」中可预览保存、删除或丢弃前留存的文件，恢复到工作区时保留暂存区。记录最长保留 30 天，总载荷上限 512 MiB。已删除的敏感内容也可能留存。历史库位于 `~/.git-web/`，Windows 使用用户级 DPAPI，其他系统的密钥与历史库同目录，请勿分享该目录。

草稿和偏好保存在 `~/.git-web/`。可选的提交日志生成功能需要配置 OpenCode CLI，会将改动内容发送给所选模型。
