/* File Status view: staged/unstaged lists + compact hunk list + commit. */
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
      repo, info, staged: [], unstaged: [], conflicts: [],
      sel: new Map(), anchorKey: null,
      sort: "status", q: "",
      listW: window.GitSplit ? GitSplit.num(LS_W, 52) : 52,
      stagedH: window.GitSplit ? GitSplit.num(LS_H, 38) : 38,
      commitH: window.GitSplit ? GitSplit.num("git-web.statusCommitH", 76) : 76,
      hunks: null, hunkToken: 0, refreshToken: 0, generating: false,
      pendingCommit: null, editor: null, editPath: "", editKey: "",
      editDirty: false, leavePromise: null, savingForLeave: false,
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
            <span class="pane-actions" id="status-actions"></span>
            <span class="pane-sep" aria-hidden="true"></span>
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
            <div class="split-v" id="status-split-v" role="separator" aria-orientation="vertical" title="拖动调整列表与改动块宽度"></div>
            <div class="status-diff" id="status-diff"><div class="hint pad">选择文件查看改动块</div></div>
          </div>
          <div class="split-h" id="status-commit-split" role="separator" aria-orientation="horizontal" title="拖动调整提交区高度"></div>
          <div class="status-commit">
            <div class="commit-avatar">我</div>
            <div class="commit-box">
              <textarea id="status-message" placeholder="提交说明（${/Mac/.test(navigator.platform) ? "⌘" : "Ctrl"}+Enter 提交）"></textarea>
              <div class="commit-tools">
                <button id="status-gen" class="link-btn" title="让 Agent 根据已暂存改动生成一段简短、可编辑的提交说明">生成提交日志</button>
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

    const rowKey = (f, section) => section + ":" + f.path;

    function sortRows(rows) {
      const copy = rows.slice();
      if (state.sort === "path") copy.sort((a, b) => a.path.localeCompare(b.path));
      else if (state.sort === "name") copy.sort((a, b) => a.path.split("/").pop().localeCompare(b.path.split("/").pop()));
      else copy.sort((a, b) => (a.status || "").localeCompare(b.status || "") || a.path.localeCompare(b.path));
      if (state.q) return copy.filter((x) => x.path.toLowerCase().includes(state.q));
      return copy;
    }

    function rowsFor(section) {
      return sortRows(section === "staged" ? state.staged : state.unstaged);
    }

    function selectedItems() {
      return [...state.sel.entries()].map(([key, item]) => {
        const row = findRow(item);
        return row ? { key, section: item.section, ...row } : { key, ...item };
      });
    }

    function findRow(item) {
      const list = item.section === "staged" ? state.staged : state.unstaged;
      return list.find((x) => x.path === item.path) || null;
    }

    function dirtyCount() {
      const set = new Set();
      for (const f of state.staged) set.add(f.path);
      for (const f of state.unstaged) set.add(f.path);
      for (const f of state.conflicts) set.add(f);
      return set.size;
    }

    function rowEl(f, section) {
      const key = rowKey(f, section);
      const row = document.createElement("div");
      row.className = "status-file-row" + (state.sel.has(key) ? " on" : "") +
        (f.conflict ? " conflict-row" : "") + (f.resolved ? " resolved-conflict" : "");
      row.draggable = true;
      row.title = f.old_path ? `${f.old_path} → ${f.path}` : f.path;
      const name = f.path.split("/").pop();
      const dir = f.path.slice(0, Math.max(0, f.path.length - name.length));
      const addTitle = section === "staged"
        ? "取消暂存"
        : (f.conflict && !f.resolved ? "标记冲突已解决" : (f.resolved ? "暂存已解决的冲突" : "暂存"));
      const pending = f.resolved && section !== "staged" ? window.GitBadges.pendingBadge() : "";
      const markBtn = !!(f.conflict && !f.resolved);
      row.innerHTML = `${window.GitBadges.statusBadge(f.status || "M")}${pending}
        <span class="status-file-name"><span class="sname">${esc(name)}</span><span class="status-file-dir">${esc(dir)}</span>${f.old_path ? `<span class="move-from" title="从 ${esc(f.old_path)} 移动到 ${esc(f.path)}">← ${esc(f.old_path)}</span>` : ""}</span>
        <button class="mini${markBtn ? " mark" : ""}" title="${addTitle}">${section === "staged" ? "−" : (markBtn ? "⚑" : "＋")}</button>`;
      row.onclick = async (e) => {
        if (e.target.closest("button")) return;
        await selectRow(f, section, e);
      };
      row.querySelector("button").onclick = (e) => {
        e.stopPropagation();
        if (section === "staged") move(f, "unstage");
        else if (f.conflict && !f.resolved) markResolved([f.path], { confirm: true });
        else move(f, "stage");
      };
      row.addEventListener("dragstart", (e) => {
        e.dataTransfer.setData("text/plain", JSON.stringify({ path: f.path, section }));
        e.dataTransfer.effectAllowed = "move";
      });
      row.oncontextmenu = async (e) => {
        e.preventDefault();
        if (!state.sel.has(key)) {
          const ok = await selectRow(f, section, null);
          if (!ok) return;
        }
        fileMenu(e);
      };
      return row;
    }

    function refreshCommitUi() {
      const commitBtn = $("status-commit");
      const pushBtn = $("status-commit-push");
      const genBtn = $("status-gen");
      const hint = $("status-commit-hint");
      const pending = state.pendingCommit;
      if (commitBtn) {
        commitBtn.disabled = state.staged.length === 0;
        commitBtn.textContent = pending === "commit" ? "生成后提交" : "提交";
        commitBtn.classList.toggle("pending", pending === "commit");
        commitBtn.title = pending === "commit"
          ? "生成完成后自动提交；再点一次取消"
          : "提交已暂存文件";
      }
      if (pushBtn) {
        pushBtn.disabled = state.staged.length === 0 || !(currentInfo().remotes || []).length;
        pushBtn.textContent = pending === "push" ? "生成后提交并推送" : "提交并推送";
        pushBtn.classList.toggle("pending", pending === "push");
        pushBtn.title = pending === "push"
          ? "生成完成后自动提交并推送；再点一次取消"
          : "提交已暂存文件并推送";
      }
      if (genBtn) {
        genBtn.disabled = state.generating || state.staged.length === 0;
        genBtn.textContent = state.generating ? "生成中…" : "生成提交日志";
      }
      if (hint) {
        if (state.generating && pending) {
          hint.textContent = pending === "push"
            ? "生成完成后自动提交并推送（再点一次取消）"
            : "生成完成后自动提交（再点一次取消）";
        } else {
          hint.textContent = state.staged.length ? `${state.staged.length} 个文件将进入本次提交` : "先暂存文件";
        }
      }
    }

    function renderLists() {
      const staged = rowsFor("staged");
      const unstaged = rowsFor("unstaged");
      $("staged-list").replaceChildren(...staged.map((f) => rowEl(f, "staged")));
      $("unstaged-list").replaceChildren(...unstaged.map((f) => rowEl(f, "unstaged")));
      if (!staged.length) $("staged-list").innerHTML = `<div class="hint pad">没有已暂存文件</div>`;
      if (!unstaged.length) $("unstaged-list").innerHTML = `<div class="hint pad">没有未暂存文件</div>`;
      $("staged-count").textContent = staged.length ? `${staged.length} 个` : "";
      $("unstaged-count").textContent = unstaged.length ? `${unstaged.length} 个` : "";
      const conflictN = state.unstaged.filter((f) => f.conflict).length;
      const pendingN = state.unstaged.filter((f) => f.conflict && f.resolved).length;
      const unresolvedN = conflictN - pendingN;
      $("status-summary").innerHTML = `${state.staged.length} 已暂存 · ${state.unstaged.length - conflictN} 未暂存` +
        (unresolvedN ? ` · <span class="conflict-count">${unresolvedN} 冲突</span>` : "") +
        (pendingN ? ` · <span class="pending-count">${pendingN} 已解决待暂存</span>` : "");
      $("staged-check").checked = state.staged.length > 0 && staged.length === state.staged.length;
      $("unstaged-check").checked = false;
      refreshCommitUi();
      if (opts.onCount) opts.onCount(dirtyCount());
    }

    async function selectRow(f, section, e, silent) {
      const key = rowKey(f, section);
      if (state.editor) {
        if (state.editKey === key) return true;
        if (!(await confirmLeaveEdit())) return false;
      }
      const order = rowsFor(section).map((x) => rowKey(x, section));
      if (e && e.shiftKey && state.anchorKey) {
        const a = order.indexOf(state.anchorKey);
        const b = order.indexOf(key);
        if (a >= 0 && b >= 0) {
          if (!(e.ctrlKey || e.metaKey)) state.sel.clear();
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          for (let i = lo; i <= hi; i++) {
            const k = order[i];
            state.sel.set(k, { path: k.slice(k.indexOf(":") + 1), section });
          }
        } else {
          state.sel.clear();
          state.sel.set(key, { path: f.path, section });
        }
      } else if (e && (e.ctrlKey || e.metaKey)) {
        if (state.sel.has(key)) state.sel.delete(key);
        else state.sel.set(key, { path: f.path, section });
        state.anchorKey = key;
      } else {
        state.sel.clear();
        state.sel.set(key, { path: f.path, section });
        state.anchorKey = key;
      }
      if (!state.sel.size) state.anchorKey = null;
      renderLists();
      if (!silent) renderHunks();
      return true;
    }

    async function refresh() {
      const token = ++state.refreshToken;
      try {
        const st = await get("/api/status", {
          repo,
          merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
        });
        if (token !== state.refreshToken) return;
        state.staged = st.staged || [];
        state.conflicts = st.conflicts || [];
        const resolved = new Set(st.resolved_conflicts || []);
        state.unstaged = (st.unstaged || []).concat(
          state.conflicts.map((path) => ({
            path, status: "C", conflict: true, resolved: resolved.has(path),
          }))
        );
        const valid = new Set();
        for (const f of state.staged) valid.add(rowKey(f, "staged"));
        for (const f of state.unstaged) valid.add(rowKey(f, "unstaged"));
        for (const key of [...state.sel.keys()]) if (!valid.has(key)) state.sel.delete(key);
        if (!state.sel.size) {
          if (state.staged[0]) state.sel.set(rowKey(state.staged[0], "staged"), { path: state.staged[0].path, section: "staged" });
          else if (state.unstaged[0]) state.sel.set(rowKey(state.unstaged[0], "unstaged"), { path: state.unstaged[0].path, section: "unstaged" });
        }
        renderLists();
        if (!state.editor) await renderHunks();
      } catch (e) {
        if (token !== state.refreshToken) return;
        $("status-diff").innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    async function renderHunks() {
      if (state.editor) return;
      const host = $("status-diff");
      const items = selectedItems().sort((a, b) => {
        if (a.section !== b.section) return a.section === "staged" ? -1 : 1;
        return a.path.localeCompare(b.path);
      });
      if (!items.length) {
        if (state.hunks) { state.hunks.destroy(); state.hunks = null; }
        host.innerHTML = `<div class="hint pad">选择文件查看改动块</div>`;
        return;
      }
      const token = ++state.hunkToken;
      host.innerHTML = `<div class="hint pad">加载改动…</div>`;
      try {
        const groups = await Promise.all(items.map(async (item) => {
          const f = findRow(item);
          if (!f) return null;
          const mode = item.section === "staged" ? "staged" : "unstaged";
          const d = await get("/api/hunks", {
            repo, path: f.path, mode, old_path: f.old_path || "",
          });
          const blobUrl = (side) => {
            const params = { repo, path: f.path, mode, side };
            if (f.old_path) params.old_path = f.old_path;
            return `/api/blob?${new URLSearchParams(params)}`;
          };
          return {
            path: f.path,
            old_path: f.old_path || "",
            status: f.status || "M",
            mode: item.section === "staged" ? "unstage" : (f.conflict ? "conflict" : "stage"),
            conflict: !!f.conflict,
            resolved: !!f.resolved,
            binary: !!d.binary,
            hunks: d.hunks || [],
            old_size: d.old_size,
            new_size: d.new_size,
            kind: d.kind,
            mime: d.mime,
            old_lfs: !!d.old_lfs,
            new_lfs: !!d.new_lfs,
            large_text: !!d.large_text,
            diff_summary: d.diff_summary || null,
            old_url: blobUrl("old"),
            new_url: blobUrl("new"),
          };
        }));
        if (token !== state.hunkToken || state.editor) return;
        const list = groups.filter(Boolean);
        if (state.hunks) { state.hunks.destroy(); state.hunks = null; }
        host.innerHTML = "";
        state.hunks = window.GitHunks.mount(host, list, {
          onAction: hunkAction,
          onGroupAction: hunkGroupAction,
          onEditGroup: (group) => beginEdit(group.path),
        });
      } catch (e) {
        if (token !== state.hunkToken) return;
        host.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    function renderEditor(path) {
      const host = $("status-diff");
      if (state.hunks) { state.hunks.destroy(); state.hunks = null; }
      host.innerHTML = `
        <div class="status-edit">
          <div class="status-edit-bar">
            <span class="status-edit-title" title="${esc(path)}">编辑 ${esc(path)}</span>
            <span class="status-edit-dirty" id="status-edit-dirty"></span>
            <span class="sp"></span>
            <span class="hint">Ctrl/⌘+S 保存并退出</span>
            <button class="btn tiny" id="status-edit-exit">退出编辑</button>
          </div>
          <div class="status-edit-host" id="status-edit-host"></div>
        </div>`;
      $("status-edit-exit").onclick = () => { requestExitEdit(); };
      state.editor = window.GitEditor.mountEditor($("status-edit-host"), {
        repo, path,
        view: "all",
        autoReveal: true,
        onDirty: (dirty) => {
          if (state.editPath !== path) return;
          state.editDirty = !!dirty;
          const dot = $("status-edit-dirty");
          if (dot) dot.textContent = state.editDirty ? "● 未保存" : "";
        },
        onState: (msg) => {
          if (state.editPath !== path) return;
          if (msg.type === "saved" && !state.savingForLeave) {
            setTimeout(() => {
              if (state.editor && state.editPath === path) {
                finishEdit({
                  refresh: true,
                  toast: "已保存",
                });
              }
            }, 0);
          }
        },
        onError: (message) => window.GitWeb.toast(message, "err"),
      });
    }

    async function beginEdit(path) {
      const f = state.unstaged.find((x) => x.path === path);
      if (!f) return;
      const key = rowKey(f, "unstaged");
      if (state.editor && state.editKey === key) return;
      if (!(await confirmLeaveEdit())) return;
      if (state.editor) return;
      state.editKey = key;
      state.editPath = path;
      state.editDirty = false;
      state.sel.clear();
      state.sel.set(key, { path, section: "unstaged" });
      state.anchorKey = key;
      renderLists();
      renderEditor(path);
    }

    function finishEdit(options) {
      const o = options || {};
      if (!state.editor && !state.editPath) return;
      const editor = state.editor;
      state.editor = null;
      state.editPath = "";
      state.editKey = "";
      state.editDirty = false;
      state.leavePromise = null;
      state.savingForLeave = false;
      if (editor) editor.destroy();
      if (o.refresh) {
        refresh().catch((e) => window.GitWeb.toast("刷新失败：" + e.message, "err"));
      } else {
        renderHunks();
      }
      if (o.toast) window.GitWeb.toast(o.toast);
    }

    async function requestExitEdit() {
      if (!(await confirmLeaveEdit())) return;
      if (state.editor) finishEdit();
    }

    function confirmLeaveEdit() {
      if (!state.editor) return Promise.resolve(true);
      if (!state.editDirty) { finishEdit(); return Promise.resolve(true); }
      if (state.leavePromise) return state.leavePromise;
      const path = state.editPath;
      state.leavePromise = (async () => {
        const body = document.createElement("p");
        body.className = "dialog-text";
        body.textContent = `文件 ${path} 还有未保存的修改。要先保存吗？`;
        const choice = await window.GitWeb.dialog({
          title: "未保存的修改",
          body,
          actions: [
            { label: "取消", value: "cancel" },
            { label: "不保存", value: "discard", kind: "danger" },
            { label: "保存并继续", value: "save", kind: "primary" },
          ],
        });
        if (choice === "discard") { finishEdit(); return true; }
        if (choice !== "save") return false;
        const editor = state.editor;
        if (!editor || !editor.saveAndWait) {
          window.GitWeb.toast("保存组件未就绪，已留在编辑状态", "err");
          return false;
        }
        const ok = await (async () => {
          state.savingForLeave = true;
          try { return await editor.saveAndWait(); }
          finally { state.savingForLeave = false; }
        })();
        if (!ok) {
          window.GitWeb.toast("保存未完成，已留在编辑状态", "err");
          return false;
        }
        finishEdit();
        return true;
      })().finally(() => { state.leavePromise = null; });
      return state.leavePromise;
    }

    async function hasConflictMarkers(path) {
      try {
        const r = await get("/api/file", { repo, path });
        return typeof r.text === "string" &&
          /^(?:<{7}(?: |$)|={7}$|\|{7}(?: |$)|>{7}(?: |$))/m.test(r.text);
      } catch (e) {
        return false;
      }
    }

    async function confirmConflictMarkers(paths) {
      const hits = [];
      for (const path of paths) {
        if (await hasConflictMarkers(path)) hits.push(path);
      }
      if (!hits.length) return true;
      const label = hits.length === 1 ? hits[0] : `${hits.length} 个文件`;
      return !!(await window.GitWeb.confirm(
        "还有冲突标记",
        `${label} 里还留着 <<<<<<< / ======= / >>>>>>> 冲突标记。暂存后这些标记会一起提交，确定继续？`,
        { okLabel: "仍然暂存", danger: true },
      ));
    }

    async function markResolved(paths, options) {
      const o = options || {};
      if (!paths.length) return false;
      if (o.confirm) {
        const label = paths.length === 1 ? paths[0] : `${paths.length} 个文件`;
        if (!(await window.GitWeb.confirm(
          "标记冲突已解决",
          `把 ${label} 标记为冲突已解决？`,
          { okLabel: "标记已解决" },
        ))) return false;
      }
      try {
        await post("/api/resolve-conflict", { repo, paths, resolved: true });
        window.GitWeb.toast("已标记冲突已解决");
        await refresh();
        afterChange();
        return true;
      } catch (e) {
        window.GitWeb.toast("标记冲突失败：" + e.message, "err");
        return false;
      }
    }

    async function unmarkResolved(paths) {
      if (!paths.length) return;
      try {
        await post("/api/resolve-conflict", { repo, paths, resolved: false });
        window.GitWeb.toast("已取消“冲突已解决”标记");
        await refresh();
        afterChange();
      } catch (e) {
        window.GitWeb.toast("取消标记失败：" + e.message, "err");
      }
    }

    async function stagePaths(paths, markerPaths) {
      if (!paths.length) return false;
      if (markerPaths && markerPaths.length && !(await confirmConflictMarkers(markerPaths))) return false;
      try {
        await post("/api/stage", {
          repo, paths, mode: "stage",
          merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
        });
        window.GitWeb.toast(markerPaths && markerPaths.length ? "已暂存已解决的冲突" : "已暂存");
        await refresh();
        afterChange();
        return true;
      } catch (e) {
        window.GitWeb.toast("暂存失败：" + e.message, "err");
        return false;
      }
    }

    async function hunkGroupAction(group, action) {
      if (action === "resolve") {
        await markResolved([group.path]);
        return;
      }
      if (action === "stage-resolved") {
        await stagePaths([group.path], [group.path]);
        return;
      }
      if (action === "unmark") {
        await unmarkResolved([group.path]);
        return;
      }
      if (action === "reset") {
        if (!(await window.GitWeb.confirm(
          "还原冲突",
          `丢弃 ${group.path} 的本地解决改动，恢复 Git 生成的冲突标记？冲突仍然存在。`,
          { okLabel: "还原冲突", danger: true },
        ))) return;
        try {
          await post("/api/discard", {
            repo, paths: [group.path], confirm: true,
            merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
          });
          window.GitWeb.toast("已恢复冲突标记");
          await refresh();
          afterChange();
        } catch (e) {
          window.GitWeb.toast("还原冲突失败：" + e.message, "err");
        }
      }
    }

    async function hunkAction(group, action, oldLines, newLines) {
      if (action === "discard") {
        const n = (oldLines || []).length + (newLines || []).length;
        if (!(await window.GitWeb.confirm("丢弃改动", `丢弃 ${group.path} 中的这 ${n} 行改动？此操作不可撤销。`, { okLabel: "丢弃", danger: true }))) return;
      }
      try {
        const r = await post("/api/git-edit", { repo, path: group.path, action, old_lines: oldLines, new_lines: newLines });
        if (action === "discard" && r.clean) {
          dropPathsFromState([group.path], { unstagedOnly: true });
        }
        window.GitWeb.toast(action === "stage" ? "已暂存改动" : action === "unstage" ? "已取消暂存" : "已丢弃改动");
        await refresh();
        if (action === "discard") {
          window.setTimeout(() => { refresh().catch(() => {}); }, 200);
        }
        afterChange();
      } catch (e) {
        window.GitWeb.toast("操作失败：" + e.message, "err");
      }
    }

    function fileMenu(e) {
      if (!window.GitCtx) return;
      const items = selectedItems();
      if (!items.length) return;
      const single = items.length === 1;
      const staged = items.filter((x) => x.section === "staged");
      const unstaged = items.filter((x) => x.section === "unstaged");
      const conflicts = unstaged.filter((x) => x.conflict);
      const unresolved = conflicts.filter((x) => !x.resolved);
      const resolvedConflicts = conflicts.filter((x) => x.resolved);
      const plain = unstaged.filter((x) => !x.conflict);
      const stageable = plain.concat(resolvedConflicts);
      const allConflict = unstaged.length > 0 && conflicts.length === unstaged.length;
      const allPaths = [...new Set(items.map((x) => x.path))];
      const menu = [{
        label: single ? "在文件管理中打开" : `在文件管理中打开选中的 ${allPaths.length} 个文件`,
        run: () => opts.onOpenFile && opts.onOpenFile(allPaths),
      }, null];
      if (unresolved.length) {
        const paths = [...new Set(unresolved.map((x) => x.path))];
        menu.push({
          label: paths.length > 1 ? `标记选中的 ${paths.length} 个冲突为已解决` : "标记冲突已解决",
          run: () => markResolved(paths),
        });
      }
      if (stageable.length) {
        menu.push({
          label: stageable.length > 1 ? `暂存选中的 ${stageable.length} 个文件` : "暂存",
          run: () => moveMany(stageable, "stage"),
        });
      }
      if (resolvedConflicts.length) {
        const paths = [...new Set(resolvedConflicts.map((x) => x.path))];
        menu.push({
          label: paths.length > 1 ? `取消选中的 ${paths.length} 个“已解决”标记` : "取消“已解决”标记",
          run: () => unmarkResolved(paths),
        });
      }
      if (staged.length) {
        menu.push({
          label: staged.length > 1 ? `取消暂存选中的 ${staged.length} 个文件` : "取消暂存",
          run: () => moveMany(staged, "unstage"),
        });
      }
      if (unstaged.length) {
        const one = unstaged.length === 1 ? findRow(unstaged[0]) : null;
        const label = allConflict
          ? (unstaged.length > 1 ? `还原选中的 ${unstaged.length} 个冲突标记…` : "还原冲突标记…")
          : (one && one.merged
            ? "丢弃这次移动…"
            : (unstaged.length > 1 ? `丢弃选中的 ${unstaged.length} 个文件的改动…` : "丢弃文件改动…"));
        menu.push({ label, danger: true, run: () => discardFiles(unstaged) });
      }
      menu.push(null);
      if (single) {
        const p = allPaths[0];
        menu.push({ label: "查看文件历史", run: () => opts.onOpenHistory && opts.onOpenHistory(p) });
        menu.push({ label: "打开所在文件夹", run: () => openFolder(p) });
        menu.push(null);
      }
      menu.push({ label: single ? "复制路径" : `复制 ${allPaths.length} 个路径`, run: () => GitCtx.copy(allPaths.join("\n")) });
      GitCtx.menu(e, menu);
    }

    function afterChange() {
      if (opts.onChanged) opts.onChanged();
      window.GitWeb.refreshRepo().catch(() => {});
    }

    async function move(f, mode) {
      if (mode === "stage") {
        if (f.conflict && !f.resolved) { await markResolved([f.path]); return; }
        await stagePaths([f.path], f.conflict ? [f.path] : []);
        return;
      }
      try {
        await post("/api/stage", {
          repo, paths: [f.path], mode,
          merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
        });
        await refresh();
        afterChange();
      } catch (e) { window.GitWeb.toast(e.message, "err"); }
    }

    async function moveMany(items, mode) {
      const paths = [...new Set(items.map((x) => x.path))];
      if (!paths.length) return;
      if (mode === "stage") {
        const unresolved = items.filter((x) => x.conflict && !x.resolved);
        if (unresolved.length) {
          window.GitWeb.toast(`有 ${unresolved.length} 个冲突未标记解决，请先标记再暂存`, "err");
          return;
        }
        const conflicts = items.filter((x) => x.conflict).map((x) => x.path);
        await stagePaths(paths, [...new Set(conflicts)]);
        return;
      }
      try {
        await post("/api/stage", {
          repo, paths, mode,
          merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
        });
        await refresh();
        afterChange();
      } catch (e) { window.GitWeb.toast(e.message, "err"); }
    }

    function dropPathsFromState(paths, options) {
      const o = options || {};
      if (!paths || !paths.length) return;
      const drop = new Set(paths);
      state.staged = state.staged.filter((f) => !drop.has(f.path));
      state.unstaged = state.unstaged.filter((f) => !drop.has(f.path));
      if (!o.unstagedOnly) state.conflicts = state.conflicts.filter((p) => !drop.has(p));
      for (const key of [...state.sel.keys()]) {
        const item = state.sel.get(key);
        if (item && drop.has(item.path)) state.sel.delete(key);
      }
      renderLists();
      if (!state.editor) renderHunks();
    }

    async function discardFiles(items) {
      const paths = [...new Set(items.map((x) => x.path))];
      if (!paths.length) return;
      const only = items.length === 1 ? findRow(items[0]) : null;
      const merged = !!(only && (only.merged || only.old_path));
      const allConflict = items.every((x) => x.conflict);
      const label = paths.length === 1 ? paths[0] : `${paths.length} 个文件`;
      const title = allConflict ? "还原冲突标记" : (merged ? "丢弃这次移动" : "丢弃文件改动");
      const message = allConflict
        ? `丢弃 ${label} 的本地解决改动，恢复 Git 生成的冲突标记？冲突仍然存在。`
        : merged
          ? `恢复 ${only.old_path}，并删除 ${only.path}？这个移动会消失。`
          : `丢弃 ${label} 的全部改动？已暂存和未暂存的内容都会消失，且不可恢复。`;
      if (!(await window.GitWeb.confirm(title, message, { okLabel: allConflict ? "还原冲突" : (merged ? "丢弃移动" : "丢弃"), danger: true }))) return;
      // Remove cleanable rows immediately so the list never waits on the
      // Git round-trip (and a stale status response cannot leave them behind).
      dropPathsFromState([...new Set(items.filter((x) => !x.conflict).map((x) => x.path))]);
      try {
        const r = await post("/api/discard", {
          repo, paths, confirm: true,
          merge_moves: merged ? 1 : (window.GitWeb.mergeMoves() ? 1 : 0),
        });
        dropPathsFromState(r.clean || []);
        window.GitWeb.toast("已丢弃 " + label);
        await refresh();
        window.setTimeout(() => { refresh().catch(() => {}); }, 200);
        afterChange();
      } catch (e) {
        await refresh();
        window.GitWeb.toast("丢弃失败：" + e.message, "err");
      }
    }

    function openFolder(path) {
      post("/api/open-folder", { repo, path }).then(
        () => {},
        (e) => window.GitWeb.toast("打开文件夹失败：" + e.message, "err"),
      );
    }

    async function all(mode, paths) {
      if (!paths.length) return;
      if (mode === "stage") {
        const wanted = new Set(paths);
        const rows = state.unstaged.filter((x) => wanted.has(x.path));
        const unresolved = rows.filter((x) => x.conflict && !x.resolved);
        if (unresolved.length) {
          window.GitWeb.toast(`选中的文件里有 ${unresolved.length} 个冲突未标记解决，请先标记再暂存`, "err");
          return;
        }
        const conflicts = rows.filter((x) => x.conflict).map((x) => x.path);
        await stagePaths(paths, [...new Set(conflicts)]);
        return;
      }
      try {
        await post("/api/stage", {
          repo, paths, mode,
          merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
        });
        await refresh();
        afterChange();
      } catch (e) { window.GitWeb.toast(e.message, "err"); }
    }

    function localLog() {
      const rows = state.staged.slice().sort((a, b) => a.path.localeCompare(b.path));
      const labels = (f) => STATUS_LABELS[(f.status || "M").toUpperCase()] || "修改";
      const moduleOf = (path) => path.includes("/") ? path.split("/")[0] : "根目录";
      const groups = new Map();
      for (const f of rows) {
        const mod = moduleOf(f.path);
        if (!groups.has(mod)) groups.set(mod, []);
        groups.get(mod).push(f);
      }
      const modules = [...groups.keys()];
      const project = (repo.split(/[\\/]/).filter(Boolean).pop() || repo);
      const first = modules.length === 1
        ? `${project} / ${modules[0]}：${[...new Set(groups.get(modules[0]).map(labels))].join("、")} ${rows.length} 个文件`
        : `${project} / ${modules.slice(0, 2).join("、")}${modules.length > 2 ? "等模块" : ""}：更新 ${rows.length} 个文件`;
      const lines = modules.slice(0, 3).map((mod) => {
        const items = groups.get(mod);
        return `- ${mod}：${[...new Set(items.map(labels))].join("、")} ${items.length} 个文件`;
      });
      return first + (lines.length ? "\n\n" + lines.join("\n") : "");
    }

    function fillMessage(value) {
      $("status-message").value = value;
      $("status-message").focus();
      $("status-message").setSelectionRange(value.length, value.length);
    }

    async function generateLog() {
      if (!state.staged.length) { window.GitWeb.toast("先暂存文件再生成日志", "err"); return; }
      if (state.generating) return;
      state.generating = true;
      state.pendingCommit = null;
      refreshCommitUi();
      try {
        const r = await post("/api/commit-message", { repo });
        if (!r.message) throw new Error("Agent 没有返回提交日志");
        fillMessage(r.message);
        window.GitWeb.toast("已生成提交日志");
      } catch (e) {
        fillMessage(localLog());
        window.GitWeb.toast(
          state.pendingCommit ? "Agent 生成失败，已用文件摘要；将继续自动提交" : "Agent 生成失败，已用文件摘要",
          "err",
        );
      } finally {
        state.generating = false;
        const pending = state.pendingCommit;
        state.pendingCommit = null;
        refreshCommitUi();
        if (pending && !state.staged.length) {
          window.GitWeb.toast("已暂存文件已变化，自动提交已取消", "err");
        } else if (pending && !$("status-message").value.trim()) {
          window.GitWeb.toast("没有生成提交说明，自动提交已取消", "err");
        } else if (pending) {
          commit(pending === "push", { auto: true });
        }
      }
    }

    async function commit(pushAfter, options) {
      const o = options || {};
      if (state.generating) {
        if (pushAfter && !(currentInfo().remotes || []).length) {
          window.GitWeb.toast("没有配置远程", "err");
          return;
        }
        const next = pushAfter ? "push" : "commit";
        state.pendingCommit = state.pendingCommit === next ? null : next;
        refreshCommitUi();
        if (state.pendingCommit === "push") {
          window.GitWeb.toast("生成完成后自动提交并推送；再点一次取消");
        } else if (state.pendingCommit === "commit") {
          window.GitWeb.toast("生成完成后自动提交；再点一次取消");
        } else {
          window.GitWeb.toast("已取消自动提交");
        }
        return;
      }
      const message = $("status-message").value;
      if (!message.trim()) { window.GitWeb.toast("先写提交说明", "err"); return; }
      if (pushAfter) {
        const info = currentInfo();
        const remotes = info.remotes || [];
        const remote = remotes.includes("origin") ? "origin" : remotes[0];
        if (!remote) { window.GitWeb.toast("没有配置远程", "err"); return; }
        if (info.detached) { window.GitWeb.toast("当前不在分支上，不能推送", "err"); return; }
        const branch = info.branch;
        const upstream = info.upstream || "";
        const upstreamRemote = remotes.slice().sort((a, b) => b.length - a.length)
          .find((r) => upstream.startsWith(r + "/")) || "";
        const dest = upstreamRemote ? upstream.slice(upstreamRemote.length + 1) : branch;
        const target = `${upstreamRemote || remote}/${dest}`;
        window.GitWeb.runTaskDialog({
          title: "提交并推送",
          message: `提交当前已暂存内容，并推送到 ${target}。`,
          confirmLabel: o.auto ? "" : "提交并推送",
          runningText: "正在提交…",
          runningLabel: "处理中…",
          task: async ({ progress }) => {
            const r = await post("/api/commit", { repo, message });
            $("status-message").value = "";
            progress(`已提交 ${r.hash.slice(0, 7)}，正在推送到 ${target}…`);
            try {
              await post("/api/push", {
                repo, remote: upstreamRemote || remote, branch, dest,
              });
            } catch (e) {
              e.phase = "push";
              if (opts.onRemoteFailed) opts.onRemoteFailed();
              try { await refresh(); } catch (_) {}
              afterChange();
              throw e;
            }
          },
          successToast: "已提交并推送",
          failTitle: (e) => e.phase === "push" ? "已提交，但推送失败" : "提交失败",
          failMessage: (e) => e.phase === "push"
            ? "提交已经成功，但推送没有完成。"
            : "提交没有完成。",
          onSuccess: async () => {
            await refresh();
            afterChange();
          },
        });
        return;
      }
      $("status-commit").disabled = true;
      $("status-commit-push").disabled = true;
      try {
        const r = await post("/api/commit", { repo, message });
        $("status-message").value = "";
        window.GitWeb.toast("已提交 " + r.hash.slice(0, 7));
        await refresh();
        afterChange();
      } catch (e) {
        window.GitWeb.toast("提交失败：" + e.message, "err");
      } finally {
        refreshCommitUi();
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

    $("status-sort").onchange = (e) => { state.sort = e.target.value; renderLists(); renderHunks(); };
    $("status-search").oninput = (e) => { state.q = e.target.value.trim().toLowerCase(); renderLists(); renderHunks(); };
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
          if (id === "staged-pane" && data.section !== "staged") {
            const row = state.unstaged.find((x) => x.path === data.path);
            move(row || { path: data.path }, "stage");
          }
          if (id === "unstaged-pane" && data.section !== "unstaged") move({ path: data.path }, "unstage");
        } catch (error) {}
      });
    }

    if (window.GitSplit) {
      GitSplit.drag($("status-split-v"), (ev) => {
        const r = bodyEl.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientX - r.left) / Math.max(1, r.width)) * 100, 18, 72);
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
    root.__leaveStatus = confirmLeaveEdit;
    root.__hasUnsavedEdit = () => !!(state.editor && state.editDirty);
    const onBeforeUnload = (e) => {
      if (!state.editor || !state.editDirty) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    if (window.GitWeb && GitWeb.setLeaveGuard) GitWeb.setLeaveGuard(confirmLeaveEdit);
    const onFocus = () => { if (!root.classList.contains("hidden")) refresh(); };
    const onVisible = () => { if (!document.hidden) onFocus(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    root.__destroy = () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("beforeunload", onBeforeUnload);
      if (window.GitWeb && GitWeb.setLeaveGuard) GitWeb.setLeaveGuard(null);
      if (state.editor) { state.editor.destroy(); state.editor = null; }
      if (state.hunks) { state.hunks.destroy(); state.hunks = null; }
    };
    loadRefs();
    refresh();
  }

  window.GitStatusView = { mount, refresh: (root) => root?.__refresh?.() };
})();
