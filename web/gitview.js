/* Git management page: status / history / stash under one SourceTree-like shell. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;

  function mount(root, repo, info, options) {
    const opts = options || {};
    const state = {
      repo, info,
      tab: ["status", "history", "stash"].includes(opts.tab) ? opts.tab : "status",
      path: opts.path || "",
      branch: "",
      refs: null,
      dirty: 0,
      stashes: 0,
      panes: {},
      applyingFilters: false,
    };
    const currentInfo = () => (window.GitWeb && window.GitWeb.state && window.GitWeb.state.info) || info || {};

    root.innerHTML = `
      <div class="git-view">
        <aside class="git-sidebar">
          <div class="git-nav" id="git-nav">
            <button type="button" data-tab="status">文件状态 <span id="side-status-count" class="nav-count"></span></button>
            <button type="button" data-tab="history">历史</button>
            <button type="button" data-tab="stash">贮藏 <span id="side-stash-count" class="nav-count"></span></button>
          </div>
          <div class="git-side-section">
            <div class="git-side-title"><span>分支</span><button id="refs-all" class="btn tiny" title="显示全部历史">全部</button></div>
            <div id="side-branches" class="refs-list"></div>
          </div>
          <div class="git-side-section">
            <div class="git-side-title"><span>标签</span></div>
            <div id="side-tags" class="refs-list"></div>
          </div>
          <div class="git-side-section">
            <div class="git-side-title"><span>远程</span></div>
            <div id="side-remotes" class="refs-list"></div>
          </div>
        </aside>
        <section class="git-main">
          <div class="git-toolbar">
            <select id="git-branch-select" class="branch-select" title="切换分支"></select>
            <button class="btn small" id="git-new-branch">新建分支</button>
            <button class="btn small" id="git-fetch">抓取</button>
            <button class="btn small" id="git-pull">拉取</button>
            <button class="btn small" id="git-push">推送</button>
            <span class="sp"></span>
            <button class="btn" id="git-stash">贮藏…</button>
            <button class="btn primary" id="git-commit">提交</button>
          </div>
          <div class="git-content" id="git-content"></div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const content = $("git-content");

    function applyTabButtons() {
      root.querySelectorAll("[data-tab]").forEach((b) => {
        b.classList.toggle("on", b.getAttribute("data-tab") === state.tab);
      });
    }

    function setCount(el, n) {
      if (!el) return;
      el.textContent = n ? String(n) : "";
      el.classList.toggle("hidden", !n);
    }

    function renderNavCounts() {
      setCount($("side-status-count"), state.dirty);
      setCount($("side-stash-count"), state.stashes);
    }

    function badge(text, cls, title) {
      return `<span class="ref-badge ${cls}" title="${esc(title)}">${esc(text)}</span>`;
    }

    function refRow(kind, item) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isBranch = kind === "branch";
      const isCurrent = isBranch && state.refs && state.refs.current === item.name;
      const active = state.branch && state.branch === item.name;
      btn.className = "ref-row" + (isCurrent ? " current" : "") + (active ? " on" : "");
      btn.title = item.name;
      const badges = [];
      if (isCurrent && state.dirty) badges.push(badge(state.dirty, "dirty", "未提交文件"));
      if (isBranch && item.ahead) badges.push(badge("↑" + item.ahead, "ahead", "未推送"));
      if (isBranch && item.behind) badges.push(badge("↓" + item.behind, "behind", "未拉取"));
      btn.innerHTML = `<span class="ref-name">${esc(item.name)}</span><span class="ref-badges">${badges.join("")}</span>`;
      btn.onclick = () => {
        if (state.branch === item.name) {
          state.branch = "";
        } else {
          state.branch = item.name;
        }
        state.path = "";
        setTab("history", { path: "" });
        renderSidebar();
      };
      btn.oncontextmenu = (e) => {
        e.preventDefault();
        if (!window.GitCtx) return;
        const items = [];
        if (isBranch) {
          items.push({ label: "筛选此分支历史", run: () => { state.branch = item.name; state.path = ""; setTab("history", { path: "" }); renderSidebar(); } });
          if (!isCurrent) items.push({ label: "切换到此分支", run: () => checkoutBranch(item.name) });
        } else {
          items.push({ label: kind === "tag" ? "筛选此标签历史" : "筛选此远程历史", run: () => { state.branch = item.name; state.path = ""; setTab("history", { path: "" }); renderSidebar(); } });
          if (kind === "remote") items.push({ label: "抓取此远程", run: () => fetchRemote(item.name) });
        }
        items.push(null, { label: "复制名称", run: () => GitCtx.copy(item.name) });
        GitCtx.menu(e, items);
      };
      return btn;
    }

    function renderSidebar() {
      renderNavCounts();
      const refs = state.refs || { local: [], tags: [], remote: [], current: "" };
      const branches = $("side-branches");
      const tags = $("side-tags");
      const remotes = $("side-remotes");
      branches.replaceChildren();
      tags.replaceChildren();
      remotes.replaceChildren();
      if (!refs.local.length) branches.innerHTML = `<div class="hint pad-sm">没有分支</div>`;
      for (const b of refs.local) branches.appendChild(refRow("branch", b));
      if (!refs.tags.length) tags.innerHTML = `<div class="hint pad-sm">没有标签</div>`;
      for (const t of refs.tags) tags.appendChild(refRow("tag", t));
      if (!refs.remote.length) remotes.innerHTML = `<div class="hint pad-sm">没有远程</div>`;
      for (const r of refs.remote) remotes.appendChild(refRow("remote", r));
      fillBranchSelect();
      const hasRemote = (currentInfo().remotes || []).length > 0;
      $("git-fetch").disabled = !hasRemote;
      $("git-pull").disabled = !hasRemote;
      $("git-push").disabled = !hasRemote;
    }

    function fillBranchSelect() {
      const sel = $("git-branch-select");
      const refs = state.refs || { local: [], current: "" };
      sel.replaceChildren();
      const local = document.createElement("optgroup");
      local.label = "本地分支";
      for (const b of refs.local) {
        const o = document.createElement("option");
        o.textContent = b.name;
        o.value = b.name;
        if (b.name === refs.current) o.selected = true;
        local.appendChild(o);
      }
      sel.appendChild(local);
      sel.onchange = () => {
        if (sel.value && sel.value !== refs.current) checkoutBranch(sel.value);
        else sel.value = refs.current;
      };
    }

    async function refreshSidebar() {
      try {
        const [refs, st, stash] = await Promise.all([
          get("/api/branches", { repo }),
          get("/api/status", { repo }),
          get("/api/stashes", { repo }),
        ]);
        state.refs = refs;
        const paths = new Set();
        for (const f of st.staged || []) paths.add(f.path);
        for (const f of st.unstaged || []) paths.add(f.path);
        for (const p of st.conflicts || []) paths.add(p);
        state.dirty = paths.size;
        state.stashes = (stash.stashes || []).length;
        if (state.branch && ![...(refs.local || []), ...(refs.tags || []), ...(refs.remote || [])].some((x) => x.name === state.branch)) {
          state.branch = "";
        }
        renderSidebar();
      } catch (e) {
        root.querySelector(".git-sidebar").classList.add("sidebar-error");
      }
    }

    let statusPane = null;
    let historyPane = null;
    let stashPane = null;

    function pane(tab) {
      if (state.panes[tab]) return state.panes[tab];
      const el = document.createElement("div");
      el.className = "git-pane";
      content.appendChild(el);
      if (tab === "status") {
        window.GitStatusView.mount(el, repo, info, {
          embedded: true,
          onCount: (n) => {
            state.dirty = n;
            if (state.refs) renderSidebar();
            else renderNavCounts();
          },
          onChanged: () => { refreshSidebar(); },
          onOpenHistory: (path) => openHistory(path),
          onOpenFile: (path) => { if (opts.onOpenFile) opts.onOpenFile(path); },
        });
        statusPane = el;
      } else if (tab === "history") {
        window.GitHistory.mount(el, repo, info, state.path, {
          branch: state.branch,
          onOpenStatus: () => setTab("status"),
          onOpenFile: (path) => { if (opts.onOpenFile) opts.onOpenFile(path); },
          onChanged: () => refreshSidebar(),
          onBranchCleared: () => { state.branch = ""; renderSidebar(); },
          onPathChange: (path) => {
            state.path = path || "";
            if (window.GitWeb && GitWeb.setGitLocation) GitWeb.setGitLocation("history", state.path);
          },
        });
        historyPane = el;
      } else {
        window.GitStashView.mount(el, repo, info, {
          onCreate: openStashDialog,
          onChanged: () => { refreshSidebar(); if (statusPane && statusPane.__refresh) statusPane.__refresh(); },
        });
        stashPane = el;
      }
      state.panes[tab] = el;
      return el;
    }

    function setTab(tab, options) {
      const o = options || {};
      if (!["status", "history", "stash"].includes(tab)) tab = "status";
      state.tab = tab;
      if (tab === "history") {
        if (o.path !== undefined) state.path = o.path || "";
      } else {
        state.path = "";
      }
      const existed = !!state.panes[tab];
      pane(tab);
      for (const [name, el] of Object.entries(state.panes)) el.classList.toggle("hidden", name !== tab);
      applyTabButtons();
      if (!o.silent && window.GitWeb && GitWeb.setGitLocation) GitWeb.setGitLocation(tab, state.path);
      if (!existed) return;
      if (tab === "history" && historyPane) {
        if (historyPane.__setFilters) historyPane.__setFilters(state.branch, state.path);
      } else if (tab === "status" && statusPane && statusPane.__refresh) {
        statusPane.__refresh();
      } else if (tab === "stash" && stashPane && stashPane.__refresh) {
        stashPane.__refresh();
      }
    }

    function openHistory(path) {
      state.branch = "";
      state.path = path || "";
      setTab("history", { path: state.path });
      renderSidebar();
    }

    function refresh() {
      refreshSidebar();
      if (state.tab === "history" && historyPane && historyPane.__refresh) historyPane.__refresh();
      else if (state.tab === "status" && statusPane && statusPane.__refresh) statusPane.__refresh();
      else if (state.tab === "stash" && stashPane && stashPane.__refresh) stashPane.__refresh();
    }

    async function checkoutBranch(branch) {
      if (!branch) return;
      if (!confirm(`切换到分支 ${branch}？未保存的编辑可能受影响。`)) {
        if (state.refs) fillBranchSelect();
        return;
      }
      try {
        await post("/api/checkout", { repo, branch });
        window.GitWeb.toast("已切换到 " + branch);
        state.branch = "";
        state.path = "";
        if (window.GitWeb.setGitLocation) window.GitWeb.setGitLocation(state.tab, "");
        await window.GitWeb.refreshRepo();
        await refreshSidebar();
        if (statusPane && statusPane.__refresh) statusPane.__refresh();
        if (historyPane && historyPane.__setFilters) historyPane.__setFilters("", "");
        if (window.GitWeb.refreshWorktree) window.GitWeb.refreshWorktree();
      } catch (e) {
        window.GitWeb.toast("切换失败：" + e.message, "err");
        if (state.refs) fillBranchSelect();
      }
    }

    async function fetchRemote(remote) {
      try {
        await post("/api/fetch", { repo, remote });
        window.GitWeb.toast("已抓取 " + remote);
        await refreshSidebar();
        if (historyPane && historyPane.__refresh) historyPane.__refresh();
      } catch (e) {
        window.GitWeb.toast("抓取失败：" + e.message, "err");
      }
    }

    async function syncAction(kind) {
      const label = kind === "push" ? "推送" : kind === "pull" ? "拉取" : "抓取";
      if (kind !== "fetch" && !confirm(`${label}当前分支？`)) return;
      const remotes = currentInfo().remotes || [];
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      try {
        await post(`/api/${kind}`, { repo, remote, branch: currentInfo().branch });
        window.GitWeb.toast(label + "成功");
        await window.GitWeb.refreshRepo();
        await refreshSidebar();
        if (kind !== "fetch") {
          if (statusPane && statusPane.__refresh) statusPane.__refresh();
          if (historyPane && historyPane.__refresh) historyPane.__refresh();
          if (window.GitWeb.refreshWorktree) window.GitWeb.refreshWorktree();
        }
      } catch (e) {
        window.GitWeb.toast(label + "失败：" + e.message, "err");
      }
    }

    async function newBranch() {
      const name = prompt("新分支名（从当前 HEAD 建）：");
      if (!name) return;
      try {
        await post("/api/branch", { repo, name });
        window.GitWeb.toast("已创建并切换到 " + name);
        state.branch = "";
        state.path = "";
        if (window.GitWeb.setGitLocation) window.GitWeb.setGitLocation(state.tab, "");
        await window.GitWeb.refreshRepo();
        await refreshSidebar();
        if (statusPane && statusPane.__refresh) statusPane.__refresh();
        if (historyPane && historyPane.__setFilters) historyPane.__setFilters("", "");
        if (window.GitWeb.refreshWorktree) window.GitWeb.refreshWorktree();
      } catch (e) {
        window.GitWeb.toast("建分支失败：" + e.message, "err");
      }
    }

    function openStashDialog() {
      const body = document.createElement("div");
      body.className = "stash-dialog";
      body.innerHTML = `
        <label class="field"><span>说明</span><input id="stash-msg" placeholder="这次贮藏做了什么（可留空）" autocomplete="off"></label>
        <label class="check-row"><input type="checkbox" id="stash-untracked"> 包含未跟踪文件</label>
        <p class="hint">贮藏后工作区会回到上次提交的干净状态；可在「贮藏」里应用或弹出。</p>`;
      window.GitWeb.showModal({
        title: "贮藏当前改动",
        body,
        actions: [
          { label: "取消", onClick: () => window.GitWeb.hideModal() },
          { label: "贮藏", kind: "primary", onClick: async () => {
            const message = body.querySelector("#stash-msg").value.trim();
            const include = body.querySelector("#stash-untracked").checked;
            try {
              await post("/api/stash", { repo, message, include_untracked: include });
              window.GitWeb.hideModal();
              window.GitWeb.toast("已贮藏");
              await refreshSidebar();
              if (statusPane && statusPane.__refresh) statusPane.__refresh();
              if (stashPane && stashPane.__refresh) stashPane.__refresh();
              if (historyPane && historyPane.__refresh) historyPane.__refresh();
              if (window.GitWeb.refreshWorktree) window.GitWeb.refreshWorktree();
            } catch (e) {
              window.GitWeb.toast("贮藏失败：" + e.message, "err");
            }
          } },
        ],
      });
      setTimeout(() => { const i = body.querySelector("#stash-msg"); if (i) i.focus(); }, 30);
    }

    $("git-new-branch").onclick = newBranch;
    $("git-fetch").onclick = () => syncAction("fetch");
    $("git-pull").onclick = () => syncAction("pull");
    $("git-push").onclick = () => syncAction("push");
    $("git-stash").onclick = openStashDialog;
    $("git-commit").onclick = () => { setTab("status"); if (statusPane && statusPane.__focusMessage) statusPane.__focusMessage(); };
    root.querySelectorAll("#git-nav [data-tab]").forEach((b) => {
      b.onclick = () => setTab(b.getAttribute("data-tab"));
    });
    $("refs-all").onclick = () => {
      state.branch = "";
      state.path = "";
      renderSidebar();
      setTab("history", { path: "" });
    };

    const onRepoChanged = () => { refreshSidebar(); };
    window.addEventListener("git-web:repo-changed", onRepoChanged);

    root.__refresh = refresh;
    root.__setTab = (tab, path) => setTab(tab, { path, silent: true });
    root.__setPath = (path) => { state.path = path || ""; if (historyPane && historyPane.__setPath) historyPane.__setPath(state.path); };
    root.__destroy = () => {
      window.removeEventListener("git-web:repo-changed", onRepoChanged);
      for (const el of Object.values(state.panes)) {
        if (el && typeof el.__destroy === "function") el.__destroy();
      }
      state.panes = {};
    };

    renderSidebar();
    setTab(state.tab, { path: state.path, silent: true });
    refreshSidebar();
  }

  window.GitManage = { mount, refresh: (root) => root?.__refresh?.(), setTab: (root, tab, path) => root?.__setTab?.(tab, path) };
})();
