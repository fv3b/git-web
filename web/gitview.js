/* Git management page: status / history / stash under one SourceTree-like shell. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;
  const LS_SIDE = "git-web.gitSideW";

  function mount(root, repo, info, options) {
    const opts = options || {};
    const state = {
      repo, info,
      tab: ["status", "history", "stash"].includes(opts.tab) ? opts.tab : "status",
      path: opts.path || "",
      refs: null,
      dirty: 0,
      stashes: [],
      selectedStash: null,
      activeRef: "",
      panes: {},
    };
    const currentInfo = () => (window.GitWeb && window.GitWeb.state && window.GitWeb.state.info) || info || {};

    root.innerHTML = `
      <div class="git-view">
        <aside class="git-sidebar">
          <div class="git-nav" id="git-nav">
            <button type="button" data-tab="status">文件状态 <span id="side-status-count" class="nav-count"></span></button>
            <button type="button" data-tab="history">历史</button>
          </div>
          <div class="git-side-section">
            <div class="git-side-title" title="点击分支定位提交；右键可切换分支"><span>分支</span></div>
            <div id="side-branches" class="refs-list"></div>
          </div>
          <div class="git-side-section">
            <div class="git-side-title"><span>标签</span></div>
            <div id="side-tags" class="refs-list"></div>
          </div>
          <div class="git-side-section">
            <div class="git-side-title"><button id="remote-title" class="git-side-title-btn" type="button" title="查看远程仓库地址">远程</button><button id="remote-fetch" class="side-action" title="获取远程仓库最新状态（只抓取，不合并）">抓取</button></div>
            <div id="side-remotes" class="refs-list"></div>
          </div>
          <div class="git-side-section">
            <div class="git-side-title"><span>贮藏</span><span id="side-stash-count" class="side-count"></span></div>
            <div id="side-stashes" class="refs-list"></div>
          </div>
        </aside>
        <div class="split-v" id="git-side-split" role="separator" aria-orientation="vertical" title="拖动调整侧栏宽度"></div>
        <section class="git-main">
          <div class="git-toolbar" id="git-actions">
            <button class="icon-btn" id="git-refresh" type="button" title="刷新：抓取远程并重新读取本地状态" aria-label="刷新">↻</button>
            <button class="btn small primary" id="git-commit">提交</button>
            <button class="btn small" id="git-pull">拉取</button>
            <button class="btn small" id="git-push">推送</button>
            <span class="toolbar-sep" aria-hidden="true"></span>
            <button class="btn small" id="git-stash">贮藏…</button>
          </div>
          <div class="git-content" id="git-content"></div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const content = $("git-content");
    const actionsEl = $("git-actions");
    const viewEl = root.querySelector(".git-view");

    if (window.GitSplit) {
      const saved = GitSplit.num(LS_SIDE, 224);
      viewEl.style.setProperty("--git-side-w", saved + "px");
      GitSplit.drag($("git-side-split"), (ev) => {
        const r = viewEl.getBoundingClientRect();
        const w = GitSplit.clamp(ev.clientX - r.left, 180, 420);
        viewEl.style.setProperty("--git-side-w", w + "px");
        state.sideW = w;
      }, () => GitSplit.save(LS_SIDE, state.sideW || GitSplit.num(LS_SIDE, 224)));
    }

    function cleanMessage(message) {
      const text = String(message || "");
      return text.replace(/^On .*?: /, "").replace(/^WIP on .*?: /, "") || "（无说明）";
    }

    function applyTabButtons() {
      root.querySelectorAll("#git-nav [data-tab]").forEach((b) => {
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
      setCount($("side-stash-count"), state.stashes.length);
    }

    function refBadges(item, isCurrent) {
      if (!window.GitBadges) return "";
      return GitBadges.html({
        dirty: isCurrent ? (state.dirty || (state.refs && state.refs.dirty_count) || 0) : 0,
        ahead: item.ahead,
        behind: item.behind,
      });
    }

    function refRow(kind, item) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isBranch = kind === "branch";
      const isCurrent = isBranch && state.refs && state.refs.current === item.name;
      const currentItem = state.refs && (state.refs.local || []).find((b) => b.name === state.refs.current);
      const tracked = kind === "remote" && currentItem && currentItem.upstream === item.name;
      const activeKey = kind + ":" + item.name;
      const active = state.activeRef === activeKey;
      btn.className = "ref-row" + (isCurrent ? " current" : "") + (active ? " on" : "") + (tracked ? " tracked" : "");
      btn.title = tracked ? `${item.name}（当前分支的上游）` : item.name;
      btn.innerHTML = `<span class="ref-name">${esc(item.name)}</span><span class="ref-badges">${refBadges(item, isCurrent)}</span>`;
      btn.onclick = () => selectRef(kind, item);
      btn.oncontextmenu = (e) => {
        e.preventDefault();
        if (!window.GitCtx) return;
        const items = [];
        if (isBranch) {
          if (!isCurrent) items.push({ label: "切换到此分支", run: () => checkoutBranch(item.name) });
          items.push({ label: "定位到该分支最新提交", run: () => selectRef(kind, item) });
          const remoteBranches = (state.refs && state.refs.remote || [])
            .filter((r) => r.name && !r.name.endsWith("/HEAD"));
          if (remoteBranches.length) {
            items.push({
              label: item.upstream ? "更换关联远程分支…" : "关联远程分支…",
              run: () => setUpstream(item.name),
            });
          }
        } else {
          items.push({ label: "定位到该提交", run: () => selectRef(kind, item) });
          if (kind === "remote") items.push({ label: "抓取此远程", run: () => fetchRemote(item.name) });
        }
        items.push(null, { label: "复制名称", run: () => GitCtx.copy(item.name) });
        GitCtx.menu(e, items);
      };
      return btn;
    }

    function renderStashes() {
      const list = $("side-stashes");
      list.replaceChildren();
      setCount($("side-stash-count"), state.stashes.length);
      if (!state.stashes.length) {
        list.innerHTML = `<div class="hint pad-sm">没有贮藏</div>`;
        return;
      }
      for (const s of state.stashes) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "ref-row stash-side-row" + (state.selectedStash === s.ref ? " on" : "");
        btn.title = cleanMessage(s.message);
        btn.innerHTML = `<span class="ref-name">${esc(s.ref)}</span><span class="stash-side-msg">${esc(cleanMessage(s.message))}</span>`;
        btn.onclick = () => openStash(s.ref);
        btn.oncontextmenu = (e) => {
          e.preventDefault();
          if (!window.GitCtx) return;
          GitCtx.menu(e, [
            { label: "应用", run: () => applyStash(s.ref, false) },
            { label: "弹出", run: () => applyStash(s.ref, true) },
            null,
            { label: "复制引用", run: () => GitCtx.copy(s.ref) },
            { label: "删除…", danger: true, run: () => dropStash(s.ref) },
          ]);
        };
        list.appendChild(btn);
      }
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
      renderStashes();
      const hasRemote = (currentInfo().remotes || []).length > 0;
      $("remote-fetch").disabled = !hasRemote;
      $("git-pull").disabled = !hasRemote;
      $("git-push").disabled = !hasRemote;
    }

    async function refreshSidebar() {
      try {
        const [refs, st, stash] = await Promise.all([
          get("/api/branches", {
            repo,
            merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
          }),
          get("/api/status", {
            repo,
            merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
          }),
          get("/api/stashes", { repo }),
        ]);
        state.refs = refs;
        const paths = new Set();
        for (const f of st.staged || []) paths.add(f.path);
        for (const f of st.unstaged || []) paths.add(f.path);
        for (const p of st.conflicts || []) paths.add(p);
        state.dirty = paths.size;
        state.stashes = stash.stashes || [];
        if (state.selectedStash && !state.stashes.some((s) => s.ref === state.selectedStash)) {
          state.selectedStash = null;
        }
        if (!state.stashes.length && stashPane && stashPane.__clear) stashPane.__clear();
        if (state.tab === "stash") {
          if (!state.selectedStash && state.stashes.length) state.selectedStash = state.stashes[0].ref;
          if (state.selectedStash && stashPane && stashPane.__select) {
            stashPane.__select(state.selectedStash, true);
          } else if (!state.selectedStash && stashPane && stashPane.__clear) {
            stashPane.__clear();
          }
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
          onCount: (n) => { state.dirty = n; renderSidebar(); },
          onChanged: () => { refreshSidebar(); },
          onOpenHistory: (path) => openHistory(path),
          onOpenFile: (path) => { if (opts.onOpenFile) opts.onOpenFile(path); },
        });
        statusPane = el;
      } else if (tab === "history") {
        window.GitHistory.mount(el, repo, info, state.path, {
          onOpenStatus: () => setTab("status"),
          onOpenFile: (path) => { if (opts.onOpenFile) opts.onOpenFile(path); },
          onChanged: () => refreshSidebar(),
          onClearRef: () => { state.activeRef = ""; renderSidebar(); },
          onPathChange: (path) => {
            state.path = path || "";
            if (window.GitWeb && GitWeb.setGitLocation) GitWeb.setGitLocation("history", state.path);
          },
        });
        historyPane = el;
      } else {
        window.GitStashView.mount(el, repo, info, {
          onApply: (ref, pop) => applyStash(ref, pop),
          onDrop: (ref) => dropStash(ref),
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
      const paneEl = pane(tab);
      const actionsSlot = paneEl.querySelector(".pane-actions");
      if (actionsSlot && actionsEl.parentElement !== actionsSlot) actionsSlot.appendChild(actionsEl);
      for (const [name, el] of Object.entries(state.panes)) el.classList.toggle("hidden", name !== tab);
      applyTabButtons();
      if (!o.silent && window.GitWeb && GitWeb.setGitLocation) GitWeb.setGitLocation(tab, state.path);
      if (!existed || o.refresh === false) return;
      if (tab === "history" && historyPane) {
        if (historyPane.__setPath) historyPane.__setPath(state.path);
      } else if (tab === "status" && statusPane && statusPane.__refresh) {
        statusPane.__refresh();
      } else if (tab === "stash" && stashPane && stashPane.__refresh) {
        stashPane.__refresh();
      }
    }

    function openHistory(path) {
      state.activeRef = "";
      state.path = path || "";
      setTab("history", { path: state.path });
      renderSidebar();
    }

    function selectRef(kind, item) {
      state.activeRef = kind + ":" + item.name;
      state.path = "";
      setTab("history", { path: "", refresh: false });
      renderSidebar();
      if (historyPane && historyPane.__focusRef) historyPane.__focusRef(item.sha, item.name);
    }

    function openStash(ref) {
      state.selectedStash = ref;
      setTab("stash", { refresh: false });
      renderStashes();
      if (stashPane && stashPane.__select) stashPane.__select(ref);
    }

    function refresh() {
      refreshSidebar();
      if (state.tab === "history" && historyPane && historyPane.__refresh) historyPane.__refresh();
      else if (state.tab === "status" && statusPane && statusPane.__refresh) statusPane.__refresh();
      else if (state.tab === "stash" && stashPane && stashPane.__refresh) stashPane.__refresh();
    }

    async function setUpstream(branch) {
      const remoteBranches = (state.refs && state.refs.remote || [])
        .filter((r) => r.name && !r.name.endsWith("/HEAD"));
      if (!remoteBranches.length) {
        window.GitWeb.toast("没有可关联的远程分支", "err");
        return;
      }
      const local = (state.refs && state.refs.local || []).find((b) => b.name === branch) || {};
      const current = local.upstream || "";
      const preferred = remoteBranches.find((r) => r.name === current)
        || remoteBranches.find((r) => r.name.endsWith("/" + branch))
        || remoteBranches[0];
      const body = document.createElement("label");
      body.className = "dialog-field";
      const label = document.createElement("span");
      label.textContent = `远程分支（本地 ${branch}）`;
      const select = document.createElement("select");
      for (const r of remoteBranches) {
        const option = document.createElement("option");
        option.value = r.name;
        option.textContent = r.name;
        if (r.name === preferred.name) option.selected = true;
        select.appendChild(option);
      }
      const note = document.createElement("span");
      note.className = "dialog-note";
      note.textContent = "只设置跟踪关系，不推送、不改代码。";
      body.append(label, select, note);
      const value = await window.GitWeb.dialog({
        title: current ? "更换关联远程分支" : "关联远程分支",
        body,
        actions: [
          { label: "取消", value: null },
          { label: "关联", kind: "primary", getValue: () => select.value || null },
        ],
      });
      if (!value) return;
      try {
        await post("/api/set-upstream", { repo, branch, upstream: value });
        await window.GitWeb.refreshRepo();
        await refreshSidebar();
        window.GitWeb.toast(`已关联 ${branch} → ${value}`);
      } catch (e) {
        window.GitWeb.toast("关联失败：" + e.message, "err");
      }
    }

    async function checkoutBranch(branch) {
      if (!branch) return;
      if (!(await window.GitWeb.confirm("切换分支", `切换到分支 ${branch}？未保存的编辑可能受影响。`, { okLabel: "切换" }))) return;
      try {
        await post("/api/checkout", { repo, branch });
        window.GitWeb.toast("已切换到 " + branch);
        state.activeRef = "";
        state.path = "";
        if (window.GitWeb.setGitLocation) window.GitWeb.setGitLocation(state.tab, "");
        await window.GitWeb.refreshRepo();
        await refreshSidebar();
        if (statusPane && statusPane.__refresh) statusPane.__refresh();
        if (historyPane && historyPane.__setPath) historyPane.__setPath("");
        if (window.GitWeb.refreshWorktree) window.GitWeb.refreshWorktree();
      } catch (e) {
        window.GitWeb.toast("切换失败：" + e.message, "err");
      }
    }

    function fetchRemote(remote) {
      window.GitWeb.runTaskDialog({
        title: "抓取",
        message: `从 ${remote} 抓取远程状态，只更新远程引用，不合并到本地分支。`,
        runningText: `正在从 ${remote} 抓取…`,
        runningLabel: "抓取中…",
        task: () => post("/api/fetch", { repo, remote }),
        successToast: "已抓取 " + remote,
        failTitle: "抓取失败",
        failMessage: `没有抓到 ${remote} 的最新状态。`,
        onSuccess: async () => {
          await window.GitWeb.refreshRepo();
          await refreshSidebar();
          if (historyPane && historyPane.__refresh) historyPane.__refresh();
        },
      });
    }

    async function refreshAll() {
      const remotes = currentInfo().remotes || [];
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      const refreshLocal = async () => {
        await window.GitWeb.refreshRepo().catch(() => {});
        await refreshSidebar();
        if (statusPane && statusPane.__refresh) statusPane.__refresh();
        if (historyPane && historyPane.__refresh) historyPane.__refresh();
        if (stashPane && stashPane.__refresh) stashPane.__refresh();
        if (window.GitWeb.refreshWorktree) window.GitWeb.refreshWorktree();
      };
      if (!remote) {
        await refreshLocal();
        window.GitWeb.toast("已刷新本地状态");
        return;
      }
      window.GitWeb.runTaskDialog({
        title: "刷新",
        message: `从 ${remote} 抓取最新远程状态，然后刷新文件状态、提交图、分支和贮藏。抓取不会合并到本地分支。`,
        runningText: `正在从 ${remote} 抓取并刷新…`,
        runningLabel: "刷新中…",
        task: () => post("/api/fetch", { repo, remote }),
        successToast: "已刷新",
        failTitle: "刷新失败",
        failMessage: `没有从 ${remote} 抓到最新状态，界面保持原样。`,
        onSuccess: refreshLocal,
      });
    }

    function syncAction(kind) {
      const label = kind === "push" ? "推送" : "拉取";
      const remotes = currentInfo().remotes || [];
      if (!remotes.length) return;
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      const branch = currentInfo().branch || "当前分支";
      const desc = kind === "pull"
        ? `从 ${remote}/${branch} 拉取到本地 ${branch}`
        : `把本地 ${branch} 推送到 ${remote}/${branch}`;
      window.GitWeb.runTaskDialog({
        title: label,
        message: desc + "？",
        confirmLabel: label,
        runningText: kind === "pull"
          ? `正在从 ${remote}/${branch} 拉取到本地 ${branch}…`
          : `正在把本地 ${branch} 推送到 ${remote}/${branch}…`,
        runningLabel: label + "中…",
        task: () => post(`/api/${kind}`, { repo, remote, branch: currentInfo().branch }),
        successToast: label + "成功",
        failTitle: label + "失败",
        failMessage: desc + "，操作没有完成。",
        onSuccess: async () => {
          await window.GitWeb.refreshRepo();
          await refreshSidebar();
          if (statusPane && statusPane.__refresh) statusPane.__refresh();
          if (historyPane && historyPane.__refresh) historyPane.__refresh();
          if (window.GitWeb.refreshWorktree) window.GitWeb.refreshWorktree();
        },
      });
    }

    async function applyStash(ref, pop) {
      try {
        await post("/api/stash-apply", { repo, ref, pop });
        window.GitWeb.toast(pop ? "已弹出贮藏" : "已应用贮藏");
        await window.GitWeb.refreshRepo();
        await refreshSidebar();
        if (statusPane && statusPane.__refresh) statusPane.__refresh();
        if (historyPane && historyPane.__refresh) historyPane.__refresh();
      } catch (e) {
        window.GitWeb.toast((pop ? "弹出" : "应用") + "失败：" + e.message, "err");
        await window.GitWeb.refreshRepo().catch(() => {});
        await refreshSidebar();
      }
    }

    async function dropStash(ref) {
      if (!ref) return;
      if (!(await window.GitWeb.confirm("删除贮藏", `删除 ${ref}？删除后不可恢复。`, { okLabel: "删除", danger: true }))) return;
      try {
        await post("/api/stash-drop", { repo, ref });
        window.GitWeb.toast("已删除贮藏 " + ref);
        if (state.selectedStash === ref) state.selectedStash = null;
        await window.GitWeb.refreshRepo();
        await refreshSidebar();
      } catch (e) {
        window.GitWeb.toast("删除贮藏失败：" + e.message, "err");
      }
    }

    function uniqueStatusFiles(st) {
      const map = new Map();
      for (const f of st.staged || []) map.set(f.path, f.status || "M");
      for (const f of st.unstaged || []) map.set(f.path, f.status || "U");
      return [...map.entries()].map(([path, status]) => ({ path, status }));
    }

    async function openStashDialog() {
      let st;
      try {
        st = await get("/api/status", { repo });
      } catch (e) {
        window.GitWeb.toast("读取改动失败：" + e.message, "err");
        return;
      }
      const files = uniqueStatusFiles(st);
      if (!files.length) { window.GitWeb.toast("没有可贮藏的改动", "err"); return; }
      const body = document.createElement("div");
      body.className = "stash-dialog";
      body.innerHTML = `
        <label class="field"><span>说明</span><input id="stash-msg" placeholder="这次贮藏做了什么（可留空）" autocomplete="off"></label>
        <label class="check-row"><input type="checkbox" id="stash-all" checked> 全选</label>
        <div class="stash-pick-list" id="stash-pick-list"></div>
        <label class="check-row"><input type="checkbox" id="stash-untracked"> 包含未跟踪文件</label>
        <p class="hint">只贮藏勾选的文件；未勾选的改动会留在工作区。</p>`;
      const pick = body.querySelector("#stash-pick-list");
      for (const f of files) {
        const row = document.createElement("label");
        row.className = "stash-pick-row";
        row.innerHTML = `<input type="checkbox" checked data-path="${esc(f.path)}">${window.GitBadges.statusBadge(f.status)}<span class="pick-name">${esc(f.path)}</span>`;
        pick.appendChild(row);
      }
      const all = body.querySelector("#stash-all");
      const untrackedBox = body.querySelector("#stash-untracked");
      const syncUntracked = () => {
        const has = [...pick.querySelectorAll("input[type=checkbox]:checked")].some((x) => {
          const row = x.closest(".stash-pick-row");
          return row && row.querySelector(".st") && row.querySelector(".st").textContent === "U";
        });
        if (has) untrackedBox.checked = true;
        untrackedBox.disabled = has;
      };
      all.onchange = () => {
        body.querySelectorAll("#stash-pick-list input[type=checkbox]").forEach((x) => { x.checked = all.checked; });
        syncUntracked();
      };
      pick.addEventListener("change", () => {
        const boxes = [...pick.querySelectorAll("input[type=checkbox]")];
        all.checked = boxes.length > 0 && boxes.every((x) => x.checked);
        syncUntracked();
      });
      syncUntracked();
      window.GitWeb.showModal({
        title: "贮藏当前改动",
        body,
        actions: [
          { label: "取消", onClick: () => window.GitWeb.hideModal() },
          { label: "贮藏", kind: "primary", onClick: async () => {
            const message = body.querySelector("#stash-msg").value.trim();
            const includeBox = body.querySelector("#stash-untracked").checked;
            const selectedRows = [...pick.querySelectorAll("input[type=checkbox]:checked")];
            const paths = selectedRows.map((x) => x.getAttribute("data-path"));
            if (!paths.length) { window.GitWeb.toast("至少选择一个文件", "err"); return; }
            const hasUntracked = selectedRows.some((x) => {
              const row = x.closest(".stash-pick-row");
              return row && row.querySelector(".st") && row.querySelector(".st").textContent === "U";
            });
            const include = includeBox || hasUntracked;
            try {
              await post("/api/stash", { repo, message, include_untracked: include, paths });
              window.GitWeb.hideModal();
              window.GitWeb.toast("已贮藏");
              await window.GitWeb.refreshRepo();
              await refreshSidebar();
              if (state.stashes.length) openStash(state.stashes[0].ref);
              if (statusPane && statusPane.__refresh) statusPane.__refresh();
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

    $("git-commit").onclick = () => { setTab("status"); if (statusPane && statusPane.__focusMessage) statusPane.__focusMessage(); };
    $("git-refresh").onclick = refreshAll;
    $("git-pull").onclick = () => syncAction("pull");
    $("git-push").onclick = () => syncAction("push");
    $("git-stash").onclick = openStashDialog;
    $("remote-title").onclick = () => {
      if (window.GitWeb && window.GitWeb.showRemoteUrls) window.GitWeb.showRemoteUrls();
    };
    $("remote-fetch").onclick = () => {
      const remotes = currentInfo().remotes || [];
      if (remotes.length) fetchRemote(remotes.includes("origin") ? "origin" : remotes[0]);
    };
    root.querySelectorAll("#git-nav [data-tab]").forEach((b) => {
      b.onclick = () => setTab(b.getAttribute("data-tab"));
    });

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
    if (state.tab === "stash" && state.stashes.length) {
      // stash list arrives after refreshSidebar; refreshSidebar selects the first.
    }
    refreshSidebar();
  }

  window.GitManage = { mount, refresh: (root) => root?.__refresh?.(), setTab: (root, tab, path) => root?.__setTab?.(tab, path) };
})();
