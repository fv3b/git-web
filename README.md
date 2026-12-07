# git-web

本机网页 Git 工作台。一个服务可同时服务多个仓库，网页标签用 `?repo=` 指定仓库；编辑器核心从 `archive/skills/my-doc-review-editor` 抽成共享 `editor-core.*`，Git 管理页按 SourceTree 布局放文件状态/历史/贮藏。

## 启动

```powershell
python tools/git-web/server.py --port 8777
# 或
powershell -File tools/git-web/start.ps1
```

打开：

- 文件管理：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=worktree`
- Git 管理：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=git&tab=status`
  - 文件状态：`&tab=status`；历史：`&tab=history`；贮藏：`&tab=stash`
- 首页：`http://127.0.0.1:8777/`

只绑 `127.0.0.1`，端口写死 `8777`；被别的程序占用时不会换端口。

## 测试

```powershell
python -m unittest discover -s tools/git-web/tests -v
node --test tools/git-web/tests/graph.test.mjs
```

## 胶囊

OpenCode 输入框上方的「更多」面板里：`登录自启项`、`文件管理`、`Git 管理`。两个 Git 入口都会先探 `8777/api/health`，没起就调用 `start.ps1`，再打开当前仓库对应页面。

## 右键 / 贮藏 / 间隔条

- 有自定义菜单：仓库栏、文件树文件/目录、标签页、文件状态行、历史提交/文件、分支/标签/远程、贮藏、编辑器/diff、输入框。
- 其余区域右键不弹浏览器原生菜单。
- 贮藏列表在侧栏「远程」下方；创建时可勾选文件、可含未跟踪；应用/弹出/删除。
- 文件状态三条间隔条、历史三条间隔条、文件管理/Git 管理侧栏都可拖拽，尺寸记 `localStorage`。
- 点击侧栏分支/标签/远程会定位并选中对应提交，不做筛选；「全部」在历史搜索行。
- 抓取在侧栏「远程」标题旁；顶栏按钮顺序为 提交、拉取、推送、贮藏。
- 弹窗全部改页内浅遮罩，推送/拉取显示 `remote/branch`。
- 编辑器/diff 行高 1.3；Ctrl+F 查找、Ctrl+D 选下一处、Ctrl+Shift+Z 重做。编辑器规则只在 `web/editor-core.*`，archive 通过 `/vendor/editor-core.*` 引用同一份。
- Git 管理的文件状态/历史右侧是改动块列表：单文件可多块，文件列表可多选；未选行显示区块按钮，选中行显示行按钮，单块选择、不跨块；行内变化段加深色标记；工具栏「自动换行」持久化并同步到所有块，不换行时可横向滚动。
- 删除行和新增行可分别暂存；只选新增行时保留旧行并追加新行。某栏没有剩余改动后，文件会自动从该栏移除。
- 改动块的上下文行也可选中；工具栏「复制含行号」控制复制是否带 `+/−` 和行号，Ctrl/⌘+C 或右键复制。文件管理编辑器/diff 与 archive 编辑器另有「复制含行号」「含删除行」两个复制开关。
- 「生成提交日志」调用 OpenCode 无会话、无工具的文本生成接口，不创建 session，不会进入账本；提示词按项目/模块归类，输出限制为简短中文提交说明，失败时退回按顶层目录分组的摘要。默认模型 `opencode-go/deepseek-v4.1-flash`，可用 `GIT_WEB_COMMIT_PROVIDER` / `GIT_WEB_COMMIT_MODEL` 覆盖。
- 文件列表的「树状 / 平铺」开关在「⋯」菜单里；平铺像 Git 管理文件列表，文件名优先完整、目录先省略；当前编辑器文件高亮并自动滚到可见；文件列表禁止划选字符，Ctrl/⌘/Shift 多选，多选可批量右键或一起拖拽；双击文件名行内改名；树状可拖文件或文件夹到目录移动。
- 文件/目录右键和顶部仓库路径可打开所在文件夹；首页最近仓库悬停时出现「打开文件夹」。
- 历史图排除 `refs/stash` 内部提交；「未提交的更改」虚线节点与首条提交 lane 对齐。

## 边界

- 不做 IDE：没有终端、语言服务、扩展市场、全项目搜索。
- v1 不做 GitHub/GitLab PR、rebase、cherry-pick、blame、子模块操作、force push。
- 网络类 git 不弹凭据窗；没缓存凭据会 30 秒内失败并提示先在终端登录。
