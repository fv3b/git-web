/* git-web app shell: URL, repo header, home, view routing. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const RECENT_KEY = "git-web.recent";
  const THEME_KEY = "git-web.theme";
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
    dialog, confirm: confirmDialog, prompt: promptDialog,
    setGitLocation, refreshWorktree, openInWorktree,
    getTheme, setTheme: (theme) => applyTheme(theme, { persist: true }),
  };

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

  function showModal({ title, body, actions }) {
    const mask = $("modal-mask");
    const box = $("modal-box");
    if (!mask || !box) return;
    box.replaceChildren();
    const h = document.createElement("h3");
    h.textContent = title || "";
    box.appendChild(h);
    if (body) {
      const p = document.createElement("div");
      p.className = "modal-body";
      if (typeof body === "string") p.innerHTML = body;
      else p.appendChild(body);
      box.appendChild(p);
    }
    const row = document.createElement("div");
    row.className = "modal-actions";
    for (const act of actions || []) {
      const b = document.createElement("button");
      b.className = "btn" + (act.kind ? " " + act.kind : "");
      b.textContent = act.label;
      b.onclick = () => { if (act.onClick) act.onClick(); };
      row.appendChild(b);
    }
    box.appendChild(row);
    mask.classList.add("show");
    setTimeout(() => { const f = box.querySelector("input,textarea,button"); if (f) f.focus(); }, 30);
  }
  function hideModal() {
    const mask = $("modal-mask");
    if (mask) mask.classList.remove("show");
    if (modalResolve) {
      const resolve = modalResolve;
      modalResolve = null;
      resolve(undefined);
    }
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
  $("modal-mask").addEventListener("click", (e) => { if (e.target === $("modal-mask")) hideModal(); });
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
    post("/api/open-folder", { repo }).catch((err) =>
      toast("打开文件夹失败：" + err.message, "err"));
  }

  async function refreshRepo() {
    if (!state.repo) return;
    state.info = await get("/api/repo", { repo: state.repo });
    remember(state.repo);
    renderHeader();
    window.dispatchEvent(new CustomEvent("git-web:repo-changed"));
  }

  function renderHeader() {
    const head = $("app-head");
    if (!state.repo || !state.info) { head.classList.add("hidden"); return; }
    head.classList.remove("hidden");
    $("repo-name").textContent = state.info.name || state.repo;
    const repoPath = $("repo-path");
    repoPath.textContent = state.repo;
    repoPath.title = "点击打开仓库所在文件夹";
    repoPath.onclick = () => openFolder(state.repo);
    $("repo-branch").textContent = state.info.detached ? `detached at ${state.info.branch}` : state.info.branch;
    const badges = $("repo-badges");
    if (badges) {
      badges.innerHTML = window.GitBadges ? GitBadges.html({
        dirty: state.info.dirty_count,
        ahead: state.info.ahead,
        behind: state.info.behind,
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
        <p class="hint">打开一个本地仓库；每个网页标签可以打开不同仓库。</p>
        <div class="home-row">
          <input id="home-path" placeholder="C:\\path\\to\\repo" autocomplete="off">
          <button id="home-open" class="btn primary">打开</button>
        </div>
        <div class="home-recent"><div class="home-recent-title">最近</div><div id="home-recent-list"></div></div>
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
      open.title = "在文件资源管理器中打开";
      open.onclick = (e) => { e.stopPropagation(); openFolder(r); };
      row.append(main, open);
      list.appendChild(row);
    }
    const open = () => {
      const p = $("home-path").value.trim();
      if (!p) return;
      navigate({ repo: p, view: "worktree", tab: "status", path: "" });
    };
    $("home-open").onclick = open;
    $("home-path").addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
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
      $("app").innerHTML = `<div class="fatal"><b>打不开这个仓库</b><p>${esc(e.message)}</p><button class="btn" id="fatal-home">回到首页</button></div>`;
      $("app-head").classList.add("hidden");
      $("fatal-home").onclick = () => navigate({ repo: "", view: "worktree", tab: "status", path: "" });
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
