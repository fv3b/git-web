/* git-web app shell: URL, repo header, home, view routing. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const RECENT_KEY = "git-web.recent";
  const PINNED_KEY = "git-web.pinned";
  const THEME_KEY = "git-web.theme";
  const MERGE_MOVES_KEY = "git-web.mergeMoves";
  const rawView = params.get("view");
  const startView = rawView === "git" || rawView === "status" || rawView === "history"
    ? "git"
    : (rawView === "worktree" ? "worktree" : "worktree");
  const startTab = rawView === "history" ? "history" : (rawView === "status" ? "status" : (params.get("tab") || "status"));

  const state = {
    repo: params.get("repo") || "",
    view: startView,
    tab: ["status", "history", "stash"].includes(startTab) ? startTab : "status",
    path: params.get("path") || "",
    info: null,
  };
  let mountedRepo = null;
  let worktreeEl = null;
  let gitEl = null;
  let leaveGuard = null;
  function setLeaveGuard(fn) { leaveGuard = typeof fn === "function" ? fn : null; }
  window.GitWeb = {
    state, navigate, toast, refreshRepo, setDirty, showModal, hideModal,
    dialog, confirm: confirmDialog, prompt: promptDialog, runTaskDialog,
    showRemoteUrls, setLeaveGuard,
    setGitLocation, refreshWorktree, openInWorktree,
    getTheme, setTheme: (theme) => applyTheme(theme, { persist: true }),
    mergeMoves,
  };

  function mergeMoves() {
    try { return localStorage.getItem(MERGE_MOVES_KEY) !== "0"; } catch (e) { return true; }
  }

  function setMergeMoves(on) {
    try { GitShared.set(MERGE_MOVES_KEY, on ? "1" : "0"); } catch (e) {}
    refreshRepo({sidebar:false}).catch(() => {});
    if (gitEl && window.GitManage) window.GitManage.refresh(gitEl);
    refreshWorktree().catch(e => toast("文件树刷新失败：" + e.message, "err"));
  }

  function getTheme() {
    return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
  }

  function applyTheme(theme, opts) {
    const o = opts || {};
    const next = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      const dark = next === "dark";
      btn.textContent = dark ? "日" : "夜";
      btn.title = dark ? "切换到日间模式" : "切换到夜间模式";
      btn.setAttribute("aria-label", btn.title);
      btn.setAttribute("aria-pressed", String(dark));
    });
    if (o.persist) {
      try { GitShared.set(THEME_KEY, next); } catch (e) {}
    }
    if (o.notify !== false) {
      window.dispatchEvent(new CustomEvent("git-web:theme-changed", { detail: { theme: next } }));
    }
  }

  function initTheme() {
    let theme = "light";
    try { theme = localStorage.getItem(THEME_KEY) === "dark" ? "dark" : "light"; } catch (e) {}
    applyTheme(theme, { notify: false });
    document.addEventListener("click", (e) => {
      const btn = e.target && e.target.closest ? e.target.closest("[data-theme-toggle]") : null;
      if (!btn) return;
      applyTheme(getTheme() === "dark" ? "light" : "dark", { persist: true });
    });
    window.addEventListener("storage", (e) => {
      if (e.key !== THEME_KEY) return;
      applyTheme(e.newValue === "dark" ? "dark" : "light");
    });
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  }
  window.esc = esc;

  function toast(msg, kind, action) {
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.className = kind || "";
    t.style.opacity = "1";
    clearTimeout(t._h);
    const hide = () => { t.style.opacity = "0"; t.replaceChildren(); };
    if (action) {
      const b = document.createElement("button");
      b.textContent = action.label;
      b.onclick = () => { clearTimeout(t._h); hide(); action.run(); };
      t.append(b);
    }
    t._h = setTimeout(hide, action ? 6500 : 2600);
  }

  let modalResolve = null;
  let modalLocked = false;
  let modalMaskLocked = false;

  function renderModalActions(row, actions) {
    if (!row) return;
    row.replaceChildren();
    for (const act of actions || []) {
      const b = document.createElement("button");
      b.className = "btn" + (act.kind ? " " + act.kind : "");
      b.textContent = act.label;
      if (act.disabled) b.disabled = true;
      b.onclick = () => { if (act.onClick) act.onClick(); };
      row.appendChild(b);
    }
  }

  function showModal({ title, body, actions, locked }) {
    const mask = $("modal-mask");
    const box = $("modal-box");
    if (!mask || !box) return null;
    box.replaceChildren();
    const h = document.createElement("h3");
    h.textContent = title || "";
    box.appendChild(h);
    let bodyEl = null;
    if (body) {
      bodyEl = document.createElement("div");
      bodyEl.className = "modal-body";
      if (typeof body === "string") bodyEl.innerHTML = body;
      else bodyEl.appendChild(body);
      box.appendChild(bodyEl);
    }
    const row = document.createElement("div");
    row.className = "modal-actions";
    renderModalActions(row, actions);
    box.appendChild(row);
    mask.classList.add("show");
    modalLocked = !!locked;
    modalMaskLocked = false;
    setTimeout(() => { const f = box.querySelector("input,textarea,button"); if (f) f.focus(); }, 30);
    return { box, body: bodyEl, actions: row };
  }
  function hideModal(force) {
    if (modalLocked && !force) return;
    modalLocked = false;
    modalMaskLocked = false;
    const mask = $("modal-mask");
    if (mask) mask.classList.remove("show");
    if (modalResolve) {
      const resolve = modalResolve;
      modalResolve = null;
      resolve(undefined);
    }
  }

  /* One dialog for actions that need a visible loading phase: optional
     confirm -> spinner + progress -> auto-close on success, or keep the
     dialog open with the real error on failure.
     Remote operations MUST use this dialog (or an equivalent loading modal):
     success closes automatically; failure stays open with git stderr. */
  function runTaskDialog(opts) {
    const o = opts || {};
    const body = document.createElement("div");
    body.className = "task-dialog";
    const line = document.createElement("div");
    line.className = "task-line";
    const text = document.createElement("span");
    text.className = "task-text";
    text.textContent = o.message || "";
    line.appendChild(text);
    body.appendChild(line);
    const errBox = document.createElement("div");
    errBox.className = "task-error";
    errBox.hidden = true;
    body.appendChild(errBox);

    let running = false;
    const modal = showModal({
      title: o.title || "",
      body,
      actions: o.confirmLabel ? [
        { label: o.cancelLabel || "取消", onClick: () => hideModal(true) },
        { label: o.confirmLabel, kind: "primary", onClick: () => start() },
      ] : [],
    });

    function setRunning(label) {
      running = true;
      modalLocked = true;
      errBox.hidden = true;
      let spin = line.querySelector(".task-spinner");
      if (!spin) {
        spin = document.createElement("span");
        spin.className = "task-spinner";
        line.prepend(spin);
      }
      text.textContent = label || o.runningText || "处理中…";
      renderModalActions(modal && modal.actions, [
        { label: o.runningLabel || "处理中…", kind: "primary", disabled: true },
      ]);
    }

    function setProgress(message) {
      if (!running || !message) return;
      text.textContent = message;
    }

    function fail(err) {
      running = false;
      modalLocked = false;
      modalMaskLocked = true;
      const spin = line.querySelector(".task-spinner");
      if (spin) spin.remove();
      const failText = typeof o.failMessage === "function" ? o.failMessage(err) : o.failMessage;
      text.textContent = failText || "操作没有完成。";
      errBox.hidden = false;
      errBox.replaceChildren();
      const title = document.createElement("b");
      title.textContent = typeof o.failTitle === "function"
        ? o.failTitle(err)
        : (o.failTitle || ((o.title || "操作") + "失败"));
      const detail = document.createElement("span");
      detail.textContent = err && err.message ? err.message : String(err || "未知错误");
      errBox.append(title, detail);
      const raw = err && err.detail ? String(err.detail).trim() : "";
      if (raw) {
        const more = document.createElement("details");
        more.className = "task-detail";
        const summary = document.createElement("summary");
        summary.textContent = "技术详情";
        const pre = document.createElement("pre");
        pre.textContent = raw;
        more.append(summary, pre);
        errBox.appendChild(more);
      }
      const failActions = typeof o.failActions === "function" ? o.failActions(err) : o.failActions;
      const actions = Array.isArray(failActions) ? failActions.slice() : [];
      actions.push({ label: "关闭", onClick: () => hideModal(true) });
      renderModalActions(modal && modal.actions, actions);
      setTimeout(() => {
        const first = modal && modal.actions && modal.actions.querySelector("button");
        if (first) first.focus();
      }, 0);
    }

    async function start() {
      if (running) return;
      setRunning();
      try {
        await o.task({ progress: setProgress });
      } catch (err) {
        fail(err);
        return;
      }
      modalLocked = false;
      hideModal(true);
      if (o.successToast) toast(o.successToast);
      if (o.onSuccess) {
        try { await o.onSuccess(); } catch (e) { toast("操作成功，但刷新页面失败：" + e.message, "err"); }
      }
    }

    if (!o.confirmLabel) start();
    return { close: () => hideModal(true) };
  }
  function dialog({ title, body, actions }) {
    return new Promise((resolve) => {
      const finish = (value) => {
        if (modalResolve !== finish) return;
        modalResolve = null;
        const mask = $("modal-mask");
        if (mask) mask.classList.remove("show");
        resolve(value);
      };
      modalResolve = finish;
      showModal({
        title,
        body,
        actions: (actions || []).map((act) => ({
          ...act,
          onClick: () => {
            if (act.onClick) act.onClick();
            const value = typeof act.getValue === "function" ? act.getValue() : act.value;
            if (value !== undefined) finish(value);
          },
        })),
      });
    });
  }
  function confirmDialog(title, message, opts) {
    const o = opts || {};
    const body = document.createElement("p");
    body.className = "dialog-text";
    body.textContent = message || "";
    return dialog({
      title,
      body,
      actions: [
        { label: "取消", value: false },
        { label: o.okLabel || "确定", kind: o.danger ? "danger" : "primary", value: true },
      ],
    }).then((v) => v === true);
  }
  function promptDialog(title, label, value, {preserveSpaces = false} = {}) {
    const body = document.createElement("label");
    body.className = "dialog-field";
    const span = document.createElement("span");
    span.textContent = label || "";
    const input = document.createElement("input");
    input.type = "text";
    input.value = value || "";
    body.append(span, input);
    setTimeout(() => input.focus(), 30);
    return dialog({
      title,
      body,
      actions: [
        { label: "取消", value: null },
        { label: "确定", kind: "primary", getValue: () => (preserveSpaces ? input.value : input.value.trim()) || null },
      ],
    }).then((v) => (typeof v === "string" ? v : undefined));
  }
  let maskPressed = false;
  $("modal-mask").addEventListener("pointerdown", (e) => {
    maskPressed = e.target === $("modal-mask");
  });
  $("modal-mask").addEventListener("click", (e) => {
    const fromMask = maskPressed && e.target === $("modal-mask");
    maskPressed = false;
    if (!fromMask) return;
    if (modalMaskLocked) return;
    hideModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { hideModal(); return; }
    if (e.key === "Enter" && modalResolve) {
      const target = e.target;
      if (target && (target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      const primary = $("modal-box").querySelector(".modal-actions .btn.primary, .modal-actions .btn.danger");
      if (primary) { e.preventDefault(); primary.click(); }
    }
  });

  function setViewButtons() {
    const btn = $("btn-view-switch");
    const label = $("view-switch-label");
    if (!btn || !label) return;
    const isGit = state.view === "git";
    const current = isGit ? "Git 管理" : "文件管理";
    const next = isGit ? "文件管理" : "Git 管理";
    label.textContent = current;
    btn.title = `当前：${current}；点击切换到 ${next}`;
    btn.setAttribute("aria-label", btn.title);
  }

  function writeUrl() {
    const url = new URL(location.href);
    if (state.repo) url.searchParams.set("repo", state.repo); else url.searchParams.delete("repo");
    url.searchParams.set("view", state.view);
    if (state.view === "git") {
      url.searchParams.set("tab", state.tab);
      if (state.path) url.searchParams.set("path", state.path); else url.searchParams.delete("path");
    } else {
      url.searchParams.delete("tab");
      if (state.path) url.searchParams.set("path", state.path); else url.searchParams.delete("path");
    }
    history.replaceState(null, "", url);
  }

  async function navigate(patch, commitTarget) {
    if (leaveGuard) {
      const leavingView = patch.view !== undefined && patch.view !== state.view;
      const leavingRepo = patch.repo !== undefined && patch.repo !== state.repo;
      if (leavingView || leavingRepo) {
        const ok = await leaveGuard();
        if (!ok) return false;
      }
    }
    Object.assign(state, patch);
    writeUrl();
    await render(commitTarget);
    return true;
  }

  function setGitLocation(tab, path) {
    state.view = "git";
    state.tab = ["status", "history", "stash"].includes(tab) ? tab : "status";
    if (state.tab === "history") {
      if (path !== undefined) state.path = path || "";
    } else {
      state.path = "";
    }
    writeUrl();
    setViewButtons();
  }

  function setDirty(dirty) {
    const el = $("repo-dirty");
    if (el) {
      el.textContent = dirty ? "● 未保存" : "";
      el.classList.toggle("on", !!dirty);
    }
  }

  function recent() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch (e) { return []; }
  }
  function remember(repo) {
    const list = recent().filter((x) => x !== repo);
    list.unshift(repo);
    GitShared.set(RECENT_KEY, JSON.stringify(list.slice(0, 12)));
  }

  function pinned() {
    try {
      const raw = JSON.parse(localStorage.getItem(PINNED_KEY) || "[]");
      return window.GitHomePins ? GitHomePins.clean(raw) : [];
    } catch (e) { return []; }
  }

  function setPinned(list) {
    const clean = window.GitHomePins ? GitHomePins.clean(list) : list;
    try { GitShared.set(PINNED_KEY, JSON.stringify(clean)); } catch (e) {}
  }

  function togglePinned(repo) {
    if (!window.GitHomePins) return;
    const next = GitHomePins.toggle(pinned(), repo);
    setPinned(next);
    // Unpinning a repo that already fell out of the recent list should not make
    // it vanish: put it back so it keeps a visible slot.
    if (!next.includes(repo) && !recent().includes(repo)) remember(repo);
    renderRecentList(repo);
  }

  function openFolder(repo) {
    if (!repo) return;
    post("/api/open-folder", { repo })
      .then(() => toast("已打开文件夹"))
      .catch((err) => toast("打开文件夹失败：" + err.message, "err"));
  }

  function showRemoteUrls() {
    const list = (state.info && state.info.remote_urls) || [];
    if (!list.length) { toast("没有配置远程", "err"); return; }
    const body = document.createElement("div");
    body.className = "remote-list";
    for (const item of list) {
      const row = document.createElement("div");
      row.className = "remote-row";
      const name = document.createElement("b");
      name.className = "remote-name";
      name.textContent = item.name;
      const url = document.createElement("code");
      url.className = "remote-url";
      url.textContent = item.url || "（空地址）";
      url.title = item.url ? "点击复制远程地址" : "";
      if (item.url) url.onclick = () => { if (window.GitCtx) GitCtx.copy(item.url); };
      const copy = document.createElement("button");
      copy.className = "btn small";
      copy.textContent = "复制";
      copy.disabled = !item.url;
      copy.onclick = () => { if (item.url && window.GitCtx) GitCtx.copy(item.url); };
      row.append(name, url, copy);
      body.appendChild(row);
    }
    showModal({
      title: "远程仓库地址",
      body,
      actions: [{ label: "关闭", onClick: () => hideModal() }],
    });
  }

  let latestRepo;
  async function refreshRepo({sidebar = true} = {}) {
    const repo = state.repo;
    if (!repo) return;
    const pending = latestRepo = get("/api/repo", {repo, merge_moves:mergeMoves() ? 1 : 0});
    const info = await pending.catch(error => {
      if (pending === latestRepo && repo === state.repo) throw error;
    });
    if (repo !== state.repo || pending !== latestRepo) return;
    state.info = info;
    remember(repo);
    renderHeader();
    if (sidebar && mountedRepo === repo && await gitEl?.__refreshSidebar?.() === false) {
      throw new Error("侧边栏刷新失败");
    }
    return true;
  }

  function renderHeader() {
    const head = $("app-head");
    if (!state.repo || !state.info) { head.classList.add("hidden"); return; }
    head.classList.remove("hidden");
    $("repo-name").textContent = state.info.name || state.repo;
    const repoName = $("repo-name");
    const copyRepoPath = (e) => {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      if (window.GitCtx) GitCtx.copy(state.repo);
    };
    repoName.title = "点击复制仓库路径；右键打开菜单";
    repoName.onclick = copyRepoPath;
    $("repo-branch").textContent = state.info.detached ? `detached at ${state.info.branch}` : state.info.branch;
    const badges = $("repo-badges");
    if (badges) {
      badges.innerHTML = window.GitBadges ? GitBadges.html({
        dirty: state.info.dirty_count,
        ahead: state.info.ahead,
        behind: state.info.behind,
        unlinked: !state.info.upstream_configured && (state.info.remotes || []).length,
      }) : "";
    }
    document.title = `${state.view === "git" ? "Git 管理" : "文件管理"} · ${state.info.name || "Git 工作台"}`;
    setViewButtons();
  }

  function teardownViews() {
    for (const el of [worktreeEl, gitEl]) {
      if (el && typeof el.__destroy === "function") {
        try { el.__destroy(); } catch (e) {}
      }
    }
    mountedRepo = null;
    worktreeEl = null;
    gitEl = null;
  }

  function renderRecentList(focusRepo) {
    const list = $("home-recent-list");
    if (!list) return;
    const pins = pinned();
    const rows = window.GitHomePins ? GitHomePins.order(pins, recent()) : recent();
    list.replaceChildren();
    if (!rows.length) {
      list.innerHTML = `<div class="hint">还没有打开过仓库</div>`;
      return;
    }
    for (const r of rows) {
      const isPinned = pins.includes(r);
      const row = document.createElement("div");
      row.className = "recent-row" + (isPinned ? " pinned" : "");
      const main = document.createElement("button");
      main.type = "button";
      main.className = "recent-main";
      main.textContent = r;
      main.title = r;
      main.onclick = () => { navigate({ repo: r, view: "worktree", tab: "status", path: "" }); };
      const pin = document.createElement("button");
      pin.type = "button";
      pin.className = "recent-pin";
      pin.textContent = isPinned ? "★" : "☆";
      pin.title = isPinned ? "取消置顶" : "置顶，排在最近列表最前";
      pin.setAttribute("aria-label", pin.title);
      pin.setAttribute("aria-pressed", isPinned ? "true" : "false");
      pin.onclick = (e) => { e.stopPropagation(); togglePinned(r); };
      const open = document.createElement("button");
      open.type = "button";
      open.className = "recent-open";
      open.textContent = "打开文件夹";
      open.title = "在文件管理器中打开";
      open.onclick = (e) => { e.stopPropagation(); openFolder(r); };
      row.append(main, pin, open);
      list.appendChild(row);
    }
    if (focusRepo) {
      const row = [...list.querySelectorAll(".recent-row")]
        .find((item) => item.querySelector(".recent-main").textContent === focusRepo);
      const button = row && row.querySelector(".recent-pin");
      if (button) {
        try { button.focus({ preventScroll: true }); } catch (e) { button.focus(); }
      }
    }
  }

  function home() {
    teardownViews();
    document.title = "Git 工作台";
    const wrap = document.createElement("div");
    wrap.className = "home";
    wrap.innerHTML = `
      <div class="home-card">
        <button class="theme-btn home-theme" data-theme-toggle type="button" title="切换到夜间模式" aria-label="切换夜间模式" aria-pressed="false">夜</button>
        <h1>Git 工作台</h1>
        <p class="hint">打开一个本地仓库；输入框留空时点「打开」可直接选择文件夹，每个网页标签可打开不同仓库。</p>
        <div class="home-row">
          <input id="home-path" placeholder="C:\\path\\to\\repo" autocomplete="off">
          <button id="home-open" class="btn primary">打开</button>
        </div>
        <div class="home-recent"><div class="home-recent-title">最近</div><div id="home-recent-list"></div></div>
      </div>`;
    $("app").replaceChildren(wrap);
    renderRecentList();
    let pickingHome = false;
    const openHome = async () => {
      let p = $("home-path").value.trim();
      if (!p) {
        if (pickingHome) return;
        const btn = $("home-open");
        pickingHome = true;
        btn.disabled = true;
        btn.textContent = "选择中…";
        try {
          const picked = await post("/api/pick-folder", { initial: recent()[0] || "" });
          p = String(picked.path || "").trim();
          if (!p) return;
          $("home-path").value = p;
          navigate({ repo: p, view: "git", tab: "status", path: "" });
        } catch (err) {
          toast("打开文件夹选择器失败：" + err.message, "err");
        } finally {
          pickingHome = false;
          btn.disabled = false;
          btn.textContent = "打开";
        }
        return;
      }
      navigate({ repo: p, view: "worktree", tab: "status", path: "" });
    };
    $("home-open").onclick = openHome;
    $("home-path").addEventListener("keydown", (e) => { if (e.key === "Enter") openHome(); });
    $("app-head").classList.add("hidden");
    applyTheme(getTheme(), { notify: false });
  }

  let renderRequest = 0;
  async function render(commitTarget) {
    const request = ++renderRequest;
    hideModal();
    if (!state.repo) { home(); return; }
    setViewButtons();
    try {
      await refreshRepo({sidebar:false});
      if (request !== renderRequest) return;
    } catch (e) {
      const canInit = e.code === "not_a_git_repo";
      $("app").innerHTML = `<div class="fatal">
        <b>打不开这个仓库</b>
        <p>${esc(e.message)}</p>
        <div class="fatal-actions">
          <button class="btn" id="fatal-home">回到首页</button>
          ${canInit ? `<button class="btn primary" id="fatal-init">创建本地 Git 仓库</button>` : ""}
        </div>
      </div>`;
      $("app-head").classList.add("hidden");
      $("fatal-home").onclick = () => navigate({ repo: "", view: "worktree", tab: "status", path: "" });
      if (canInit) {
        $("fatal-init").onclick = async () => {
          const btn = $("fatal-init");
          btn.disabled = true;
          btn.textContent = "初始化中…";
          try {
            const res = await post("/api/git-init", { path: state.repo });
            toast(res.existing ? "这已经是 Git 仓库" : "已创建本地 Git 仓库");
            navigate({ repo: res.path, view: "git", tab: "status", path: "" });
          } catch (err) {
            toast("初始化失败：" + err.message, "err");
            btn.disabled = false;
            btn.textContent = "创建本地 Git 仓库";
          }
        };
      }
      return;
    }
    if (mountedRepo !== state.repo) {
      teardownViews();
      mountedRepo = state.repo;
    }
    const existingTree = !!worktreeEl;
    if (!worktreeEl) {
      worktreeEl = document.createElement("div");
      worktreeEl.className = "view-root";
      window.GitWorktree.mount(worktreeEl, state.repo, state.info, state.view === "worktree" ? state.path : "");
    }
    if (state.view === "git") {
      if (!gitEl) {
        gitEl = document.createElement("div");
        gitEl.className = "view-root";
        window.GitManage.mount(gitEl, state.repo, state.info, {
          tab: state.tab,
          path: state.path,
          onOpenFile: openInWorktree,
        });
      } else {
        const switched = await window.GitManage.setTab(gitEl, state.tab, state.path);
        if (!switched || request !== renderRequest) return;
      }
    }
    const roots = [worktreeEl, gitEl].filter(Boolean);
    const app = $("app");
    if (roots.length !== app.childElementCount || roots.some((x) => x.parentElement !== app)) {
      // Reattaching a live iframe resets its editor, including undo history.
      if (worktreeEl.parentElement === app && gitEl && !gitEl.parentElement) app.append(gitEl);
      else app.replaceChildren(...roots);
    }
    worktreeEl.classList.toggle("hidden", state.view !== "worktree");
    if (gitEl) gitEl.classList.toggle("hidden", state.view !== "git");
    if (state.view === "git" && gitEl && window.GitManage.onActivate) {
      window.GitManage.onActivate(gitEl);
      if (commitTarget) await gitEl.__focusCommit(commitTarget);
    }
    if (state.view === "worktree" && existingTree) refreshWorktree().catch(e => toast("文件树刷新失败：" + e.message, "err"));
  }

  async function refreshWorktree() {
    if (worktreeEl && window.GitWorktree) return window.GitWorktree.refresh(worktreeEl);
  }

  async function openInWorktree(pathOrPaths) {
    const paths = [...new Set((Array.isArray(pathOrPaths) ? pathOrPaths : [pathOrPaths]).filter(Boolean))];
    if (!paths.length) return;
    if (leaveGuard) {
      const ok = await leaveGuard();
      if (!ok) return;
    }
    state.view = "worktree";
    state.path = "";
    writeUrl();
    await render();
    if (!worktreeEl) return;
    if (paths.length > 1 && worktreeEl.__openMany) await worktreeEl.__openMany(paths);
    else if (worktreeEl.__open) worktreeEl.__open(paths[0]);
  }

  $("btn-home").onclick = () => navigate({ repo: "", view: "worktree", tab: "status", path: "" });
  const settingsBtn = $("btn-settings");
  if (settingsBtn) {
    settingsBtn.onclick = (e) => {
      e.stopPropagation();
      if (!window.GitCtx) return;
      const on = mergeMoves();
      GitCtx.menu(e, [
        {
          label: `${on ? "✓ " : "　"}移动/重命名文件只显示一条「移动」`,
          hint: {
            title: "移动/重命名文件只显示一条「移动」",
            body: "Git 会把一次移动或重命名记成两条变更：删除旧路径、新增新路径。\n开：把这两条合成一条「移动」，列表里显示移动后的文件名，状态标为「移动」；暂存/取消暂存一次完成。\n关：按 Git 原样显示「删除旧文件」和「新增新文件」两条，取消暂存要点两次。\n只影响改动列表怎么显示，不影响提交历史。",
          },
          run: () => setMergeMoves(!on),
        },
      ]);
    };
  }
  const repoBlock = document.querySelector(".repo-block");
  if (repoBlock) {
    repoBlock.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!window.GitCtx || !state.repo) return;
      GitCtx.menu(e, [
        { label: "打开所在文件夹", run: () => openFolder(state.repo) },
        { label: "复制仓库路径", run: () => GitCtx.copy(state.repo) },
        { label: "复制当前分支", run: () => GitCtx.copy(state.info ? state.info.branch : "") },
        null,
        { label: "回到首页", run: () => navigate({ repo: "", view: "worktree", tab: "status", path: "" }) },
      ]);
    });
  }
  $("btn-view-switch").onclick = () => {
    if (state.view === "git") navigate({ view: "worktree", path: "" });
    else navigate({ view: "git", tab: state.tab || "status", path: "" });
  };

  GitShared.load().then(() => {
    initTheme();
    if (state.repo) writeUrl();
    render();
  });
})();
