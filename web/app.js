/* git-web app shell: URL, repo header, home, view routing. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const inApp = /GitWebApp/.test(navigator.userAgent || "");
  const RECENT_KEY = "git-web.recent";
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
  window.GitWeb = {
    state, navigate, toast, refreshRepo, setDirty, showModal, hideModal,
    dialog, confirm: confirmDialog, prompt: promptDialog, runTaskDialog,
    showRemoteUrls,
    setGitLocation, refreshWorktree, openInWorktree,
    getTheme, setTheme: (theme) => applyTheme(theme, { persist: true }),
    mergeMoves,
    appLink, copyAppLink, showLinkHelp,
  };

  function mergeMoves() {
    try { return localStorage.getItem(MERGE_MOVES_KEY) !== "0"; } catch (e) { return true; }
  }

  function setMergeMoves(on) {
    try { localStorage.setItem(MERGE_MOVES_KEY, on ? "1" : "0"); } catch (e) {}
    refreshRepo().catch(() => {});
    if (gitEl && window.GitManage) window.GitManage.refresh(gitEl);
    refreshWorktree();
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
      try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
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

  function toast(msg, kind) {
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.className = kind || "";
    t.style.opacity = "1";
    clearTimeout(t._h);
    t._h = setTimeout(() => { t.style.opacity = "0"; }, 2600);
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
      renderModalActions(modal && modal.actions, [
        { label: "关闭", onClick: () => hideModal(true) },
      ]);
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
  function promptDialog(title, label, value) {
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
        { label: "确定", kind: "primary", getValue: () => input.value.trim() || null },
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
      const primary = $("modal-box").querySelector(".modal-actions .btn.primary, .modal-actions .btn.danger");
      if (primary) { e.preventDefault(); primary.click(); }
    }
  });

  function setViewButtons() {
    document.querySelectorAll("[data-view]").forEach((b) => {
      b.classList.toggle("on", b.getAttribute("data-view") === state.view);
    });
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

  function navigate(patch) {
    Object.assign(state, patch);
    writeUrl();
    render();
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

  // The desktop app registers the `gitweb:` scheme.  A link is the stable
  // address of one page: repo + view + tab + path, independent of the port the
  // local server happened to use.
  function appLink() {
    if (!state.repo) return "gitweb://open";
    const parts = [];
    const add = (key, value) => {
      if (value !== undefined && value !== null && value !== "") {
        parts.push(key + "=" + encodeURIComponent(value));
      }
    };
    add("repo", state.repo);
    add("view", state.view);
    if (state.view === "git") add("tab", state.tab);
    if (state.path) add("path", state.path);
    return "gitweb://open?" + parts.join("&");
  }

  function copyAppLink() {
    if (window.GitCtx) GitCtx.copy(appLink());
  }

  function browserLink() {
    const url = new URL(location.origin + "/");
    if (state.repo) url.searchParams.set("repo", state.repo);
    if (state.repo) url.searchParams.set("view", state.view);
    if (state.repo && state.view === "git") url.searchParams.set("tab", state.tab);
    if (state.repo && state.path) url.searchParams.set("path", state.path);
    return url.toString();
  }

  function showLinkHelp() {
    const body = document.createElement("div");
    body.className = "link-help";
    body.innerHTML = `
      <p>每个窗口打开一个仓库。右上角的「链」按钮、菜单「文件 → 复制当前页面链接」或仓库标题右键，都能复制当前页面的<b>应用链接</b>。</p>
      <p>在浏览器、文档或脚本里打开应用链接，会新开一个窗口回到同一页面：</p>
      <code class="link-example" id="link-help-app"></code>
      <p>网页版链接也可以直接打开（需要本地服务正在运行）：</p>
      <code class="link-example" id="link-help-http"></code>
      <p class="hint">${inApp ? "当前已在应用内；多个链接可以同时打开多个窗口。" : "装了 macOS 桌面版后，应用链接会直接打开 Git 工作台；没装则先下载 DMG 安装。"}</p>
    `;
    const appCode = body.querySelector("#link-help-app");
    const httpCode = body.querySelector("#link-help-http");
    appCode.textContent = appLink();
    httpCode.textContent = browserLink();
    for (const code of [appCode, httpCode]) {
      code.title = "点击复制";
      code.onclick = () => GitCtx.copy(code.textContent);
    }
    showModal({
      title: "用链接打开",
      body,
      actions: [
        { label: "复制应用链接", kind: "primary", onClick: () => GitCtx.copy(appLink()) },
        { label: "关闭", onClick: () => hideModal() },
      ],
    });
  }

  function recent() {
    try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch (e) { return []; }
  }
  function remember(repo) {
    const list = recent().filter((x) => x !== repo);
    list.unshift(repo);
    localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, 12)));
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

  async function refreshRepo() {
    if (!state.repo) return;
    state.info = await get("/api/repo", {
      repo: state.repo,
      merge_moves: mergeMoves() ? 1 : 0,
    });
    remember(state.repo);
    renderHeader();
    window.dispatchEvent(new CustomEvent("git-web:repo-changed"));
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

  function home() {
    teardownViews();
    document.title = "Git 工作台";
    const wrap = document.createElement("div");
    wrap.className = "home";
    wrap.innerHTML = `
      <div class="home-card">
        <button class="theme-btn home-theme" data-theme-toggle type="button" title="切换到夜间模式" aria-label="切换夜间模式" aria-pressed="false">夜</button>
        <h1>Git 工作台</h1>
        <p class="hint">打开一个本地仓库；输入框留空时点「打开」可直接选择文件夹。每个窗口可以打开不同仓库${inApp ? "，⌘N 新建窗口、⌘O 打开仓库" : ""}。</p>
        <div class="home-row">
          <input id="home-path" placeholder="输入或选择仓库路径" autocomplete="off">
          <button id="home-open" class="btn primary">打开</button>
        </div>
        <div class="home-recent"><div class="home-recent-title">最近</div><div id="home-recent-list"></div></div>
        <div class="home-links">
          <div class="home-links-title">多窗口与链接</div>
          <p class="hint">每个窗口打开一个仓库。复制当前页面的应用链接，以后在浏览器、文档或脚本里点开，会直接回到这个页面。</p>
          <div class="home-link-row">
            <button class="btn small" id="home-copy-link" type="button">复制首页链接</button>
            <button class="btn small" id="home-link-help" type="button">链接怎么用？</button>
          </div>
        </div>
      </div>`;
    $("app").replaceChildren(wrap);
    const list = $("home-recent-list");
    const rs = recent();
    if (!rs.length) list.innerHTML = `<div class="hint">还没有打开过仓库</div>`;
    for (const r of rs) {
      const row = document.createElement("div");
      row.className = "recent-row";
      const main = document.createElement("button");
      main.type = "button";
      main.className = "recent-main";
      main.textContent = r;
      main.title = r;
      main.onclick = () => { navigate({ repo: r, view: "worktree", tab: "status", path: "" }); };
      const open = document.createElement("button");
      open.type = "button";
      open.className = "recent-open";
      open.textContent = "打开文件夹";
      open.title = "在文件管理器中打开";
      open.onclick = (e) => { e.stopPropagation(); openFolder(r); };
      row.append(main, open);
      list.appendChild(row);
    }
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
    const homeCopy = $("home-copy-link");
    if (homeCopy) homeCopy.onclick = copyAppLink;
    const homeHelp = $("home-link-help");
    if (homeHelp) homeHelp.onclick = showLinkHelp;
    $("app-head").classList.add("hidden");
    applyTheme(getTheme(), { notify: false });
  }

  async function render() {
    hideModal();
    if (!state.repo) { home(); return; }
    setViewButtons();
    try {
      await refreshRepo();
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
        window.GitManage.setTab(gitEl, state.tab, state.path);
      }
    }
    const roots = [worktreeEl, gitEl].filter(Boolean);
    const app = $("app");
    if (roots.length !== app.childElementCount || roots.some((x) => x.parentElement !== app)) {
      app.replaceChildren(...roots);
    }
    worktreeEl.classList.toggle("hidden", state.view !== "worktree");
    if (gitEl) gitEl.classList.toggle("hidden", state.view !== "git");
    if (state.view === "worktree") window.GitWorktree.refresh(worktreeEl);
  }

  function refreshWorktree() {
    if (worktreeEl && window.GitWorktree) window.GitWorktree.refresh(worktreeEl);
  }

  async function openInWorktree(path) {
    state.view = "worktree";
    state.path = "";
    writeUrl();
    await render();
    if (worktreeEl && worktreeEl.__open) worktreeEl.__open(path);
  }

  $("btn-home").onclick = () => navigate({ repo: "", view: "worktree", tab: "status", path: "" });
  const linkBtn = $("btn-link");
  if (linkBtn) linkBtn.onclick = copyAppLink;
  const settingsBtn = $("btn-settings");
  if (settingsBtn) {
    settingsBtn.onclick = (e) => {
      e.stopPropagation();
      if (!window.GitCtx) return;
      const on = mergeMoves();
      GitCtx.menu(e, [
        {
          label: `${on ? "✓ " : "　"}移动合并为一条`,
          run: () => setMergeMoves(!on),
        },
        {
          label: on ? "取消暂存：一次完成" : "取消暂存：和 SourceTree 一样两次",
          disabled: true,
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
        { label: "复制本页应用链接", run: copyAppLink },
        { label: "复制当前分支", run: () => GitCtx.copy(state.info ? state.info.branch : "") },
        null,
        { label: "回到首页", run: () => navigate({ repo: "", view: "worktree", tab: "status", path: "" }) },
      ]);
    });
  }
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.onclick = () => {
      const view = b.getAttribute("data-view");
      if (view === "git") navigate({ view: "git", tab: state.tab || "status", path: "" });
      else navigate({ view: "worktree", path: "" });
    };
  });

  initTheme();
  if (state.repo) writeUrl();
  render();
})();
