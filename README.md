# GitWeb

阅读量约 150 字 · 低

本机网页 Git 工作台，支持查看历史、逐行暂存、编辑文件、处理冲突和管理贮藏。

安装 Git 和 Python 3.11+，在项目目录运行 `python3 server.py`（Windows：`py -3 server.py`），打开 http://127.0.0.1:8777/，选择可信的本地仓库。按 Ctrl+C 停止服务。

草稿和偏好保存在 `~/.git-web/`。可选的提交日志生成功能需要配置 OpenCode CLI，会将改动内容发送给所选模型。
