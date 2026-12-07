/* File Status view: split staged/unstaged lists + diff + commit.
   Can be mounted standalone or embedded inside the Git management page. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;
  const LS_W = "git-web.statusListW";
  const LS_H = "git-web.statusStagedH";
  const STATUS_LABELS = { A: "新增", M: "修改", D: "删除", R: "重命名", C: "解决冲突", U: "新增", "?": "新增" };

  function mount(root, repo, info, options) {
    const opts = options || {};
    const embedded = !!opts.embedded;
    const state = {
      repo, info, staged: [], unstaged: [], conflicts: [], selected: null, section: "",
      sort: "status", q: "", diffEditor: null, diffPath: null, diffSection: "",
      listW: window.GitSplit ? GitSplit.num(LS_W, 52) : 52,
      stagedH: window.GitSplit ? GitSplit.num(LS_H, 38) : 38,
      commitH: window.GitSplit ? GitSplit.num("git-web.statusCommitH", 76) : 76,
    };
    const currentInfo = () => (window.GitWeb && window.GitWeb.state && window.GitWeb.state.info) || info || {};

    root.innerHTML = `
      <div class="status-view${embedded ? " embedded" : ""}">
        ${embedded ? "" : `<aside class="status-sidebar">
          <div class="refs-head"><b>文件状态</b></div>
          <div class="status-side-current">工作副本</div>
          <div id="status-refs" class="refs-list"></div>
        </aside>`}
        <section class="status-main">
          <div class="status-filter">
            <select id="status-sort" title="排序">
              <option value="status">按文件状态排序</option>
              <option value="path">按路径排序</option>
              <option value="name">按文件名排序</option>
            </select>
            <input id="status-search" placeholder="搜索文件" autocomplete="off">
            <span class="sp"></span>
            <span id="status-summary" class="hint"></span>
          </div>
          <div class="status-body" id="status-body">
            <div class="status-lists" id="status-lists">
              <div class="status-pane staged-pane" id="staged-pane">
                <div class="status-pane-head">
                  <label class="check" title="有已暂存文件时勾选；取消勾选＝全部取消暂存"><input type="checkbox" id="staged-check"> <b>已暂存文件</b></label>
                  <span id="staged-count" class="hint"></span>
                </div>
                <div class="status-file-list" id="staged-list"></div>
              </div>
              <div class="split-h status-split-h" id="status-split-h" role="separator" aria-orientation="horizontal" title="拖动调整已暂存 / 未暂存高度"></div>
              <div class="status-pane unstaged-pane" id="unstaged-pane">
                <div class="status-pane-head">
                  <label class="check" title="勾选＝全部暂存"><input type="checkbox" id="unstaged-check"> <b>未暂存文件</b></label>
                  <span id="unstaged-count" class="hint"></span>
                </div>
                <div class="status-file-list" id="unstaged-list"></div>
              </div>
            </div>
            <div class="split-v" id="status-split-v" role="separator" aria-orientation="vertical" title="拖动调整列表与 diff 宽度"></div>
            <div class="status-diff" id="status-diff"><div class="hint pad">选择文件查看差异</div></div>
          </div>
          <div class="split-h" id="status-commit-split" role="separator" aria-orientation="horizontal" title="拖动调整提交区高度"></div>
          <div class="status-commit">
            <div class="commit-avatar">我</div>
            <div class="commit-box">
              <textarea id="status-message" placeholder="提交说明（Ctrl+Enter 提交）"></textarea>
              <div class="commit-tools">
                <button id="status-gen" class="link-btn" title="根据已暂存文件生成一段可编辑的提交说明">生成提交日志</button>
                <span id="status-commit-hint" class="hint"></span>
              </div>
            </div>
            <button id="status-commit" class="btn primary">提交</button>
            <button id="status-commit-push" class="btn">提交并推送</button>
          </div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const bodyEl = $("status-body");
    const listsEl = $("status-lists");
    const mainEl = root.querySelector(".status-main");

    function applySizes() {
      bodyEl.style.setProperty("--status-list-w", state.listW + "%");
      listsEl.style.setProperty("--staged-h", state.stagedH + "%");
      mainEl.style.setProperty("--status-commit-h", state.commitH + "px");
    }
    applySizes();

    function sortRows(rows) {
      const copy = rows.slice();
      if (state.sort === "path") copy.sort((a, b) => a.path.localeCompare(b.path));
      else if (state.sort === "name") copy.sort((a, b) => a.path.split("/").pop().localeCompare(b.path.split("/").pop()));
      else copy.sort((a, b) => (a.status || "").localeCompare(b.status || "") || a.path.localeCompare(b.path));
      if (state.q) return copy.filter((x) => x.path.toLowerCase().includes(state.q));
      return copy;
    }

    function dirtyCount() {
      const set = new Set();
      for (const f of state.staged) set.add(f.path);
      for (const f of state.unstaged) set.add(f.path);
      for (const f of state.conflicts) set.add(f);
      return set.size;
    }

    function rowEl(f, section) {
      const row = document.createElement("div");
      row.className = "status-file-row" + (state.selected === f.path && state.section === section ? " on" : "");
      row.draggable = true;
      row.title = f.path;
      const name = f.path.split("/").pop();
      const dir = f.path.slice(0, Math.max(0, f.path.length - name.length));
      row.innerHTML = `<span class="st st-${esc((f.status || "m").toLowerCase())}">${esc(f.status || "M")}</span>
        <span class="status-file-name">${esc(name)}<span class="status-file-dir">${esc(dir)}</span></span>
        <button class="mini" title="${section === "staged" ? "取消暂存" : "暂存"}">${section === "staged" ? "−" : "＋"}</button>`;
      row.onclick = (e) => {
        if (e.target.closest("button")) return;
        select(f, section);
      };
      row.querySelector("button").onclick = (e) => {
        e.stopPropagation();
        move(f, section === "staged" ? "unstage" : "stage");
      };
      row.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/plain", JSON.stringify({ path: f.path, section }));
        e.dataTransfer.effectAllowed = "move";
      });
      row.oncontextmenu = (e) => {
        e.preventDefault();
        const items = [
          { label: "查看差异", run: () => select(f, section) },
          { label: section === "staged" ? "取消暂存" : "暂存", run: () => move(f, section === "staged" ? "unstage" : "stage") },
          null,
          { label: "查看文件历史", run: () => opts.onOpenHistory && opts.onOpenHistory(f.path) },
          { label: "在文件管理中打开", run: () => opts.onOpenFile && opts.onOpenFile(f.path) },
          null,
          { label: "复制路径", run: () => window.GitCtx && GitCtx.copy(f.path) },
        ];
        if (window.GitCtx) GitCtx.menu(e, items);
      };
      return row;
    }

    function renderLists() {
      const staged = sortRows(state.staged);
      const unstaged = sortRows(state.unstaged);
      $("staged-list").replaceChildren(...staged.map((f) => rowEl(f, "staged")));
      $("unstaged-list").replaceChildren(...unstaged.map((f) => rowEl(f, "unstaged")));
      if (!staged.length) $("staged-list").innerHTML = `<div class="hint pad">没有已暂存文件</div>`;
      if (!unstaged.length) $("unstaged-list").innerHTML = `<div class="hint pad">没有未暂存文件</div>`;
      $("staged-count").textContent = staged.length ? `${staged.length} 个` : "";
      $("unstaged-count").textContent = unstaged.length ? `${unstaged.length} 个` : "";
      $("status-summary").textContent = `${state.staged.length} 已暂存 · ${state.unstaged.length} 未暂存`;
      $("staged-check").checked = state.staged.length > 0 && staged.length === state.staged.length;
      $("unstaged-check").checked = false;
      $("status-commit").disabled = state.staged.length === 0;
      $("status-commit-push").disabled = state.staged.length === 0 || !(currentInfo().remotes || []).length;
      const hint = $("status-commit-hint");
      if (hint) hint.textContent = state.staged.length ? `${state.staged.length} 个文件将进入本次提交` : "先暂存文件";
      if (opts.onCount) opts.onCount(dirtyCount());
    }

    async function refresh() {
      try {
        const st = await get("/api/status", { repo });
        state.staged = st.staged || [];
        state.conflicts = st.conflicts || [];
        state.unstaged = (st.unstaged || []).concat(
          state.conflicts.map((path) => ({ path, status: "C", conflict: true }))
        );
        renderLists();
        let target = null;
        if (state.selected) {
          const inStaged = state.staged.find((x) => x.path === state.selected);
          const inUnstaged = state.unstaged.find((x) => x.path === state.selected);
          if (state.section === "staged" && inStaged) target = [inStaged, "staged"];
          else if (state.section === "unstaged" && inUnstaged) target = [inUnstaged, "unstaged"];
          else if (inStaged && !inUnstaged) target = [inStaged, "staged"];
          else if (inUnstaged) target = [inUnstaged, "unstaged"];
          else if (inStaged) target = [inStaged, "staged"];
        }
        if (!target) {
          target = state.staged[0] ? [state.staged[0], "staged"] : (state.unstaged[0] ? [state.unstaged[0], "unstaged"] : null);
        }
        if (target) select(target[0], target[1]);
        else {
          state.selected = null; state.section = "";
          if (state.diffEditor) { state.diffEditor.destroy(); state.diffEditor = null; }
          state.diffPath = null; state.diffSection = "";
          $("status-diff").innerHTML = `<div class="hint pad">没有改动</div>`;
        }
      } catch (e) {
        $("status-diff").innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    function select(f, section) {
      state.selected = f.path;
      state.section = section;
      renderLists();
      if (state.diffEditor && state.diffPath === f.path && state.diffSection === section) {
        state.diffEditor.refresh();
        return;
      }
      const host = $("status-diff");
      if (state.diffEditor) { state.diffEditor.destroy(); state.diffEditor = null; }
      host.innerHTML = "";
      state.diffPath = f.path;
      state.diffSection = section;
      if (f.binary) { host.innerHTML = `<div class="hint pad">二进制文件，无法显示文本差异。</div>`; return; }
      state.diffEditor = window.GitEditor.mountEditor(host, {
        repo, path: f.path, readonly: true, view: section === "staged" ? "staged" : "unstaged",
        onState: (msg) => { if (msg.type === "changed" || msg.type === "saved") refresh(); },
        onError: (message) => window.GitWeb.toast(message, "err"),
      });
    }

    async function move(f, mode) {
      try {
        await post("/api/stage", { repo, paths: [f.path], mode });
        await refresh();
        if (opts.onChanged) opts.onChanged();
        window.GitWeb.refreshRepo().catch(() => {});
      } catch (e) { window.GitWeb.toast(e.message, "err"); }
    }

    async function all(mode, paths) {
      if (!paths.length) return;
      try {
        await post("/api/stage", { repo, paths, mode });
        await refresh();
        if (opts.onChanged) opts.onChanged();
        window.GitWeb.refreshRepo().catch(() => {});
      } catch (e) { window.GitWeb.toast(e.message, "err"); }
    }

    function generateLog() {
      if (!state.staged.length) { window.GitWeb.toast("先暂存文件再生成日志", "err"); return; }
      const rows = state.staged.slice().sort((a, b) => a.path.localeCompare(b.path));
      const labels = (f) => STATUS_LABELS[(f.status || "M").toUpperCase()] || "修改";
      let title;
      if (rows.length === 1) {
        title = `${labels(rows[0])} ${rows[0].path}`;
      } else {
        const kinds = new Set(rows.map((f) => labels(f)));
        title = kinds.size === 1 ? `${[...kinds][0]} ${rows.length} 个文件` : `更新 ${rows.length} 个文件`;
      }
      const lines = rows.map((f) => `- ${labels(f)} ${f.path}`);
      const value = rows.length === 1 ? title : title + "\n\n" + lines.join("\n");
      $("status-message").value = value;
      $("status-message").focus();
      $("status-message").setSelectionRange(value.length, value.length);
    }

    async function commit(pushAfter) {
      const message = $("status-message").value;
      if (!message.trim()) { window.GitWeb.toast("先写提交说明", "err"); return; }
      $("status-commit").disabled = true;
      $("status-commit-push").disabled = true;
      try {
        const r = await post("/api/commit", { repo, message });
        $("status-message").value = "";
        window.GitWeb.toast("已提交 " + r.hash.slice(0, 7));
        if (pushAfter) {
          try {
            const remotes = currentInfo().remotes || [];
            const remote = remotes.includes("origin") ? "origin" : remotes[0];
            await post("/api/push", { repo, remote, branch: currentInfo().branch });
            window.GitWeb.toast("已提交并推送");
          } catch (e) { window.GitWeb.toast("已提交，但推送失败：" + e.message, "err"); }
        }
        await refresh();
        if (opts.onChanged) opts.onChanged();
        window.GitWeb.refreshRepo().catch(() => {});
      } catch (e) {
        window.GitWeb.toast("提交失败：" + e.message, "err");
      } finally {
        $("status-commit").disabled = state.staged.length === 0;
        $("status-commit-push").disabled = state.staged.length === 0 || !(currentInfo().remotes || []).length;
      }
    }

    async function loadRefs() {
      if (embedded) return;
      try {
        const r = await get("/api/branches", { repo });
        const list = $("status-refs");
        if (!list) return;
        list.replaceChildren();
        const group = (label, rows) => {
          if (!rows || !rows.length) return;
          const h = document.createElement("div"); h.className = "refs-group-title"; h.textContent = label; list.appendChild(h);
          for (const b of rows) {
            const d = document.createElement("div");
            d.className = "ref-row" + (b.name === r.current ? " current" : "");
            d.textContent = b.name;
            list.appendChild(d);
          }
        };
        group("分支", r.local);
        group("标签", r.tags);
        group("远程", r.remote);
      } catch (e) { /* informational sidebar */ }
    }

    $("status-sort").onchange = (e) => { state.sort = e.target.value; renderLists(); };
    $("status-search").oninput = (e) => { state.q = e.target.value.trim().toLowerCase(); renderLists(); };
    $("staged-check").onchange = (e) => {
      if (!e.target.checked) all("unstage", state.staged.map((x) => x.path));
      else renderLists();
    };
    $("unstaged-check").onchange = (e) => {
      if (e.target.checked) all("stage", state.unstaged.map((x) => x.path));
      else renderLists();
    };
    $("status-commit").onclick = () => commit(false);
    $("status-commit-push").onclick = () => commit(true);
    $("status-gen").onclick = generateLog;
    $("status-message").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        commit(e.shiftKey);
      }
    });

    for (const id of ["staged-pane", "unstaged-pane"]) {
      const pane = $(id);
      pane.addEventListener("dragover", (e) => { e.preventDefault(); pane.classList.add("drag-over"); });
      pane.addEventListener("dragleave", () => pane.classList.remove("drag-over"));
      pane.addEventListener("drop", (e) => {
        e.preventDefault(); pane.classList.remove("drag-over");
        try {
          const data = JSON.parse(e.dataTransfer.getData("text/plain"));
          if (!data.path) return;
          if (id === "staged-pane" && data.section !== "staged") move({ path: data.path }, "stage");
          if (id === "unstaged-pane" && data.section !== "unstaged") move({ path: data.path }, "unstage");
        } catch (error) {}
      });
    }

    if (window.GitSplit) {
      GitSplit.drag($("status-split-v"), (ev) => {
        const r = bodyEl.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientX - r.left) / Math.max(1, r.width)) * 100, 28, 72);
        state.listW = pct;
        bodyEl.style.setProperty("--status-list-w", pct + "%");
      }, () => GitSplit.save(LS_W, state.listW));
      GitSplit.drag($("status-split-h"), (ev) => {
        const r = listsEl.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientY - r.top) / Math.max(1, r.height)) * 100, 16, 84);
        state.stagedH = pct;
        listsEl.style.setProperty("--staged-h", pct + "%");
      }, () => GitSplit.save(LS_H, state.stagedH));
      GitSplit.drag($("status-commit-split"), (ev) => {
        const r = mainEl.getBoundingClientRect();
        const h = GitSplit.clamp(r.bottom - ev.clientY, 60, 320);
        state.commitH = h;
        mainEl.style.setProperty("--status-commit-h", h + "px");
      }, () => GitSplit.save("git-web.statusCommitH", state.commitH));
    }

    root.__refresh = async () => { await refresh(); loadRefs(); };
    root.__focusMessage = () => { const t = $("status-message"); if (t) t.focus(); };
    const onFocus = () => { if (!root.classList.contains("hidden")) refresh(); };
    const onVisible = () => { if (!document.hidden) onFocus(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    root.__destroy = () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      if (state.diffEditor) { state.diffEditor.destroy(); state.diffEditor = null; }
      state.diffPath = null;
    };
    loadRefs();
    refresh();
  }

  window.GitStatusView = { mount, refresh: (root) => root?.__refresh?.() };
})();
