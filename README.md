# git-web

本机网页 Git 工作台。一个服务可同时服务多个仓库，网页标签用 `?repo=` 指定仓库；编辑器/diff 照搬 `archive/skills/my-doc-review-editor`，文件状态页按 SourceTree File Status 分体暂存，历史页按 SourceTree Log 布局。

## 启动

```powershell
python tools/git-web/server.py --port 8777
# 或
powershell -File tools/git-web/start.ps1
```

打开：

- 文件管理：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=worktree`
- 文件状态：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=status`
- 历史：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=history`
- 首页：`http://127.0.0.1:8777/`

只绑 `127.0.0.1`，端口写死 `8777`；被别的程序占用时不会换端口。

## 测试

```powershell
python -m unittest discover -s tools/git-web/tests -v
node --test tools/git-web/tests/graph.test.mjs
```

## 胶囊

OpenCode 输入框上方的「更多」面板里：`登录自启项`、`Git`。点 Git 会先探 `8777/api/health`，没起就调用 `start.ps1`，再打开当前仓库文件管理页。

## 边界

- 不做 IDE：没有终端、语言服务、扩展市场、全项目搜索。
- v1 不做 GitHub/GitLab PR、rebase、cherry-pick、stash、blame、子模块操作、force push。
- 网络类 git 不弹凭据窗；没缓存凭据会 30 秒内失败并提示先在终端登录。
