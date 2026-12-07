/* Worktree view: file tree, editor tabs, commit panel. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;

  function mount(root, repo, info, initialPath) {
    const state = { repo, info, files: [], tabs: [], active: null, filter: "", diffView: "all" };
    root.innerHTML = `
      <div class="worktree">
        <aside class="file-pane">
          <div class="pane-head">
            <input id="file-filter" placeholder="过滤文件" autocomplete="off">
            <button id="btn-refresh-tree" class="icon-btn" title="刷新">↻</button>
            <button id="btn-new-file" class="icon-btn" title="新建文件">＋</button>
          </div>
          <div id="file-tree" class="file-tree"></div>
        </aside>
        <section class="editor-pane">
          <div class="editor-toolbar">
            <div id="doc-tabs" class="doc-tabs"></div>
            <span class="sp"></span>
            <span class="hint">差异</span>
            <span class="diff-switch" id="diff-switch">
              <button data-dv="all" class="on">全部</button><button data-dv="unstaged">未暂存</button><button data-dv="staged">暂存</button>
            </span>
            <button id="btn-save" class="btn small">保存</button>
          </div>
          <div id="editor-host" class="editor-host"><div class="hint pad">选择左侧文件开始编辑</div></div>
        </section>
        <footer class="commit-pane">
          <div class="commit-head"><b>提交</b><span id="staged-count" class="hint"></span></div>
          <div id="staged-list" class="staged-list"></div>
          <textarea id="commit-message" placeholder="提交说明（只提交已暂存内容）"></textarea>
          <div class="commit-actions">
            <button id="btn-commit" class="btn primary">提交</button>
            <span id="commit-hint" class="hint"></span>
          </div>
        </footer>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const tabsEl = $("doc-tabs");
    const host = $("editor-host");

    function statusBadge(s) {
      if (!s) return "";
      return `<span class="st st-${s.toLowerCase()}">${esc(s)}</span>`;
    }

    function buildTree(files) {
      const rootNode = { dirs: new Map(), files: [] };
      for (const f of files) {
        if (state.filter && !f.path.toLowerCase().includes(state.filter)) continue;
        const parts = f.path.split("/");
        let node = rootNode;
        for (const part of parts.slice(0, -1)) {
          if (!node.dirs.has(part)) node.dirs.set(part, { dirs: new Map(), files: [] });
          node = node.dirs.get(part);
        }
        node.files.push(f);
      }
      return rootNode;
    }

    function renderNode(node, base, depth) {
      const wrap = document.createElement("div");
      for (const [name, child] of [...node.dirs.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const dir = document.createElement("div");
        dir.className = "tree-dir";
        const head = document.createElement("div");
        head.className = "tree-row dir-row";
        head.style.paddingLeft = `${8 + depth * 14}px`;
        head.innerHTML = `<span class="twisty">▾</span><span class="fname">${esc(name)}</span>`;
        const body = document.createElement("div");
        body.appendChild(renderNode(child, base ? base + "/" + name : name, depth + 1));
        head.onclick = () => {
          body.classList.toggle("closed");
          head.querySelector(".twisty").textContent = body.classList.contains("closed") ? "▸" : "▾";
        };
        dir.append(head, body);
        wrap.appendChild(dir);
      }
      for (const f of node.files.sort((a, b) => a.path.localeCompare(b.path))) {
        const row = document.createElement("div");
        row.className = "tree-row file-row";
        row.style.paddingLeft = `${8 + depth * 14}px`;
        row.title = f.path;
        const name = f.path.split("/").pop();
        row.innerHTML = `<span class="fname">${esc(name)}</span>${statusBadge(f.status)}${f.binary ? '<span class="st st-bin">bin</span>' : ""}`;
        row.onclick = () => openFile(f.path);
        row.oncontextmenu = (e) => { e.preventDefault(); fileMenu(e, f); };
        wrap.appendChild(row);
      }
      return wrap;
    }

    async function refreshTree() {
      const data = await get("/api/tree", { repo });
      state.files = data.files || [];
      const tree = $("file-tree");
      tree.replaceChildren(renderNode(buildTree(state.files), "", 0));
    }

    async function refreshStatus() {
      const st = await get("/api/status", { repo });
      const list = $("staged-list");
      list.replaceChildren();
      for (const f of st.staged || []) {
        const row = document.createElement("div");
        row.className = "staged-row";
        row.innerHTML = `<span class="st st-${esc((f.status || "m").toLowerCase())}">${esc(f.status || "M")}</span><span class="fname">${esc(f.path)}</span>`;
        list.appendChild(row);
      }
      const n = (st.staged || []).length;
      $("staged-count").textContent = n ? `${n} 个文件` : "没有已暂存改动";
      $("btn-commit").disabled = n === 0;
      $("commit-hint").textContent = st.conflicts && st.conflicts.length ? `有冲突：${st.conflicts.join(", ")}` : "";
      $("commit-hint").className = st.conflicts && st.conflicts.length ? "hint err" : "hint";
    }

    function renderTabs() {
      tabsEl.replaceChildren();
      for (const tab of state.tabs) {
        const el = document.createElement("div");
        el.className = "doc-tab" + (tab.path === state.active ? " active" : "");
        el.innerHTML = `<span class="tab-name">${esc(tab.path)}</span><span class="tab-dot">●</span><span class="tab-x" title="关闭">×</span>`;
        el.querySelector(".tab-dot").style.display = tab.dirty ? "inline" : "none";
        el.onclick = (e) => {
          if (e.target.classList.contains("tab-x")) { closeTab(tab.path); return; }
          activate(tab.path);
        };
        tabsEl.appendChild(el);
      }
    }

    function activate(path) {
      state.active = path;
      for (const tab of state.tabs) {
        tab.panel.classList.toggle("active", tab.path === path);
      }
      renderTabs();
      const tab = state.tabs.find((t) => t.path === path);
      if (tab && tab.editor) tab.editor.setDiffView(state.diffView);
      window.GitWeb.state.path = path;
    }

    async function openFile(path) {
      const exists = state.tabs.find((t) => t.path === path);
      if (exists) { activate(path); return; }
      if (!state.tabs.length) host.replaceChildren();
      const panel = document.createElement("div");
      panel.className = "tab-panel";
      host.appendChild(panel);
      const tab = { path, panel, dirty: false, editor: null };
      state.tabs.push(tab);
      tab.editor = window.GitEditor.mountEditor(panel, {
        repo, path,
        onDirty: (dirty) => { tab.dirty = dirty; renderTabs(); window.GitWeb.setDirty(state.tabs.some((t) => t.dirty)); },
        onState: (msg) => {
          if (msg.type === "saved" || msg.type === "changed") {
            refreshTree().catch(() => {});
            refreshStatus().catch(() => {});
            window.GitWeb.refreshRepo().catch(() => {});
          }
        },
        onError: (message) => window.GitWeb.toast(message, "err"),
      });
      activate(path);
      refreshStatus().catch(() => {});
    }

    function closeTab(path) {
      const i = state.tabs.findIndex((t) => t.path === path);
      if (i < 0) return;
      const tab = state.tabs[i];
      if (tab.dirty && !confirm(`关闭 ${path}？未保存的修改会丢失。`)) return;
      if (tab.editor) tab.editor.destroy();
      tab.panel.remove();
      state.tabs.splice(i, 1);
      if (state.active === path) {
        state.active = state.tabs.length ? state.tabs[Math.max(0, i - 1)].path : null;
        if (state.active) activate(state.active);
        else { host.innerHTML = `<div class="hint pad">选择左侧文件开始编辑</div>`; renderTabs(); window.GitWeb.setDirty(false); }
      } else renderTabs();
    }

    function menuAt(e, items) {
      const old = document.querySelector(".ctx-menu");
      if (old) old.remove();
      const menu = document.createElement("div");
      menu.className = "ctx-menu";
      menu.style.left = e.clientX + "px";
      menu.style.top = e.clientY + "px";
      for (const item of items) {
        if (!item) { const sep = document.createElement("div"); sep.className = "ctx-sep"; menu.appendChild(sep); continue; }
        const b = document.createElement("button");
        b.textContent = item.label;
        b.className = item.danger ? "danger" : "";
        b.onclick = () => { menu.remove(); item.run(); };
        menu.appendChild(b);
      }
      document.body.appendChild(menu);
      setTimeout(() => document.addEventListener("click", () => menu.remove(), { once: true }), 0);
    }

    function fileMenu(e, f) {
      menuAt(e, [
        { label: "打开", run: () => openFile(f.path) },
        { label: "查看历史", run: () => window.GitWeb.navigate({ view: "history", path: f.path }) },
        null,
        { label: "暂存整个文件", run: () => post("/api/stage", { repo, paths: [f.path], mode: "stage" }).then(afterFileOp).catch((err) => window.GitWeb.toast(err.message, "err")) },
        { label: "取消暂存", run: () => post("/api/stage", { repo, paths: [f.path], mode: "unstage" }).then(afterFileOp).catch((err) => window.GitWeb.toast(err.message, "err")) },
        null,
        { label: "重命名…", run: () => {
          const n = prompt("新路径（相对仓库根）：", f.path);
          if (!n || n === f.path) return;
          post("/api/file-rename", { repo, old: f.path, new: n }).then(() => { closeTab(f.path); afterFileOp(); }).catch((err) => window.GitWeb.toast(err.message, "err"));
        } },
        { label: "删除…", danger: true, run: () => {
          if (!confirm(`删除 ${f.path}？`)) return;
          post("/api/file-delete", { repo, path: f.path, confirm: true }).then(() => { closeTab(f.path); afterFileOp(); }).catch((err) => window.GitWeb.toast(err.message, "err"));
        } },
      ]);
    }

    async function afterFileOp() {
      await refreshTree();
      await refreshStatus();
      for (const tab of state.tabs) if (tab.editor) tab.editor.refresh();
      window.GitWeb.refreshRepo().catch(() => {});
      window.GitWeb.toast("已更新");
    }

    $("file-filter").oninput = (e) => {
      state.filter = e.target.value.trim().toLowerCase();
      const tree = $("file-tree");
      tree.replaceChildren(renderNode(buildTree(state.files), "", 0));
    };
    $("btn-refresh-tree").onclick = () => afterFileOp();
    $("btn-new-file").onclick = () => {
      const p = prompt("新文件路径（相对仓库根）：");
      if (!p) return;
      post("/api/file-create", { repo, path: p, text: "" }).then(() => { afterFileOp().then(() => openFile(p)); }).catch((err) => window.GitWeb.toast(err.message, "err"));
    };
    $("btn-save").onclick = () => {
      const tab = state.tabs.find((t) => t.path === state.active);
      if (tab && tab.editor) tab.editor.save();
    };
    $("btn-commit").onclick = async () => {
      const msg = $("commit-message").value;
      if (!msg.trim()) { window.GitWeb.toast("先写提交说明", "err"); return; }
      $("btn-commit").disabled = true;
      try {
        const r = await post("/api/commit", { repo, message: msg });
        $("commit-message").value = "";
        window.GitWeb.toast("已提交 " + r.hash.slice(0, 7));
        await refreshTree();
        await refreshStatus();
        for (const tab of state.tabs) if (tab.editor) tab.editor.refresh();
        window.GitWeb.refreshRepo().catch(() => {});
      } catch (e) {
        window.GitWeb.toast("提交失败：" + e.message, "err");
      } finally {
        $("btn-commit").disabled = false;
      }
    };
    $("diff-switch").addEventListener("click", (e) => {
      const b = e.target.closest("[data-dv]");
      if (!b) return;
      state.diffView = b.getAttribute("data-dv");
      $("diff-switch").querySelectorAll("[data-dv]").forEach((x) => x.classList.toggle("on", x === b));
      const tab = state.tabs.find((t) => t.path === state.active);
      if (tab && tab.editor) tab.editor.setDiffView(state.diffView);
    });

    root.__refresh = async () => {
      await refreshTree();
      await refreshStatus();
      for (const tab of state.tabs) if (tab.editor) tab.editor.refresh();
    };

    refreshTree().then(() => {
      refreshStatus();
      if (initialPath) openFile(initialPath);
    }).catch((e) => {
      root.innerHTML = `<div class="fatal"><b>加载文件树失败</b><p>${esc(e.message)}</p></div>`;
    });
  }

  window.GitWorktree = { mount, refresh: (root) => root?.__refresh?.() };
})();
