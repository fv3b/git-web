/* git-web app shell: URL, repo header, home, view routing. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const RECENT_KEY = "git-web.recent";

  const state = {
    repo: params.get("repo") || "",
    view: params.get("view") === "history" ? "history" : (params.get("view") === "status" ? "status" : "worktree"),
    path: params.get("path") || "",
    info: null,
    current: null,
  };
  let mountedRepo = null;
  let worktreeEl = null;
  let historyEl = null;
  let historyPath = null;
  let statusEl = null;
  window.GitWeb = { state, navigate, toast, refreshRepo, setDirty, showModal, hideModal };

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
  }
  $("modal-mask").addEventListener("click", (e) => { if (e.target === $("modal-mask")) hideModal(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") hideModal(); });

  function setViewButtons() {
    document.querySelectorAll("[data-view]").forEach((b) => {
      b.classList.toggle("on", b.getAttribute("data-view") === state.view);
    });
  }

  function navigate(patch) {
    Object.assign(state, patch);
    const url = new URL(location.href);
    if (state.repo) url.searchParams.set("repo", state.repo); else url.searchParams.delete("repo");
    url.searchParams.set("view", state.view);
    if (state.path) url.searchParams.set("path", state.path); else url.searchParams.delete("path");
    history.replaceState(null, "", url);
    render();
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

  async function refreshRepo() {
    if (!state.repo) return;
    state.info = await get("/api/repo", { repo: state.repo });
    remember(state.repo);
    renderHeader();
    const branches = await get("/api/branches", { repo: state.repo });
    fillBranches(branches);
  }

  function renderHeader() {
    const head = $("app-head");
    if (!state.repo || !state.info) { head.classList.add("hidden"); return; }
    head.classList.remove("hidden");
    $("repo-name").textContent = state.info.name || state.repo;
    $("repo-path").textContent = state.repo;
    $("repo-branch").textContent = state.info.detached ? `detached at ${state.info.branch}` : state.info.branch;
    const sync = [];
    if (state.info.ahead) sync.push(`↑${state.info.ahead}`);
    if (state.info.behind) sync.push(`↓${state.info.behind}`);
    $("repo-sync").textContent = sync.join(" ");
    $("btn-push").disabled = !state.info.remotes || !state.info.remotes.length;
    $("btn-pull").disabled = !state.info.remotes || !state.info.remotes.length;
    $("btn-fetch").disabled = !state.info.remotes || !state.info.remotes.length;
    setViewButtons();
  }

  function fillBranches(data) {
    const sel = $("branch-select");
    sel.replaceChildren();
    const current = data.current || (state.info && state.info.branch);
    const add = (label, value, group) => {
      const o = document.createElement("option");
      o.textContent = label;
      o.value = value;
      if (value === current) o.selected = true;
      group.appendChild(o);
    };
    const local = document.createElement("optgroup");
    local.label = "本地分支";
    for (const b of data.local || []) add(b.name, b.name, local);
    sel.appendChild(local);
    sel.onchange = async () => {
      const branch = sel.value;
      if (!branch || branch === current) return;
      if (!confirm(`切换到分支 ${branch}？`)) { sel.value = current; return; }
      try {
        await post("/api/checkout", { repo: state.repo, branch });
        toast("已切换分支");
        state.path = "";
        await refreshRepo();
        render();
      } catch (e) {
        toast("切换失败：" + e.message, "err");
        await refreshRepo();
      }
    };
  }

  function teardownViews() {
    for (const el of [worktreeEl, historyEl, statusEl]) {
      if (el && typeof el.__destroy === "function") {
        try { el.__destroy(); } catch (e) {}
      }
    }
    mountedRepo = null;
    worktreeEl = null;
    historyEl = null;
    historyPath = null;
    statusEl = null;
  }

  function home() {
    teardownViews();
    const wrap = document.createElement("div");
    wrap.className = "home";
    wrap.innerHTML = `
      <div class="home-card">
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
      const row = document.createElement("button");
      row.className = "recent-row";
      row.textContent = r;
      row.onclick = () => { navigate({ repo: r, view: "worktree", path: "" }); };
      list.appendChild(row);
    }
    const open = () => {
      const p = $("home-path").value.trim();
      if (!p) return;
      navigate({ repo: p, view: "worktree", path: "" });
    };
    $("home-open").onclick = open;
    $("home-path").addEventListener("keydown", (e) => { if (e.key === "Enter") open(); });
    $("app-head").classList.add("hidden");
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
      $("fatal-home").onclick = () => navigate({ repo: "", view: "worktree", path: "" });
      return;
    }
    if (mountedRepo !== state.repo) {
      teardownViews();
      mountedRepo = state.repo;
    }
    if (!worktreeEl) {
      worktreeEl = document.createElement("div");
      worktreeEl.className = "view-root";
      window.GitWorktree.mount(worktreeEl, state.repo, state.info, state.path);
    }
    if (state.view === "history") {
      if (!historyEl || historyPath !== state.path) {
        if (historyEl && typeof historyEl.__destroy === "function") historyEl.__destroy();
        historyEl = document.createElement("div");
        historyEl.className = "view-root";
        window.GitHistory.mount(historyEl, state.repo, state.info, state.path);
        historyPath = state.path;
      } else {
        window.GitHistory.refresh(historyEl);
      }
    }
    if (state.view === "status") {
      if (!statusEl) {
        statusEl = document.createElement("div");
        statusEl.className = "view-root";
        window.GitStatusView.mount(statusEl, state.repo, state.info);
      } else {
        window.GitStatusView.refresh(statusEl);
      }
    }
    const roots = [worktreeEl, historyEl, statusEl].filter(Boolean);
    const app = $("app");
    if (roots.length !== app.childElementCount || roots.some((x) => x.parentElement !== app)) {
      app.replaceChildren(...roots);
    }
    worktreeEl.classList.toggle("hidden", state.view !== "worktree");
    if (historyEl) historyEl.classList.toggle("hidden", state.view !== "history");
    if (statusEl) statusEl.classList.toggle("hidden", state.view !== "status");
    if (state.view === "worktree") window.GitWorktree.refresh(worktreeEl);
  }

  // header actions
  $("btn-home").onclick = () => navigate({ repo: "", view: "worktree", path: "" });
  $("btn-new-branch").onclick = () => {
    const name = prompt("新分支名（从当前 HEAD 建）：");
    if (!name) return;
    post("/api/branch", { repo: state.repo, name }).then(async () => {
      toast("已创建并切换到 " + name);
      await refreshRepo(); render();
    }).catch((e) => toast("建分支失败：" + e.message, "err"));
  };
  async function syncAction(kind) {
    const label = kind === "push" ? "推送" : kind === "pull" ? "拉取" : "抓取";
    if (kind !== "fetch" && !confirm(`${label}当前分支？`)) return;
    try {
      await post(`/api/${kind}`, { repo: state.repo, remote: "origin", branch: state.info.branch });
      toast(label + "成功");
      await refreshRepo();
      render();
    } catch (e) {
      toast(label + "失败：" + e.message, "err");
    }
  }
  $("btn-push").onclick = () => syncAction("push");
  $("btn-pull").onclick = () => syncAction("pull");
  $("btn-fetch").onclick = () => syncAction("fetch");
  document.querySelectorAll("[data-view]").forEach((b) => {
    b.onclick = () => {
      const view = b.getAttribute("data-view");
      navigate({ view, path: "" });
    };
  });

  render();
})();
