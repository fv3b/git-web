/* File management view: file tree + editor/diff. Staging/commit lives in 文件状态. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;
  const LS_HIDDEN = "git-web.showHidden";
  const LS_IGNORED = "git-web.showIgnored";
  const LS_LAYOUT = "git-web.fileLayout";
  const LS_AUTO_REVEAL = "git-web.autoRevealChange";
  const LS_SVG_VIEW = "git-web.svgView";

  function normalizeSvgView(value) {
    return value === "preview" ? "preview" : "source";
  }
  function readSvgView() {
    try { return normalizeSvgView(localStorage.getItem(LS_SVG_VIEW)); } catch (e) { return "source"; }
  }
  function writeSvgView(view) {
    try { localStorage.setItem(LS_SVG_VIEW, normalizeSvgView(view)); } catch (e) {}
  }

  function readBool(key, fallback) { try { const v = localStorage.getItem(key); return v == null ? !!fallback : v === "1"; } catch (e) { return !!fallback; } }
  function writeBool(key, value) { try { localStorage.setItem(key, value ? "1" : "0"); } catch (e) {} }
  function readStr(key, fallback) { try { return localStorage.getItem(key) || fallback; } catch (e) { return fallback; } }
  function writeStr(key, value) { try { localStorage.setItem(key, value); } catch (e) {} }

  function mount(root, repo, info, initialPath) {
    const state = {
      repo, info, files: [], dirs: [], tabs: [], active: null, filter: "",
      selected: new Set(), selAnchor: null,
      mode: "changed",
      layout: readStr(LS_LAYOUT, "tree") === "flat" ? "flat" : "tree",
      showHidden: readBool(LS_HIDDEN),
      showIgnored: readBool(LS_IGNORED),
      autoReveal: readBool(LS_AUTO_REVEAL, true),
      ignoredTruncated: false,
      openDirs: new Set(), closedDirs: new Set(),
      diffView: "all",
    };
    const svgTabs = new Set();
    root.innerHTML = `
      <div class="worktree">
        <aside class="file-pane">
          <div class="pane-head">
            <input id="file-filter" placeholder="过滤文件" autocomplete="off">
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
          <div id="file-tree" class="file-tree"></div>
        </aside>
        <div class="split-v" id="worktree-split-v" role="separator" aria-orientation="vertical" title="拖动调整文件树宽度"></div>
        <section class="editor-pane">
          <div class="editor-toolbar">
            <div id="doc-tabs" class="doc-tabs"></div>
            <span class="sp"></span>
            <span class="hint" id="diff-label">差异</span>
            <span class="diff-switch" id="diff-switch">
              <button data-dv="all" class="on">全部</button><button data-dv="unstaged">未暂存</button><button data-dv="staged">暂存</button>
            </span>
            <label class="toolbar-check" id="auto-reveal-label" title="打开文件时自动滚动到第一处改动">
              <input type="checkbox" id="auto-reveal"> 自动滚动到改动
            </label>
            <button id="btn-save" class="btn small">保存</button>
          </div>
          <div id="editor-host" class="editor-host"><div class="hint pad">选择左侧文件开始编辑</div></div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const tabsEl = $("doc-tabs");
    const host = $("editor-host");
    const modeEl = $("file-mode");
    const autoRevealEl = $("auto-reveal");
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
        (state.active === f.path ? " active" : "");
      row.dataset.path = f.path;
      row.title = f.old_path ? `${f.old_path} → ${f.path}` : f.path;
      row.draggable = state.layout === "tree";
      const name = f.path.split("/").pop();
      const dir = f.path.slice(0, Math.max(0, f.path.length - name.length));
      const kindBadge = fileKindBadge(f);
      row.innerHTML = flat
        ? `<span class="fname">${esc(name)}</span><span class="flat-dir">${esc(dir)}</span>${statusBadge(f.status)}${kindBadge ? `<span class="st st-bin">${kindBadge}</span>` : ""}${f.old_path ? `<span class="move-from" title="从 ${esc(f.old_path)} 移动到 ${esc(f.path)}">← ${esc(f.old_path)}</span>` : ""}`
        : `<span class="fname">${esc(name)}</span>${statusBadge(f.status)}${kindBadge ? `<span class="st st-bin">${kindBadge}</span>` : ""}${f.old_path ? `<span class="move-from" title="从 ${esc(f.old_path)} 移动到 ${esc(f.path)}">← ${esc(f.old_path)}</span>` : ""}`;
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
            { label: "复制路径", run: () => window.GitCtx && GitCtx.copy(dirPath) },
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

    async function refreshTree() {
      const data = await get("/api/tree", {
        repo,
        hidden: state.showHidden ? 1 : 0,
        ignored: state.showIgnored ? 1 : 0,
        merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
      });
      state.files = data.files || [];
      state.dirs = data.dirs || [];
      state.ignoredTruncated = !!data.ignored_truncated;
      renderTree();
      modeButtons();
      layoutUi();
      syncDiffControls();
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
        const name = tab.path.split(/[\\/]/).pop() || tab.path;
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
            null,
            { label: "复制路径", run: () => GitCtx.copy(tab.path) },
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
      state.selected.clear();
      if (path) {
        state.selected.add(path);
        state.selAnchor = path;
      } else {
        state.selAnchor = null;
      }
      for (const tab of state.tabs) tab.panel.classList.toggle("active", tab.path === path);
      renderTabs();
      const tab = state.tabs.find((t) => t.path === path);
      if (tab && tab.editor) tab.editor.setDiffView(state.diffView);
      if (path && state.layout === "tree") revealPath(path);
      syncActiveRow();
      syncDiffControls();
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

    function syncDiffControls() {
      const tab = state.tabs.find((t) => t.path === state.active);
      const clean = !!(tab && isCleanPath(tab.path));
      const diffable = !!tab && !clean && tab.kind !== "large_text"
        && tab.kind !== "pdf" && tab.kind !== "lfs";
      $("diff-label").classList.toggle("hidden", !diffable);
      $("diff-switch").classList.toggle("hidden", !diffable);
      const auto = diffable && (tab.kind == null || tab.kind === "svg");
      $("auto-reveal-label").classList.toggle("hidden", !auto);
    }

    function mountTextEditor(host, path, tab) {
      return window.GitEditor.mountEditor(host, {
        repo, path,
        autoReveal: () => state.autoReveal,
        onDirty: (dirty) => {
          tab.dirty = dirty;
          renderTabs();
          window.GitWeb.setDirty(state.tabs.some((t) => t.dirty));
        },
        onState: (msg) => {
          if (msg.type === "saved" || msg.type === "changed") {
            refreshTree().catch(() => {});
            window.GitWeb.refreshRepo().catch(() => {});
          }
        },
        onError: (message) => window.GitWeb.toast(message, "err"),
      });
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
      let mode = initialMode === "staged" || initialMode === "unstaged" ? initialMode : "all";
      let inst = null;
      let token = 0;
      async function load() {
        const my = ++token;
        if (inst) { inst.destroy(); inst = null; }
        host.innerHTML = `<div class="hint pad">加载图片…</div>`;
        try {
          const oldPath = oldPathFor(path);
          const d = await get("/api/hunks", { repo, path, mode, old_path: oldPath });
          if (my !== token) return;
          if (!d.kind) {
            host.innerHTML = `<div class="hint pad">这个文件需要文本编辑器</div>`;
            return;
          }
          host.innerHTML = "";
          const group = imageGroup(d, path, mode);
          group.preview = isCleanPath(path);
          if (group.preview) group.preview_note = previewNoteFor(path);
          inst = window.GitImageDiff.mount(host, group);
        } catch (e) {
          if (my === token) host.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
        }
      }
      load();
      return {
        setDiffView(v) {
          if (isCleanPath(path)) return;
          const next = v === "staged" ? "staged" : v === "unstaged" ? "unstaged" : "all";
          if (next === mode) return;
          mode = next;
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
          if (!preview) preview = mountImageDiff(previewHost, path, state.diffView);
          else preview.setDiffView(state.diffView);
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
          if (preview) preview.setDiffView(v);
        },
        setAutoReveal(on, revealNow) { editor.setAutoReveal(on, revealNow); },
        refresh() {
          editor.refresh();
          if (preview) preview.refresh();
        },
        save: () => editor.save(),
        destroy() {
          svgTabs.delete(handle);
          editor.destroy();
          if (preview) preview.destroy();
          wrap.remove();
        },
      };
    }

    function createTab(path, index) {
      const panel = document.createElement("div");
      panel.className = "tab-panel";
      host.appendChild(panel);
      const kind = kindFor(path);
      const tab = { path, panel, dirty: false, editor: null, kind };
      state.tabs.splice(index == null ? state.tabs.length : index, 0, tab);
      if (largeTextFor(path)) {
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
      return tab;
    }

    async function openFile(path, forceNewTab) {
      const exists = state.tabs.find((t) => t.path === path);
      if (exists) { activate(path); revealPath(path); return; }
      if (!state.tabs.length) { host.replaceChildren(); createTab(path); revealPath(path); return; }
      const currentIndex = state.tabs.findIndex((t) => t.path === state.active);
      const current = state.tabs[currentIndex];
      if (!forceNewTab && current && !current.dirty) {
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

    async function closeTab(path) {
      const i = state.tabs.findIndex((t) => t.path === path);
      if (i < 0) return;
      const tab = state.tabs[i];
      if (tab.dirty && !(await window.GitWeb.confirm("关闭标签", `关闭 ${path}？未保存的修改会丢失。`, { okLabel: "关闭", danger: true }))) return;
      if (tab.editor) tab.editor.destroy();
      tab.panel.remove();
      state.tabs.splice(i, 1);
      if (state.active === path) {
        state.active = state.tabs.length ? state.tabs[Math.max(0, i - 1)].path : null;
        if (state.active) { activate(state.active); revealPath(state.active); }
        else {
          host.innerHTML = `<div class="hint pad">选择左侧文件开始编辑</div>`;
          state.selected.clear();
          state.selAnchor = null;
          renderTabs();
          syncActiveRow();
          syncDiffControls();
          window.GitWeb.setDirty(false);
        }
      } else renderTabs();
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
        await refreshTree();
        if (tab && wasActive) await openFile(newPath);
        state.selected.clear();
        if (state.active) { state.selected.add(state.active); state.selAnchor = state.active; }
        syncSelection();
        window.GitWeb.refreshRepo().catch(() => {});
        window.GitWeb.toast(message || "已更新");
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
        await refreshTree();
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
        window.GitWeb.refreshRepo().catch(() => {});
        window.GitWeb.toast(moves.length === 1 ? `已移动到 ${dir || "仓库根"}` : `已移动 ${moves.length} 个${isDir ? "目录" : "文件"}`);
      } catch (e) {
        window.GitWeb.toast("移动失败：" + e.message, "err");
        await refreshTree();
        window.GitWeb.refreshRepo().catch(() => {});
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

    function stageMany(paths, mode) {
      if (!paths.length) return;
      post("/api/stage", {
        repo, paths, mode,
        merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
      }).then(afterFileOp).catch((err) => window.GitWeb.toast(err.message, "err"));
    }

    async function deleteMany(paths) {
      if (!paths.length) return;
      if (!(await window.GitWeb.confirm("删除文件", `删除选中的 ${paths.length} 个文件？此操作不可撤销。`, { okLabel: "删除", danger: true }))) return;
      let ok = 0;
      for (const path of paths) {
        try {
          await post("/api/file-delete", { repo, path, confirm: true });
          ok++;
          await closeTab(path);
        } catch (e) {
          window.GitWeb.toast(`删除 ${path} 失败：${e.message}`, "err");
        }
      }
      await refreshTree();
      window.GitWeb.refreshRepo().catch(() => {});
      window.GitWeb.toast(ok ? `已删除 ${ok} 个文件` : "没有删除文件");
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
        await refreshTree();
        revealDir(res.path || rel);
        window.GitWeb.refreshRepo().catch(() => {});
        window.GitWeb.toast("已创建文件夹");
      } catch (err) {
        window.GitWeb.toast(err.message, "err");
      }
    }

    function fileMenu(e, f) {
      const paths = state.selected.size ? [...state.selected] : [f.path];
      if (paths.length > 1) {
        menuAt(e, [
          { label: `暂存选中的 ${paths.length} 个文件`, run: () => stageMany(paths, "stage") },
          { label: `取消暂存选中的 ${paths.length} 个文件`, run: () => stageMany(paths, "unstage") },
          null,
          { label: `删除选中的 ${paths.length} 个文件…`, danger: true, run: () => deleteMany(paths) },
          { label: `复制 ${paths.length} 个路径`, run: () => window.GitCtx && GitCtx.copy(paths.join("\n")) },
        ]);
        return;
      }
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
      menuAt(e, [
        { label: "打开", run: () => openFile(f.path) },
        { label: "查看历史", run: () => window.GitWeb.navigate({ view: "git", tab: "history", path: f.path }) },
        { label: "打开所在文件夹", run: () => openFolder(f.path) },
        { label: "在同级新建文件…", run: () => newFileIn(dirOf(f.path)) },
        { label: "在同级新建文件夹…", run: () => newDirIn(dirOf(f.path)) },
        null,
        { label: "暂存整个文件", run: () => stageMany([f.path], "stage") },
        { label: "取消暂存", run: () => stageMany([f.path], "unstage") },
        null,
        { label: "复制路径", run: () => window.GitCtx && GitCtx.copy(f.path) },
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
      ]);
    }

    async function afterFileOp() {
      await refreshTree();
      for (const tab of state.tabs) if (tab.editor) tab.editor.refresh();
      window.GitWeb.refreshRepo().catch(() => {});
      window.GitWeb.toast("已更新");
    }

    $("file-filter").oninput = (e) => {
      state.filter = e.target.value.trim().toLowerCase();
      renderTree();
    };
    $("btn-refresh-tree").onclick = () => afterFileOp();
    $("btn-new-file").onclick = () => newFileIn("");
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
    $("diff-switch").addEventListener("click", (e) => {
      const b = e.target.closest("[data-dv]");
      if (!b) return;
      state.diffView = b.getAttribute("data-dv");
      $("diff-switch").querySelectorAll("[data-dv]").forEach((x) => x.classList.toggle("on", x === b));
      const tab = state.tabs.find((t) => t.path === state.active);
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

    root.__destroy = () => {
      if (toolbarObserver) toolbarObserver.disconnect();
      else window.removeEventListener("resize", updateToolbarCompact);
      window.removeEventListener("storage", onStorageLayout);
      window.removeEventListener("storage", onStorageSvgView);
      for (const tab of state.tabs) if (tab.editor) tab.editor.destroy();
      state.tabs = [];
    };

    refreshTree().then(() => {
      if (initialPath) openFile(initialPath);
    }).catch((e) => {
      root.innerHTML = `<div class="fatal"><b>加载文件树失败</b><p>${esc(e.message)}</p></div>`;
    });
  }

  window.GitWorktree = { mount, refresh: (root) => root?.__refresh?.() };
})();
