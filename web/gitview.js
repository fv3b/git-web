/* Git management page: status / history / stash under one SourceTree-like shell. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;
  const LS_SIDE = "git-web.gitSideW";
  const LS_TAG_MODE = "git-web.tagMode";
  const AUTO_FETCH_ENABLED = "git-web.autoFetch";
  const AUTO_FETCH_MINUTES = "git-web.autoFetchMinutes";
  const AUTO_FETCH_PRESETS = [1, 5, 10, 30];

  function readTagMode() {
    try {
      const mode = localStorage.getItem(LS_TAG_MODE);
      return ["local", "all", "sync"].includes(mode) ? mode : "all";
    } catch (error) {
      return "all";
    }
  }

  function writeTagMode(mode) {
    try {
      GitShared.set(LS_TAG_MODE, ["local", "all", "sync"].includes(mode) ? mode : "all");
    } catch (error) { /* storage may be unavailable */ }
  }

  function mount(root, repo, info, options) {
    const opts = options || {};
    const state = {
      repo, info,
      tab: ["status", "history", "stash"].includes(opts.tab) ? opts.tab : "status",
      path: opts.path || "",
      refs: null,
      dirty: info?.dirty_count || 0,
      stashes: [],
      selectedStash: null,
      activeRef: "",
      remoteTags: {},
      remoteTagsLoaded: false,
      remoteTagsLoading: false,
      remoteTagsError: "",
      tagToken: 0,
      tagMode: readTagMode(),
      panes: {},
      remoteTagDetails: {},
      autoFetchAt: 0,
      autoFetching: false,
      autoFetchQueued: false,
    };
    const currentInfo = () => (window.GitWeb && window.GitWeb.state && window.GitWeb.state.info) || info || {};
    let destroyed = false;
    let foregroundTimer = null;
    let autoFetchTimer = null;
    let localTimer = null;
    let localRequest = 0;

    function hideTagTip() {
      if (window.GitHint) window.GitHint.hide();
    }

    function showTagTip(item, row) {
      if (!window.GitHint) return;
      window.GitHint.show(row, { title: item.name, body: "正在加载说明…" });
      get("/api/tag-detail", { repo, name: item.name }).then((detail) => {
        if (!window.GitHint.isOpenFor(row)) return;
        const parts = [];
        if (detail.tagger) parts.push(detail.tagger);
        if (detail.date) parts.push(detail.date.replace("T", " ").slice(0, 16));
        window.GitHint.update(row, {
          title: item.name,
          body: detail.message || "（无说明）",
          meta: parts.join(" · "),
        });
      }).catch(() => {
        if (window.GitHint.isOpenFor(row)) {
          window.GitHint.update(row, { title: item.name, body: "说明加载失败" });
        }
      });
    }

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
            <div class="git-side-title tag-side-title" id="tag-mode-toggle" role="button" tabindex="0" title="点击或右键设置标签显示范围"><span>标签</span><button id="tag-reload" class="side-action tag-reload" type="button" title="刷新远程标签" aria-label="刷新远程标签">↻</button></div>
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
            <span class="sp"></span>
            <button class="icon-btn" id="git-settings" type="button" title="Git 管理设置" aria-label="Git 管理设置">⚙</button>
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
      $("git-commit").classList.toggle("hidden", state.tab === "status");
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
      const badge = $("side-status-count");
      badge.innerHTML = GitBadges.html({dirty:state.dirty});
      if (state.dirty && !badge.firstChild) badge.textContent = `未提交 ${state.dirty}`;
      setCount($("side-stash-count"), state.stashes.length);
    }

    function refBadges(kind, item) {
      if (kind !== "branch") return "";
      if (!window.GitBadges) return "";
      return GitBadges.html({
        ahead: item.ahead,
        behind: item.behind,
      });
    }

    function splitRemoteRef(name) {
      const remotes = (currentInfo().remotes || []).slice().sort((a, b) => b.length - a.length);
      for (const remote of remotes) {
        if (name.startsWith(remote + "/")) {
          return { remote, branch: name.slice(remote.length + 1) };
        }
      }
      const i = name.indexOf("/");
      return i < 0
        ? { remote: name, branch: "" }
        : { remote: name.slice(0, i), branch: name.slice(i + 1) };
    }

    function trackingRemote() {
      const {remotes = [], upstream} = currentInfo();
      const tracked = upstream && splitRemoteRef(upstream).remote;
      return remotes.includes(tracked) ? tracked : remotes.includes("origin") ? "origin" : remotes[0];
    }

    function refRow(kind, item) {
      const btn = document.createElement("button");
      btn.type = "button";
      const isBranch = kind === "branch";
      const isCurrent = isBranch && state.refs && state.refs.current === item.name;
      const currentItem = state.refs && (state.refs.local || []).find((b) => b.name === state.refs.current);
      const tracked = kind === "remote" && currentItem && currentItem.upstream === item.name;
      const refName = item.isRemote ? `${item.remote}/${item.name}` : item.name;
      const activeKey = kind === "tag" && item.isRemote
        ? `rtag:${item.remote}/${item.name}`
        : `${kind}:${refName}`;
      const active = state.activeRef === activeKey;
      btn.className = "ref-row" + (isCurrent ? " current" : "") + (active ? " on" : "")
        + (tracked ? " tracked" : "") + (item.isRemote ? " remote-tag" : "");
      if (kind === "tag" && item.annotated) btn.removeAttribute("title");
      else btn.title = tracked ? `${item.name}（当前分支的上游）` : refName;
      const remotePrefix = kind === "tag" && item.isRemote
        ? `<span class="tag-remote-prefix">${esc(item.remote)}/</span>`
        : "";
      btn.innerHTML = `<span class="ref-main">${remotePrefix}<span class="ref-name">${esc(item.name)}</span></span><span class="ref-badges">${refBadges(kind, item)}</span>`;
      btn.onclick = () => {
        if (kind === "tag" && item.isRemote) selectRemoteTag(item);
        else selectRef(kind, item);
      };
      if (kind === "tag" && item.annotated) {
        btn.addEventListener("mouseenter", () => showTagTip(item, btn));
        btn.addEventListener("mouseleave", hideTagTip);
        btn.addEventListener("click", hideTagTip);
      }
      btn.oncontextmenu = (e) => {
        e.preventDefault();
        hideTagTip();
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
        } else if (kind === "remote") {
          const parts = splitRemoteRef(item.name);
          items.push({ label: "定位到该提交", run: () => selectRef(kind, item) });
          items.push({ label: `抓取 ${parts.remote}`, run: () => fetchRemote(parts.remote) });
        } else if (kind === "tag" && item.isRemote) {
          items.push({ label: "定位到该提交", run: () => selectRemoteTag(item) });
          items.push(null, { label: "复制远程标签名", run: () => GitCtx.copy(`${item.remote}/${item.name}`) });
          items.push({ label: `抓取 ${item.remote} 的此标签`, run: () => fetchTag(item.remote, item.name) });
          items.push(null, { label: "编辑远程标签…", run: () => editTag(item) });
          items.push(null, {
            label: "删除远程标签…",
            danger: true,
            run: () => deleteTagDialog(item.name, false, [item.remote]),
          });
          GitCtx.menu(e, items);
          return;
        } else if (kind === "tag") {
          items.push({ label: "定位到该提交", run: () => selectRef(kind, item) });
          items.push({ label: "查看标签说明…", run: () => showTagDetail(item.name) });
          items.push({
            label: state.tagMode === "sync" ? "编辑标签（本地+远程）…" : "编辑标签…",
            run: () => editTag(item),
          });
          items.push(null, { label: "复制名称", run: () => GitCtx.copy(item.name) });
          if (state.tagMode !== "sync") {
            items.push({ label: "推送到远程…", run: () => pushTag(item.name) });
          }
          items.push(null, {
            label: state.tagMode === "sync" ? "删除标签（本地和全部远程）…" : "删除标签…",
            danger: true,
            run: () => deleteTagDialog(item.name, true),
          });
          GitCtx.menu(e, items);
          return;
        } else {
          items.push({ label: "定位到该提交", run: () => selectRef(kind, item) });
        }
        items.push(null, { label: "复制名称", run: () => GitCtx.copy(item.name) });
        if (kind === "remote") {
          const parts = splitRemoteRef(item.name);
          if (parts.branch && parts.branch !== "HEAD") {
            if (parts.branch === "main") {
              items.push(null, { label: "删除远程分支（main 受保护）", disabled: true });
            } else {
              items.push(null, {
                label: "删除远程分支…",
                danger: true,
                run: () => deleteRemoteBranch(parts.remote, parts.branch),
              });
            }
          }
        } else if (isBranch) {
          if (isCurrent) {
            items.push(null, { label: "删除分支（当前分支）", disabled: true });
          } else if (item.name === "main") {
            items.push(null, { label: "删除分支（main 受保护）", disabled: true });
          } else {
            items.push(null, { label: "删除分支…", danger: true, run: () => deleteBranch(item.name) });
          }
        }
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
            { label: "应用", run: () => applyStash(s, false) },
            { label: "弹出", run: () => applyStash(s, true) },
            null,
            { label: "复制引用", run: () => GitCtx.copy(s.ref) },
            { label: "删除…", danger: true, run: () => dropStash(s) },
          ]);
        };
        list.appendChild(btn);
      }
    }

    function renderSidebar() {
      hideTagTip();
      const tagReload = $("tag-reload");
      if (tagReload) {
        tagReload.hidden = state.tagMode === "local";
        tagReload.disabled = !!state.remoteTagsLoading;
      }
      renderNavCounts();
      const tagLocalOnly = state.tagMode === "local";
      const tagSync = state.tagMode === "sync";
      const refs = state.refs || { local: [], tags: [], remote: [], current: "" };
      const branches = $("side-branches");
      const tags = $("side-tags");
      const remotes = $("side-remotes");
      branches.replaceChildren();
      tags.replaceChildren();
      remotes.replaceChildren();
      if (!refs.local.length) branches.innerHTML = `<div class="hint pad-sm">没有分支</div>`;
      for (const b of refs.local) branches.appendChild(refRow("branch", b));
      const remoteRows = [];
      if (!tagLocalOnly && !tagSync) {
        for (const [remote, data] of Object.entries(state.remoteTags || {})) {
          for (const [tagName, entry] of Object.entries((data && data.tags) || {})) {
            remoteRows.push({
              name: tagName, remote, isRemote: true,
              sha: entry.commit || entry.sha || "",
              commit_time: entry.commit_time,
              annotated: false, message: "",
            });
          }
        }
        remoteRows.sort((a, b) => a.remote.localeCompare(b.remote)
          || a.name.localeCompare(b.name));
      }
      const localRows = refs.tags || [];
      const showTagStatus = state.tagMode !== "local"
        && (state.remoteTagsLoading || !!state.remoteTagsError);
      if (!localRows.length && !remoteRows.length && !showTagStatus) {
        tags.innerHTML = `<div class="hint pad-sm">${tagLocalOnly ? "没有本地标签" : "没有标签"}</div>`;
      }
      const rows = [...localRows, ...remoteRows];
      rows.sort((a, b) => (b.commit_time ?? -1) - (a.commit_time ?? -1));
      for (const item of rows) tags.appendChild(refRow("tag", item));
      if (showTagStatus) {
        const status = document.createElement("div");
        status.className = "tag-loading" + (state.remoteTagsError ? " tag-loading-error" : "");
        if (state.remoteTagsLoading) {
          const spinner = document.createElement("span");
          spinner.className = "task-spinner tag-spinner";
          status.appendChild(spinner);
        }
        const text = document.createElement("span");
        text.textContent = state.remoteTagsLoading ? "正在加载远程标签…" : "远程标签加载失败";
        if (state.remoteTagsError) status.title = state.remoteTagsError;
        status.appendChild(text);
        tags.appendChild(status);
      }
      if (!refs.remote.length) remotes.innerHTML = `<div class="hint pad-sm">没有远程</div>`;
      for (const r of refs.remote) remotes.appendChild(refRow("remote", r));
      renderStashes();
      const hasRemote = (currentInfo().remotes || []).length > 0;
      $("remote-fetch").disabled = !hasRemote;
      $("git-pull").disabled = !hasRemote;
      $("git-push").disabled = !hasRemote || !!state.commitBusy;
    }

    async function loadRemoteTags() {
      if (!(currentInfo().remotes || []).length) {
        state.remoteTags = {};
        state.remoteTagsLoaded = true;
        state.remoteTagsLoading = false;
        state.remoteTagsError = "";
        renderSidebar();
        return;
      }
      const token = ++state.tagToken;
      state.remoteTagDetails = {};
      state.remoteTagsLoading = true;
      state.remoteTagsError = "";
      renderSidebar();
      try {
        const data = await get("/api/remote-tags", { repo });
        if (token !== state.tagToken) return;
        const remotesData = data.remotes || {};
        state.remoteTags = remotesData;
        state.remoteTagsLoaded = true;
        state.remoteTagsError = Object.entries(remotesData)
          .filter(([, value]) => value && value.error)
          .map(([name, value]) => `${name}：${value.error}`)
          .join("；");
      } catch (error) {
        if (token !== state.tagToken) return;
        state.remoteTagsLoaded = false;
        state.remoteTagsError = error.message || "加载失败";
      } finally {
        if (token === state.tagToken) {
          state.remoteTagsLoading = false;
          renderSidebar();
        }
      }
    }

    async function afterTagSync(result) {
      if (!result) return;
      const imported = (result.imported || []).length;
      const pushed = (result.pushed || []).length;
      const skipped = (result.skipped || []).length;
      const conflicts = result.conflicts || [];
      const errors = result.errors || [];
      const parts = [];
      if (imported) parts.push(`拉取 ${imported}`);
      if (pushed) parts.push(`推送 ${pushed}`);
      if (skipped) parts.push(`${skipped} 个跳过（远程不包含提交）`);
      const summary = parts.join("，");
      if (!conflicts.length && !errors.length) {
        if (summary) window.GitWeb.toast(`标签已同步：${summary}`);
        return;
      }
      const body = document.createElement("div");
      body.className = "dialog-text";
      const lines = [];
      if (summary) lines.push(`本次：${summary}`);
      for (const c of conflicts) {
        lines.push(`${c.remote} 的 ${c.name} 与本地同名标签指向不同对象，已保留本地版本。`);
      }
      for (const e of errors) {
        lines.push(`${e.remote}${e.name ? "/" + e.name : ""}：${e.message}`);
      }
      body.textContent = lines.join("\n");
      const note = document.createElement("div");
      note.className = "dialog-note";
      note.textContent = "可在标签菜单切换为「也显示远程标签」查看各远程原始标签。";
      body.appendChild(note);
      await window.GitWeb.dialog({
        title: "标签同步未完成",
        body,
        actions: [{ label: "关闭", value: null }],
      });
    }

    function syncTagsTask() {
      let result = null;
      window.GitWeb.runTaskDialog({
        title: "同步标签",
        message: "正在同步本地和远程标签…",
        runningText: "正在同步本地和远程标签…",
        runningLabel: "同步中…",
        task: async () => { result = await post("/api/tags-sync", { repo }); },
        failTitle: "标签同步失败",
        failMessage: "没有同步全部标签。可在标签菜单切换为「也显示远程标签」查看各远程标签。",
        onSuccess: async () => {
          await refreshViews({ remoteTags: false });
          await afterTagSync(result);
        },
      });
    }

    function deleteSyncedTag(name, local, remoteNames) {
      const remotes = [...new Set(remoteNames || (local ? Object.keys(tagRemoteMap(name)) : []))]
        .filter(Boolean)
        .sort((a, b) => {
          if (a === "origin") return -1;
          if (b === "origin") return 1;
          return a.localeCompare(b);
        });
      if (!local && !remotes.length) return;
      const scope = local && remotes.length ? "本地和全部远程" : (local ? "本地" : "远程");
      window.GitWeb.runTaskDialog({
        title: "删除标签（本地和远程一起删）",
        message: `删除标签「${name}」（${scope}）？`,
        confirmLabel: "删除",
        runningText: "正在删除…",
        runningLabel: "删除中…",
        task: async ({ progress }) => {
          const failures = [];
          for (const remote of remotes) {
            progress(`正在删除 ${remote}…`);
            try {
              await post("/api/remote-tag-delete", { repo, remote, name });
              removeRemoteTagCache(remote, name);
            } catch (e) {
              failures.push(`${remote}：${e.message}`);
            }
          }
          if (failures.length) {
            renderSidebar();
            throw new Error(failures.join("；"));
          }
          if (local) await post("/api/tag-delete", { repo, name });
        },
        successToast: `已删除标签 ${name}`,
        failTitle: "删除标签没有全部完成",
        failMessage: "删除没有全部完成。可在标签菜单切回「也显示远程标签」关闭标签同步后再处理。",
        onSuccess: async () => {
          if (state.activeRef === "tag:" + name) state.activeRef = "";
          for (const remote of remotes) {
            if (state.activeRef === `rtag:${remote}/${name}`) state.activeRef = "";
          }
          await refreshViews({ remoteTags: false });
        },
      });
    }

    let sidebarRequest = 0;
    async function refreshSidebar() {
      const request = ++sidebarRequest;
      const local = ++localRequest;
      try {
        const [refs, stash] = await Promise.all([
          get("/api/branches", {
            repo,
            merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
          }),
          get("/api/stashes", { repo }),
        ]);
        if (destroyed || request !== sidebarRequest) return;
        root.querySelector(".git-sidebar").classList.remove("sidebar-error");
        state.refs = refs;
        if (local === localRequest) state.dirty = refs.dirty_count;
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
        if (destroyed || request !== sidebarRequest) return;
        root.querySelector(".git-sidebar").classList.add("sidebar-error");
        return false;
      }
      return true;
    }

    let metadataReads = 0;
    async function refreshMetadata() {
      if (destroyed) return false;
      metadataReads++;
      const [header, sidebar] = await Promise.allSettled([
        window.GitWeb.refreshRepo({sidebar:false}), refreshSidebar(),
      ]);
      metadataReads--;
      if (destroyed) return false;
      const error = [header, sidebar].find(r => r.status === "rejected");
      if (error || sidebar.value === false) {
        window.GitWeb.toast("仓库信息刷新失败" + (error ? "：" + error.reason.message : ""), "err",
          {label:"重新刷新", run:refreshMetadata});
        return false;
      }
      return sidebar.value === true && header.value === true;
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
          onCommitBusy: busy => {
            state.commitBusy = busy;
            $("git-push").disabled = busy || !currentInfo().remotes?.length;
          },
          onStatusStart: () => { ++localRequest; },
          onStatus: updateCounts,
          onChanged: refreshMetadata,
          onOpenHistory: (path) => openHistory(path),
          onViewCommit: async hash => {
            if (!await setTab("history", {path:"", refresh:false})) return;
            state.activeRef = "";
            historyPane.__focusRef(hash, hash.slice(0, 7));
          },
          onRetryPush: openPushDialog,
          onOpenFile: (path) => { if (opts.onOpenFile) opts.onOpenFile(path); },
          onRemoteFailed: () => { autoFetch(true); },
        });
        statusPane = el;
      } else if (tab === "history") {
        window.GitHistory.mount(el, repo, info, state.path, {
          onOpenStatus: () => setTab("status"),
          onOpenFile: (path) => { if (opts.onOpenFile) opts.onOpenFile(path); },
          onChanged: refreshSidebar,
          onTagRemote: (remote, name, removed) => {
            if (destroyed) return;
            if (removed) removeRemoteTagCache(remote, name);
            else addRemoteTagCache(remote, name, state.refs?.tags?.find(t => t.name === name));
            renderSidebar();
          },
          onClearRef: () => { state.activeRef = ""; renderSidebar(); },
          onPathChange: (path) => {
            state.path = path || "";
            if (window.GitWeb && GitWeb.setGitLocation) GitWeb.setGitLocation("history", state.path);
          },
        });
        historyPane = el;
      } else {
        window.GitStashView.mount(el, repo, info, {
          hashFor: ref => state.stashes.find(s => s.ref === ref)?.hash,
          onApply: applyStash,
          onDrop: dropStash,
        });
        stashPane = el;
      }
      state.panes[tab] = el;
      return el;
    }

    async function setTab(tab, options) {
      const o = options || {};
      if (!["status", "history", "stash"].includes(tab)) tab = "status";
      if (tab !== state.tab && state.tab === "status" && statusPane && statusPane.__leaveStatus) {
        const ok = await statusPane.__leaveStatus();
        if (!ok) return false;
      }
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
      if (!existed || o.refresh === false) return true;
      if (tab === "history" && historyPane) {
        if (historyPane.__setPath) historyPane.__setPath(state.path);
      } else if (tab === "status" && statusPane && statusPane.__refresh) {
        statusPane.__refresh();
      } else if (tab === "stash" && stashPane && stashPane.__refresh) {
        stashPane.__refresh();
      }
      return true;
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

    function selectRemoteTag(item) {
      state.activeRef = `rtag:${item.remote}/${item.name}`;
      state.path = "";
      setTab("history", { path: "", refresh: false });
      renderSidebar();
      if (item.sha && historyPane && historyPane.__focusRef) {
        historyPane.__focusRef(item.sha, `${item.remote}/${item.name}`);
      } else {
        window.GitWeb.toast(`远程标签 ${item.remote}/${item.name} 指向的提交还没抓到本地`, "err");
      }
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
        window.GitWeb.toast(`已关联 ${branch} → ${value}`);
      } catch (e) {
        window.GitWeb.toast("关联失败：" + e.message, "err");
        return;
      }
      await refreshMetadata();
    }

    async function checkoutBranch(branch) {
      if (!branch) return;
      if (!(await window.GitWeb.confirm("切换分支", `切换到分支 ${branch}？未保存的编辑可能受影响。`, { okLabel: "切换" }))) return;
      try {
        await post("/api/checkout", { repo, branch });
      } catch (e) {
        window.GitWeb.toast("切换失败：" + e.message, "err");
        return;
      }
      if (destroyed) return;
      window.GitWeb.toast("已切换到 " + branch);
      state.activeRef = "";
      state.path = "";
      window.GitWeb.setGitLocation?.(state.tab, "");
      historyPane?.__setPath?.("");
      await refreshViews({remoteTags:false, history:false});
    }

    async function fetchAndSync(remote, progress) {
      await post("/api/fetch", {repo, remote});
      if (state.tagMode !== "sync") return;
      progress("已抓取，正在更新分支和提交历史…");
      await Promise.allSettled([refreshMetadata(), historyPane?.__refreshQuiet?.()]);
      progress("已抓取，正在同步标签…");
      try {
        return await post("/api/tags-sync", {repo});
      } catch (e) {
        e.phase = "tags";
        await refreshTags();
        throw e;
      }
    }

    async function refreshTags() {
      if (destroyed) return;
      await Promise.allSettled([refreshSidebar(), historyPane?.__refreshQuiet?.()]);
    }

    function fetchRemote(remote) {
      let syncResult = null;
      window.GitWeb.runTaskDialog({
        title: "抓取",
        message: `从 ${remote} 抓取远程状态，只更新远程引用，不合并到本地分支。`,
        runningText: `正在从 ${remote} 抓取…`,
        runningLabel: "抓取中…",
        task: async ({ progress }) => {
          syncResult = await fetchAndSync(remote, progress);
        },
        successToast: "已抓取 " + remote,
        failTitle: (e) => e.phase === "tags" ? "标签同步失败" : "抓取失败",
        failMessage: (e) => e.phase === "tags"
          ? "远程状态已抓取，但标签没有全部同步。可在标签菜单切换为「也显示远程标签」。"
          : `没有抓到 ${remote} 的最新状态。`,
        onSuccess: async () => {
          if (syncResult) await refreshTags();
          else await refreshViews();
          if (syncResult) await afterTagSync(syncResult);
        },
      });
    }

    async function refreshViews(options) {
      if (destroyed) return;
      const o = options || {};
      const results = await Promise.allSettled([
        refreshMetadata(), statusPane?.__refresh?.(),
        o.history !== false && historyPane?.__refresh?.(),
        stashPane?.__refresh?.(), window.GitWeb.refreshWorktree?.(),
      ]);
      if (destroyed) return;
      const failed = results.find(r => r.status === "rejected");
      if (failed) window.GitWeb.toast("部分视图刷新失败：" + failed.reason.message, "err");
      if (o.remoteTags !== false && state.tagMode === "all") loadRemoteTags();
      return !failed && results[0].value === true;
    }

    function updateCounts(st) {
      const paths = new Set(st.conflicts);
      for (const f of st.staged) paths.add(f.path);
      for (const f of st.unstaged) paths.add(f.path);
      if (state.dirty !== paths.size) {
        state.dirty = paths.size;
        renderNavCounts();
      }
      if (!state.refs || state.refs.current !== st.branch || st.detached) return;
      const item = state.refs.local.find(b => b.name === st.branch);
      if (!item || (item.ahead === st.ahead && item.behind === st.behind)) return;
      item.ahead = st.ahead;
      item.behind = st.behind;
      const badges = $("side-branches").querySelector(".current .ref-badges");
      if (badges) badges.innerHTML = refBadges("branch", item);
    }

    // 只读本地 Git，独立于网络抓取；同一时刻最多一个定时查询。
    async function checkLocal() {
      clearTimeout(localTimer);
      if (destroyed) return;
      const started = Date.now();
      try {
        if (document.hidden || root.classList.contains("hidden")) return;
        const token = ++localRequest;
        const st = await get("/api/status", {repo, merge_moves:GitWeb.mergeMoves() ? 1 : 0});
        if (destroyed || token !== localRequest || document.hidden || root.classList.contains("hidden")) return;
        updateCounts(st);
        const current = currentInfo();
        const changed = current.branch !== st.branch || current.detached !== st.detached ||
          current.ahead !== st.ahead || current.behind !== st.behind || current.dirty_count !== state.dirty ||
          current.upstream !== st.upstream;
        if (state.tab === "status") statusPane?.__applyStatus?.(st);
        // A background poll must not supersede the header request that a
        // foreground fetch is waiting for before it starts tag sync.
        if (changed && !metadataReads) await refreshMetadata();
      } catch (e) {
        console.debug("[git-web] 本地状态检查失败", e);
      } finally {
        if (!destroyed) localTimer = setTimeout(checkLocal, Math.max(3000, (Date.now() - started) * 5));
      }
    }

    const AUTO_FETCH_MIN_MS = 30 * 1000;

    function modalOpen() {
      const mask = document.getElementById("modal-mask");
      return !!(mask && mask.classList.contains("show"));
    }

    async function refreshAfterFetch() {
      if (destroyed) return;
      try { await window.GitWeb.refreshRepo(); } catch (e) { /* repo may be gone */ }
      if (destroyed) return;
      if (historyPane && historyPane.__refreshQuiet) {
        try { await historyPane.__refreshQuiet(); } catch (e) { /* silent */ }
      }
    }

    // Silent, read-only fetch used by page activation, window focus and failed
    // push/pull. It never opens a dialog and never triggers tag sync.
    function autoFetch(force) {
      if (destroyed) return Promise.resolve(false);
      if (!(currentInfo().remotes || []).length) return Promise.resolve(false);
      if (!force && Date.now() - (state.autoFetchAt || 0) < AUTO_FETCH_MIN_MS) {
        return Promise.resolve(false);
      }
      if (state.autoFetching) {
        if (force) state.autoFetchQueued = true;
        return Promise.resolve(false);
      }
      const remote = trackingRemote();
      if (!remote) return Promise.resolve(false);
      state.autoFetching = true;
      state.autoFetchAt = Date.now();
      return post("/api/fetch", { repo, remote, automatic:true, force })
        .then(async () => {
          if (!destroyed) await refreshAfterFetch();
          return true;
        })
        .catch((e) => {
          console.debug("[git-web] 自动抓取失败", e);
          return false;
        })
        .finally(() => {
          state.autoFetching = false;
          if (state.autoFetchQueued) {
            state.autoFetchQueued = false;
            setTimeout(() => autoFetch(true), 0);
          }
        });
    }

    function onActivate() {
      if (destroyed || root.classList.contains("hidden") || modalOpen()) return;
      autoFetch(false);
    }

    function onForeground() {
      if (destroyed || document.visibilityState !== "visible") return;
      if (root.classList.contains("hidden") || modalOpen()) return;
      clearTimeout(foregroundTimer);
      foregroundTimer = setTimeout(() => {
        foregroundTimer = null;
        autoFetch(false);
      }, 250);
    }

    window.addEventListener("focus", onForeground);
    document.addEventListener("visibilitychange", onForeground);

    function readAutoFetch() {
      try {
        const enabled = localStorage.getItem(AUTO_FETCH_ENABLED) !== "0";
        const raw = Number(localStorage.getItem(AUTO_FETCH_MINUTES));
        const minutes = AUTO_FETCH_PRESETS.includes(raw) ? raw : 1;
        return { enabled, minutes };
      } catch (e) {
        return { enabled: false, minutes: 10 };
      }
    }

    function writeAutoFetch(enabled, minutes) {
      try {
        GitShared.set(AUTO_FETCH_ENABLED, enabled ? "1" : "0");
        GitShared.set(AUTO_FETCH_MINUTES, String(AUTO_FETCH_PRESETS.includes(minutes) ? minutes : 1));
      } catch (e) { /* storage may be unavailable */ }
    }

    function updateSettingsTitle() {
      const btn = $("git-settings");
      if (!btn) return;
      const cfg = readAutoFetch();
      btn.title = cfg.enabled
        ? `Git 管理设置（定时抓取：每 ${cfg.minutes} 分钟）`
        : "Git 管理设置";
    }

    function restartAutoFetchTimer() {
      clearInterval(autoFetchTimer);
      autoFetchTimer = null;
      const cfg = readAutoFetch();
      updateSettingsTitle();
      if (!cfg.enabled || destroyed) return;
      autoFetchTimer = setInterval(() => {
        if (destroyed || document.visibilityState !== "visible") return;
        if (root.classList.contains("hidden") || modalOpen()) return;
        autoFetch(false);
      }, cfg.minutes * 60 * 1000);
    }

    async function openGitSettings() {
      const cfg = readAutoFetch();
      let selected = cfg.minutes;
      const body = document.createElement("div");
      body.className = "git-settings";
      const row = document.createElement("label");
      row.className = "git-settings-row";
      const enabled = document.createElement("input");
      enabled.type = "checkbox";
      enabled.checked = cfg.enabled;
      const rowText = document.createElement("span");
      rowText.textContent = "定时抓取";
      row.append(enabled, rowText);
      const presets = document.createElement("div");
      presets.className = "git-settings-presets";
      const presetButtons = [];
      for (const minutes of AUTO_FETCH_PRESETS) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "btn small" + (minutes === selected ? " on" : "");
        button.textContent = `${minutes} 分钟`;
        button.onclick = () => {
          selected = minutes;
          for (const item of presetButtons) item.classList.toggle("on", item === button);
        };
        presetButtons.push(button);
        presets.appendChild(button);
      }
      const note = document.createElement("div");
      note.className = "git-settings-note";
      note.textContent = "只在 Git 管理页可见时生效；切走暂停。只抓远程引用，不合并、不改工作区，也不会刷新远程标签。";
      body.append(row, presets, note);
      const result = await window.GitWeb.dialog({
        title: "Git 管理设置",
        body,
        actions: [
          { label: "取消", value: null },
          {
            label: "保存",
            kind: "primary",
            getValue: () => ({ enabled: enabled.checked, minutes: selected }),
          },
        ],
      });
      if (!result) return;
      writeAutoFetch(result.enabled, result.minutes);
      restartAutoFetchTimer();
      window.GitWeb.toast(result.enabled ? `定时抓取：每 ${result.minutes} 分钟` : "定时抓取已关闭");
      if (result.enabled) autoFetch(false);
    }

    async function refreshAll() {
      const remote = trackingRemote();
      if (!remote) {
        if (await refreshViews()) window.GitWeb.toast("已刷新本地状态");
        return;
      }
      let syncResult = null;
      window.GitWeb.runTaskDialog({
        title: "刷新",
        message: `从 ${remote} 抓取最新远程状态，然后刷新文件状态、提交图、分支和贮藏。抓取不会合并到本地分支。`,
        runningText: `正在从 ${remote} 抓取并刷新…`,
        runningLabel: "刷新中…",
        task: async ({ progress }) => {
          syncResult = await fetchAndSync(remote, progress);
        },
        successToast: "已刷新",
        failTitle: (e) => e.phase === "tags" ? "标签同步失败" : "刷新失败",
        failMessage: (e) => e.phase === "tags"
          ? "远程状态已刷新，但标签没有全部同步。可在标签菜单切换为「也显示远程标签」。"
          : `没有从 ${remote} 抓到最新状态，界面保持原样。`,
        onSuccess: async () => {
          await refreshViews();
          if (syncResult) await afterTagSync(syncResult);
        },
      });
    }

    async function deleteBranch(name) {
      if (!(await window.GitWeb.confirm(
        "删除分支",
        `删除本地分支 ${name}？\n\n只删除分支引用，不删除提交；必要时可通过 git reflog 找回。`,
        { okLabel: "删除", danger: true },
      ))) return;
      try {
        await post("/api/branch-delete", { repo, name });
      } catch (e) {
        if (e.code !== "branch_not_merged") {
          window.GitWeb.toast("删除失败：" + e.message, "err");
          return;
        }
        if (!(await window.GitWeb.confirm(
          "分支未合并",
          `分支 ${name} 还有未合并到当前分支的提交。\n\n强制删除会丢失这些提交的引用；确定继续？`,
          { okLabel: "强制删除", danger: true },
        ))) return;
        try {
          await post("/api/branch-delete", { repo, name, force: true });
        } catch (err) {
          window.GitWeb.toast("删除失败：" + err.message, "err");
          return;
        }
      }
      if (state.activeRef === "branch:" + name) state.activeRef = "";
      await refreshViews({ remoteTags: false });
      window.GitWeb.toast("已删除分支 " + name);
    }

    function tagRemoteMap(name) {
      const out = {};
      for (const [remote, data] of Object.entries(state.remoteTags || {})) {
        const entry = data && data.tags && data.tags[name];
        if (entry) out[remote] = entry;
      }
      return out;
    }

    function addRemoteTagCache(remote, name, localTag) {
      if (!remote || !name) return;
      cancelRemoteTagLoad();
      if (!state.remoteTags[remote]) state.remoteTags[remote] = { tags: {} };
      if (!state.remoteTags[remote].tags) state.remoteTags[remote].tags = {};
      state.remoteTags[remote].tags[name] = {
        sha: (localTag && localTag.sha) || "",
        commit: (localTag && (localTag.object_sha || localTag.sha)) || "",
        commit_time: localTag?.commit_time,
      };
      state.remoteTagsLoaded = true;
    }

    function removeRemoteTagCache(remote, name) {
      cancelRemoteTagLoad();
      const data = state.remoteTags[remote];
      if (data && data.tags) delete data.tags[name];
    }

    function cancelRemoteTagLoad() {
      if (!state.remoteTagsLoading) return;
      state.tagToken++;
      state.remoteTagsLoading = false;
    }

    function dialogCheck(text, checked, value, type) {
      const row = document.createElement("label");
      row.className = "dialog-check";
      const input = document.createElement("input");
      input.type = type || "checkbox";
      input.checked = !!checked;
      input.value = value;
      const span = document.createElement("span");
      span.textContent = text;
      row.append(input, span);
      return { row, input };
    }

    async function showTagDetail(name) {
      try {
        const data = await get("/api/tag-detail", { repo, name });
        const body = document.createElement("div");
        body.className = "tag-detail";
        if (data.annotated) {
          const message = document.createElement("div");
          message.className = "tag-detail-msg";
          message.textContent = data.message || "（空说明）";
          body.appendChild(message);
          if (data.tagger || data.date) {
            const meta = document.createElement("div");
            meta.className = "dialog-note";
            const when = data.date ? data.date.replace("T", " ").slice(0, 16) : "";
            meta.textContent = [data.tagger, when].filter(Boolean).join(" · ");
            body.appendChild(meta);
          }
        } else {
          const note = document.createElement("div");
          note.className = "dialog-note";
          note.textContent = "这是轻量标签：只是一个指向提交的名字，没有说明。需要备注时请新建附注标签。";
          body.appendChild(note);
        }
        await window.GitWeb.dialog({
          title: `标签 ${name}`,
          body,
          actions: [{ label: "关闭", value: null }],
        });
      } catch (e) {
        window.GitWeb.toast("读取标签说明失败：" + e.message, "err");
      }
    }

    async function editTag(item) {
      const isRemote = !!item.isRemote;
      const scope = isRemote ? "remote" : (state.tagMode === "sync" ? "sync" : "local");
      const cacheKey = isRemote ? `${item.remote}/${item.name}` : "";
      let detail = isRemote ? (state.remoteTagDetails[cacheKey] || null) : null;
      const needsRemoteLoad = isRemote && !detail;
      if (!isRemote) {
        try {
          detail = await get("/api/tag-detail", { repo, name: item.name });
        } catch (e) {
          window.GitWeb.toast("读取标签失败：" + e.message, "err");
          return;
        }
      } else if (!detail) {
        detail = { message: "", annotated: false, sha: "", commit: "" };
      }
      const body = document.createElement("div");
      body.className = "dialog-fields";
      const nameField = document.createElement("label");
      nameField.className = "dialog-field";
      const nameLabel = document.createElement("span");
      nameLabel.textContent = "标签名";
      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.value = item.name;
      nameField.append(nameLabel, nameInput);
      const msgField = document.createElement("label");
      msgField.className = "dialog-field";
      const msgLabel = document.createElement("span");
      msgLabel.textContent = "说明（可选）";
      const msgInput = document.createElement("textarea");
      msgInput.rows = 5;
      msgInput.value = detail.message || "";
      msgField.append(msgLabel, msgInput);
      const baseNote = scope === "remote"
        ? `只修改 ${item.remote} 上的这个标签，本地和其他远程不变。改名时先创建新标签，全部成功后再删除旧标签。`
        : scope === "sync"
          ? "修改本地和所有拥有这个标签的远程。改名时先创建新标签，全部成功后再删除旧标签；失败会尽量回滚。"
          : "只修改本地标签，远程标签不变。清空说明会变成轻量标签。";
      const note = document.createElement("div");
      note.className = "dialog-note";
      note.textContent = baseNote;
      let loadingSpin = null;
      if (needsRemoteLoad) {
        msgInput.disabled = true;
        msgInput.placeholder = "正在读取远程标签说明…";
        note.replaceChildren();
        loadingSpin = document.createElement("span");
        loadingSpin.className = "task-spinner";
        note.append(loadingSpin, document.createTextNode("正在读取远程标签说明…"));
      }
      const error = document.createElement("div");
      error.className = "dialog-note push-error";
      error.hidden = true;
      body.append(nameField, msgField, note, error);
      const dialogPromise = window.GitWeb.dialog({
        title: scope === "remote" ? `编辑远程标签 ${item.remote}/${item.name}`
          : scope === "sync" ? "编辑标签（本地和全部远程）" : "编辑标签",
        body,
        actions: [
          { label: "取消", value: null },
          {
            label: "保存",
            kind: "primary",
            getValue: () => {
              const name = nameInput.value.trim();
              if (!name) {
                error.textContent = "请输入标签名";
                error.hidden = false;
                nameInput.focus();
                return undefined;
              }
              return { name, message: msgInput.value.trim() };
            },
          },
        ],
      });
      if (needsRemoteLoad) {
        const primary = document.querySelector("#modal-box .modal-actions .btn.primary");
        if (primary) primary.disabled = true;
        get("/api/remote-tag-detail", { repo, remote: item.remote, name: item.name })
          .then((loaded) => {
            if (!body.isConnected) return;
            detail = loaded;
            state.remoteTagDetails[cacheKey] = loaded;
            if (loadingSpin) loadingSpin.remove();
            msgInput.disabled = false;
            msgInput.placeholder = "";
            msgInput.value = loaded.message || "";
            note.textContent = baseNote;
            if (primary) primary.disabled = false;
          })
          .catch((e) => {
            if (!body.isConnected) return;
            if (loadingSpin) loadingSpin.remove();
            note.textContent = "读取远程标签说明失败：" + e.message;
            error.textContent = "可以取消后重试。";
            error.hidden = false;
            if (primary) primary.disabled = true;
          });
      }
      const result = await dialogPromise;
      if (!result) return;
      if (result.name === item.name && result.message === (detail.message || "")) return;

      if (scope === "local") {
        try {
          await post("/api/tag-edit", {
            repo, name: item.name, new_name: result.name, message: result.message,
          });
        } catch (e) {
          window.GitWeb.toast("修改标签失败：" + e.message, "err");
          return;
        }
        if (state.activeRef === "tag:" + item.name) state.activeRef = "";
        await refreshViews({ remoteTags: false });
        window.GitWeb.toast(result.name === item.name
          ? `已更新标签 ${result.name}`
          : `已重命名标签 ${item.name} → ${result.name}`);
        return;
      }

      let out = null;
      window.GitWeb.runTaskDialog({
        title: scope === "remote" ? "编辑远程标签" : "编辑标签（本地和全部远程）",
        message: scope === "remote"
          ? `只修改 ${item.remote} 上的标签 ${item.name}。改名时先创建新标签，成功后再删除旧标签。`
          : `修改本地和所有拥有 ${item.name} 的远程。改名时先创建新标签，全部成功后再删除旧标签。`,
        runningText: "正在编辑标签…",
        runningLabel: "编辑中…",
        task: async () => {
          if (scope === "remote") {
            const remoteInfo = state.remoteTags[item.remote] && state.remoteTags[item.remote].tags;
            const expected = (remoteInfo && remoteInfo[item.name] && remoteInfo[item.name].sha)
              || detail.sha || "";
            out = await post("/api/tag-edit-remote", {
              repo, remote: item.remote, name: item.name,
              new_name: result.name, message: result.message, expected_sha: expected,
            });
          } else {
            out = await post("/api/tag-edit-sync", {
              repo, name: item.name, new_name: result.name, message: result.message,
            });
          }
        },
        failTitle: (e) => e.code === "tag_edit_partial" ? "标签编辑没有全部完成" : "编辑标签失败",
        failMessage: (e) => e.code === "tag_edit_partial"
          ? "部分远程没有完成，详细结果见下方。"
          : "标签没有修改完成。",
        onSuccess: async () => {
          if (state.activeRef === "tag:" + item.name) state.activeRef = "";
          if (state.activeRef === `rtag:${item.remote || ""}/${item.name}`) state.activeRef = "";
          if (out) {
            state.remoteTagDetails = {};
            const data = { sha: out.sha, object_sha: out.commit };
            if (scope === "remote") {
              removeRemoteTagCache(item.remote, item.name);
              addRemoteTagCache(item.remote, out.name, data);
            } else {
              const remaining = new Set((out.old_remaining || []).map((x) => x.remote));
              for (const remote of out.remotes || []) {
                if (!remaining.has(remote)) removeRemoteTagCache(remote, item.name);
                addRemoteTagCache(remote, out.name, data);
              }
            }
          }
          renderSidebar();
          await refreshViews({ remoteTags: false });
          if (out) {
            window.GitWeb.toast(out.renamed
              ? `已把标签 ${item.name} 改为 ${out.name}`
              : `已更新标签 ${out.name}`);
          }
          if (out && out.old_remaining && out.old_remaining.length) {
            window.GitWeb.toast(
              "旧标签没有从全部远程删除：" + out.old_remaining.map((x) => x.remote).join("、"),
              "err",
            );
          }
          if (out && out.local_delete_error) {
            window.GitWeb.toast("本地旧标签没有删除：" + out.local_delete_error, "err");
          }
        },
      });
    }

    async function deleteTagDialog(name, local, remoteNames) {
      if (state.tagMode === "sync") {
        if (local && !state.remoteTagsLoaded) {
          await loadRemoteTags();
          if (!state.remoteTagsLoaded) {
            window.GitWeb.toast("远程标签没有加载成功，先切到「也显示远程标签」刷新后再删", "err");
            return;
          }
        }
        deleteSyncedTag(name, local, remoteNames);
        return;
      }
      const remotes = (local ? Object.keys(tagRemoteMap(name)) : (remoteNames || []))
        .filter(Boolean)
        .sort((a, b) => {
          if (a === "origin") return -1;
          if (b === "origin") return 1;
          return a.localeCompare(b);
        });
      const hasLocal = !!local;
      const hasRemote = remotes.length > 0;
      if (!hasLocal && !hasRemote) return;
      const body = document.createElement("div");
      body.className = "dialog-fields";
      const head = document.createElement("p");
      head.className = "dialog-text";
      head.append("删除标签 ");
      const tagName = document.createElement("span");
      tagName.className = "dialog-tag-name";
      tagName.textContent = `「${name}」`;
      head.appendChild(tagName);
      body.appendChild(head);

      const group = "tag-delete-" + Date.now();
      const defaultMode = hasLocal ? "local" : "remote";
      const modes = [
        { value: "local", label: "仅删除本地标签", enabled: hasLocal },
        { value: "remote", label: "仅删除远程标签", enabled: hasRemote },
        { value: "both", label: "同时删除本地和远程", enabled: hasLocal && hasRemote },
      ];
      const modeInputs = [];
      for (const mode of modes) {
        const { row, input } = dialogCheck(
          mode.label, mode.value === defaultMode, mode.value, "radio",
        );
        input.name = group;
        input.disabled = !mode.enabled;
        if (!mode.enabled) row.classList.add("disabled");
        modeInputs.push(input);
        body.appendChild(row);
      }

      const remoteBox = document.createElement("div");
      remoteBox.className = "dialog-fields tag-delete-remotes";
      const remoteChecks = [];
      for (const remote of remotes) {
        const { row, input } = dialogCheck(remote, true, remote);
        remoteBox.appendChild(row);
        remoteChecks.push(input);
      }
      body.appendChild(remoteBox);
      const error = document.createElement("div");
      error.className = "dialog-note push-error";
      error.hidden = true;
      body.appendChild(error);

      const currentMode = () => (modeInputs.find((i) => i.checked) || modeInputs[0]).value;
      const updateRemoteBox = () => {
        const mode = currentMode();
        remoteBox.classList.toggle("hidden", !hasRemote || (mode !== "remote" && mode !== "both"));
        error.hidden = true;
      };
      for (const input of modeInputs) input.onchange = updateRemoteBox;
      updateRemoteBox();

      const result = await window.GitWeb.dialog({
        title: "删除标签",
        body,
        actions: [
          { label: "取消", value: null },
          {
            label: "删除",
            kind: "danger",
            getValue: () => {
              const mode = currentMode();
              if (mode !== "remote" && mode !== "both") {
                return { mode, remotes: [] };
              }
              const selected = remoteChecks.filter((c) => c.checked).map((c) => c.value);
              if (!selected.length) {
                error.textContent = "至少选择一个远程";
                error.hidden = false;
                return undefined;
              }
              return { mode, remotes: selected };
            },
          },
        ],
      });
      if (!result) return;

      const clearActive = () => {
        if (state.activeRef === "tag:" + name && result.mode !== "remote") {
          state.activeRef = "";
        }
        for (const remote of result.remotes || []) {
          if (state.activeRef === `rtag:${remote}/${name}`) state.activeRef = "";
        }
      };

      if (result.mode === "local") {
        try {
          await post("/api/tag-delete", { repo, name });
        } catch (e) {
          window.GitWeb.toast("删除本地标签失败：" + e.message, "err");
          return;
        }
        clearActive();
        await refreshViews({ remoteTags: false });
        window.GitWeb.toast(`已删除本地标签 ${name}`);
        return;
      }

      window.GitWeb.runTaskDialog({
        title: "删除标签",
        message: `删除标签「${name}」…`,
        runningText: "正在删除远程标签…",
        runningLabel: "删除中…",
        task: async ({ progress }) => {
          const failures = [];
          for (const remote of result.remotes) {
            progress(`正在删除 ${remote}…`);
            try {
              await post("/api/remote-tag-delete", { repo, remote, name });
              removeRemoteTagCache(remote, name);
            } catch (e) {
              failures.push(`${remote}：${e.message}`);
            }
          }
          if (failures.length) {
            renderSidebar();
            const error = new Error(failures.join("；"));
            error.phase = "remote";
            throw error;
          }
          if (result.mode === "both") {
            try {
              await post("/api/tag-delete", { repo, name });
            } catch (e) {
              renderSidebar();
              e.phase = "local";
              throw e;
            }
          }
        },
        successToast: result.mode === "both"
          ? `已删除本地和远程标签 ${name}`
          : `已删除远程标签 ${name}`,
        failTitle: (e) => e.phase === "local" ? "本地标签删除失败" : "远程标签删除失败",
        failMessage: (e) => e.phase === "local"
          ? "远程标签已删除，但本地标签没有删除。"
          : (result.mode === "both"
            ? "远程标签没有全部删除，本地标签保持不变。"
            : "远程标签没有全部删除。"),
        onSuccess: async () => {
          clearActive();
          await refreshViews({ remoteTags: false });
        },
      });
    }

    function pushTagTo(remotes, name) {
      const list = (remotes || []).filter(Boolean);
      if (!list.length) return;
      const target = list.join("、");
      const localTag = (state.refs && state.refs.tags || []).find((t) => t.name === name) || {};
      window.GitWeb.runTaskDialog({
        title: "推送标签",
        message: `把标签 ${name} 推送到 ${target}？`,
        confirmLabel: "推送",
        runningText: `正在推送标签 ${name}…`,
        runningLabel: "推送中…",
        task: async ({ progress }) => {
          const failures = [];
          for (const remote of list) {
            if (list.length > 1) progress(`正在推送到 ${remote}…`);
            try {
              await post("/api/tag-push", { repo, remote, name });
              addRemoteTagCache(remote, name, localTag);
              renderSidebar();
            } catch (e) {
              failures.push(`${remote}：${e.message}`);
            }
          }
          if (failures.length) {
            renderSidebar();
            throw new Error(failures.join("；"));
          }
        },
        successToast: `已推送标签 ${name}`,
        failTitle: "推送标签失败",
        failMessage: `标签 ${name} 没有推送到全部远程。`,
        onSuccess: async () => {
          renderSidebar();
          await refreshViews({ remoteTags: false });
        },
      });
    }

    async function pushTag(name) {
      const remotes = (currentInfo().remotes || []).slice();
      if (!remotes.length) {
        window.GitWeb.toast("没有配置远程", "err");
        return;
      }
      if (!state.remoteTagsLoaded) {
        window.GitWeb.toast("正在读取远程标签…");
        await loadRemoteTags();
      }
      if (remotes.length === 1) {
        pushTagTo(remotes, name);
        return;
      }
      const known = tagRemoteMap(name);
      const localTag = (state.refs && state.refs.tags || []).find((t) => t.name === name);
      const localSha = localTag && localTag.object_sha;
      const body = document.createElement("div");
      body.className = "dialog-fields";
      const head = document.createElement("p");
      head.className = "dialog-text";
      head.textContent = `把本地标签 ${name} 推送到哪些远程？`;
      body.appendChild(head);
      const checks = [];
      const missing = remotes.filter((remote) => !known[remote]);
      const preferred = remotes.includes("origin") ? "origin" : remotes[0];
      const checked = new Set(missing.length ? missing : [preferred]);
      for (const remote of remotes) {
        const entry = known[remote];
        let label = remote;
        if (entry) {
          const diverged = localSha && entry.sha && entry.sha !== localSha;
          label += diverged ? "（已有，指向不同对象）" : "（已有）";
        } else {
          label += "（没有）";
        }
        const { row, input } = dialogCheck(label, checked.has(remote), remote);
        body.appendChild(row);
        checks.push(input);
      }
      const error = document.createElement("div");
      error.className = "dialog-note push-error";
      error.hidden = true;
      body.appendChild(error);
      const note = document.createElement("div");
      note.className = "dialog-note";
      note.textContent = "推送标签只发标签对象；既有的不同标签需要先删除远程标签。";
      body.appendChild(note);
      const result = await window.GitWeb.dialog({
        title: "推送到远程",
        body,
        actions: [
          { label: "取消", value: null },
          {
            label: "推送",
            kind: "primary",
            getValue: () => {
              const selected = checks.filter((c) => c.checked).map((c) => c.value);
              if (!selected.length) {
                error.textContent = "至少选择一个远程";
                error.hidden = false;
                return undefined;
              }
              return { remotes: selected };
            },
          },
        ],
      });
      if (!result) return;
      pushTagTo(result.remotes, name);
    }

    function fetchTag(remote, name) {
      window.GitWeb.runTaskDialog({
        title: "抓取标签",
        message: `从 ${remote} 抓取标签 ${name} 到本地？`,
        confirmLabel: "抓取",
        runningText: `正在从 ${remote} 抓取标签 ${name}…`,
        runningLabel: "抓取中…",
        task: () => post("/api/tag-fetch", { repo, remote, name }),
        successToast: `已抓取 ${remote}/${name}`,
        failTitle: "抓取标签失败",
        failMessage: `没有从 ${remote} 抓到标签 ${name}。`,
        onSuccess: () => refreshViews({ remoteTags: false }),
      });
    }

    function deleteRemoteBranch(remote, branch) {
      window.GitWeb.runTaskDialog({
        title: "删除远程分支",
        message: `从 ${remote} 删除分支 ${branch}？\n\n这会改动远程仓库，其他协作者也会受影响。`,
        confirmLabel: "删除",
        runningText: `正在从 ${remote} 删除分支 ${branch}…`,
        runningLabel: "删除中…",
        task: () => post("/api/remote-branch-delete", { repo, remote, branch }),
        successToast: `已删除 ${remote}/${branch}`,
        failTitle: "删除远程分支失败",
        failMessage: `没有删除 ${remote}/${branch}，远程状态没有改变。`,
        onSuccess: async () => {
          if (state.activeRef === "remote:" + remote + "/" + branch) state.activeRef = "";
          await refreshViews({ remoteTags: false });
        },
      });
    }

    function pullAction() {
      const remotes = currentInfo().remotes || [];
      if (!remotes.length) return;
      const remote = remotes.includes("origin") ? "origin" : remotes[0];
      const branch = currentInfo().branch || "当前分支";
      const target = currentInfo().upstream || `${remote}/${branch}`;
      window.GitWeb.runTaskDialog({
        title: "拉取",
        message: `从 ${target} 拉取到本地 ${branch}？`,
        confirmLabel: "拉取",
        runningText: `正在从 ${target} 拉取到本地 ${branch}…`,
        runningLabel: "拉取中…",
        task: async () => {
          try {
            await post("/api/pull", { repo, remote, branch });
          } catch (e) {
            autoFetch(true);
            throw e;
          }
        },
        successToast: "拉取成功",
        failTitle: (e) => e.code === "pull_diverged" ? "本地与远端已分叉" : "拉取失败",
        failMessage: `没有从 ${target} 拉取到本地 ${branch}。`,
        onSuccess: () => refreshViews({ remoteTags: false }),
      });
    }

    async function openPushDialog() {
      const info = currentInfo();
      const remotes = info.remotes || [];
      const remotesByLen = remotes.slice().sort((a, b) => b.length - a.length);
      if (!remotes.length) return;
      if (info.detached) {
        window.GitWeb.toast("当前不在分支上，不能推送", "err");
        return;
      }
      const branch = info.branch;
      const upstream = info.upstream || "";
      const upstreamRemote = remotesByLen.find((r) => upstream.startsWith(r + "/")) || "";
      const upstreamBranch = upstreamRemote ? upstream.slice(upstreamRemote.length + 1) : "";
      const branchesOf = (remote) => (state.refs && state.refs.remote || [])
        .map((r) => r.name)
        .filter((name) => name.startsWith(remote + "/") && !name.endsWith("/HEAD"))
        .map((name) => name.slice(remote.length + 1));

      const body = document.createElement("div");
      body.className = "dialog-fields";
      const remoteField = document.createElement("label");
      remoteField.className = "dialog-field";
      const remoteLabel = document.createElement("span");
      remoteLabel.textContent = "远程";
      const remoteSelect = document.createElement("select");
      for (const r of remotes) {
        const opt = document.createElement("option");
        opt.value = r;
        opt.textContent = r;
        remoteSelect.appendChild(opt);
      }
      remoteSelect.value = (upstreamRemote && remotes.includes(upstreamRemote))
        ? upstreamRemote
        : (remotes.includes("origin") ? "origin" : remotes[0]);
      remoteField.append(remoteLabel, remoteSelect);

      const destField = document.createElement("label");
      destField.className = "dialog-field";
      const destLabel = document.createElement("span");
      destLabel.textContent = "推送到远程分支";
      const destSelect = document.createElement("select");
      destField.append(destLabel, destSelect);

      const newField = document.createElement("label");
      newField.className = "dialog-field";
      const newLabel = document.createElement("span");
      newLabel.textContent = "新分支名";
      const newInput = document.createElement("input");
      newInput.type = "text";
      newInput.placeholder = "例如 feature/login";
      newField.append(newLabel, newInput);

      const note = document.createElement("div");
      note.className = "dialog-note";
      const tagNote = document.createElement("div");
      tagNote.className = "dialog-note";
      tagNote.textContent = "只推送这个分支，不会推送本地标签。";
      const error = document.createElement("div");
      error.className = "dialog-note push-error";
      error.hidden = true;
      if (remotes.length > 1) body.appendChild(remoteField);
      body.append(destField, newField, note, tagNote, error);

      const isNew = () => destSelect.value === "__new__";
      const targetBranch = () => (isNew() ? newInput.value.trim() : destSelect.value);
      const updateNote = () => {
        error.hidden = true;
        const dest = targetBranch();
        const remote = remoteSelect.value;
        if (!dest) {
          note.textContent = `本地 ${branch} → ${remote}/（待填写）`;
          return;
        }
        note.textContent = `本地 ${branch} → ${remote}/${dest}`;
        const tracked = upstreamRemote ? `${upstreamRemote}/${upstreamBranch}` : "";
        if (dest !== branch || (tracked && tracked !== `${remote}/${dest}`)) {
          note.textContent += `；推送后 ${branch} 将跟踪 ${remote}/${dest}`;
        }
        if (dest === "main" && branch !== "main") note.textContent += "。目标是 main，请确认";
      };
      const updateNewField = () => {
        newField.classList.toggle("hidden", !isNew());
        if (isNew() && !newInput.value.trim()) newInput.value = branch;
        updateNote();
      };
      const fillDest = () => {
        const remote = remoteSelect.value;
        const branches = branchesOf(remote);
        destSelect.replaceChildren();
        for (const name of branches) {
          const opt = document.createElement("option");
          opt.value = name;
          opt.textContent = name;
          destSelect.appendChild(opt);
        }
        const newOpt = document.createElement("option");
        newOpt.value = "__new__";
        newOpt.textContent = "新建远程分支…";
        destSelect.appendChild(newOpt);
        const preferred = remote === upstreamRemote && branches.includes(upstreamBranch)
          ? upstreamBranch
          : (branches.includes(branch) ? branch : "__new__");
        destSelect.value = preferred;
        updateNewField();
      };
      remoteSelect.onchange = () => {
        newInput.value = "";
        fillDest();
      };
      destSelect.onchange = updateNewField;
      newInput.oninput = updateNote;
      fillDest();

      const result = await window.GitWeb.dialog({
        title: "推送",
        body,
        actions: [
          { label: "取消", value: null },
          {
            label: "推送",
            kind: "primary",
            getValue: () => {
              const dest = targetBranch();
              if (!dest) {
                error.textContent = "请输入远程分支名";
                error.hidden = false;
                newInput.focus();
                return undefined;
              }
              return { remote: remoteSelect.value, dest };
            },
          },
        ],
      });
      if (!result) return;
      const target = `${result.remote}/${result.dest}`;
      window.GitWeb.runTaskDialog({
        title: "推送",
        message: `把本地 ${branch} 推送到 ${target}`,
        runningText: `正在把本地 ${branch} 推送到 ${target}…`,
        runningLabel: "推送中…",
        task: async () => {
          try {
            await post("/api/push", {
              repo, remote: result.remote, branch, dest: result.dest,
            });
          } catch (e) {
            autoFetch(true);
            throw e;
          }
        },
        successToast: `已推送到 ${target}`,
        failTitle: (e) => e.code === "push_rejected" ? "远端有新提交，推送被拒绝" : "推送失败",
        failMessage: `没有把 ${branch} 推送到 ${target}。`,
        failActions: (e) => e.code === "push_rejected" ? [{
          label: "查看分叉",
          kind: "primary",
          onClick: () => {
            window.GitWeb.hideModal(true);
            setTab("history", { path: "" });
          },
        }] : null,
        onSuccess: () => refreshViews({ remoteTags: false }),
      });
    }

    async function applyStash({ref, hash}, pop) {
      let failure;
      try {
        await post("/api/stash-apply", { repo, ref, hash, pop });
        window.GitWeb.toast(pop ? "已弹出贮藏" : "已应用贮藏");
      } catch (e) {
        failure = e;
      }
      // Git 即使返回失败，也可能已把部分文件写入工作区。
      await refreshViews({remoteTags:false});
      if (failure && !destroyed) {
        const conflicts = currentInfo().conflicts || [];
        window.GitWeb.toast((pop ? "弹出" : "应用") + "贮藏失败：" + failure.message, "err",
          conflicts.length ? {label:`查看 ${conflicts.length} 个冲突`, run:() => setTab("status")} : null);
      }
    }

    async function dropStash({ref, hash, message}) {
      if (!ref) return;
      if (!(await window.GitWeb.confirm("删除贮藏", `删除 ${ref}（${hash.slice(0, 8)}）？\n${message}\n删除后不可恢复。`, { okLabel: "删除", danger: true }))) return;
      try {
        await post("/api/stash-drop", { repo, ref, hash });
        window.GitWeb.toast("已删除贮藏 " + ref);
        if (state.selectedStash === ref) state.selectedStash = null;
      } catch (e) {
        window.GitWeb.toast("删除贮藏失败：" + e.message, "err");
      }
      await refreshMetadata();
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
            } catch (e) {
              window.GitWeb.toast("贮藏失败：" + e.message, "err");
              return;
            }
            if (await refreshViews({remoteTags:false}) && state.stashes.length) openStash(state.stashes[0].ref);
          } },
        ],
      });
      setTimeout(() => { const i = body.querySelector("#stash-msg"); if (i) i.focus(); }, 30);
    }

    $("git-commit").onclick = () => { setTab("status"); if (statusPane && statusPane.__focusMessage) statusPane.__focusMessage(); };
    $("git-refresh").onclick = refreshAll;
    $("git-pull").onclick = pullAction;
    $("git-push").onclick = openPushDialog;
    $("git-stash").onclick = openStashDialog;
    $("git-settings").onclick = openGitSettings;
    const setTagMode = (mode) => {
      state.tagMode = ["local", "all", "sync"].includes(mode) ? mode : "all";
      writeTagMode(state.tagMode);
      renderSidebar();
      if (state.tagMode === "all") loadRemoteTags();
    };
    const enableTagSync = async () => {
      if (state.tagMode === "sync") return;
      setTagMode("sync");
      if (!(currentInfo().remotes || []).length) {
        window.GitWeb.toast("没有配置远程，标签只能留在本地");
        return;
      }
      if (!state.remoteTagsLoaded) await loadRemoteTags();
      syncTagsTask();
    };
    const openTagModeMenu = (e) => {
      if (!window.GitCtx) return;
      GitCtx.menu(e, [
        {
          label: `${state.tagMode === "local" ? "✓ " : ""}仅显示本地标签`,
          run: () => setTagMode("local"),
        },
        {
          label: `${state.tagMode === "all" ? "✓ " : ""}也显示远程标签`,
          run: () => setTagMode("all"),
        },
        null,
        {
          label: `${state.tagMode === "sync" ? "✓ " : ""}本地和远程标签自动保持一致`,
          hint: {
            title: "本地和远程标签自动保持一致",
            body: "打开后，本地标签和所有远程标签会被当成同一套：\n· 新建标签时，自动推送到远程仓库；\n· 删除标签时，本地和远程一起删；\n· 刷新或抓取时，自动补齐两边缺少的标签。\n会改动远程标签。不想这样时，在标签菜单切回「也显示远程标签」。",
          },
          run: () => { if (state.tagMode !== "sync") enableTagSync(); },
        },
      ]);
    };
    const tagTitle = $("tag-mode-toggle");
    tagTitle.onclick = openTagModeMenu;
    tagTitle.oncontextmenu = (e) => {
      e.preventDefault();
      openTagModeMenu(e);
    };
    tagTitle.onkeydown = (e) => {
      if (e.target !== tagTitle) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const r = tagTitle.getBoundingClientRect();
        openTagModeMenu({ clientX: r.left, clientY: r.bottom });
      }
    };
    const tagReload = $("tag-reload");
    tagReload.onclick = (e) => {
      e.stopPropagation();
      loadRemoteTags();
    };
    tagReload.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") e.stopPropagation();
    };
    $("remote-title").onclick = () => {
      if (window.GitWeb && window.GitWeb.showRemoteUrls) window.GitWeb.showRemoteUrls();
    };
    $("remote-fetch").onclick = () => {
      const remote = trackingRemote();
      if (remote) fetchRemote(remote);
    };
    root.querySelectorAll("#git-nav [data-tab]").forEach((b) => {
      b.onclick = () => setTab(b.getAttribute("data-tab"));
    });

    root.__refreshSidebar = refreshSidebar;

    root.__refresh = refresh;
    root.__activate = () => onActivate();
    root.__focusCommit = ({hash, path}) => historyPane.__focusRef(hash, hash.slice(0, 8), path);
    root.__setTab = (tab, path) => setTab(tab, { path, silent: true });
    root.__setPath = (path) => { state.path = path || ""; if (historyPane && historyPane.__setPath) historyPane.__setPath(state.path); };
    root.__destroy = () => {
      destroyed = true;
      clearTimeout(localTimer);
      clearTimeout(foregroundTimer);
      clearInterval(autoFetchTimer);
      window.removeEventListener("focus", onForeground);
      document.removeEventListener("visibilitychange", onForeground);
      hideTagTip();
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
    localTimer = setTimeout(checkLocal, 3000);
    if (state.tagMode !== "local") loadRemoteTags();
    restartAutoFetchTimer();
  }

  window.GitManage = { mount, refresh: (root) => root?.__refresh?.(), setTab: (root, tab, path) => root?.__setTab?.(tab, path), onActivate: (root) => root?.__activate?.() };
})();
