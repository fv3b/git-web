/* File Status view: split staged/unstaged lists + diff + commit. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;

  function mount(root, repo, info) {
    const state = {
      repo, info, staged: [], unstaged: [], conflicts: [], selected: null, section: "",
      sort: "status", q: "", diffEditor: null, diffPath: null, diffSection: "",
    };
    const currentInfo = () => (window.GitWeb && window.GitWeb.state && window.GitWeb.state.info) || info || {};
    root.innerHTML = `
      <div class="status-view">
        <aside class="status-sidebar">
          <div class="refs-head"><b>文件状态</b></div>
          <div class="status-side-current">Working Copy</div>
          <div id="status-refs" class="refs-list"></div>
        </aside>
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
          <div class="status-body">
            <div class="status-lists">
              <div class="status-pane staged-pane" id="staged-pane">
                <div class="status-pane-head">
                  <label class="check" title="有已暂存文件时勾选；取消勾选＝全部取消暂存"><input type="checkbox" id="staged-check"> <b>Staged files</b></label>
                  <span id="staged-count" class="hint"></span>
                </div>
                <div class="status-file-list" id="staged-list"></div>
              </div>
              <div class="status-pane unstaged-pane" id="unstaged-pane">
                <div class="status-pane-head">
                  <label class="check" title="勾选＝全部暂存"><input type="checkbox" id="unstaged-check"> <b>Unstaged files</b></label>
                  <span id="unstaged-count" class="hint"></span>
                </div>
                <div class="status-file-list" id="unstaged-list"></div>
              </div>
            </div>
            <div class="status-diff" id="status-diff"><div class="hint pad">选择文件查看 diff</div></div>
          </div>
          <div class="status-commit">
            <div class="commit-avatar">我</div>
            <textarea id="status-message" placeholder="Commit message"></textarea>
            <button id="status-commit" class="btn primary">提交</button>
            <button id="status-commit-push" class="btn">提交并推送</button>
          </div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);

    function sortRows(rows) {
      const copy = rows.slice();
      if (state.sort === "path") copy.sort((a, b) => a.path.localeCompare(b.path));
      else if (state.sort === "name") copy.sort((a, b) => a.path.split("/").pop().localeCompare(b.path.split("/").pop()));
      else copy.sort((a, b) => (a.status || "").localeCompare(b.status || "") || a.path.localeCompare(b.path));
      if (state.q) return copy.filter((x) => x.path.toLowerCase().includes(state.q));
      return copy;
    }

    function rowEl(f, section) {
      const row = document.createElement("div");
      row.className = "status-file-row" + (state.selected === f.path && state.section === section ? " on" : "");
      row.draggable = true;
      const name = f.path.split("/").pop();
      const dir = f.path.slice(0, Math.max(0, f.path.length - name.length));
      row.innerHTML = `<span class="st st-${esc((f.status || "m").toLowerCase())}">${esc(f.status || "M")}</span>
        <span class="status-file-name" title="${esc(f.path)}">${esc(name)}<span class="status-file-dir">${esc(dir)}</span></span>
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
        if (target) select(target[0], target[1], target[0].path === state.diffPath && target[1] === state.diffSection);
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

    async function select(f, section, silent) {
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
      if (f.binary) { host.innerHTML = `<div class="hint pad">二进制文件，无法显示文本 diff。</div>`; return; }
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
        window.GitWeb.refreshRepo().catch(() => {});
      } catch (e) { window.GitWeb.toast(e.message, "err"); }
    }

    async function all(mode, paths) {
      if (!paths.length) return;
      try {
        await post("/api/stage", { repo, paths, mode });
        await refresh();
        window.GitWeb.refreshRepo().catch(() => {});
      } catch (e) { window.GitWeb.toast(e.message, "err"); }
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
        loadRefs();
        window.GitWeb.refreshRepo().catch(() => {});
      } catch (e) {
        window.GitWeb.toast("提交失败：" + e.message, "err");
      } finally {
        $("status-commit").disabled = state.staged.length === 0;
        $("status-commit-push").disabled = state.staged.length === 0 || !(currentInfo().remotes || []).length;
      }
    }

    async function loadRefs() {
      try {
        const r = await get("/api/branches", { repo });
        const list = $("status-refs");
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
        group("Branches", r.local);
        group("Tags", r.tags);
        group("Remotes", r.remote);
      } catch (e) { /* sidebar is informational */ }
    }

    $("status-sort").onchange = (e) => { state.sort = e.target.value; renderLists(); };
    $("status-search").oninput = (e) => { state.q = e.target.value.trim().toLowerCase(); renderLists(); };
    $("staged-check").onchange = (e) => {
      if (!e.target.checked) all("unstage", state.staged.map((x) => x.path));
      else renderLists();
    };
    // Section checkbox is a bulk switch: stage everything / unstage everything.
    $("unstaged-check").onchange = (e) => {
      if (e.target.checked) all("stage", state.unstaged.map((x) => x.path));
      else renderLists();
    };
    $("status-commit").onclick = () => commit(false);
    $("status-commit-push").onclick = () => commit(true);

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

    root.__refresh = async () => { await refresh(); loadRefs(); };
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
