/* File Status view: staged/unstaged lists + compact hunk list + commit. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;
  const LS_W = "git-web.statusListW";
  const LS_H = "git-web.statusStagedH";

  function mount(root, repo, info, options) {
    const opts = options || {};
    const embedded = !!opts.embedded;
    const state = {
      repo, info, staged: [], unstaged: [], conflicts: [],
      sel: new Map(), anchorKey: null,
      sort: "status", q: "",
      listW: window.GitSplit ? GitSplit.num(LS_W, 52) : 52,
      stagedH: window.GitSplit ? GitSplit.num(LS_H, 38) : 38,
      hunks: null, hunkToken: 0, reviewToken: 0, refreshToken: 0, generating: false,
      editor: null, editPath: "", editKey: "",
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
            <span id="status-index-history" hidden>
              <button class="btn tiny" id="status-index-undo">撤销暂存操作</button>
              <button class="btn tiny" id="status-index-redo">重做</button>
            </span>
            <span id="status-summary" class="hint"></span>
          </div>
          <div class="status-body" id="status-body">
            <div class="status-lists" id="status-lists">
              <div class="status-pane staged-pane" id="staged-pane">
                <div class="status-pane-head">
                  <label class="check" title="有已暂存文件时勾选；取消勾选＝全部取消暂存"><input type="checkbox" id="staged-check"> <b>已暂存文件</b></label>
                  <span id="staged-count" class="hint"></span>
                  <span class="commit-controls">
                    <button id="status-commit" class="btn tiny primary">生成提交方案</button>
                    <button id="commit-options" class="btn tiny primary" aria-label="更多提交操作" aria-haspopup="menu">▾</button>
                  </span>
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
            <section id="plan-pane" class="hidden">
              <header><button class="btn tiny" id="plan-back">‹ 返回</button><b>提交方案</b><span id="plan-summary" class="hint"></span></header>
              <details id="plan-previous" class="hidden"><summary>查看上次日志（可复制）</summary><pre></pre></details>
              <div id="plan-list"></div>
              <footer>
                <button class="btn tiny" id="plan-retry">重新生成</button>
                <button class="btn tiny" id="plan-merge">合并为一次</button>
                <button class="btn tiny hidden" id="plan-undo">撤销调整</button>
                <button class="btn tiny primary" id="plan-submit">确认提交</button>
                <button class="btn tiny" id="plan-push">提交并推送</button>
              </footer>
            </section>
            <div class="split-v" id="status-split-v" role="separator" aria-orientation="vertical" title="拖动调整列表与改动块宽度"></div>
            <div class="status-diff" id="status-diff"><div class="hint pad">选择文件查看改动块</div></div>
            <div id="plan-diff" class="status-diff hidden"></div>
          </div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const splitKey = "git-web.splitCommit";
    const plans = GitShared.store(repo, "plan");
    const statusFile = GitShared.store(repo, "status-file");
    let initialFile = statusFile().catch(GitShared.warn);
    const manualLogs = GitShared.store(repo, "manual");
    const loadedPlan = plans().then(plan => {
      if (plan) state.plan = {...plan, undo:[], restored:true};
    }).catch(GitShared.warn);
    const loadedManual = manualLogs().then(text => { state.manual = text || ""; }).catch(GitShared.warn);
    function savePlan() {
      const {undo, restored, ...plan} = state.plan;
      plans(plan).catch(GitShared.warn);
    }
    const modelKey = "git-web.commitModel";
    const models = new Map([
      ["astra-low", "GPT-6.3 Astra · Low"],
      ["flash-high", "DeepSeek V4.1 Flash · High"],
    ]);
    function commitModel() {
      const saved = localStorage.getItem(modelKey);
      return models.has(saved) ? saved : "astra-low";
    }
    const modes = { review: "生成提交方案", commit: "直接提交", push: "提交并推送" };
    function splitEnabled() {
      const saved = localStorage.getItem(splitKey);
      if (saved !== null) return saved !== "0";
      const legacy = Object.keys(localStorage).filter(key => key.startsWith(splitKey + ":"));
      const enabled = !legacy.length || legacy.some(key => localStorage.getItem(key) !== "0");
      GitShared.set(splitKey, enabled ? "1" : "0");
      return enabled;
    }
    const bodyEl = $("status-body");
    const listsEl = $("status-lists");
    const mainEl = root.querySelector(".status-main");

    function applySizes() {
      bodyEl.style.setProperty("--status-list-w", state.listW + "%");
      listsEl.style.setProperty("--staged-h", state.stagedH + "%");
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
      if (state.destroyed) return;
      const busy = state.generating || !!state.phase;
      const label = state.phase || (state.token ? `生成中 ${Math.floor((Date.now()-state.started)/1000)}s · 取消` : "准备中…");
      const i = currentInfo();
      const remote = i.remotes?.length && !i.detached;
      $("status-commit").textContent = busy ? label : modes.review;
      $("status-commit").disabled = $("plan-retry").disabled = busy && !state.token;
      $("plan-retry").textContent = busy ? label : "重新生成";
      $("commit-options").disabled = $("plan-back").disabled = $("plan-merge").disabled = $("plan-undo").disabled = busy;
      const included = state.plan?.groups.filter(g => !g.excluded) || [];
      $("plan-submit").disabled = busy || !included.length || included.some(g => !g.message.trim());
      $("plan-push").disabled = $("plan-submit").disabled || !remote;
      opts.onCommitBusy?.(busy);
    }

    function renderLists() {
      showHistory();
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
        statusFile({path:f.path, section}).catch(GitShared.warn);
      }
      if (!state.sel.size) state.anchorKey = null;
      renderLists();
      if (!silent) renderHunks();
      return true;
    }

    let lastStatus = "";
    async function refresh(snapshot) {
      if (!snapshot) opts.onStatusStart?.();
      const token = ++state.refreshToken;
      try {
        const st = snapshot || await get("/api/status", {
          repo,
          merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
        });
        const selected = initialFile && await initialFile;
        if (token !== state.refreshToken || state.destroyed) return;
        initialFile = null;
        if (selected && !state.sel.size) state.sel.set(rowKey(selected, selected.section), selected);
        lastStatus = JSON.stringify(st);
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
        if (!snapshot) opts.onStatus?.(st);
        if (state.reviewing) {
          const plan = state.plan;
          if (!state.phase && !state.generating && !await validPlan(plan) && state.reviewing &&
              state.plan === plan && token === state.refreshToken && !state.destroyed) {
            leavePlan();
            if (!state.editor) renderHunks();
            generationError("分支或暂存内容已变化，请重新生成。", "提交方案已过期", [], plan);
          }
        } else if (!state.editor) await renderHunks();
      } catch (e) {
        if (token !== state.refreshToken || state.destroyed) return;
        if (state.editor || state.reviewing) return GitWeb.toast(e.message, "err");
        $("status-diff").innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    async function previewVersions(items) {
      const docs = [...new Set(items.map(item => item.path))];
      const {stats, git} = await post("/api/stat", {repo, docs, preview:true});
      return items.map(item => JSON.stringify([
        item.section, item.path, git.index[item.path],
        item.section === "unstaged" ? stats[item.path] : null,
        item.section === "staged" || item.old_path || item.conflict ? git.head : null,
      ]));
    }

    function canUpdatePreview() {
      return !state.destroyed && !state.editor && !state.reviewing && !state.generating &&
        !state.phase && !state.hunks?.isDragging() && !root.classList.contains("hidden") &&
        !document.hidden && !document.querySelector("#modal-mask.show, .git-ctx");
    }

    async function checkPreview() {
      const prev = state.preview;
      if (!prev || prev.checking || !canUpdatePreview()) return;
      prev.checking = true;
      try {
        const versions = await previewVersions(prev.items);
        if (state.preview !== prev || !canUpdatePreview()) return;
        if (versions.some((v, i) => v !== prev.versions[i])) {
          await renderHunks(null, {prev, versions});
        }
      } catch (e) {
        console.debug("[git-web] 检查改动失败", e);
      } finally {
        prev.checking = false;
      }
    }

    async function renderHunks(reviewFile, update) {
      if (reviewFile ? !state.reviewing : state.editor || state.reviewing) return;
      const host = $(reviewFile ? "plan-diff" : "status-diff");
      const slot = reviewFile ? "reviewHunks" : "hunks";
      const tokenKey = reviewFile ? "reviewToken" : "hunkToken";
      const token = ++state[tokenKey];
      if (!reviewFile && !update) state.preview = null;
      const items = reviewFile ? [reviewFile] : selectedItems().sort((a, b) => {
        if (a.section !== b.section) return a.section === "staged" ? -1 : 1;
        return a.path.localeCompare(b.path);
      });
      if (!items.length) {
        if (state.hunks) { state.hunks.destroy(); state.hunks = null; }
        host.innerHTML = `<div class="hint pad">选择文件查看改动块</div>`;
        return;
      }
      if (!update) host.innerHTML = `<div class="hint pad">加载改动…</div>`;
      try {
        // 先记录版本，读取差异期间的新写入会在下一轮检查被发现。
        const versions = reviewFile ? [] : update?.versions || await previewVersions(items).catch(() => []);
        if (token !== state[tokenKey] || state.destroyed) return;
        const groups = await Promise.all(items.map(async (item, i) => {
          if (update && update.versions[i] === update.prev.versions[i]) return update.prev.groups[i];
          const f = reviewFile || findRow(item);
          if (!f) return null;
          const mode = item.section === "staged" ? "staged" : "unstaged";
          const d = await get("/api/hunks", {
            repo, path: f.path, mode, old_path: f.old_path || "", source:1,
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
            mode: reviewFile ? "readonly" : item.section === "staged" ? "unstage" : (f.conflict ? "conflict" : "stage"),
            conflict: !!f.conflict,
            resolved: !!f.resolved,
            binary: !!d.binary,
            hunks: d.binary ? [] : GitEditorCore.compactDiff(d.old_text,d.new_text),
            original:d.old_text, current:d.new_text,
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
        if (token !== state[tokenKey] || state.destroyed || (!reviewFile && (state.editor || state.reviewing))) return;
        if (update && (!canUpdatePreview() || state.preview !== update.prev)) return;
        const scroll = update && host.querySelector(".hunks-scroll");
        const position = scroll && [scroll.scrollLeft, scroll.scrollTop];
        const list = groups.filter(Boolean);
        state[slot]?.destroy();
        host.innerHTML = "";
        state[slot] = window.GitHunks.mount(host, list, reviewFile ? {} : {
          onAction: hunkAction,
          onGroupAction: hunkGroupAction,
          onEditGroup: (group,line) => beginEdit(group.path,line),
        });
        if (!reviewFile) state.preview = {items, versions, groups};
        if (position) host.querySelector(".hunks-scroll").scrollTo(...position);
      } catch (e) {
        if (token !== state[tokenKey] || state.destroyed) return;
        if (update) return console.debug("[git-web] 更新改动失败", e);
        host.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    function renderEditor(path,line) {
      const host = $("status-diff");
      if (state.hunks) { state.hunks.destroy(); state.hunks = null; }
      host.innerHTML = `
        <div class="status-edit">
          <div class="status-edit-bar">
            <span class="status-edit-title" title="${esc(path)}">编辑 ${esc(path)}</span>
            <span class="status-edit-dirty" id="status-edit-dirty"></span>
            <span class="sp"></span>
            <span class="hint">Ctrl/⌘+S 保存</span>
            <button class="btn tiny" id="status-edit-exit">退出编辑</button>
          </div>
          <div class="status-edit-host" id="status-edit-host"></div>
        </div>`;
      $("status-edit-exit").onclick = () => { requestExitEdit(); };
      state.editor = window.GitEditor.mountEditor($("status-edit-host"), {
        repo, path,
        view: "unstaged",
        autoReveal: !line,
        onDirty: (dirty) => {
          if (state.editPath !== path) return;
          state.editDirty = !!dirty;
          const dot = $("status-edit-dirty");
          if (dot) dot.textContent = state.editDirty ? "● 未保存" : "";
        },
        onState: (msg) => {
          if (state.editPath !== path) return;
          if ((msg.type === "saved" || msg.type==="changed") && !state.savingForLeave) {
            if(msg.type==="changed") state.historyPath=path;
            refreshCommitState();
          }
        },
        onError: (message) => window.GitWeb.toast(message, "err"),
      });
      if(line) state.editor.gotoLine(line);
      showHistory();
    }

    async function beginEdit(path,line) {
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
      renderEditor(path,line);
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
      showHistory();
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

    async function stagePaths(paths, markerPaths, propagate = false) {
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
        if (propagate) throw new Error("暂存失败：" + e.message);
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

    function showHistory(){
      const box=$("status-index-history");
      if(!box || state.destroyed) return;
      const paths=new Set(selectedItems().map(item=>item.path));
      const path=paths.size===1 ? [...paths][0] : !paths.size ? state.historyPath : null;
      const h=path && GitLineActions.historyFor(repo,path);
      box.hidden=!!state.editor || !!state.reviewing || !h || !(h.undo.length || h.redo.length);
      if(box.hidden) return;
      for(const key of ["undo","redo"]){
        const button=$("status-index-"+key);
        button.title=(key==="undo"?"撤销":"重做")+"暂存区修改："+path;
        button.disabled=state.writing || !h[key].length;
        button.onclick=async()=>{
          if(state.writing || state.editor || state.reviewing) return;
          state.writing=true;
          showHistory();
          try {
            const res=await post("/api/index-restore",{repo,path,history:h[key].at(-1)});
            h[key].pop();
            h[key==="undo"?"redo":"undo"].push(res.history);
            await refreshCommitState();
          } catch(e) {
            if(e.code==="stale_history") h.undo.length=h.redo.length=0;
            GitWeb.toast(e.message,"err");
          } finally {state.writing=false;showHistory();}
        };
      }
    }

    async function reviewResult(group,action,plan){
      const discard=action==="discard";
      const body=document.createElement("div");
      body.className="hunk-result";
      const note=document.createElement("p");
      note.textContent=plan.manual?"单独处理会拼接相邻行。未套用改动，请直接编辑当前暂存区全文。":
        discard?"以下为丢弃后的工作区内容，确认后不可撤销。":
        "下方为相对暂存区的完整结果，可直接编辑。仅选择 + 或 − 行时只处理该侧，请核对是否需要同时处理另一侧。";
      const host=document.createElement("div");
      body.append(note,host);
      const label=discard?"丢弃":action==="stage"?"确认暂存":"确认取消暂存";
      const pending=GitWeb.dialog({title:`${label} · ${group.path}`,body,
        actions:[{label:"取消",value:false},{label,value:true,kind:discard?"danger":"primary"}]});
      const editor=GitLineActions.resultEditor(host,plan.target,plan.line,discard);
      try {return await pending ? editor.state.doc.toString() : null;}
      finally {editor.destroy();}
    }

    async function hunkAction(group, action, rows, expand) {
      const preview = state.preview;
      const index = preview?.groups.indexOf(group) ?? -1;
      if (index < 0 || state.writing) return;
      state.writing=true;
      showHistory();
      try {
        if(group.old_path && group.old_path!==group.path)
          throw Error("重命名涉及两个路径，请在文件列表中按文件操作");
        const plan=GitLineActions.hunkPlan(group,action,rows);
        const result=expand || plan.review || action==="discard"
          ? await reviewResult(group,action,plan) : plan.target.after;
        if(result===null || result===plan.target.before) return;
        // 确认框打开期间文件也可能被改写，不能沿用旧行号。
        const [version] = await previewVersions([preview.items[index]]);
        if (state.destroyed || state.editor || state.reviewing) return;
        if (preview !== state.preview || version !== preview.versions[index]) {
          window.GitWeb.toast("改动已更新，请重新选择要操作的行。", "err");
          await refresh();
          return;
        }
        const path=group.path;
        let r;
        if(action==="discard"){
          r=await post("/api/git-edit",{repo,path,action,ranges:plan.ranges,
            expected:{work:group.current,index:group.original,result}});
        }else{
          const bl=(await post("/api/baselines",{repo,docs:[path]})).baselines[path];
          if(!bl || bl.error || bl.conflict || (bl.index??"")!==plan.target.before ||
              action==="unstage" && (bl.head??"")!==group.original)
            throw Error("基准已变化，请刷新后重试");
          if(state.destroyed || state.editor || state.reviewing || preview!==state.preview) return;
          const request=GitLineActions.indexRequest(action,plan.ranges,plan.target,result,
            bl.head??"",bl.index_sha,group.current);
          if(action==="stage") request.expected.work=group.current;
          r=await post("/api/git-block",{repo,path,...request});
          GitLineActions.historyFor(repo,path).record(r.history);
          state.historyPath=path;
        }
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
      } finally {
        state.writing=false;
        showHistory();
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
      const update = opts.onChanged ? opts.onChanged() : window.GitWeb.refreshRepo();
      return update.then(refreshCommitUi).catch(e => GitWeb.toast("刷新失败：" + e.message, "err"));
    }

    async function refreshCommitState() {
      if (state.destroyed) return;
      // 刷新失败不能把已完成的本地提交误报为推送失败。
      await Promise.allSettled([refresh(), afterChange()]);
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

    function generationError(reason, title = "生成提交日志失败", actions = [], previous = null) {
      // A late response must not replace another open confirmation.
      const dialog = document.createElement("dialog");
      dialog.className = "generation-error";
      dialog.setAttribute("aria-label", title);
      dialog.innerHTML = `<h3>生成提交日志失败</h3><p class="dialog-text"></p>
        <div class="modal-actions"><button class="btn primary">确认</button></div>`;
      dialog.querySelector("h3").textContent = title;
      dialog.querySelector("p").textContent = `${repo}\n\n${reason}`;
      dialog.oncancel = e => e.preventDefault();
      dialog.querySelector("button").onclick = () => dialog.close();
      const row = dialog.querySelector(".modal-actions");
      if (previous) {
        const details = document.createElement("details");
        details.innerHTML = "<summary>查看原方案日志（可复制）</summary><pre></pre>";
        details.querySelector("pre").textContent = planText(previous);
        row.before(details);
      }
      for (const {label, run} of actions) {
        const b = document.createElement("button");
        b.className = "btn";
        b.textContent = label;
        b.onclick = () => { dialog.close(); if (!state.destroyed) run(); };
        row.prepend(b);
      }
      dialog.onclose = () => dialog.remove();
      document.body.appendChild(dialog);
      dialog.showModal();
    }

    async function validPlan(plan) {
      if (!plan) return false;
      const {snapshot} = await get("/api/commit-snapshot", {repo});
      return ["head", "branch", "tree"].every(k => snapshot[k] === plan.snapshot[k]);
    }

    function leavePlan() {
      state.reviewing = false;
      showHistory();
      ++state.reviewToken;
      state.reviewHunks?.destroy();
      state.reviewHunks = null;
      $("plan-diff").replaceChildren();
      mainEl.classList.remove("reviewing");
      for (const id of ["plan-pane","plan-diff"]) $(id).classList.add("hidden");
      listsEl.classList.remove("hidden");
      $("status-diff").classList.remove("hidden");
      applySizes();
      refreshCommitUi();
    }

    const planText = plan => plan.groups.map(g => g.message).join("\n\n---\n\n");

    function adjust(change) {
      const plan = state.plan;
      if (!state.reviewing || state.generating || state.phase) return;
      plan.undo.push(structuredClone(plan.groups));
      if (plan.undo.length > 20) plan.undo.shift();
      change(plan.groups);
      plan.edited = true;
      showPlan();
    }

    function combine(first, count) {
      adjust(groups => {
        const parts = groups.splice(first, count);
        groups.splice(first, 0, {ids:parts.flatMap(g => g.ids), message:parts.map(g => g.message).join("\n\n"), changed:true, excluded:parts.some(g => g.excluded)});
      });
    }

    function moveFile(source, id, target) {
      adjust(groups => {
        source.ids.splice(source.ids.indexOf(id), 1);
        source.changed = true;
        if (!source.ids.length) groups.splice(groups.indexOf(source), 1);
        if (!target) {
          target = {ids:[], message:"", excluded:source.excluded};
          groups.push(target);
        }
        target.ids.push(id);
        target.changed = true;
        target.closed = false;
        state.plan.selected = id;
      });
      $("plan-list").querySelector(".on")?.scrollIntoView({block:"nearest"});
    }

    function fileMenuForPlan(e, group, id) {
      e.preventDefault();
      const groups = state.plan.groups;
      const items = groups.flatMap((g, i) => g === group ? [] : [{
        label:`移到 ${i+1} · ${g.message.split("\n")[0].slice(0,32) || "未命名提交"}`,
        run:() => moveFile(group, id, g),
      }]);
      if (group.ids.length > 1) items.push({label:"单独作为一次提交", run:() => moveFile(group,id)});
      if (items.length) GitCtx.menu(e, items);
    }

    function previewSplit(group, parts) {
      const dialog = document.createElement("dialog");
      dialog.className = "split-preview";
      const canSplit = parts.length > 1;
      dialog.innerHTML = `<b>${canSplit ? `建议拆为 ${parts.length} 次提交` : "未找到可以独立提交的功能，建议保留原方案"}</b>
        <p class="hint">原提交：${esc(group.message.split("\n")[0])}</p>
        <div class="split-parts"></div>
        <form method="dialog"><button class="btn" value="cancel">取消</button>
          <button class="btn" value="retry">重新生成</button>
          ${canSplit ? '<button class="btn primary" value="apply">确认拆分</button>' : ""}</form>`;
      if (canSplit) parts.forEach((part, index) => {
        const row = document.createElement("section");
        const [title, ...body] = part.message.trim().split("\n");
        row.innerHTML = `<strong>${index + 1}. ${esc(title)}</strong>${body.length ? `<div>${esc(body.join("\n").trim())}</div>` : ""}`;
        dialog.querySelector(".split-parts").append(row);
      });
      return new Promise(resolve => {
        dialog.onclose = () => {
          dialog.remove();
          resolve(dialog.returnValue);
        };
        mainEl.append(dialog);
        dialog.showModal();
      });
    }

    function showPlan() {
      const plan = state.plan;
      if (!plan.restored) savePlan();
      delete plan.restored;
      state.reviewing = true;
      showHistory();
      mainEl.classList.add("reviewing");
      listsEl.classList.add("hidden");
      $("status-diff").classList.add("hidden");
      for (const id of ["plan-pane","plan-diff"]) $(id).classList.remove("hidden");
      bodyEl.style.setProperty("--status-list-w", (state.planWidth || Math.max(38, state.listW)) + "%");
      const list = $("plan-list");
      const top = list.scrollTop;
      list.replaceChildren();
      $("plan-previous").classList.toggle("hidden", !plan.previous);
      $("plan-previous").querySelector("pre").textContent = plan.previous || "";
      $("plan-undo").classList.toggle("hidden", !plan.undo.length);
      const multiple = plan.groups.length > 1;
      const chosen = plan.groups.filter(g => !g.excluded);
      const partial = chosen.length < plan.groups.length;
      const summary = $("plan-summary");
      summary.textContent = multiple || partial
        ? `已选 ${chosen.length}/${plan.groups.length} 条 · ${chosen.flatMap(g => g.ids).length} 文件` + (partial ? " · 未选保留暂存 " : "")
        : `${plan.paths.length} 文件`;
      if (partial) {
        const all = document.createElement("button");
        all.className = "btn tiny";
        all.textContent = "全选";
        all.onclick = () => {
          if (state.phase || state.generating) return;
          plan.groups.forEach(g => g.excluded = false);
          showPlan();
        };
        summary.append(all);
      }
      $("plan-merge").classList.toggle("hidden", !multiple);
      for (const [index, group] of plan.groups.entries()) {
        const card = document.createElement("section");
        card.className = "plan-group";
        const heading = document.createElement("div");
        heading.className = "plan-heading";
        if (multiple || partial) {
          const check = document.createElement("input");
          check.type = "checkbox";
          check.checked = !group.excluded;
          check.setAttribute("aria-label", `提交第 ${index+1} 条`);
          check.onchange = () => {
            group.excluded = !check.checked;
            showPlan();
            list.querySelectorAll(".plan-heading input")[index]?.focus({preventScroll:true});
          };
          heading.append(check);
          const ordinal = document.createElement("span");
          ordinal.textContent = index + 1;
          heading.append(ordinal);
        }
        const preview = document.createElement("button");
        preview.className = "plan-log";
        preview.title = "点击编辑提交日志";
        const log = document.createElement("textarea");
        log.className = "hidden";
        log.setAttribute("aria-label", `提交说明 ${index+1}`);
        log.value = group.message;
        log.rows = Math.min(8, group.message.split("\n").length);
        const read = () => {
          const [title, ...body] = group.message.trim().split("\n");
          preview.innerHTML = `<strong>${esc(title || "填写提交说明…")}</strong>${body.length ? `<span>${esc(body.join("\n").trim())}</span>` : ""}`;
          preview.classList.remove("hidden");
          log.classList.add("hidden");
        };
        preview.onclick = () => {
          preview.classList.add("hidden");
          log.classList.remove("hidden");
          log.focus();
        };
        log.onblur = read;
        log.onkeydown = e => { if (e.key === "Escape") log.blur(); };
        read();
        log.oninput = () => {
          group.message = log.value;
          group.changed = false;
          card.querySelector(".plan-update")?.remove();
          plan.edited = true;
          plan.typedAfterChange = true;
          savePlan();
          refreshCommitUi();
        };
        const more = document.createElement("button");
        more.textContent = "⋯";
        more.className = "plan-more";
        more.title = `第 ${index+1} 条提交操作`;
        more.onclick = () => {
          const rect = more.getBoundingClientRect();
          const items = [{label:"重新生成本条日志", run:() => generateLog(true, "review", group)}];
          if (multiple) items.unshift({label:"仅选此条", run:() => {
            plan.groups.forEach(g => g.excluded = g !== group);
            showPlan();
          }});
          if (index) items.push({label:"合并到上一提交", run:() => combine(index-1,2)});
          if (index+1 < plan.groups.length) items.push({label:"合并到下一提交", run:() => combine(index,2)});
          GitCtx.menu({clientX:rect.left,clientY:rect.bottom}, items);
        };
        heading.append(preview,log,more);
        card.append(heading);
        if (group.changed) {
          const update = document.createElement("button");
          update.className = "plan-update";
          update.textContent = "分组已调整 · 更新本条日志";
          update.onclick = () => generateLog(true, "review", group);
          card.append(update);
        }
        const files = document.createElement("details");
        files.open = group.closed == null ? (!multiple || !index || group.ids.length <= 8) : !group.closed;
        files.ontoggle = () => { group.closed = !files.open; };
        const stats = group.ids.map(id => plan.stats[id-1]).filter(s => s && s[0] !== "-");
        const total = n => stats.reduce((sum, pair) => sum + Number(pair[n]),0);
        files.innerHTML = `<summary>${group.ids.length} 个文件 ${stats.length ? `<small>${stats.length < group.ids.length ? "已统计部分 " : ""}+${total(0)}　−${total(1)}</small>` : ""}</summary>`;
        if (group.ids.length > 1) {
          const refine = document.createElement("button");
          refine.className = "plan-refine";
          refine.textContent = "进一步拆分";
          refine.onclick = () => generateLog(true, "review", group, true);
          heading.insertBefore(refine, more);
        }
        for (const id of group.ids) {
          const paths = plan.paths[id-1], path = paths.at(-1), status = plan.statuses[id-1];
          const button = document.createElement("button");
          button.className = "status-file-row";
          button.dataset.id = id;
          button.title = paths.join(" → ") + " · 右键调整分组";
          button.oncontextmenu = e => fileMenuForPlan(e, group, id);
          const stat = plan.stats[id-1];
          button.innerHTML = `${GitBadges.statusBadge(status)}<span class="status-file-name"><span class="sname">${esc(path.split("/").pop())}</span>
            <span class="status-file-dir">${esc(paths.length > 1 ? "← " + paths[0] : path.slice(0,path.lastIndexOf("/")+1))}</span></span>
            ${stat && stat[0] !== "-" ? `<small>+${esc(stat[0])} −${esc(stat[1])}</small>` : ""}`;
          button.onclick = () => {
            plan.selected = id;
            list.querySelector(".on")?.classList.remove("on");
            button.classList.add("on");
            renderHunks({path, status, section:"staged", old_path:paths.length > 1 ? paths[0] : ""});
          };
          files.append(button);
        }
        card.append(files);
        list.append(card);
      }
      const selected = list.querySelector(`[data-id="${plan.selected}"]`) || list.querySelector(".status-file-row");
      selected?.click();
      list.scrollTop = top;
      refreshCommitUi();
    }

    async function finishPlan(mode) {
      if (mode === "review") return showPlan();
      if (!state.plan.groups.some(g => !g.excluded)) {
        return generationError("所有分组都已取消勾选。请在提交方案中选择要提交的分组。", "没有选中提交内容");
      }
      await commit(mode === "push");
    }

    async function generateLog(force = false, mode = "review", group = null, refine = false) {
      await loadedPlan;
      if (state.generating || state.phase) return;
      const plan = state.plan;
      const split = splitEnabled();
      const model = commitModel();
      let change;
      state.generating = true;
      refreshCommitUi();
      $("plan-list").inert = true;
      try {
        if (!force && plan?.split === split && plan.model === model && await validPlan(plan)) {
          if (state.destroyed) return;
          await finishPlan(plan.restored ? "review" : mode);
          return;
        }
        if (!group && state.plan?.edited && !await GitWeb.confirm("重新生成提交方案", "原日志会保留在新方案上方供复制。继续吗？")) return;
        const st = await get("/api/status", { repo, merge_moves: window.GitWeb.mergeMoves() ? 1 : 0 });
        if (state.destroyed) return;
        if (group && !st.staged?.length) throw new Error("暂存区已清空，请重新生成方案。");
        if (!st.staged?.length) {
          const conflicts = st.conflicts || [];
          const resolved = new Set(st.resolved_conflicts || []);
          if (conflicts.some(path => !resolved.has(path))) throw new Error("有未解决的冲突，请先解决并标记后重试。");
          const paths = [...new Set([...(st.unstaged || []).map(f => f.path), ...conflicts])];
          if (!paths.length) throw new Error("当前仓库没有可以暂存的改动。");
          const ok = await window.GitWeb.confirm("暂存全部改动？",
            `暂存区为空。是否暂存全部 ${paths.length} 个文件的磁盘改动？`,
            { okLabel: mode === "review" ? "全部暂存并生成" : "全部暂存并" + modes[mode] });
          if (!ok || state.destroyed || !await stagePaths(paths, conflicts, true) || state.destroyed) return;
        }
        const token = state.token = crypto.randomUUID();
        state.started = Date.now();
        state.timer = setInterval(refreshCommitUi, 1000);
        refreshCommitUi();
        if (refine) {
          while (!state.destroyed && state.plan === plan && state.token === token) {
            state.started = Date.now();
            const {groups:parts} = await post("/api/commit-message", {repo, token, model, ids:group.ids, refine, expected:plan.snapshot});
            if (state.destroyed || state.token !== token || state.plan !== plan) return;
            if (!parts?.length) throw new Error("未收到拆分方案，请更新 GitWeb 后台。");
            const action = await previewSplit(group, parts);
            if (action === "retry") continue;
            if (action === "apply" && state.token === token) {
              change = groups => groups.splice(groups.indexOf(group), 1,
                ...parts.map(p => ({...p, excluded:group.excluded})));
            }
            break;
          }
          return;
        }
        const r = await post("/api/commit-message", {repo, token, model, split,
          ...(group ? {ids:group.ids, expected:state.plan.snapshot} : {})});
        if (state.destroyed || state.token !== token) return;
        if (group) {
          if (r.groups || !r.message?.trim()) throw new Error("没有收到单条日志，请检查后台版本。");
          state.plan.undo.push(structuredClone(state.plan.groups));
          if (state.plan.undo.length > 20) state.plan.undo.shift();
          group.message = r.message;
          group.changed = false;
          state.plan.edited = true;
          showPlan();
          return;
        }
        if (!r.statuses || !r.groups?.length) throw new Error("后台版本过旧，请重新运行启动脚本。");
        state.token = null;
        const previous = state.plan?.edited ? planText(state.plan) : state.plan?.previous;
        state.plan = {...r, split, model, undo:[], previous};
        await finishPlan(mode);
      } catch (e) {
        if (state.cancelled) return;
        generationError(e.message === "Failed to fetch" ? "无法连接 git-web 后台，请检查服务后重试。" : e.message,
          refine ? "拆分失败，原方案已保留" : "生成提交日志失败",
          [{label:mode === "review" ? "重试生成" : "重试并" + modes[mode],
            run:() => generateLog(true, mode, group, refine)}], state.plan);
      } finally {
        clearInterval(state.timer);
        state.token = null;
        state.cancelled = false;
        state.generating = false;
        if (!state.destroyed) {
          $("plan-list").inert = false;
          if (change && state.plan === plan && plan.groups.includes(group)) adjust(change);
          refreshCommitUi();
        }
      }
    }

    async function commit(pushAfter, manual, expected) {
      if (state.phase || state.destroyed) return;
      const plan = manual ? null : state.plan;
      const groups = plan?.groups.filter(g => !g.excluded);
      const message = manual || planText({groups});
      if (!message.trim() || groups?.some(g => !g.message.trim())) return generationError("提交说明不能为空", "提交失败");
      let result;
      state.phase = "正在提交…";
      $("plan-list").inert = true;
      refreshCommitUi();
      try {
        const info = currentInfo();
        const remotes = info.remotes || [];
        const remote = remotes.includes("origin") ? "origin" : remotes[0];
        if (pushAfter && (!remote || info.detached || !info.branch)) throw new Error("未配置远程或不在本地分支上，不能推送。");
        const branch = info.branch;
        const upstream = info.upstream || "";
        const upstreamRemote = remotes.slice().sort((a, b) => b.length - a.length)
          .find((r) => upstream.startsWith(r + "/")) || "";
        const dest = upstreamRemote ? upstream.slice(upstreamRemote.length + 1) : branch;
        if (pushAfter && plan && plan.snapshot.branch !== `refs/heads/${branch}`) throw new Error("当前分支已变化，请刷新。");
        result = await post("/api/commit", {repo, message, expected, plan:plan && {snapshot:plan.snapshot,
          excludedIds:plan.groups.filter(g => g.excluded).flatMap(g => g.ids),
          groups:groups.map(({ids,message}) => ({ids,message}))}});
        state.plan = null;
        if (plan) plans(null).catch(GitShared.warn);
        if (manual) manualLogs(null).catch(GitShared.warn);
        if (manual) state.manual = "";
        if (!state.destroyed && state.reviewing) leavePlan();
        if (pushAfter) {
          state.phase = "已提交，准备推送…";
          refreshCommitUi();
          await refreshCommitState();
          state.phase = "正在推送…";
          refreshCommitUi();
          await post("/api/push", {repo, remote:upstreamRemote || remote, branch, dest, expectedHead:result.hash});
        }
        GitWeb.toast(`已完成 ${result.hashes?.length || 1} 次提交` + (pushAfter ? "并推送" : ""), "",
          {label:"查看提交", run:() => { if (!state.destroyed) opts.onViewCommit?.(result.hash); }});
      } catch (e) {
        if (result) opts.onRemoteFailed?.();
        if (state.reviewing && ["stale_plan","split_failed"].includes(e.code)) leavePlan();
        const actions = result ? [{label:"查看提交", run:() => opts.onViewCommit?.(result.hash)},
          {label:"重新推送…", run:() => opts.onRetryPush?.()}] : [];
        generationError(e.message, result ? "已提交，推送失败，请单独重试推送" : "提交失败", actions, result ? null : plan);
      } finally {
        state.phase = "";
        if (!state.destroyed) {
          $("plan-list").inert = false;
          await refreshCommitState();
        }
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
    async function manualCommit() {
      await loadedManual;
      if (!state.staged.length) return generationError("请先暂存要提交的文件。", "暂无可提交的改动");
      let expected;
      try { expected = (await get("/api/commit-snapshot", {repo})).snapshot; }
      catch (e) { return generationError(e.message, "读取暂存区失败"); }
      if (state.destroyed) return;
      const field = document.createElement("textarea");
      field.className = "manual-log";
      field.placeholder = "提交说明（Ctrl+Enter 提交）";
      field.value = state.manual || "";
      field.oninput = () => {
        state.manual = field.value;
        manualLogs(field.value).catch(GitShared.warn);
      };
      field.onkeydown = e => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          document.querySelector("#modal-box .modal-actions .primary")?.click();
        }
      };
      const choice = await GitWeb.dialog({
        title: `手动提交 · ${state.staged.length} 个已暂存文件`, body: field,
        actions: [{label:"取消", value:"cancel"}, {label:"提交", kind:"primary", value:"commit"},
          {label:"提交并推送", value:"push", disabled:!currentInfo().remotes?.length}],
      });
      if (!choice || choice === "cancel") return;
      if (!field.value.trim()) return generationError("请填写提交说明。", "提交失败");
      await commit(choice === "push", field.value, expected);
    }
    async function chooseCommitModel() {
      const body = document.createElement("div");
      body.className = "commit-model-options";
      const current = commitModel();
      for (const [value, name] of models) {
        const label = document.createElement("label");
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "commit-model";
        radio.value = value;
        radio.checked = value === current;
        label.append(radio, name);
        body.append(label);
      }
      const choice = await GitWeb.dialog({
        title:"设置提交模型 · 所有仓库", body,
        actions:[{label:"取消", value:"cancel"}, {label:"保存", value:"save", kind:"primary"}],
      });
      if (choice === "save") GitShared.set(modelKey, body.querySelector(":checked").value);
    }
    $("commit-options").onclick = () => {
      const rect = $("commit-options").getBoundingClientRect();
      GitCtx.menu({clientX:rect.left, clientY:rect.bottom}, [
        {label:modes.commit, run:() => generateLog(false, "commit")},
        {label:modes.push, disabled:!currentInfo().remotes?.length, run:() => generateLog(false, "push")},
        {label:"手动提交…", run:manualCommit},
        null, {label:(splitEnabled() ? "✓ " : "　") + "按改动目的智能拆分", run: () => {
          GitShared.set(splitKey, splitEnabled() ? "0" : "1");
        }},
        {label:"设置模型…", run:chooseCommitModel},
      ]);
    };
    $("plan-back").onclick = leavePlan;
    $("plan-submit").onclick = () => commit(false);
    $("plan-push").onclick = () => commit(true);
    $("plan-merge").onclick = () => combine(0, state.plan.groups.length);
    $("plan-undo").onclick = () => {
      if (state.plan.typedAfterChange) {
        state.plan.previous = planText(state.plan);
        state.plan.typedAfterChange = false;
      }
      state.plan.groups = state.plan.undo.pop();
      showPlan();
    };
    $("status-commit").onclick = $("plan-retry").onclick = () => {
      if (!state.token) return state.reviewing ? generateLog(true, "review") : generateLog();
      state.cancelled = true;
      post("/api/commit-message/cancel", {repo, token: state.token}).catch(() => {});
      state.token = null;
      refreshCommitUi();
    };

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
        if (state.reviewing) state.planWidth = pct;
        else state.listW = pct;
        bodyEl.style.setProperty("--status-list-w", pct + "%");
      }, () => GitSplit.save(LS_W, state.listW));
      GitSplit.drag($("status-split-h"), (ev) => {
        const r = listsEl.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientY - r.top) / Math.max(1, r.height)) * 100, 16, 84);
        state.stagedH = pct;
        listsEl.style.setProperty("--staged-h", pct + "%");
      }, () => GitSplit.save(LS_H, state.stagedH));
    }

    root.__refresh = async () => { await refresh(); loadRefs(); };
    root.__applyStatus = st => {
      if (!canUpdatePreview()) return;
      if (JSON.stringify(st) !== lastStatus) return refresh(st);
      return checkPreview();
    };
    root.__focusMessage = () => state.reviewing ? $("plan-list").querySelector(".plan-log")?.click() : generateLog(false, "review");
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
      state.destroyed = true;
      opts.onCommitBusy?.(false);
      state.reviewHunks?.destroy();
      if (state.token) post("/api/commit-message/cancel", {repo, token:state.token}).catch(() => {});
      clearInterval(state.timer);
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
