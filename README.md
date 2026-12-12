# git-web

本机网页 Git 工作台。一个服务可同时服务多个仓库，网页标签用 `?repo=` 指定仓库；编辑器核心抽成共享的 `web/editor-core.*`，Git 管理页按 SourceTree 布局放文件状态、历史和贮藏。

最新 macOS 安装包：[GitHub Releases](https://github.com/fv3b/git-web/releases/latest)

## macOS 安装（推荐）

1. 打开 GitHub Releases，下载最新的 `GitWeb-<版本>-macos-arm64.dmg`。
2. 双击 DMG，把 `GitWeb.app` 拖到 `Applications`（应用程序）。
3. 第一次打开：在应用程序里 **右键 `GitWeb.app` → 打开 → 再点「打开」**。
   应用没有经过 Apple 公证，这个手动放行只需一次；仓库文件不会被改动。
   如果提示「已损坏，无法打开」，在终端执行一次：
   `xattr -dr com.apple.quarantine /Applications/GitWeb.app`
4. 以后直接双击 `GitWeb.app`。它自带 Python 运行时，不需要另外安装 Python、Homebrew 或 git-web 服务。

macOS 12 及以上可用；当前 Release 是 Apple Silicon（arm64）构建。

## 使用

- 首页点「打开」选择一个本地 Git 仓库；输入框也可以直接粘贴绝对路径。
- **每个窗口一个仓库**：`⌘N` 新建窗口，`⌘O` 再打开一个仓库，多个仓库可以同时开着。
- 应用菜单「文件 → 复制当前页面链接」、右上角「链」按钮、仓库标题右键，都能复制当前页面的应用链接。

### 用链接打开

应用注册了 `gitweb:` URL scheme。链接格式：

```text
gitweb://open?repo=<仓库绝对路径>&view=<worktree|git>&tab=<status|history|stash>&path=<文件相对路径>
```

常用场景：

| 想直接打开 | 关键参数 | 例子 |
| --- | --- | --- |
| 仓库文件管理 | `view=worktree` | `gitweb://open?repo=%2FUsers%2Fme%2Fcode%2Fproject&view=worktree` |
| 直接编辑某个文件 | `view=worktree&path=文件相对路径` | `gitweb://open?repo=%2FUsers%2Fme%2Fcode%2Fproject&view=worktree&path=src%2Fmain.js` |
| Git 管理 · 文件状态 | `view=git&tab=status` | `gitweb://open?repo=%2FUsers%2Fme%2Fcode%2Fproject&view=git&tab=status` |
| Git 管理 · 历史 | `view=git&tab=history` | `gitweb://open?repo=%2FUsers%2Fme%2Fcode%2Fproject&view=git&tab=history` |
| Git 管理 · 贮藏 | `view=git&tab=stash` | `gitweb://open?repo=%2FUsers%2Fme%2Fcode%2Fproject&view=git&tab=stash` |

- `repo` 是仓库根目录的绝对路径；`path` 是相对仓库根的文件路径（`src/main.js` 编码成 `src%2Fmain.js`）。
- 路径里的 `/` 编码成 `%2F`，空格编码成 `%20`，中文也做 URL 编码。最省事：在应用里打开仓库后点「链」，复制实际链接，再改 `view` / `tab` / `path`。
- 每个链接会新开一个窗口；连续点多个链接会同时打开多个窗口、多个仓库或不同页面。
- 复制后粘到浏览器地址栏、文档、快捷指令或脚本里；装了应用就会打开。
- 第一次使用前先打开一次应用，让 macOS 注册 `gitweb:` 协议。
- 网页版把 `gitweb://open` 换成 `http://127.0.0.1:8777/`，参数不变（需要本地服务正在运行）。

### 在应用里找不到链接入口？

菜单栏「帮助 → 链接怎么用」会显示当前页面可复制的链接和说明；首页底部也有「链接怎么用？」按钮。

## 主要功能

- 文件管理与 Git 管理共用一个服务；每个网页标签可打开不同仓库。
- 文件状态按目录压缩，支持多选、右键批量暂存/取消暂存/丢弃；移动和重命名可合并成一条显示。
- 未暂存改动可双击进入整文件编辑，保存后自动刷新；支持按行、按改动块暂存、取消暂存和丢弃。
- 冲突文件按冲突基线显示行级差异；解决冲突分两步：先「标记冲突已解决」，再单独暂存，避免误提交半成品。
- 历史页包含提交图、分支/标签/远程侧栏、提交详情和改动块；支持合并、重置、标签编辑与远程标签同步。
- 贮藏支持勾选文件、包含未跟踪文件、应用、弹出和删除；详情复用提交详情的文件列表与改动块。
- 文件树可拖拽移动，支持新建、重命名、复制、粘贴和删除文件夹；文件搜索用 `git grep` 搜全库。
- 图片按 Git 版本做并排、滑动、叠加和像素差异对比；PDF、LFS 指针和大文本有占位或只读查看器。
- 夜间模式覆盖编辑器、diff、改动块、右键菜单和弹窗。

## 从源码启动（网页版）

```bash
# macOS / Linux
python3 server.py --port 8777

# macOS 双击
# 在 Finder 里双击 start.command（首次可能需要在终端里确认）

# Windows
python server.py --port 8777
# 或
powershell -File start.ps1
```

打开后：

- 文件管理：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=worktree`
- Git 管理：`http://127.0.0.1:8777/?repo=<仓库绝对路径>&view=git&tab=status`
  - 文件状态：`&tab=status`；历史：`&tab=history`；贮藏：`&tab=stash`
- 首页：`http://127.0.0.1:8777/`

只绑 `127.0.0.1`。网页版端口默认写死 `8777`；桌面应用优先用 `8777`，被别的程序占用时会自动换一个私有端口。

## 构建 macOS App / DMG

需要 Xcode Command Line Tools 和 [uv](https://docs.astral.sh/uv/)。

```bash
brew install uv
./macos/build.sh
```

脚本会：下载 uv 管理的可搬运 Python 3.12 → 复制服务端 → 编译 Swift + WKWebView 外壳 → 编译原生文件夹选择器 → 生成图标 → 自检 → 打出 `build/GitWeb-<版本>-macos-<架构>.dmg`。安装端不需要 Python。

推送形如 `v1.0.0` 的 tag 时，GitHub Actions 也会自动构建并上传 DMG（见 `.github/workflows/macos.yml`）。

## 测试

```bash
python3 -m unittest discover -s tests -v
node --test tests/editor-core.test.mjs tests/graph.test.mjs tests/image-diff.test.mjs tests/badges.test.mjs
```

## 效果展示
<img width="2033" height="1095" alt="image" src="https://github.com/user-attachments/assets/269a94b3-eb54-4617-885a-3010388d72d6" />
<img width="2028" height="1093" alt="image" src="https://github.com/user-attachments/assets/5224989c-dea2-468c-880a-75db2b5e4670" />

## 边界

- 不做 IDE：没有终端、语言服务、扩展市场、全项目搜索。
- v1 不做 GitHub/GitLab PR、rebase、cherry-pick、blame、子模块操作、force push。
- 网络版 git 不弹凭据窗；没缓存凭据会 30 秒内失败并提示先在终端登录。
- 打开非 git 目录时，错误卡片可直接「创建本地 Git 仓库」（`git init -b main`）；没有 remote 的本地仓库照常提交、看历史、建分支，只禁用抓取/拉取/推送。
