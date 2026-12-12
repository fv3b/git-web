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
  let leaveGuard = null;
  function setLeaveGuard(fn) { leaveGuard = typeof fn === "function" ? fn : null; }
  window.GitWeb = {
    state, navigate, toast, refreshRepo, setDirty, showModal, hideModal,
    dialog, confirm: confirmDialog, prompt: promptDialog, runTaskDialog,
    showRemoteUrls, setLeaveGuard,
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
    box.scrollTop = 0;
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
    setTimeout(() => {
      const f = box.querySelector("input,textarea,button");
      if (f) {
        try { f.focus({ preventScroll: true }); } catch (e) { f.focus(); }
      }
      // Replacing the modal content keeps its previous scroll position.  Long
      // help dialogs must start at the top even though the primary button at
      // the bottom receives focus.
      box.scrollTop = 0;
    }, 30);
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

  async function navigate(patch) {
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
    render();
    return true;
  }

  // The desktop app registers the `gitweb:` scheme.  A link is the stable
  // address of one page: repo + view + tab + path, independent of the port the
  // local server happened to use.
  function makeAppLink(repo, view, tab, path) {
    if (!repo) return "gitweb://open";
    const parts = [];
    const add = (key, value) => {
      if (value !== undefined && value !== null && value !== "") {
        parts.push(key + "=" + encodeURIComponent(value));
      }
    };
    const targetView = view || "worktree";
    add("repo", repo);
    add("view", targetView);
    if (targetView === "git") add("tab", tab || "status");
    if (path) add("path", path);
    return "gitweb://open?" + parts.join("&");
  }

  function appLink() {
    return makeAppLink(state.repo, state.view, state.tab, state.path);
  }

  function copyAppLink() {
    if (window.GitCtx) GitCtx.copy(appLink());
  }

  function showLinkHelp() {
    const repo = state.repo;
    const currentFile = state.view === "worktree" ? state.path : "";
    const repoPart = repo ? encodeURIComponent(repo) : "<仓库绝对路径>";
    const body = document.createElement("div");
    body.className = "link-help";

    const intro = document.createElement("p");
    intro.textContent = repo
      ? "下面用当前仓库生成链接；带 <...> 的模板把占位符换成实际路径即可。点一下就复制，每个链接都会新开一个窗口。"
      : "先在应用里打开一个仓库，点「链」就能复制实际链接；也可以按下面的格式自己拼。每个链接都会新开一个窗口。";
    body.appendChild(intro);

    const where = document.createElement("p");
    where.className = "hint";
    where.textContent = "复制后粘到浏览器地址栏、文档、快捷指令或脚本里；装了应用就会新开窗口。";
    body.appendChild(where);

    const note = document.createElement("p");
    note.className = "hint";
    note.textContent = "链接里的路径要 URL 编码：/ 写成 %2F，空格写成 %20。应用里复制的链接已经处理好了。";
    body.appendChild(note);

    const addCase = (title, hint, links) => {
      const box = document.createElement("div");
      box.className = "link-case";
      const head = document.createElement("div");
      head.className = "link-case-title";
      head.textContent = title;
      box.appendChild(head);
      if (hint) {
        const p = document.createElement("p");
        p.className = "hint";
        p.textContent = hint;
        box.appendChild(p);
      }
      for (const item of links) {
        if (item.caption) {
          const cap = document.createElement("div");
          cap.className = "link-case-caption";
          cap.textContent = item.caption;
          box.appendChild(cap);
        }
        const code = document.createElement("code");
        code.className = "link-example";
        code.textContent = item.link;
        code.title = item.link.includes("<") ? "复制后把 <...> 换成实际路径" : "点击复制";
        code.onclick = () => GitCtx.copy(item.link);
        box.appendChild(code);
      }
      body.appendChild(box);
    };

    addCase(
      "1. 打开仓库（文件管理）",
      "view=worktree：打开仓库的文件树，再点文件进入编辑。",
      [{ link: repo ? makeAppLink(repo, "worktree") : `gitweb://open?repo=${repoPart}&view=worktree` }],
    );

    const fileHint = currentFile
      ? `view=worktree&path=文件相对路径：当前文件是 ${currentFile}，下面的链接会直接打开它。`
      : "view=worktree&path=文件相对路径：把 <文件相对路径> 换成 src/main.js 这样的仓库内路径，就会直接打开文件编辑。";
    addCase("2. 直接打开文件编辑", fileHint, [{
      link: repo && currentFile
        ? makeAppLink(repo, "worktree", null, currentFile)
        : `gitweb://open?repo=${repoPart}&view=worktree&path=<文件相对路径>`,
    }]);

    addCase(
      "3. 直接进入 Git 管理",
      "view=git&tab=...：tab 换成 status / history / stash，分别打开文件状态、历史、贮藏。",
      [
        { caption: "文件状态", link: repo ? makeAppLink(repo, "git", "status") : `gitweb://open?repo=${repoPart}&view=git&tab=status` },
        { caption: "历史", link: repo ? makeAppLink(repo, "git", "history") : `gitweb://open?repo=${repoPart}&view=git&tab=history` },
        { caption: "贮藏", link: repo ? makeAppLink(repo, "git", "stash") : `gitweb://open?repo=${repoPart}&view=git&tab=stash` },
      ],
    );

    const httpNote = document.createElement("p");
    httpNote.className = "hint";
    httpNote.textContent = `网页版把 gitweb://open 换成 ${location.origin}/，参数不变（需要本地服务正在运行）。`;
    body.appendChild(httpNote);

    showModal({
      title: "用链接打开",
      body,
      actions: [
        { label: "复制当前页链接", kind: "primary", onClick: () => GitCtx.copy(appLink()) },
        { label: "关闭", onClick: () => hideModal() },
      ],
    });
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
          <p class="hint">链接可以直接打开仓库、直接打开某个文件、或直接进入 Git 管理。点「链接怎么用？」看三种写法。</p>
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
    if (state.view === "git" && gitEl && window.GitManage.onActivate) {
      window.GitManage.onActivate(gitEl);
    }
    if (state.view === "worktree") window.GitWorktree.refresh(worktreeEl);
  }

  function refreshWorktree() {
    if (worktreeEl && window.GitWorktree) window.GitWorktree.refresh(worktreeEl);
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
        { label: "复制本页应用链接", run: copyAppLink },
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

  initTheme();
  if (state.repo) writeUrl();
  render();
})();
