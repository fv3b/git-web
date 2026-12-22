/* File management view: file tree + editor/diff. Staging/commit lives in 文件状态. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;
  const LS_HIDDEN = "git-web.showHidden";
  const LS_IGNORED = "git-web.showIgnored";
  const LS_LAYOUT = "git-web.fileLayout";
  const LS_MODE = "git-web.fileMode";
  const LS_AUTO_REVEAL = "git-web.autoRevealChange";
  const LS_SVG_VIEW = "git-web.svgView";

  function normalizeSvgView(value) {
    return value === "preview" ? "preview" : "source";
  }
  function readSvgView() {
    try { return normalizeSvgView(localStorage.getItem(LS_SVG_VIEW)); } catch (e) { return "source"; }
  }
  function writeSvgView(view) {
    try { GitShared.set(LS_SVG_VIEW, normalizeSvgView(view)); } catch (e) {}
  }

  function readBool(key, fallback) { try { const v = localStorage.getItem(key); return v == null ? !!fallback : v === "1"; } catch (e) { return !!fallback; } }
  function writeBool(key, value) { try { GitShared.set(key, value ? "1" : "0"); } catch (e) {} }
  function readStr(key, fallback) { try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; } }
  function writeStr(key, value) { try { GitShared.set(key, value); } catch (e) {} }

  function mount(root, repo, info, initialPath) {
    const diffKey = "git-web.editDiffView";
    const preferred = readStr(diffKey, "unstaged");
    const state = {
      repo, info, files: [], dirs: [], tabs: [], active: null, filter: "",
      selected: new Set(), selAnchor: null,
      mode: readStr(LS_MODE, "changed") === "all" ? "all" : "changed",
      layout: readStr(LS_LAYOUT, "tree") === "flat" ? "flat" : "tree",
      showHidden: readBool(LS_HIDDEN),
      showIgnored: readBool(LS_IGNORED),
      autoReveal: readBool(LS_AUTO_REVEAL, true),
      ignoredTruncated: false,
      openDirs: new Set(), closedDirs: new Set(),
      diffView: ["plain", "unstaged", "all"].includes(preferred) ? preferred : "unstaged",
      paneMode: "files",
      search: {
        q: "", case: false, word: false, regex: false, untracked: true,
        include: "", exclude: "", results: null, loading: false, error: "",
        token: 0, collapsed: new Set(),
      },
      quickOpen: false, quickIndex: 0,
      copyPaths: [], newSeq: 0, sessionDraftsDropped: false,
    };
    const svgTabs = new Set();
    root.innerHTML = `
      <div class="worktree">
        <aside class="file-pane">
          <div class="pane-head">
            <input id="file-filter" placeholder="过滤文件" autocomplete="off">
            <button id="btn-search" class="icon-btn" title="全文搜索（Ctrl+Shift+F）" aria-label="全文搜索">⌕</button>
            <button id="btn-refresh-tree" class="icon-btn" title="刷新">↻</button>
            <button id="btn-new-file" class="icon-btn" title="新建文件">＋</button>
          </div>
          <div class="tree-toolbar">
            <span class="mode-switch" id="file-mode">
              <button data-mode="changed" title="只看有改动的文件">改动</button><button data-mode="all" title="显示全部文件">全部</button>
            </span>
            <span id="tree-count" class="tree-count"></span>
            <span class="sp"></span>
            <button class="icon-btn text-btn" id="tree-expand" title="全部展开">展开</button>
            <button class="icon-btn text-btn" id="tree-collapse" title="全部折叠">折叠</button>
            <button class="icon-btn" id="tree-filter-menu" title="显示选项">⋯</button>
          </div>
          <div id="search-pane" class="search-pane hidden">
            <div class="search-bar">
              <button id="search-back" class="icon-btn" title="返回文件" aria-label="返回文件">←</button>
              <input id="search-input" placeholder="搜索全文" autocomplete="off">
              <button id="search-clear" class="icon-btn" title="清空" aria-label="清空">×</button>
            </div>
            <div class="search-opts">
              <button type="button" class="search-opt" data-opt="case" title="区分大小写">Aa</button>
              <button type="button" class="search-opt" data-opt="word" title="整词匹配">W</button>
              <button type="button" class="search-opt" data-opt="regex" title="正则表达式">.*</button>
              <label class="search-check"><input id="search-untracked" type="checkbox" checked> 未跟踪文件</label>
            </div>
            <div class="search-scope">
              <input id="search-include" placeholder="包含：*.js, src/**" autocomplete="off">
              <input id="search-exclude" placeholder="排除：vendor/**, dist/**" autocomplete="off">
            </div>
            <div id="search-status" class="hint"></div>
            <div id="search-results" class="search-results"></div>
          </div>
          <div id="file-tree" class="file-tree"></div>
        </aside>
        <div class="split-v" id="worktree-split-v" role="separator" aria-orientation="vertical" title="拖动调整文件树宽度"></div>
        <section class="editor-pane">
          <div class="editor-toolbar">
            <div id="doc-tabs" class="doc-tabs"></div>
            <button id="btn-new-tab" class="icon-btn" title="新建标签页（保存时创建文件）" aria-label="新建标签页">＋</button>
            <span class="diff-switch hidden" id="diff-switch" role="group" aria-label="编辑对比方式">
              <button data-dv="plain">仅正文</button><button data-dv="unstaged">对比暂存区</button><button data-dv="all">对比当前提交</button>
              <button data-dv="history">对比历史版本</button>
            </span>
            <span class="hint hidden" id="review-label">已暂存改动 · 只读</span>
            <span id="change-nav" class="hidden" role="group" aria-label="改动导航">
              <button data-jump="prev" title="上一处改动（Shift+F7）" aria-label="上一处改动">‹</button>
              <span id="change-count"></span>
              <button data-jump="next" title="下一处改动（F7）" aria-label="下一处改动">›</button>
            </span>
            <button id="btn-edit" class="btn small hidden">返回编辑</button>
            <button id="btn-save" class="btn small">保存</button>
            <button id="editor-more" class="icon-btn" popovertarget="editor-options" title="更多编辑选项" aria-label="更多编辑选项">⋯</button>
            <div id="editor-options" popover>
              <button id="btn-review" class="hidden">查看已暂存改动</button>
              <label title="主编辑器打开文件时，定位到第一处改动">
                <input type="checkbox" id="auto-reveal"> 自动滚动到改动
              </label>
            </div>
          </div>
          <div id="editor-host" class="editor-host"><div class="hint pad">选择左侧文件开始编辑</div></div>
        </section>
        <div id="quick-open" class="quick-open hidden">
          <div class="quick-open-box">
            <input id="quick-open-input" placeholder="输入文件名或路径，回车打开" autocomplete="off">
            <div id="quick-open-list" class="quick-open-list"></div>
          </div>
        </div>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const tabsEl = $("doc-tabs");
    const host = $("editor-host");
    const modeEl = $("file-mode");
    const autoRevealEl = $("auto-reveal");
    const options = $("editor-options");
    options.onbeforetoggle = e => {
      if (e.newState !== "open") return;
      const rect = $("editor-more").getBoundingClientRect();
      options.style.top = `${rect.bottom + 4}px`;
      options.style.right = `${innerWidth - rect.right}px`;
    };
    if (autoRevealEl) {
      autoRevealEl.checked = state.autoReveal;
      autoRevealEl.onchange = () => setAutoReveal(autoRevealEl.checked, true);
    }
    const currentInfo = () => (window.GitWeb && window.GitWeb.state && window.GitWeb.state.info) || info || {};
    const worktreeEl = root.querySelector(".worktree");
    const filePaneEl = root.querySelector(".file-pane");
    const treeToolbarEl = root.querySelector(".tree-toolbar");
    const updateToolbarCompact = () => {
      treeToolbarEl.classList.toggle("compact", filePaneEl.clientWidth < 245);
    };
    let toolbarObserver = null;
    if (window.ResizeObserver) {
      toolbarObserver = new ResizeObserver(updateToolbarCompact);
      toolbarObserver.observe(filePaneEl);
    } else {
      window.addEventListener("resize", updateToolbarCompact);
    }
    updateToolbarCompact();
    if (window.GitSplit) {
      const saved = GitSplit.num("git-web.filePaneW", 260);
      worktreeEl.style.setProperty("--file-pane-w", saved + "px");
      GitSplit.drag($("worktree-split-v"), (ev) => {
        const r = worktreeEl.getBoundingClientRect();
        const w = GitSplit.clamp(ev.clientX - r.left, 180, 480);
        worktreeEl.style.setProperty("--file-pane-w", w + "px");
        state.filePaneW = w;
      }, () => GitSplit.save("git-web.filePaneW", state.filePaneW || GitSplit.num("git-web.filePaneW", 260)));
    }

    function modeButtons() {
      modeEl.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-mode") === state.mode));
    }

    function layoutUi() {
      const flat = state.layout === "flat";
      $("tree-expand").hidden = flat;
      $("tree-collapse").hidden = flat;
    }

    function statusBadge(s) {
      return window.GitBadges ? window.GitBadges.statusBadge(s) : "";
    }

    function visibleFiles() {
      let files = state.files;
      if (state.mode === "changed") files = files.filter((f) => f.status && f.status !== "I");
      else files = files.filter((f) => f.exists !== false);
      if (state.filter) files = files.filter((f) => f.path.toLowerCase().includes(state.filter));
      return files;
    }

    function visibleDirs() {
      if (state.mode !== "all" || state.layout !== "tree") return [];
      let dirs = state.dirs || [];
      if (state.filter) dirs = dirs.filter((p) => p.toLowerCase().includes(state.filter));
      return dirs;
    }

    function buildTree(files, dirs = []) {
      const rootNode = { dirs: new Map(), files: [] };
      const ensureDir = (parts) => {
        let node = rootNode;
        for (const part of parts) {
          if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
          node = node.dirs.get(part);
        }
        return node;
      };
      for (const f of files) {
        const parts = f.path.split("/");
        ensureDir(parts.slice(0, -1)).files.push(f);
      }
      for (const d of dirs) {
        const parts = String(d).split("/").filter(Boolean);
        if (parts.length) ensureDir(parts);
      }
      return rootNode;
    }

    function defaultOpen(dirPath) {
      if (state.active && state.active.startsWith(dirPath + "/")) return true;
      const total = state.visibleTotal || 0;
      if (state.mode === "changed") {
        // Changed trees are small; expand everything until it gets noisy.
        if (total <= 240) return true;
        return dirPath.split("/").length <= 1;
      }
      // All files: tiny repos expand; otherwise stay collapsed until a file is opened.
      return total <= 16;
    }
    function isOpen(dirPath) {
      if (state.openDirs.has(dirPath)) return true;
      if (state.closedDirs.has(dirPath)) return false;
      return defaultOpen(dirPath);
    }

    function fileRow(f, flat) {
      const row = document.createElement("div");
      row.className = "tree-row file-row" + (flat ? " flat-row" : "") +
        (state.selected.has(f.path) ? " sel" : "") +
        (state.active === f.path ? " active" : "") +
        (f.status === "C" ? " conflict-row" : "") +
        (f.resolved ? " resolved-conflict" : "");
      row.dataset.path = f.path;
      row.title = f.old_path ? `${f.old_path} → ${f.path}` : f.path;
      row.draggable = state.layout === "tree";
      const name = f.path.split("/").pop();
      const dir = f.path.slice(0, Math.max(0, f.path.length - name.length));
      const kindBadge = fileKindBadge(f);
      const pendingBadge = f.resolved ? window.GitBadges.pendingBadge() : "";
      row.innerHTML = flat
        ? `<span class="fname">${esc(name)}</span><span class="flat-dir">${esc(dir)}</span>${statusBadge(f.status)}${pendingBadge}${kindBadge ? `<span class="st st-bin">${kindBadge}</span>` : ""}${f.old_path ? `<span class="move-from" title="从 ${esc(f.old_path)} 移动到 ${esc(f.path)}">← ${esc(f.old_path)}</span>` : ""}`
        : `<span class="fname">${esc(name)}</span>${statusBadge(f.status)}${pendingBadge}${kindBadge ? `<span class="st st-bin">${kindBadge}</span>` : ""}${f.old_path ? `<span class="move-from" title="从 ${esc(f.old_path)} 移动到 ${esc(f.path)}">← ${esc(f.old_path)}</span>` : ""}`;
      row.onclick = (e) => {
        const additive = e.ctrlKey || e.metaKey;
        const range = e.shiftKey;
        if (additive || range) {
          selectRow(f.path, additive, range);
          return;
        }
        selectRow(f.path, false, false);
        openFile(f.path, false);
      };
      row.ondblclick = (e) => {
        if (e.target.closest("button") || !e.target.closest(".fname")) return;
        e.preventDefault();
        startRename(f.path, row);
      };
      row.oncontextmenu = (e) => {
        e.preventDefault();
        if (!state.selected.has(f.path)) selectRow(f.path, false, false);
        fileMenu(e, f);
      };
      if (state.layout === "tree") {
        row.addEventListener("dragstart", (e) => {
          if (!state.selected.has(f.path)) {
            state.selected.clear();
            state.selected.add(f.path);
            state.selAnchor = f.path;
            syncSelection();
          }
          const paths = [...state.selected].filter((p) => p === f.path || state.selected.has(p));
          e.dataTransfer.setData("text/plain", JSON.stringify({ move: paths }));
          e.dataTransfer.effectAllowed = "move";
        });
      }
      return row;
    }

    function renderFlat(files) {
      const wrap = document.createElement("div");
      wrap.className = "flat-list";
      for (const f of files.slice().sort((a, b) => a.path.localeCompare(b.path))) {
        wrap.appendChild(fileRow(f, true));
      }
      return wrap;
    }

    function fileOrder() {
      return [...$("file-tree").querySelectorAll(".file-row")].map((x) => x.dataset.path);
    }

    function syncSelection() {
      for (const row of $("file-tree").querySelectorAll(".file-row")) {
        row.classList.toggle("sel", state.selected.has(row.dataset.path));
      }
    }

    function selectRow(path, additive, range) {
      const order = fileOrder();
      if (range && state.selAnchor && order.includes(state.selAnchor) && order.includes(path)) {
        if (!additive) state.selected.clear();
        const a = order.indexOf(state.selAnchor);
        const b = order.indexOf(path);
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        for (let i = lo; i <= hi; i++) state.selected.add(order[i]);
      } else if (additive) {
        if (state.selected.has(path)) state.selected.delete(path);
        else state.selected.add(path);
        state.selAnchor = path;
      } else {
        state.selected.clear();
        state.selected.add(path);
        state.selAnchor = path;
        rememberTabs(path);
      }
      syncSelection();
    }

    function renderTree() {
      const tree = $("file-tree");
      const files = visibleFiles();
      const dirs = visibleDirs();
      state.visibleTotal = files.length;
      const countEl = $("tree-count");
      if (countEl) {
        const changed = state.files.filter((f) => f.status && f.status !== "I").length;
        if (changed) countEl.textContent = `${changed} 个改动`;
        else countEl.textContent = state.mode === "all" && files.length ? `${files.length} 个文件` : "";
      }
      if (!files.length && !dirs.length) {
        let msg;
        if (state.filter) msg = "没有匹配文件";
        else if (state.mode === "changed" && currentInfo().dirty) msg = "改动都在隐藏或忽略文件里；点「⋯」调整显示选项";
        else msg = state.mode === "changed" ? "没有改动文件" : "没有文件";
        tree.innerHTML = `<div class="hint pad">${esc(msg)}</div>`;
        return;
      }
      if (state.layout === "flat") tree.replaceChildren(renderFlat(files));
      else tree.replaceChildren(renderNode(buildTree(files, dirs), "", 0));
      if (state.mode === "all" && state.ignoredTruncated) {
        const note = document.createElement("div");
        note.className = "tree-note";
        note.textContent = `忽略文件太多，只显示前 2000 个`;
        tree.appendChild(note);
      }
      syncActiveRow();
    }

    function syncActiveRow() {
      const rows = [...$("file-tree").querySelectorAll(".file-row")];
      for (const row of rows) row.classList.toggle("active", row.dataset.path === state.active);
      syncSelection();
      if (!state.active) return;
      const active = rows.find((x) => x.dataset.path === state.active);
      if (active) active.scrollIntoView({ block: "nearest" });
    }

    function revealPath(path) {
      if (!path) return;
      const parts = path.split("/");
      let changed = false;
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (!state.openDirs.has(dir) || state.closedDirs.has(dir)) changed = true;
        state.openDirs.add(dir);
        state.closedDirs.delete(dir);
      }
      if (changed) renderTree();
    }

    function revealDir(path) {
      const parts = String(path || "").split("/").filter(Boolean);
      let changed = false;
      for (let i = 1; i <= parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (!state.openDirs.has(dir) || state.closedDirs.has(dir)) changed = true;
        state.openDirs.add(dir);
        state.closedDirs.delete(dir);
      }
      if (changed) renderTree();
    }

    function renderNode(node, base, depth) {
      const wrap = document.createElement("div");
      for (const [name, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const dirPath = base ? base + "/" + name : name;
        const dir = document.createElement("div");
        dir.className = "tree-dir";
        const head = document.createElement("div");
        head.className = "tree-row dir-row";
        head.style.paddingLeft = `${8 + depth * 14}px`;
        head.dataset.path = dirPath;
        const open = isOpen(dirPath);
        head.innerHTML = `<span class="twisty">${open ? "▾" : "▸"}</span><span class="fname">${esc(name)}</span>`;
        const body = document.createElement("div");
        if (!open) body.className = "closed";
        body.appendChild(renderNode(child, dirPath, depth + 1));
        head.draggable = true;
        head.addEventListener("dragstart", (e) => {
          e.dataTransfer.setData("text/plain", JSON.stringify({ move: [dirPath], dir: true }));
          e.dataTransfer.effectAllowed = "move";
        });
        head.onclick = () => {
          const now = isOpen(dirPath);
          if (now) { state.closedDirs.add(dirPath); state.openDirs.delete(dirPath); }
          else { state.openDirs.add(dirPath); state.closedDirs.delete(dirPath); }
          head.querySelector(".twisty").textContent = now ? "▸" : "▾";
          body.classList.toggle("closed", now);
        };
        head.ondragover = (e) => {
          if (!e.dataTransfer.types.includes("text/plain")) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          head.classList.add("drop-target");
        };
        head.ondragleave = () => head.classList.remove("drop-target");
        head.ondrop = (e) => {
          e.preventDefault();
          e.stopPropagation();
          head.classList.remove("drop-target");
          let data = null;
          try { data = JSON.parse(e.dataTransfer.getData("text/plain")); } catch (err) {}
          if (data && data.move) moveFiles(Array.isArray(data.move) ? data.move : [data.move], dirPath, !!data.dir);
        };
        head.oncontextmenu = (e) => {
          e.preventDefault();
          const now = isOpen(dirPath);
          const prefix = dirPath + "/";
          const onDisk = state.files.some((f) => f.path.startsWith(prefix) && f.exists !== false)
            || (state.dirs || []).some((d) => d === dirPath || d.startsWith(prefix));
          const toggle = () => {
            if (isOpen(dirPath)) { state.closedDirs.add(dirPath); state.openDirs.delete(dirPath); }
            else { state.openDirs.add(dirPath); state.closedDirs.delete(dirPath); }
            renderTree();
          };
          menuAt(e, [
            { label: now ? "折叠目录" : "展开目录", run: toggle },
            { label: "在此新建文件…", run: () => newFileIn(dirPath) },
            { label: "在此新建文件夹…", run: () => newDirIn(dirPath) },
            { label: "查看目录历史", run: () => window.GitWeb.navigate({ view: "git", tab: "history", path: dirPath }) },
            { label: "打开此文件夹", run: () => openFolder(dirPath) },
            null,
            { label: "复制文件夹", run: () => copyPaths([dirPath]) },
            { label: "创建副本", run: () => duplicatePath(dirPath) },
            ...(state.copyPaths.length ? [{ label: "粘贴到此处", run: () => copyInto(dirPath) }] : []),
            null,
            { label: "复制路径", run: () => copyPathText([dirPath]) },
            ...(onDisk ? [{ label: "删除文件夹…", danger: true, run: () => deleteDir(dirPath) }] : []),
          ]);
        };
        dir.append(head, body);
        wrap.appendChild(dir);
      }
      for (const f of node.files.sort((a, b) => a.path.localeCompare(b.path))) {
        const row = fileRow(f, false);
        row.style.paddingLeft = `${8 + depth * 14}px`;
        wrap.appendChild(row);
      }
      return wrap;
    }

    let treeRequest = 0;
    async function refreshTree() {
      const request = ++treeRequest;
      const data = await get("/api/tree", {
        repo,
        hidden: state.showHidden ? 1 : 0,
        ignored: state.showIgnored ? 1 : 0,
        merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
      }).catch(error => {
        if (request === treeRequest) throw error;
      });
      if (request !== treeRequest) return;
      state.files = data.files || [];
      state.dirs = data.dirs || [];
      state.ignoredTruncated = !!data.ignored_truncated;
      renderTree();
      modeButtons();
      layoutUi();
      syncDiffControls();
    }

    async function refreshFiles(message) {
      const results = await Promise.allSettled([refreshTree(), window.GitWeb.refreshRepo()]);
      const failed = results.find(r => r.status === "rejected" || r.value === false);
      if (failed) {
        window.GitWeb.toast(`${message}，但刷新失败` + (failed.reason ? "：" + failed.reason.message : ""),
          "err", {label:"重新刷新", run:() => refreshFiles("已更新")});
      } else {
        window.GitWeb.toast(message);
      }
    }

    let searchTimer = null;
    let sessionTimer = null;

    function sessionKey() {
      return "git-web.session." + repo;
    }

    function readSession() {
      try {
        const own = sessionStorage.getItem(sessionKey());
        if (own) return JSON.parse(own);
      } catch {}
      try {
        const data = JSON.parse(localStorage.getItem(sessionKey()) || "null");
        return data && typeof data === "object" ? data : {};
      } catch (e) {
        return {};
      }
    }

    function persistSession() {
      if (!sessionReady) return;
      try {
        let tabs = [];
        let dropped = false;
        const drafts = [];
        for (const tab of state.tabs) {
          const snapshot = tab.editor?.frame?.contentWindow?.editorSnapshot?.();
          if (tab.newFile) {
            const text = snapshot?.text ?? tab.draftText ?? "";
            if (text.length > 500000) { dropped = true; continue; }
            tabs.push({
              untitled: true, id: tab.path,
              name: tab.displayName || "未命名", text, ref: snapshot?.ref || tab.restoring?.ref,
            });
          } else {
            tabs.push({ path: tab.path });
            const draft = snapshot === undefined ? tab.restoring : snapshot;
            if (draft?.path === tab.path) drafts.push(draft);
          }
        }
        const active = state.tabs.some((t) => t.path === state.active) ? state.active : "";
        let payload = JSON.stringify({ tabs, active });
        if (payload.length > 4_000_000) {
          dropped = true;
          tabs = tabs.filter((t) => !t.untitled);
          payload = JSON.stringify({ tabs, active: tabs.some((t) => t.path === active) ? active : "" });
        }
        // Only this browser tab may resume these buffers. Other windows start from disk.
        try {
          sessionStorage.setItem(sessionKey(), JSON.stringify({tabs, active, drafts}));
        } catch {
          if (!state.sessionDraftsDropped) GitWeb.toast("窗口草稿存储不可用或空间不足，刷新前请先保存修改", "err");
          dropped = true;
        }
        localStorage.setItem(sessionKey(), payload);
        state.sessionDraftsDropped = dropped;
      } catch (e) {
        state.sessionDraftsDropped = true;
      }
    }

    function scheduleSession() {
      clearTimeout(sessionTimer);
      sessionTimer = setTimeout(persistSession, 150);
    }

    let sessionReady = false;
    const sharedTabs = GitShared.store(repo, "tabs");
    function rememberTabs(selected = state.active) {
      if (!sessionReady) return;
      const tabs = state.tabs.filter(t => !t.newFile).map(t => ({path:t.path}));
      sharedTabs({tabs, active:state.active, selected}).catch(GitShared.warn);
    }
    async function restoreSession() {
      const saved = readSession();
      const remoteTabs = await sharedTabs().catch(GitShared.warn);
      if (remoteTabs && !state.tabs.length) {
        const local = saved.tabs || [];
        saved.tabs = [...remoteTabs.tabs, ...local.filter(t => t.untitled ||
          saved.drafts?.some(d => d.path === t.path) && !remoteTabs.tabs.some(r => r.path === t.path))];
        saved.active = remoteTabs.active;
      }
      const drafts = new Map((saved.drafts || []).map(d => [d.path, d]));
      const known = new Set(state.files.map((f) => f.path));
      const entries = (Array.isArray(saved.tabs) ? saved.tabs : [])
        .map((item) => (typeof item === "string" ? { path: item } : item))
        .filter((item) => item && (item.untitled || (typeof item.path === "string" && known.has(item.path))))
        .filter((item, i) => i < 20 || item.untitled || drafts.has(item.path));
      try {
        const {drafts:remote} = await post("/api/drafts", {repo, action:"list", path:""});
        for (const d of remote) {
          const same = entries.find(t => t.untitled && t.text === d.text && (!t.ref || t.ref.id === d.id));
          if (same) {
            same.ref = {id:d.id, revision:d.revision};
            continue;
          }
          entries.push({untitled:true, name:d.name, text:d.text, ref:{id:d.id, revision:d.revision}});
        }
      } catch (e) { GitWeb.toast("未能加载跨浏览器草稿：" + e.message, "err"); }
      for (const item of entries) {
        if (!item.untitled) continue;
        const match = /^__new__(\d+)$/.exec(item.id || "");
        if (match) state.newSeq = Math.max(state.newSeq, Number(match[1]) || 0);
      }
      const earlySelection = state.active;
      if (entries.length && !state.tabs.length) host.replaceChildren();
      for (const item of entries) {
        if (item.untitled) {
          const id = item.id || `__new__${++state.newSeq}`;
          if (!state.tabs.some((t) => t.path === id)) {
            createTab(id, null, {
              newFile: true,
              displayName: item.name || "未命名",
              text: item.text || "",
              restoring: item.ref ? item : null,
            });
          }
        } else if (!state.tabs.some((t) => t.path === item.path)) {
          if (drafts.has(item.path) && (largeTextFor(item.path) || ["image","pdf","lfs"].includes(kindFor(item.path)))) continue;
          createTab(item.path, null, {restoring: drafts.get(item.path)});
          drafts.delete(item.path);
        }
      }
      for (const draft of drafts.values()) {
        newUntitledTab(draft.text, `${draft.path}（恢复的草稿）`);
      }
      const active = earlySelection || saved.active;
      if (active && state.tabs.some((t) => t.path === active)) activate(active);
      if (!earlySelection && remoteTabs?.selected && known.has(remoteTabs.selected)) {
        state.selected.clear();
        state.selected.add(remoteTabs.selected);
        state.selAnchor = remoteTabs.selected;
        syncSelection();
      }
      sessionReady = true;
      if (earlySelection) rememberTabs();
    }

    function setPaneMode(mode) {
      state.paneMode = mode === "search" ? "search" : "files";
      const searching = state.paneMode === "search";
      $("file-filter").classList.toggle("hidden", searching);
      $("btn-search").hidden = searching;
      $("btn-refresh-tree").hidden = searching;
      $("btn-new-file").hidden = searching;
      const toolbar = $("file-mode").closest(".tree-toolbar");
      if (toolbar) toolbar.classList.toggle("hidden", searching);
      $("file-tree").classList.toggle("hidden", searching);
      $("search-pane").classList.toggle("hidden", !searching);
      if (searching) {
        $("search-input").value = state.search.q;
        $("search-input").focus();
        if (state.search.q) scheduleSearch(0);
        else renderSearch();
      } else {
        $("file-filter").focus();
      }
    }

    function syncSearchOptions() {
      root.querySelectorAll(".search-opt").forEach((b) => {
        b.classList.toggle("on", !!state.search[b.getAttribute("data-opt")]);
      });
      $("search-untracked").checked = state.search.untracked;
      $("search-include").value = state.search.include;
      $("search-exclude").value = state.search.exclude;
    }

    function scheduleSearch(delay) {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(runSearch, delay == null ? 300 : delay);
    }

    async function runSearch() {
      const query = $("search-input").value.trim();
      state.search.q = query;
      const token = ++state.search.token;
      if (!query) {
        state.search.results = null;
        state.search.loading = false;
        state.search.error = "";
        renderSearch();
        return;
      }
      state.search.loading = true;
      state.search.error = "";
      renderSearch();
      try {
        const data = await get("/api/search", {
          repo, q: query,
          case: state.search.case ? 1 : 0,
          word: state.search.word ? 1 : 0,
          regex: state.search.regex ? 1 : 0,
          untracked: state.search.untracked ? 1 : 0,
          include: state.search.include,
          exclude: state.search.exclude,
          max: 500,
        });
        if (token !== state.search.token) return;
        state.search.results = data;
      } catch (e) {
        if (token !== state.search.token) return;
        state.search.results = null;
        state.search.error = e.message;
      } finally {
        if (token === state.search.token) {
          state.search.loading = false;
          renderSearch();
        }
      }
    }

    function searchHitHtml(match) {
      const text = match.text || "";
      const start = Number(match.match_start);
      const len = Number(match.match_len);
      if (!Number.isInteger(start) || !Number.isInteger(len) || len <= 0 || start < 0 || start + len > text.length) {
        return esc(text);
      }
      return esc(text.slice(0, start))
        + `<span class="search-hit">${esc(text.slice(start, start + len))}</span>`
        + esc(text.slice(start + len));
    }

    function renderSearch() {
      const status = $("search-status");
      const list = $("search-results");
      const s = state.search;
      if (s.loading) status.textContent = "搜索中…";
      else if (s.error) status.textContent = "搜索失败：" + s.error;
      else if (!s.q) status.textContent = "输入关键词搜索整个仓库";
      else if (s.results) {
        const truncated = s.results.truncated ? "（结果过多，已截断）" : "";
        status.textContent = `${s.results.files.length} 个文件，${s.results.total} 处匹配${truncated}`;
      } else status.textContent = "";
      list.replaceChildren();
      if (!s.results) return;
      if (!s.results.files.length) {
        if (!s.loading) list.innerHTML = `<div class="hint pad-sm">没有匹配</div>`;
        return;
      }
      for (const file of s.results.files) {
        const wrap = document.createElement("div");
        wrap.className = "search-file";
        const head = document.createElement("button");
        head.type = "button";
        head.className = "search-file-head";
        head.title = file.path;
        const collapsed = s.collapsed.has(file.path);
        head.innerHTML = `<span class="path">${collapsed ? "▸ " : "▾ "}${esc(file.path)}</span><span class="count">${file.matches.length}</span>`;
        head.onclick = () => {
          if (collapsed) s.collapsed.delete(file.path);
          else s.collapsed.add(file.path);
          renderSearch();
        };
        wrap.appendChild(head);
        if (!collapsed) {
          for (const match of file.matches) {
            const row = document.createElement("button");
            row.type = "button";
            row.className = "search-match";
            row.title = `${file.path}:${match.line}:${match.column}`;
            row.innerHTML = `<span class="ln">${match.line}</span><span class="txt">${searchHitHtml(match)}</span>`;
            row.onclick = () => { openFileAt(file.path, match.line, match.column); };
            wrap.appendChild(row);
          }
        }
        list.appendChild(wrap);
      }
    }

    async function openFileAt(path, line, column) {
      await openFile(path);
      const tab = state.tabs.find((t) => t.path === path);
      if (tab && tab.editor && tab.editor.gotoLine) tab.editor.gotoLine(line, column);
    }

    function scorePath(path, query) {
      const low = path.toLowerCase();
      if (!query) return 0;
      const base = low.split("/").pop() || low;
      if (base === query) return 1000;
      if (base.startsWith(query)) return 900 - base.length;
      const idx = low.indexOf(query);
      if (idx >= 0) return 800 - idx;
      let i = 0;
      for (const ch of low) {
        if (ch === query[i]) i += 1;
        if (i === query.length) return 500 - low.length;
      }
      return -1;
    }

    function quickOpenItems() {
      const query = $("quick-open-input").value.trim().toLowerCase();
      const items = [];
      for (const file of state.files) {
        const score = scorePath(file.path, query);
        if (score >= 0) items.push({ path: file.path, score });
      }
      items.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
      return items.slice(0, 20);
    }

    function renderQuickOpen() {
      const list = $("quick-open-list");
      const items = quickOpenItems();
      list.replaceChildren();
      if (!items.length) {
        list.innerHTML = `<div class="hint pad-sm">没有匹配文件</div>`;
        return;
      }
      if (state.quickIndex >= items.length) state.quickIndex = 0;
      items.forEach((item, index) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "quick-open-item" + (index === state.quickIndex ? " on" : "");
        btn.innerHTML = `<span class="path">${esc(item.path)}</span>`;
        btn.onmouseenter = () => {
          state.quickIndex = index;
          list.querySelectorAll(".quick-open-item").forEach((el, i) => el.classList.toggle("on", i === index));
        };
        btn.onclick = () => {
          closeQuickOpen();
          openFile(item.path);
        };
        list.appendChild(btn);
      });
    }

    function openQuickOpen() {
      state.quickOpen = true;
      state.quickIndex = 0;
      $("quick-open").classList.remove("hidden");
      $("quick-open-input").value = "";
      renderQuickOpen();
      setTimeout(() => $("quick-open-input").focus(), 0);
    }

    function closeQuickOpen() {
      state.quickOpen = false;
      $("quick-open").classList.add("hidden");
      $("quick-open-input").value = "";
    }

    function openQuickOpenResult() {
      const items = quickOpenItems();
      const item = items[state.quickIndex];
      if (!item) return;
      closeQuickOpen();
      openFile(item.path);
    }

    function renderTabs() {
      tabsEl.replaceChildren();
      for (const tab of state.tabs) {
        const el = document.createElement("div");
        el.className = "doc-tab" + (tab.path === state.active ? " active" : "");
        el.title = tab.path;
        el.setAttribute("role", "tab");
        el.setAttribute("aria-label", tab.path);
        el.setAttribute("aria-selected", tab.path === state.active ? "true" : "false");
        el.tabIndex = 0;
        const name = tab.displayName || tab.path.split(/[\\/]/).pop() || tab.path;
        el.innerHTML = `<span class="tab-name">${esc(name)}</span><span class="tab-dot">●</span><span class="tab-x" title="关闭">×</span>`;
        el.querySelector(".tab-dot").style.display = tab.dirty ? "inline" : "none";
        el.addEventListener("click", (e) => {
          if (e.target.classList.contains("tab-x")) { closeTab(tab.path); return; }
          activate(tab.path);
        });
        el.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(tab.path); }
          if (e.key === "Delete") { e.preventDefault(); closeTab(tab.path); }
        });
        el.addEventListener("auxclick", (e) => {
          if (e.button === 1) { e.preventDefault(); closeTab(tab.path); }
        });
        el.addEventListener("mousedown", (e) => {
          if (e.button === 1) e.preventDefault();
        });
        el.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          if (!window.GitCtx) return;
          GitCtx.menu(e, [
            { label: "关闭", run: () => closeTab(tab.path) },
            { label: "关闭其他", run: () => closeOthers(tab.path) },
            { label: "关闭全部", run: () => closeAll() },
            { label: "重新打开刚关闭的标签", run: reopenTab },
            null,
            { label: "复制路径", run: () => copyPathText([tab.path]) },
          ]);
        });
        tabsEl.appendChild(el);
        if (tab.path === state.active && tabsEl.clientWidth) {
          const er = el.getBoundingClientRect();
          const tr = tabsEl.getBoundingClientRect();
          if (er.left < tr.left) tabsEl.scrollLeft += er.left - tr.left;
          else if (er.right > tr.right) tabsEl.scrollLeft += er.right - tr.right;
        }
      }
    }

    function setAutoReveal(enabled, revealNow) {
      state.autoReveal = !!enabled;
      writeBool(LS_AUTO_REVEAL, state.autoReveal);
      for (const tab of state.tabs) {
        if (tab.editor && tab.editor.setAutoReveal) {
          tab.editor.setAutoReveal(state.autoReveal, !!revealNow && tab.path === state.active);
        }
      }
    }

    function activate(path) {
      state.active = path;
      rememberTabs();
      state.selected.clear();
      if (path) {
        state.selected.add(path);
        state.selAnchor = path;
      } else {
        state.selAnchor = null;
      }
      for (const tab of state.tabs) tab.panel.classList.toggle("active", tab.path === path);
      for (const tab of state.tabs) {
        if (tab.editor && tab.editor.setActive) tab.editor.setActive(tab.path === path);
      }
      renderTabs();
      const tab = state.tabs.find((t) => t.path === path);
      if (tab && tab.editor) tab.editor.setDiffView(editorMode(tab));
      if (path && tab && !tab.newFile && state.layout === "tree") revealPath(path);
      syncActiveRow();
      syncDiffControls();
      scheduleSession();
    }

    function fileKindBadge(f) {
      if (f.large_text) return "大文本";
      if (f.kind === "image" || f.kind === "svg") return "图片";
      if (f.kind === "pdf") return "PDF";
      if (f.kind === "lfs") return "LFS";
      return f.binary ? "二进制" : "";
    }

    function kindFor(path) {
      const f = state.files.find((x) => x.path === path);
      return (f && f.kind) || (window.GitImageDiff ? window.GitImageDiff.kindForPath(path) : null);
    }

    function oldPathFor(path) {
      const f = state.files.find((x) => x.path === path);
      return (f && f.old_path) || "";
    }

    function isCleanPath(path) {
      const f = state.files.find((x) => x.path === path);
      return !!(f && !f.status);
    }

    function previewNoteFor(path) {
      const f = state.files.find((x) => x.path === path);
      return f && f.ignored ? "Git 忽略" : "未改动";
    }

    function largeTextFor(path) {
      const f = state.files.find((x) => x.path === path);
      return !!(f && f.large_text);
    }

    function syncNavigation(tab) {
      const { current, total } = tab?.changes || {};
      const show = total && !tab.svgPreview && editorMode(tab) !== "plain";
      $("change-nav").classList.toggle("hidden", !show);
      if (show) $("change-count").textContent = current ? `${current} / ${total}` : `${total} 处`;
    }
    function editorMode(tab) {
      return tab?.reviewFrom ? "staged" : tab?.historyHash ? "history" : tab?.restoredMode || state.diffView;
    }
    function syncDiffControls() {
      const tab = state.tabs.find((t) => t.path === state.active);
      syncNavigation(tab);
      const clean = !!(tab && isCleanPath(tab.path));
      const reviewing = !!tab?.reviewFrom;
      const diffable = !!tab && (!clean || tab.dirty) && tab.kind !== "new" && tab.kind !== "large_text"
        && tab.kind !== "pdf" && tab.kind !== "lfs";
      const text = tab && !tab.svgPreview && (tab.kind == null || tab.kind === "svg");
      $("diff-switch").classList.toggle("hidden", (!diffable && !text) || reviewing);
      $("diff-switch").querySelectorAll("[data-dv]").forEach(b => {
        const on = b.dataset.dv === (tab?.svgPreview ? state.diffView : editorMode(tab));
        if (b.dataset.dv === "history") {
          b.classList.toggle("hidden", !text);
          const side = tab?.historySide === "after" ? "提交后" : "提交前";
          b.textContent = tab?.historyHash ? `对比 ${tab.historyHash.slice(0, 8)} ${side}` : "对比历史版本";
          b.title = tab?.historyHash ? `当前内容与 ${tab.historyHash} ${side}的版本对比，点击重选` : "选择历史提交";
        }
        b.classList.toggle("on", on);
        b.setAttribute("aria-pressed", String(on));
        if (b.dataset.dv === "plain") b.textContent = tab?.kind === "image" ? "仅当前图" : "仅正文";
      });
      $("review-label").classList.toggle("hidden", !reviewing);
      $("btn-review").classList.toggle("hidden", !diffable || reviewing);
      $("btn-edit").classList.toggle("hidden", !reviewing);
      $("btn-save").classList.toggle("hidden", reviewing);
    }

    function mountTextEditor(host, path, tab, opts) {
      const o = opts || {};
      return window.GitEditor.mountEditor(host, {
        repo, path,
        newFile: !!o.newFile,
        name: tab.displayName,
        restoring: tab.restoring,
        sessionId: tab.sessionId,
        text: o.text || "",
        autoReveal: () => state.autoReveal,
        onDraft: (text) => {
          if (tab.newFile) tab.draftText = text;
          scheduleSession();
        },
        onDirty: (dirty) => {
          tab.dirty = dirty;
          if (tab.path === state.active) syncDiffControls();
          renderTabs();
          window.GitWeb.setDirty(state.tabs.some((t) => t.dirty));
        },
        onState: (msg) => {
          if (msg.type === "recovered" || (msg.type === "binary" && tab.restoring)) {
            newUntitledTab(msg.text ?? tab.restoring.text, `${tab.path}（恢复的草稿）`);
            tab.restoring = null;
            if (msg.type === "binary") tab.dirty = false;
            GitWeb.toast("原文件暂时无法接收草稿，已将修改保留在独立标签");
          }
          if (msg.type === "changes") {
            tab.changes = msg;
            if (tab.path === state.active) syncNavigation(tab);
          }
          if (msg.type === "saved" || msg.type === "changed") {
            scheduleSession();
            refreshTree().catch(() => {});
            window.GitWeb.refreshRepo().catch(() => {});
          }
        },
        onSaveAs: (text) => saveAsNewTab(tab, text),
        onShortcut: (name) => handleEditorShortcut(name),
        onError: (message) => window.GitWeb.toast(message, "err"),
      });
    }

    function handleEditorShortcut(name) {
      if (name === "reopen") return reopenTab();
      if (name === "quickOpen") openQuickOpen();
      else if (name === "search") setPaneMode("search");
      else if (name === "gotoLine") gotoLinePrompt();
    }

    function imageGroup(d, path, mode) {
      const oldPath = d.old_path || oldPathFor(path);
      const blobUrl = (side) => {
        const params = { repo, path, mode, side };
        if (oldPath) params.old_path = oldPath;
        return `/api/blob?${new URLSearchParams(params)}`;
      };
      return { ...d, old_path: oldPath, old_url: blobUrl("old"), new_url: blobUrl("new") };
    }

    function mountImageDiff(host, path, initialMode) {
      let mode = initialMode;
      let inst = null;
      let token = 0;
      async function load() {
        const my = ++token;
        if (inst) { inst.destroy(); inst = null; }
        host.innerHTML = `<div class="hint pad">加载图片…</div>`;
        try {
          const oldPath = oldPathFor(path);
          const comparison = mode === "plain" ? "all" : mode;
          const d = await get("/api/hunks", { repo, path, mode: comparison, old_path: oldPath });
          if (my !== token) return;
          if (!d.kind) {
            host.innerHTML = `<div class="hint pad">这个文件需要文本编辑器</div>`;
            return;
          }
          host.innerHTML = "";
          const group = imageGroup(d, path, comparison);
          group.preview = isCleanPath(path) || mode === "plain";
          if (group.preview) group.preview_note = isCleanPath(path) ? previewNoteFor(path) : "当前图片";
          inst = window.GitImageDiff.mount(host, group);
        } catch (e) {
          if (my === token) host.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
        }
      }
      load();
      return {
        setDiffView(v) {
          if (v === mode) return;
          mode = v;
          load();
        },
        setAutoReveal: () => {},
        refresh: load,
        save: () => {},
        destroy() {
          token++;
          if (inst) { inst.destroy(); inst = null; }
          host.innerHTML = "";
        },
      };
    }

    function mountImageTab(panel, path, mode) {
      const host = document.createElement("div");
      host.className = "image-tab-host";
      panel.appendChild(host);
      return mountImageDiff(host, path, mode);
    }

    function mountLargeTextTab(panel, path) {
      const host = document.createElement("div");
      host.className = "large-text-host";
      panel.appendChild(host);
      return window.GitLargeText.mount(host, repo, path);
    }

    function mountSvgTab(panel, path, tab) {
      const wrap = document.createElement("div");
      wrap.className = "svg-tab";
      wrap.innerHTML = `<div class="svg-tab-bar">
        <button type="button" data-view="source" class="on">源码</button>
        <button type="button" data-view="preview">预览</button>
      </div>
      <div class="svg-tab-source"></div>
      <div class="svg-tab-preview hidden"></div>`;
      panel.appendChild(wrap);
      const sourceHost = wrap.querySelector(".svg-tab-source");
      const previewHost = wrap.querySelector(".svg-tab-preview");
      const editor = mountTextEditor(sourceHost, path, tab);
      let preview = null;
      const handle = { setView: (value) => setView(value, false) };
      svgTabs.add(handle);
      function setView(view, persist) {
        const next = normalizeSvgView(view);
        tab.svgPreview = next === "preview";
        if (tab.path === state.active) { syncNavigation(tab); syncDiffControls(); }
        sourceHost.classList.toggle("hidden", next !== "source");
        previewHost.classList.toggle("hidden", next !== "preview");
        wrap.querySelectorAll("[data-view]").forEach((b) => {
          b.classList.toggle("on", b.getAttribute("data-view") === next);
        });
        if (persist) {
          writeSvgView(next);
          for (const other of svgTabs) if (other !== handle) other.setView(next);
        }
        if (next === "preview") {
          const mode = tab.reviewFrom ? "staged" : state.diffView;
          if (!preview) preview = mountImageDiff(previewHost, path, mode);
          else preview.setDiffView(mode);
        } else {
          editor.refresh();
        }
      }
      wrap.querySelectorAll("[data-view]").forEach((b) => {
        b.onclick = () => setView(b.getAttribute("data-view"), true);
      });
      setView(readSvgView(), false);
      return {
        setDiffView(v) {
          editor.setDiffView(v);
          if (preview) preview.setDiffView(v === "history" ? state.diffView : v);
        },
        setAutoReveal(on, revealNow) { editor.setAutoReveal(on, revealNow); },
        jumpChange(direction) { editor.jumpChange(direction); },
        frame: editor.frame,
        setActive(active) { if (editor.setActive) editor.setActive(active); },
        refresh() {
          editor.refresh();
          if (preview) preview.refresh();
        },
        save: () => editor.save(),
        gotoLine: (line, column) => { if (editor.gotoLine) editor.gotoLine(line, column); },
        destroy() {
          svgTabs.delete(handle);
          editor.destroy();
          if (preview) preview.destroy();
          wrap.remove();
        },
      };
    }

    function createTab(path, index, opts) {
      const o = opts || {};
      const panel = document.createElement("div");
      panel.className = "tab-panel";
      host.appendChild(panel);
      const isNew = !!o.newFile;
      const kind = isNew ? "new" : kindFor(path);
      const tab = {
        sessionId: o.sessionId, restoredMode: o.restoredMode,
        path, panel, dirty: !!o.restoring && (!isNew || !!o.text), restoring: o.restoring, editor: null, kind,
        newFile: isNew, displayName: o.displayName || "", draftText: o.text || "",
      };
      state.tabs.splice(index == null ? state.tabs.length : index, 0, tab);
      if (isNew) {
        tab.editor = mountTextEditor(panel, path, tab, { newFile: true, text: o.text || "" });
      } else if (largeTextFor(path)) {
        tab.kind = "large_text";
        tab.editor = mountLargeTextTab(panel, path);
      } else if (kind === "image" || kind === "pdf" || kind === "lfs") {
        tab.editor = mountImageTab(panel, path, state.diffView);
      } else if (kind === "svg") {
        tab.editor = mountSvgTab(panel, path, tab);
      } else {
        tab.editor = mountTextEditor(panel, path, tab);
      }
      activate(path);
      scheduleSession();
      return tab;
    }

    function newUntitledTab(text = "", displayName = "") {
      const n = ++state.newSeq;
      createTab(`__new__${n}`, null, { newFile: true, text, displayName: displayName || `未命名 ${n}` });
    }

    async function saveAsNewTab(tab, text) {
      if (!tab || !tab.newFile) return;
      const raw = await window.GitWeb.prompt(
        "保存新文件", "文件路径（相对仓库根）：", "",
      );
      if (!raw) return;
      const rel = normalizeRel(raw);
      if (!rel) return;
      if (state.files.some((f) => f.path === rel)) {
        window.GitWeb.toast("文件已存在：" + rel, "err");
        return;
      }
      try {
        await post("/api/file-create", { repo, path: rel, text });
        let sha = null;
        try {
          const info = await get("/api/file", { repo, path: rel });
          sha = info.sha;
        } catch (e) { /* file exists; stat will catch up */ }
        tab.path = rel;
        tab.newFile = false;
        tab.draftText = "";
        tab.kind = kindFor(rel);
        tab.displayName = "";
        tab.dirty = false;
        state.active = rel;
        rememberTabs();
        state.selected.clear();
        state.selected.add(rel);
        if (tab.editor && tab.editor.adoptPath) tab.editor.adoptPath(rel, text, sha);
        await refreshFiles("已保存 " + rel);
        revealPath(rel);
        renderTabs();
        syncDiffControls();
        scheduleSession();
      } catch (err) {
        window.GitWeb.toast("保存失败：" + err.message, "err");
      }
    }

    async function gotoLinePrompt() {
      const tab = state.tabs.find((t) => t.path === state.active);
      if (!tab || !tab.editor || !tab.editor.gotoLine) return;
      const raw = await window.GitWeb.prompt("转到行", "行号：", "");
      if (!raw) return;
      const line = parseInt(raw, 10);
      if (!Number.isFinite(line) || line < 1) return;
      tab.editor.gotoLine(line, 1);
    }

    async function openFile(path, forceNewTab) {
      const exists = state.tabs.find((t) => t.path === path);
      if (exists) {
        // Opening a file targets its working copy, even if its tab was reviewing the index.
        exists.reviewFrom = null;
        activate(path);
        revealPath(path);
        return;
      }
      if (!state.tabs.length) { host.replaceChildren(); createTab(path); revealPath(path); return; }
      const currentIndex = state.tabs.findIndex((t) => t.path === state.active);
      const current = state.tabs[currentIndex];
      if (!forceNewTab && current && !current.dirty) {
        current.editor?.frame?.contentWindow?.flushDraft?.();
        if (current.editor) current.editor.destroy();
        current.panel.remove();
        state.tabs.splice(currentIndex, 1);
        createTab(path, currentIndex);
        revealPath(path);
        return;
      }
      createTab(path);
      revealPath(path);
    }

    async function reopenTab() {
      try {
        const r = await post("/api/edit-session", {repo, op:"reopen", open:state.tabs.map(t => t.path)});
        if (!r.path) return GitWeb.toast("没有可恢复的已关闭标签");
        if (state.tabs.some(t => t.path === r.path)) return activate(r.path);
        if (!state.tabs.length) host.replaceChildren();
        createTab(r.path, null, {sessionId:r.sid, restoredMode:r.mode});
      } catch (e) { GitWeb.toast(e.message, "err"); }
    }
    async function closeTab(path) {
      const i = state.tabs.findIndex((t) => t.path === path);
      if (i < 0) return;
      const tab = state.tabs[i];
      const label = tab.displayName || path;
      if (tab.dirty && !(await window.GitWeb.confirm("关闭标签", `关闭 ${label}？未保存的修改会丢失。`, { okLabel: "关闭", danger: true }))) return;
      await tab.editor?.frame?.contentWindow?.finishSession?.(tab.dirty);
      if (tab.dirty) await tab.editor?.frame?.contentWindow?.discardDraft?.();
      if (tab.editor) tab.editor.destroy();
      tab.panel.remove();
      const currentIndex = state.tabs.indexOf(tab);
      if (currentIndex < 0) return;
      state.tabs.splice(currentIndex, 1);
      if (state.active === path) {
        state.active = state.tabs.length ? state.tabs[Math.max(0, i - 1)].path : null;
        if (state.active) {
          activate(state.active);
          const next = state.tabs.find((t) => t.path === state.active);
          if (next && !next.newFile) revealPath(state.active);
        } else {
          host.innerHTML = `<div class="hint pad">选择左侧文件开始编辑</div>`;
          state.selected.clear();
          state.selAnchor = null;
          renderTabs();
          syncActiveRow();
          syncDiffControls();
          window.GitWeb.setDirty(false);
        }
      } else renderTabs();
      rememberTabs();
      scheduleSession();
    }

    async function closeOthers(path) {
      for (const tab of state.tabs.slice()) if (tab.path !== path) await closeTab(tab.path);
      const keep = state.tabs.find((t) => t.path === path);
      if (keep) activate(path);
    }
    async function closeAll() {
      for (const tab of state.tabs.slice()) await closeTab(tab.path);
    }

    function placeMenu(menu, e) {
      const r = menu.getBoundingClientRect();
      const x = Math.min(Math.max(4, e.clientX), Math.max(4, window.innerWidth - r.width - 8));
      const y = Math.min(Math.max(4, e.clientY), Math.max(4, window.innerHeight - r.height - 8));
      menu.style.left = x + "px";
      menu.style.top = y + "px";
    }

    function menuAt(e, items) {
      const old = document.querySelector(".ctx-menu");
      if (old) old.remove();
      const menu = document.createElement("div");
      menu.className = "ctx-menu";
      menu.style.visibility = "hidden";
      for (const item of items) {
        if (!item) { const sep = document.createElement("div"); sep.className = "ctx-sep"; menu.appendChild(sep); continue; }
        const b = document.createElement("button");
        b.textContent = item.label;
        b.className = item.danger ? "danger" : "";
        b.onclick = () => { menu.remove(); item.run(); };
        menu.appendChild(b);
      }
      document.body.appendChild(menu);
      placeMenu(menu, e);
      menu.style.visibility = "";
      setTimeout(() => document.addEventListener("click", () => menu.remove(), { once: true }), 0);
    }

    function filterMenu(e) {
      const wrap = document.createElement("div");
      wrap.className = "filter-menu";
      const mk = (label, checked, onChange, note) => {
        const row = document.createElement("label");
        row.className = "filter-row";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = checked;
        input.onchange = () => onChange(input.checked);
        row.append(input, document.createTextNode(label));
        if (note) {
          const n = document.createElement("span");
          n.className = "filter-note";
          n.textContent = note;
          row.appendChild(n);
        }
        return row;
      };
      const layoutTitle = document.createElement("div");
      layoutTitle.className = "filter-section-title";
      layoutTitle.textContent = "列表展示";
      const layoutRow = document.createElement("div");
      layoutRow.className = "filter-layout";
      for (const [value, label] of [["tree", "树状"], ["flat", "平铺"]]) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn tiny" + (state.layout === value ? " primary" : "");
        b.textContent = label;
        b.onclick = () => {
          if (state.layout !== value) {
            state.layout = value;
            writeStr(LS_LAYOUT, value);
            layoutUi();
            renderTree();
            layoutRow.querySelectorAll("button").forEach((x) => x.classList.toggle("primary", x === b));
          }
          close();
        };
        layoutRow.appendChild(b);
      }
      wrap.append(
        layoutTitle,
        layoutRow,
        mk("显示隐藏文件", state.showHidden, (v) => {
          state.showHidden = v; writeBool(LS_HIDDEN, v); refreshTree().catch((err) => window.GitWeb.toast(err.message, "err"));
        }),
        mk("显示 Git 忽略的文件", state.showIgnored, (v) => {
          state.showIgnored = v; writeBool(LS_IGNORED, v); refreshTree().catch((err) => window.GitWeb.toast(err.message, "err"));
          if (v && state.mode === "changed") window.GitWeb.toast("已开启；切到「全部文件」查看忽略文件");
        }, "仅全部文件"),
      );
      const old = document.querySelector(".ctx-menu");
      if (old) old.remove();
      const menu = document.createElement("div");
      menu.className = "ctx-menu filter-menu-wrap";
      menu.style.visibility = "hidden";
      menu.appendChild(wrap);
      document.body.appendChild(menu);
      placeMenu(menu, e);
      menu.style.visibility = "";
      const onDoc = (ev) => { if (!menu.contains(ev.target)) close(); };
      const onKey = (ev) => { if (ev.key === "Escape") close(); };
      const close = () => {
        menu.remove();
        document.removeEventListener("click", onDoc, true);
        document.removeEventListener("keydown", onKey);
      };
      setTimeout(() => {
        document.addEventListener("click", onDoc, true);
        document.addEventListener("keydown", onKey);
      }, 0);
    }

    function openFolder(path) {
      post("/api/open-folder", { repo, path }).catch((err) =>
        window.GitWeb.toast("打开文件夹失败：" + err.message, "err"));
    }

    async function movePath(oldPath, newPath, message) {
      const tab = state.tabs.find((t) => t.path === oldPath);
      const wasActive = state.active === oldPath;
      if (tab && tab.dirty && !(await window.GitWeb.confirm("移动文件", `${oldPath} 有未保存的修改，继续移动会关闭该标签。`, { okLabel: "移动", danger: true }))) return false;
      try {
        await post("/api/file-rename", { repo, old: oldPath, new: newPath });
        if (tab) {
          tab.dirty = false;
          await closeTab(oldPath);
        }
        await refreshFiles(message || "已更新");
        if (tab && wasActive) await openFile(newPath);
        state.selected.clear();
        if (state.active) { state.selected.add(state.active); state.selAnchor = state.active; }
        syncSelection();
        return true;
      } catch (e) {
        window.GitWeb.toast("移动失败：" + e.message, "err");
        return false;
      }
    }

    async function moveFiles(paths, dir, isDir) {
      const moves = [...new Set(paths)].map((oldPath) => {
        const base = oldPath.split("/").pop();
        return { oldPath, newPath: (dir ? dir + "/" : "") + base };
      }).filter((m) => m.oldPath !== m.newPath)
        .filter((m) => !(isDir && (dir === m.oldPath || (dir || "").startsWith(m.oldPath + "/"))));
      if (!moves.length) return;
      const activeOld = state.active;
      const affected = (m) => state.tabs.filter((t) =>
        t.path === m.oldPath || (isDir && t.path.startsWith(m.oldPath + "/")));
      const dirty = moves.flatMap(affected).filter((t) => t.dirty);
      if (dirty.length && !(await window.GitWeb.confirm("移动文件", `${dirty.length} 个打开的文件有未保存修改，继续移动会关闭这些标签。`, { okLabel: "移动", danger: true }))) return;
      try {
        for (const m of moves) await post("/api/file-rename", { repo, old: m.oldPath, new: m.newPath });
        for (const m of moves) {
          for (const tab of affected(m)) { tab.dirty = false; await closeTab(tab.path); }
        }
        await refreshFiles(moves.length === 1 ? `已移动到 ${dir || "仓库根"}` : `已移动 ${moves.length} 个${isDir ? "目录" : "文件"}`);
        let activeNew = null;
        if (activeOld) {
          const exact = moves.find((m) => m.oldPath === activeOld);
          if (exact) activeNew = exact.newPath;
          else if (isDir) {
            const parent = moves.find((m) => activeOld.startsWith(m.oldPath + "/"));
            if (parent) activeNew = parent.newPath + activeOld.slice(parent.oldPath.length);
          }
        }
        if (activeNew) await openFile(activeNew);
        state.selected.clear();
        if (state.active) { state.selected.add(state.active); state.selAnchor = state.active; }
        syncSelection();
      } catch (e) {
        window.GitWeb.toast("移动失败：" + e.message, "err");
        await Promise.allSettled([refreshTree(), window.GitWeb.refreshRepo()]);
      }
    }

    async function startRename(path, row) {
      const label = row.querySelector(".fname");
      if (!label) return;
      const current = path.split("/").pop();
      const input = document.createElement("input");
      input.className = "tree-rename";
      input.value = current;
      label.replaceWith(input);
      input.focus();
      input.select();
      let done = false;
      const finish = async (commit) => {
        if (done) return;
        done = true;
        const next = input.value.trim();
        if (!commit || !next || next === current) { input.replaceWith(label); return; }
        if (/[\\/]/.test(next)) {
          window.GitWeb.toast("只改文件名，不能包含路径", "err");
          input.replaceWith(label);
          return;
        }
        const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
        const ok = await movePath(path, dir + next, "已重命名");
        if (!ok) input.replaceWith(label);
      };
      input.onkeydown = (e) => {
        if (e.key === "Enter") { e.preventDefault(); finish(true); }
        else if (e.key === "Escape") { e.preventDefault(); finish(false); }
      };
      input.onblur = () => finish(true);
      input.onclick = (e) => e.stopPropagation();
      input.ondblclick = (e) => e.stopPropagation();
    }

    async function markResolvedMany(paths) {
      if (!paths.length) return;
      try {
        await post("/api/resolve-conflict", { repo, paths, resolved: true });
        await afterFileOp();
        window.GitWeb.toast("已标记冲突已解决");
      } catch (err) {
        window.GitWeb.toast("标记冲突失败：" + err.message, "err");
      }
    }

    async function unmarkResolvedMany(paths) {
      if (!paths.length) return;
      try {
        await post("/api/resolve-conflict", { repo, paths, resolved: false });
        await afterFileOp();
        window.GitWeb.toast("已取消“冲突已解决”标记");
      } catch (err) {
        window.GitWeb.toast("取消标记失败：" + err.message, "err");
      }
    }

    async function deleteMany(paths) {
      if (!paths.length) return;
      const targets = paths.filter((path) => {
        const f = state.files.find((x) => x.path === path);
        return !f || f.exists !== false;
      });
      if (!targets.length) {
        window.GitWeb.toast("选中的文件在本地都已不存在");
        return;
      }
      if (!(await window.GitWeb.confirm("删除文件", `删除选中的 ${targets.length} 个文件？此操作不可撤销。`, { okLabel: "删除", danger: true }))) return;
      let ok = 0;
      for (const path of targets) {
        try {
          await post("/api/file-delete", { repo, path, confirm: true });
          ok++;
          await closeTab(path);
        } catch (e) {
          window.GitWeb.toast(`删除 ${path} 失败：${e.message}`, "err");
        }
      }
      const skipped = paths.length - targets.length;
      await refreshFiles(
        ok ? `已删除 ${ok} 个文件${skipped ? `，跳过 ${skipped} 个本地已不存在的` : ""}` : "没有删除文件",
      );
    }

    async function deleteDir(dirPath) {
      if (!dirPath) return;
      const prefix = dirPath + "/";
      const affected = state.tabs.filter((t) => t.path === dirPath || t.path.startsWith(prefix));
      const dirty = affected.some((t) => t.dirty);
      const extra = dirty ? "\n\n文件夹里有未保存的修改，删除后会丢失。" : "";
      if (!(await window.GitWeb.confirm(
        "删除文件夹",
        `删除文件夹 ${dirPath} 及其中的所有内容？此操作不可撤销。${extra}`,
        { okLabel: "删除", danger: true },
      ))) return;
      try {
        await post("/api/dir-delete", { repo, path: dirPath, confirm: true });
      } catch (e) {
        window.GitWeb.toast(`删除文件夹 ${dirPath} 失败：${e.message}`, "err");
        return;
      }
      for (const tab of affected) tab.dirty = false;
      for (const tab of affected) await closeTab(tab.path);
      await refreshFiles(`已删除文件夹 ${dirPath}`);
    }

    function dirOf(path) {
      const i = path.lastIndexOf("/");
      return i < 0 ? "" : path.slice(0, i);
    }

    function normalizeRel(value) {
      return String(value || "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    }

    async function newFileIn(dir) {
      const raw = await window.GitWeb.prompt(
        "新建文件", "新文件路径（相对仓库根）：", dir ? dir + "/" : "",
      );
      if (!raw) return;
      const rel = normalizeRel(raw);
      if (!rel) return;
      try {
        await post("/api/file-create", { repo, path: rel, text: "" });
        await afterFileOp();
        openFile(rel);
      } catch (err) {
        window.GitWeb.toast(err.message, "err");
      }
    }

    async function newDirIn(dir) {
      const raw = await window.GitWeb.prompt(
        "新建文件夹", "新文件夹路径（相对仓库根）：", dir ? dir + "/" : "",
      );
      if (!raw) return;
      const rel = normalizeRel(raw);
      if (!rel) return;
      try {
        const res = await post("/api/dir-create", { repo, path: rel });
        state.mode = "all";
        if (state.layout !== "tree") {
          state.layout = "tree";
          writeStr(LS_LAYOUT, "tree");
        }
        if (state.filter && !rel.toLowerCase().includes(state.filter)) {
          state.filter = "";
          $("file-filter").value = "";
        }
        layoutUi();
        modeButtons();
        await refreshFiles("已创建文件夹");
        revealDir(res.path || rel);
      } catch (err) {
        window.GitWeb.toast(err.message, "err");
      }
    }

    function pathExists(path) {
      return state.files.some((f) => f.path === path) || (state.dirs || []).includes(path);
    }

    function uniqueCopyPath(src, dir) {
      const base = src.split("/").pop() || src;
      const dot = base.lastIndexOf(".");
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : "";
      for (let n = 1; ; n += 1) {
        const name = `${stem}-copy${n > 1 ? n : ""}${ext}`;
        const candidate = dir ? `${dir}/${name}` : name;
        if (!pathExists(candidate)) return candidate;
      }
    }

    function copyPaths(paths) {
      const list = (paths || []).filter(Boolean);
      if (!list.length) return;
      state.copyPaths = list;
      window.GitWeb.toast(`已复制 ${list.length} 项，右键目标文件夹粘贴`);
    }

    async function copyOne(src, dir) {
      const dest = uniqueCopyPath(src, dir);
      await post("/api/file-copy", { repo, src, dest });
      return dest;
    }

    async function copyInto(dir) {
      const list = state.copyPaths.slice();
      if (!list.length) return;
      const errors = [];
      for (const src of list) {
        try { await copyOne(src, dir); }
        catch (e) { errors.push(`${src}：${e.message}`); }
      }
      await afterFileOp();
      if (errors.length) window.GitWeb.toast("复制没有全部完成：" + errors.join("；"), "err");
      else window.GitWeb.toast(`已复制 ${list.length} 项`);
    }

    async function duplicatePath(src) {
      try {
        const dest = await copyOne(src, dirOf(src));
        await afterFileOp();
        window.GitWeb.toast("已创建副本 " + dest);
      } catch (e) {
        window.GitWeb.toast("创建副本失败：" + e.message, "err");
      }
    }

    async function copyPathText(paths) {
      if (/Win/.test(navigator.platform)) {
        try {
          await post("/api/copy-paths", {repo, paths});
          GitWeb.toast(paths.length === 1 ? "已复制路径：" + paths[0] : `已复制 ${paths.length} 个路径`);
          return;
        } catch { /* Deleted paths and unavailable desktop services use the browser. */ }
      }
      await GitCtx.copy(paths.join("\n"));
    }
    function fileMenu(e, f) {
      const paths = state.selected.size ? [...state.selected] : [f.path];
      if (paths.length > 1) {
        const rows = paths.map((p) => state.files.find((x) => x.path === p) || { path: p });
        const conflicts = rows.filter((r) => r.status === "C");
        const unresolved = conflicts.filter((r) => !r.resolved).map((r) => r.path);
        const resolved = conflicts.filter((r) => r.resolved).map((r) => r.path);
        const items = [];
        if (unresolved.length) {
          items.push({
            label: `标记选中的 ${unresolved.length} 个冲突为已解决`,
            run: () => markResolvedMany(unresolved),
          });
        }
        if (resolved.length) {
          items.push({
            label: `取消选中的 ${resolved.length} 个“已解决”标记`,
            run: () => unmarkResolvedMany(resolved),
          });
        }
        if (items.length) items.push(null);
        items.push(
          { label: `复制选中的 ${paths.length} 项`, run: () => copyPaths(paths) },
          { label: `删除选中的 ${paths.length} 个文件…`, danger: true, run: () => deleteMany(paths) },
          { label: `复制 ${paths.length} 个路径`, run: () => copyPathText(paths) },
        );
        menuAt(e, items);
        return;
      }
      const isConflict = f.status === "C";
      const discardConflict = async () => {
        if (!(await window.GitWeb.confirm(
          "还原冲突",
          `丢弃 ${f.path} 的本地解决改动，恢复 Git 生成的冲突标记？冲突仍然存在。`,
          { okLabel: "还原冲突", danger: true },
        ))) return;
        post("/api/discard", {
          repo, paths: [f.path], confirm: true,
          merge_moves: 0,
        }).then(() => { closeTab(f.path); afterFileOp(); }).catch((err) => window.GitWeb.toast(err.message, "err"));
      };
      const discardMove = async () => {
        if (!f.old_path) return;
        if (!(await window.GitWeb.confirm(
          "丢弃移动",
          `恢复 ${f.old_path}，并删除 ${f.path}？`,
          { okLabel: "丢弃移动", danger: true },
        ))) return;
        post("/api/discard", {
          repo, paths: [f.path], confirm: true,
          merge_moves: 1,
        }).then(() => { closeTab(f.path); afterFileOp(); }).catch((err) => window.GitWeb.toast(err.message, "err"));
      };
      const onDisk = f.exists !== false;
      const items = [
        { label: "打开", run: () => openFile(f.path) },
        { label: "查看历史", run: () => window.GitWeb.navigate({ view: "git", tab: "history", path: f.path }) },
        { label: "打开所在文件夹", run: () => openFolder(f.path) },
        { label: "在同级新建文件…", run: () => newFileIn(dirOf(f.path)) },
        { label: "在同级新建文件夹…", run: () => newDirIn(dirOf(f.path)) },
        null,
      ];
      if (onDisk) {
        items.push(
          { label: "复制", run: () => copyPaths([f.path]) },
          { label: "创建副本", run: () => duplicatePath(f.path) },
          ...(state.copyPaths.length ? [{ label: "粘贴到所在文件夹", run: () => copyInto(dirOf(f.path)) }] : []),
          null,
        );
      }
      if (isConflict) {
        if (f.resolved) {
          items.push(
            { label: "取消“已解决”标记", run: () => unmarkResolvedMany([f.path]) },
          );
        } else {
          items.push({ label: "标记冲突已解决", run: () => markResolvedMany([f.path]) });
        }
        items.push(
          { label: "还原冲突标记…", danger: true, run: discardConflict },
          null,
          { label: "复制路径", run: () => copyPathText([f.path]) },
        );
      } else {
        items.push(
          { label: "复制路径", run: () => copyPathText([f.path]) },
        );
      }
      if (onDisk) {
        items.push(
          { label: "重命名…", run: async () => {
            const n = await window.GitWeb.prompt("重命名", "新路径（相对仓库根）：", f.path);
            if (!n || n === f.path) return;
            post("/api/file-rename", { repo, old: f.path, new: n }).then(() => { closeTab(f.path); afterFileOp(); }).catch((err) => window.GitWeb.toast(err.message, "err"));
          } },
          f.old_path
            ? { label: "丢弃这次移动…", danger: true, run: discardMove }
            : { label: "删除…", danger: true, run: async () => {
              if (!(await window.GitWeb.confirm("删除文件", `删除 ${f.path}？此操作不可撤销。`, { okLabel: "删除", danger: true }))) return;
              post("/api/file-delete", { repo, path: f.path, confirm: true }).then(() => { closeTab(f.path); afterFileOp(); }).catch((err) => window.GitWeb.toast(err.message, "err"));
            } },
        );
      }
      menuAt(e, items);
    }

    async function afterFileOp() {
      await refreshFiles("已更新");
      for (const tab of state.tabs) if (tab.editor) tab.editor.refresh();
    }

    $("file-filter").oninput = (e) => {
      state.filter = e.target.value.trim().toLowerCase();
      renderTree();
    };
    $("btn-refresh-tree").onclick = () => afterFileOp();
    $("btn-new-file").onclick = () => newFileIn("");
    $("btn-new-tab").onclick = () => newUntitledTab();
    $("btn-new-tab").oncontextmenu = e => {
      e.preventDefault();
      GitCtx.menu(e, [{label:"重新打开刚关闭的标签 · Ctrl+Shift+T", run:reopenTab}]);
    };
    $("btn-new-tab").title += "；右键恢复刚关闭的标签";
    $("btn-search").onclick = () => setPaneMode("search");
    $("search-back").onclick = () => setPaneMode("files");
    $("search-clear").onclick = () => {
      state.search.q = "";
      state.search.results = null;
      state.search.error = "";
      state.search.token += 1;
      $("search-input").value = "";
      renderSearch();
      $("search-input").focus();
    };
    $("search-input").addEventListener("input", (e) => {
      state.search.q = e.target.value.trim();
      scheduleSearch(300);
    });
    $("search-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        clearTimeout(searchTimer);
        runSearch();
      } else if (e.key === "Escape") {
        e.preventDefault();
        setPaneMode("files");
      }
    });
    root.querySelectorAll(".search-opt").forEach((button) => {
      button.onclick = () => {
        const key = button.getAttribute("data-opt");
        state.search[key] = !state.search[key];
        syncSearchOptions();
        if (state.search.q) scheduleSearch(0);
      };
    });
    $("search-untracked").onchange = (e) => {
      state.search.untracked = !!e.target.checked;
      if (state.search.q) scheduleSearch(0);
    };
    $("search-include").addEventListener("input", (e) => {
      state.search.include = e.target.value.trim();
      if (state.search.q) scheduleSearch(500);
    });
    $("search-exclude").addEventListener("input", (e) => {
      state.search.exclude = e.target.value.trim();
      if (state.search.q) scheduleSearch(500);
    });
    for (const id of ["search-include", "search-exclude"]) {
      $(id).addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          clearTimeout(searchTimer);
          runSearch();
        }
      });
    }
    $("quick-open-input").addEventListener("input", () => {
      state.quickIndex = 0;
      renderQuickOpen();
    });
    $("quick-open-input").addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); closeQuickOpen(); return; }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const items = quickOpenItems();
        if (!items.length) return;
        state.quickIndex = (state.quickIndex + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        renderQuickOpen();
        return;
      }
      if (e.key === "Enter") { e.preventDefault(); openQuickOpenResult(); }
    });
    $("quick-open").addEventListener("mousedown", (e) => {
      if (e.target === $("quick-open")) closeQuickOpen();
    });
    const onWorktreeKeydown = (e) => {
      if (!root.getClientRects().length) return;
      if (document.querySelector(".file-history[open]")) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      if (document.querySelector("#modal-mask.show")) return;
      const key = e.key.toLowerCase();
      if (key === "t" && e.shiftKey && !e.altKey) {
        e.preventDefault();
        reopenTab();
      } else if (key === "p" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        openQuickOpen();
      } else if (key === "f" && e.shiftKey) {
        e.preventDefault();
        setPaneMode("search");
      } else if (key === "g" && !e.shiftKey) {
        e.preventDefault();
        gotoLinePrompt();
      }
    };
    document.addEventListener("keydown", onWorktreeKeydown, true);
    const onBeforeUnload = (e) => {
      for (const t of state.tabs) t.editor?.frame?.contentWindow?.flushDraft?.();
      persistSession();
      const dirty = state.tabs.some((t) => t.dirty && (!t.newFile || state.sessionDraftsDropped));
      if (dirty) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    function openHistory() {
      const tab = state.tabs.find(t => t.path === state.active);
      const source = tab?.editor?.frame?.contentWindow?.fileHistorySource;
      if (!source?.ready()) return window.GitWeb.toast("请等待文本编辑器加载完成");
      window.openFileHistory(repo, tab.path, source, null, {
        activeHash: tab.historyHash,
        compare(version, text, side) {
          tab.historySide = side;
          tab.historyHash = version.hash;
          source.compare(text);
          syncDiffControls();
          syncNavigation(tab);
        },
      });
    };
    $("btn-save").onclick = () => {
      const tab = state.tabs.find((t) => t.path === state.active);
      if (tab && tab.editor) tab.editor.save();
    };
    const onStorageLayout = (e) => {
      if (e.key !== LS_LAYOUT) return;
      state.layout = e.newValue === "flat" ? "flat" : "tree";
      layoutUi();
      renderTree();
    };
    const onStorageSvgView = (e) => {
      if (e.key !== LS_SVG_VIEW) return;
      const view = normalizeSvgView(e.newValue);
      for (const tab of svgTabs) tab.setView(view);
    };
    window.addEventListener("storage", onStorageLayout);
    window.addEventListener("storage", onStorageSvgView);
    const treeEl = $("file-tree");
    treeEl.addEventListener("contextmenu", (e) => {
      if (e.target.closest(".file-row, .dir-row")) return;
      e.preventDefault();
      const dirEl = e.target.closest(".tree-dir");
      const head = dirEl ? [...dirEl.children].find((x) => x.classList.contains("dir-row")) : null;
      const dir = (head && head.dataset.path) || "";
      menuAt(e, [
        { label: "新建文件…", run: () => newFileIn(dir) },
        { label: "新建文件夹…", run: () => newDirIn(dir) },
        ...(state.copyPaths.length ? [{ label: "粘贴到此处", run: () => copyInto(dir) }] : []),
        null,
        { label: "刷新", run: () => afterFileOp() },
      ]);
    });
    treeEl.addEventListener("dragover", (e) => {
      if (state.layout !== "tree" || e.target !== treeEl) return;
      if (!e.dataTransfer.types.includes("text/plain")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      treeEl.classList.add("root-drop");
    });
    treeEl.addEventListener("dragleave", (e) => {
      if (e.target === treeEl) treeEl.classList.remove("root-drop");
    });
    treeEl.addEventListener("drop", (e) => {
      if (e.target !== treeEl) return;
      e.preventDefault();
      treeEl.classList.remove("root-drop");
      let data = null;
      try { data = JSON.parse(e.dataTransfer.getData("text/plain")); } catch (err) {}
      if (data && data.move) moveFiles(Array.isArray(data.move) ? data.move : [data.move], "", !!data.dir);
    });
    treeEl.addEventListener("dragend", () => {
      treeEl.classList.remove("root-drop");
      treeEl.querySelectorAll(".drop-target").forEach((x) => x.classList.remove("drop-target"));
    });
    modeEl.addEventListener("click", (e) => {
      const b = e.target.closest("[data-mode]");
      if (!b) return;
      state.mode = b.getAttribute("data-mode");
      writeStr(LS_MODE, state.mode);
      state.openDirs.clear();
      state.closedDirs.clear();
      modeButtons();
      refreshTree().catch((err) => window.GitWeb.toast(err.message, "err"));
    });
    $("tree-expand").onclick = () => {
      state.openDirs.clear(); state.closedDirs.clear();
      const walk = (node, base) => {
        for (const [name, child] of node.dirs) {
          const p = base ? base + "/" + name : name;
          state.openDirs.add(p); walk(child, p);
        }
      };
      walk(buildTree(visibleFiles()), "");
      renderTree();
    };
    $("tree-collapse").onclick = () => {
      state.openDirs.clear(); state.closedDirs.clear();
      const walk = (node, base) => {
        for (const [name, child] of node.dirs) {
          const p = base ? base + "/" + name : name;
          state.closedDirs.add(p); walk(child, p);
        }
      };
      walk(buildTree(visibleFiles()), "");
      renderTree();
    };
    $("tree-filter-menu").onclick = (e) => { e.stopPropagation(); filterMenu(e); };
    $("change-nav").onclick = e => {
      const direction = e.target.closest("[data-jump]")?.dataset.jump;
      if (direction) state.tabs.find(t => t.path === state.active)?.editor?.jumpChange?.(direction);
    };
    $("btn-edit").onclick = $("btn-review").onclick = () => {
      options.hidePopover();
      const tab = state.tabs.find(t => t.path === state.active);
      if (!tab?.editor) return;
      if (tab.reviewFrom) {
        state.diffView = tab.reviewFrom;
        tab.reviewFrom = null;
        writeStr(diffKey, state.diffView);
      } else {
        tab.reviewFrom = state.diffView;
      }
      tab.editor.setDiffView(editorMode(tab));
      syncDiffControls();
    };
    $("diff-switch").addEventListener("click", (e) => {
      const b = e.target.closest("[data-dv]");
      if (!b) return;
      if (b.dataset.dv === "history") return openHistory();
      const tab = state.tabs.find((t) => t.path === state.active);
      if (tab) { tab.historyHash = null; tab.restoredMode = null; }
      state.diffView = b.getAttribute("data-dv");
      writeStr(diffKey, state.diffView);
      syncDiffControls();
      if (tab && tab.editor) tab.editor.setDiffView(state.diffView);
    });
    tabsEl.addEventListener("wheel", (e) => {
      if (e.deltaY && tabsEl.scrollWidth > tabsEl.clientWidth) {
        tabsEl.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });

    root.__refresh = async () => {
      renderTabs();
      await refreshTree();
      for (const tab of state.tabs) if (tab.editor) tab.editor.refresh();
    };
    root.__open = (path) => { if (path) openFile(path); };
    root.__openMany = async (paths) => {
      let first = true;
      for (const path of paths || []) {
        if (!path) continue;
        await openFile(path, first ? false : true);
        first = false;
      }
    };

    root.__destroy = () => {
      ++treeRequest;
      if (toolbarObserver) toolbarObserver.disconnect();
      else window.removeEventListener("resize", updateToolbarCompact);
      window.removeEventListener("storage", onStorageLayout);
      window.removeEventListener("storage", onStorageSvgView);
      document.removeEventListener("keydown", onWorktreeKeydown, true);
      window.removeEventListener("beforeunload", onBeforeUnload);
      clearTimeout(searchTimer);
      clearTimeout(sessionTimer);
      for (const t of state.tabs) t.editor?.frame?.contentWindow?.flushDraft?.();
      persistSession();
      for (const tab of state.tabs) if (tab.editor) tab.editor.destroy();
      state.tabs = [];
    };

    syncSearchOptions();
    refreshTree().then(async () => {
      await restoreSession();
      if (initialPath) await openFile(initialPath);
    }).catch((e) => {
      root.innerHTML = `<div class="fatal"><b>加载文件树失败</b><p>${esc(e.message)}</p></div>`;
    });
  }

  window.GitWorktree = { mount, refresh: (root) => root?.__refresh?.() };
})();
