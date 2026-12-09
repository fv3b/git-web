# git-web

本机网页 Git 工作台。一个服务可同时服务多个仓库，网页标签用 `?repo=` 指定仓库；编辑器核心在 `web/editor-core.*`，Git 管理页按 SourceTree 布局放文件状态/历史/贮藏。

## 启动

```bash
# macOS / Linux
python3 server.py --port 8777

# Windows
python server.py --port 8777
# 或
powershell -File start.ps1
```

打开：

- 文件管理：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=worktree`
- Git 管理：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=git&tab=status`
  - 文件状态：`&tab=status`；历史：`&tab=history`；贮藏：`&tab=stash`
- 首页：`http://127.0.0.1:8777/`

只绑 `127.0.0.1`，端口写死 `8777`；被别的程序占用时不会换端口。

## 测试

```bash
python3 -m unittest discover -s tests -v
node --test tests/graph.test.mjs tests/image-diff.test.mjs tests/badges.test.mjs
```

## 效果展示
<img width="2033" height="1095" alt="image" src="https://github.com/user-attachments/assets/269a94b3-eb54-4617-885a-3010388d72d6" />
<img width="2028" height="1093" alt="image" src="https://github.com/user-attachments/assets/5224989c-dea2-468c-880a-75db2b5e4670" />


## 边界

- 不做 IDE：没有终端、语言服务、扩展市场、全项目搜索。
- v1 不做 GitHub/GitLab PR、rebase、cherry-pick、blame、子模块操作、force push。
- 网络类 git 不弹凭据窗；没缓存凭据会 30 秒内失败并提示先在终端登录。
- 打开非 git 目录时，错误卡片可直接「创建本地 Git 仓库」（`git init -b main`）；没有 remote 的本地仓库照常提交/看历史/建分支，只禁用抓取/拉取/推送。
