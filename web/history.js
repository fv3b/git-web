/* SourceTree-style history view. Embedded in the Git management page. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;
  const LS_DETAIL = "git-web.historyDetailH";
  const LS_META = "git-web.historyMetaH";
  const LS_COLS = "git-web.historyCols";
  const LS_META_OPEN = "git-web.historyMetaOpen";
  const LS_META_FIELDS = "git-web.historyMetaFields";
  const META_FIELDS = [
    ["hash", "提交号"],
    ["parents", "父提交"],
    ["author", "作者"],
    ["date", "日期"],
    ["tags", "标签"],
    ["stat", "改动规模"],
    ["breakdown", "改动构成"],
  ];
  const OPTIONAL_COLS = ["stat", "date", "author", "hash"];
  const FIXED_COLS = ["graph", "desc"];
  const COL_LABEL = { graph: "图", desc: "说明", stat: "改动规模", date: "日期", author: "作者", hash: "提交" };
  const COL_MIN = { graph: 40, desc: 220, stat: 64, date: 90, author: 60, hash: 60 };
  const COL_MAX = { stat: 160, date: 300, author: 300, hash: 160 };
  const DEFAULT_COLS = {
    graph: 0, stat: 80, date: 140, author: 64, hash: 88,
    order: [...OPTIONAL_COLS],
    visible: { stat: true, date: true, author: true, hash: true },
    statMode: "lines",
    dateMode: "absolute",
    authorMode: "name",
  };

  function defaultColumnState() {
    return {
      ...DEFAULT_COLS,
      order: [...DEFAULT_COLS.order],
      visible: { ...DEFAULT_COLS.visible },
    };
  }

  function optionalVisible(cols, key) {
    if (key === "stat") return cols.visible.stat !== false;
    return cols.visible[key] !== false;
  }

  function visibleOrder(cols) {
    const order = (cols.order || []).filter((key) => OPTIONAL_COLS.includes(key));
    for (const key of OPTIONAL_COLS) if (!order.includes(key)) order.push(key);
    return [
      ...FIXED_COLS,
      ...order.filter((key) => optionalVisible(cols, key)),
    ];
  }

  function loadCols() {
    try {
      const saved = JSON.parse(localStorage.getItem(LS_COLS) || "null");
      if (!saved || typeof saved !== "object") return defaultColumnState();
      const num = (key, fallback, min, max) => {
        const value = Number(saved[key]);
        return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
      };
      const order = Array.isArray(saved.order)
        ? saved.order.filter((key) => OPTIONAL_COLS.includes(key))
        : [];
      for (const key of OPTIONAL_COLS) if (!order.includes(key)) order.push(key);
      const visible = {};
      for (const key of OPTIONAL_COLS) visible[key] = saved.visible ? saved.visible[key] !== false : true;
      if (saved.statFiles === false && saved.statLines === false) visible.stat = false;
      let statMode = saved.statMode;
      if (statMode !== "files" && statMode !== "lines") {
        statMode = saved.statFiles === true && saved.statLines === false ? "files" : "lines";
      }
      const authorMode = ["name", "email", "both"].includes(saved.authorMode)
        ? saved.authorMode
        : "name";
      return {
        graph: Math.max(0, Number(saved.graph) || 0),
        stat: num("stat", DEFAULT_COLS.stat, COL_MIN.stat, COL_MAX.stat),
        date: num("date", DEFAULT_COLS.date, 90, 300),
        author: num("author", DEFAULT_COLS.author, 60, 300),
        hash: num("hash", DEFAULT_COLS.hash, 60, 160),
        order,
        visible,
        statMode,
        dateMode: saved.dateMode === "relative" ? "relative" : "absolute",
        authorMode,
      };
    } catch (error) {
      return defaultColumnState();
    }
  }

  function saveCols(cols) {
    try {
      GitShared.set(LS_COLS, JSON.stringify({
        graph: cols.graph || 0,
        stat: cols.stat,
        date: cols.date,
        author: cols.author,
        hash: cols.hash,
        order: [...(cols.order || OPTIONAL_COLS)],
        visible: { ...cols.visible },
        statMode: cols.statMode === "files" ? "files" : "lines",
        dateMode: cols.dateMode,
        authorMode: ["name", "email", "both"].includes(cols.authorMode) ? cols.authorMode : "name",
      }));
    } catch (error) { /* storage may be unavailable */ }
  }

  function readMetaOpen() {
    try { return localStorage.getItem(LS_META_OPEN) === "1"; } catch (error) { return false; }
  }

  function writeMetaOpen(open) {
    try { GitShared.set(LS_META_OPEN, open ? "1" : "0"); } catch (error) {}
  }

  function readMetaFields() {
    const out = {};
    for (const [key] of META_FIELDS) out[key] = true;
    try {
      const saved = JSON.parse(localStorage.getItem(LS_META_FIELDS) || "null");
      if (saved && typeof saved === "object") {
        for (const [key] of META_FIELDS) {
          if (saved[key] === false) out[key] = false;
        }
      }
    } catch (error) {}
    return out;
  }

  function saveMetaFields(fields) {
    try { GitShared.set(LS_META_FIELDS, JSON.stringify(fields)); } catch (error) {}
  }

  function mount(root, repo, info, pathFilter, options) {
    const opts = options || {};
    const state = {
      repo, info, path: pathFilter || "", q: "", follow: true,
      commits: [], total: 0, hasMore: false, visible: 50,
      selected: null, loading: false, dirtyCount: 0, quietPending: false,
      files: [], selectToken: 0,
      suppressAutoSelect: false, pendingSelection: null, initialLoad: null,
      detailH: window.GitSplit ? GitSplit.num(LS_DETAIL, 250) : 250,
      metaH: window.GitSplit ? GitSplit.num(LS_META, 42) : 42,
      sideW: window.GitSplit ? GitSplit.num("git-web.historySideW", 42) : 42,
      cols: loadCols(),
      laneW: 160,
      currentCols: null,
      metaOpen: readMetaOpen(),
      metaFields: readMetaFields(),
    };
    root.innerHTML = `
      <div class="history embedded">
        <section class="history-main">
          <div class="history-filter">
            <span class="pane-actions" id="hist-actions"></span>
            <span class="pane-sep" aria-hidden="true"></span>
            <input id="hist-search" placeholder="搜索说明、作者或提交号" autocomplete="off">
            <span id="hist-path-chip" class="path-chip" style="display:none"></span>
            <button id="hist-clear" class="btn tiny" title="清除搜索和路径筛选">全部</button>
            <span id="hist-count" class="hint"></span>
          </div>
          <div class="commit-table-wrap" id="commit-scroll">
            <div class="commit-head"></div>
            <div class="commit-body" id="commit-body"></div>
          </div>
          <div class="split-h" id="history-split" role="separator" aria-orientation="horizontal" title="拖动调整提交列表 / 详情高度"></div>
          <div class="commit-detail" id="commit-detail">
            <div class="commit-meta" id="commit-meta"><div class="hint">选择一条提交查看详情</div></div>
            <div class="split-h commit-meta-split" id="commit-meta-split" role="separator" aria-orientation="horizontal" title="拖动调整提交信息 / 文件列表高度"></div>
            <div class="commit-files" id="commit-files"></div>
            <div class="split-v commit-side-split" id="commit-side-split" role="separator" aria-orientation="vertical" title="拖动调整左侧详情 / 改动块宽度"></div>
            <div class="commit-diff" id="commit-diff"><div class="hint">选择文件查看改动块</div></div>
          </div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const scroll = $("commit-scroll");
    const body = $("commit-body");
    const search = $("hist-search");
    const chip = $("hist-path-chip");
    const detail = $("commit-detail");

    detail.style.height = state.detailH + "px";
    detail.style.setProperty("--meta-h", state.metaH + "%");
    detail.style.setProperty("--history-side-w", state.sideW + "%");
    const fileHunks = window.GitFileHunks.mount({
      listHost: $("commit-files"),
      hunksHost: $("commit-diff"),
      emptyListText: "这个提交没有改动文件",
      emptyHunksText: "选择文件查看改动块",
      loadGroup: async (path) => {
        const f = state.files.find((x) => x.path === path);
        const params = { repo, hash: state.selected, path, old_path: f?.old_path || "" };
        const d = await get("/api/commit-hunks", {...params,source:1});
        const blobUrl = (side) => `/api/blob?${new URLSearchParams({ ...params, side })}`;
        return {
          path,
          status: (f && f.status) || "M",
          mode: "readonly",
          binary: !!d.binary,
          hunks: d.binary ? [] : GitEditorCore.compactDiff(d.old_text,d.new_text),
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
      },
      onContextMenu: (e, paths) => fileMenu(e, paths),
    });
    renderHeader();
    root.querySelector(".commit-head").addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openColumnMenu(e);
    });

    function updateChips() {
      if (state.path) {
        chip.style.display = "";
        chip.innerHTML = `<span title="${esc(state.path)}">${esc(state.path)}</span> <label><input type="checkbox" ${state.follow ? "checked" : ""}>跟随改名</label> <button class="chip-x" title="清除">×</button>`;
        chip.querySelector("input").onchange = e => { state.follow = e.target.checked; reload(); };
        chip.querySelector(".chip-x").onclick = () => setPath("");
      } else chip.style.display = "none";
    }
    updateChips();

    function refsHtml(refs) {
      return (refs || []).map((r) => `<span class="ref-pill ref-${esc(r.kind)}">${esc(r.name)}</span>`).join("");
    }

    async function loadDirty() {
      try {
        const st = await get("/api/status", {
          repo,
          merge_moves: window.GitWeb.mergeMoves() ? 1 : 0,
        });
        const paths = new Set();
        for (const f of st.staged || []) paths.add(f.path);
        for (const f of st.unstaged || []) paths.add(f.path);
        for (const p of st.conflicts || []) paths.add(p);
        state.dirtyCount = paths.size;
      } catch (e) {
        state.dirtyCount = 0;
      }
    }

    let query;
    function reset() {
      query?.abort();
      query = new AbortController();
      state.loading = false;
      state.quietPending = false;
      state.selectToken++;
      fileHunks.clear();
      $("commit-meta").textContent = "";
      body.replaceChildren();
      state.pendingSelection = state.selected;
      state.commits = [];
      state.total = 0;
      state.hasMore = false;
      state.visible = 50;
      state.selected = null;
      const {signal} = query;
      return loadDirty().then(() => { if (!signal.aborted) return fetchPage(true); });
    }
    const reload = () => reset();

    async function fetchPage(first) {
      if (state.loading) return;
      if (query.signal.aborted) query = new AbortController();
      const {signal} = query;
      state.loading = true;
      const count = $("hist-count");
      count.textContent = "查询中… ";
      const cancel = document.createElement("button");
      cancel.className = "btn tiny";
      cancel.textContent = "取消";
      cancel.onclick = () => query.abort();
      count.append(cancel);
      try {
        const skip = first ? 0 : state.commits.length;
        const data = await get("/api/log", {
          repo, skip, limit: state.path ? 50 : 200, q: state.q, path: state.path, follow: +state.follow,
        }, signal);
        if (signal.aborted) return;
        if (first) state.commits = data.commits || [];
        else state.commits = state.commits.concat(data.commits || []);
        state.total = data.total || state.commits.length;
        state.hasMore = !!data.has_more;
        count.textContent = data.total == null ? `已加载 ${state.total} 条` : `${state.total} 条`;
        if (!first) state.visible += 50;
        render();
        if (!state.selected && !state.suppressAutoSelect) {
          const keep = state.pendingSelection && state.commits.find((c) => c.hash === state.pendingSelection);
          state.pendingSelection = null;
          if (keep) select(keep.hash);
          else if (state.commits.length) select(state.commits[0].hash);
        }
      } catch (e) {
        if (query.signal !== signal) return;
        count.textContent = signal.aborted ? "已取消" : "查询未完成";
        state.hasMore = false;
        body.querySelector(".load-more")?.remove();
        const retry = document.createElement("button");
        retry.className = "btn";
        retry.textContent = (signal.aborted ? "已取消" : e.message) + " · 重新查询";
        retry.onclick = () => { retry.remove(); fetchPage(first); };
        body.append(retry);
      } finally {
        if (query.signal !== signal) return;
        state.loading = false;
        if (state.quietPending) {
          state.quietPending = false;
          refreshQuiet();
        }
      }
    }

    function scrollAnchor() {
      if (!state.commits.length) return null;
      const top = scroll.getBoundingClientRect().top;
      for (const row of body.querySelectorAll(".commit-row[data-hash]")) {
        const hash = row.getAttribute("data-hash");
        if (!hash || hash === "__worktree__") continue;
        const rect = row.getBoundingClientRect();
        if (rect.bottom > top + 1) {
          return { hash, offset: rect.top - top };
        }
      }
      return null;
    }

    function restoreScrollAnchor(anchor) {
      if (!anchor) return;
      const row = body.querySelector(`.commit-row[data-hash="${anchor.hash}"]`);
      if (!row) return;
      const top = scroll.getBoundingClientRect().top;
      const delta = (row.getBoundingClientRect().top - top) - anchor.offset;
      if (delta) scroll.scrollTop += delta;
    }

    // Silent refresh used after an automatic fetch: keep the loaded row count,
    // selected commit and the on-screen position of the top commit.
    async function refreshQuiet() {
      if (query.signal.aborted || state.commits.length > 1000) return;
      if (state.loading) { state.quietPending = true; return; }
      const {signal} = query;
      state.loading = true;
      const anchor = scrollAnchor();
      const keepVisible = Math.max(state.visible, 50);
      try {
        await loadDirty();
        const limit = Math.max(state.path ? 50 : 200, state.commits.length);
        const data = await get("/api/log", {
          repo, skip: 0, limit, q: state.q, path: state.path, follow: +state.follow,
        }, signal);
        if (signal.aborted) return;
        state.commits = data.commits || [];
        state.total = data.total || state.commits.length;
        state.hasMore = !!data.has_more;
        state.visible = Math.min(Math.max(keepVisible, 50), Math.max(state.commits.length, 50));
        $("hist-count").textContent = data.total == null ? `已加载 ${state.total} 条` : `${state.total} 条`;
        render();
        restoreScrollAnchor(anchor);
      } catch (e) {
        if (!signal.aborted) $("hist-count").textContent = "刷新失败，保留上次结果";
      } finally {
        if (signal.aborted) return;
        state.loading = false;
        if (state.quietPending) {
          state.quietPending = false;
          refreshQuiet();
        }
      }
    }

    function statHtml(c) {
      if (!c || !c.files_changed) return "—";
      if (state.cols.statMode === "files") return `${c.files_changed} 文件`;
      return `${(c.additions || 0) + (c.deletions || 0)} 行`;
    }

    function statTitle(c) {
      if (!c || !c.files_changed) return "没有改动文件";
      return `${c.files_changed} 个文件，新增 ${c.additions || 0} 行，删除 ${c.deletions || 0} 行`;
    }

    function authorText(c) {
      if (state.cols.authorMode === "email") return c.email || "";
      if (state.cols.authorMode === "both") {
        return c.email ? `${c.author} <${c.email}>` : c.author;
      }
      return c.author || "";
    }

    function authorTitle(c) {
      return c.email ? `${c.author} <${c.email}>` : c.author;
    }

    function metaFieldClass(key) {
      return `commit-line${state.metaFields[key] === false ? " hidden" : ""}`;
    }

    function uncommittedRow(lane) {
      const step = (window.GitGraph && window.GitGraph.LANE_STEP) || 13;
      const x = 16 + (lane || 0) * step;
      const w = Math.max(32, x + 16);
      const cells = visibleOrder(state.cols).map((key) => {
        if (key === "graph") {
          return `<div class="col-graph"><svg width="${w}" height="28" viewBox="0 0 ${w} 28" aria-hidden="true">
            <circle cx="${x}" cy="14" r="5" fill="var(--bg, #fff)" stroke="var(--faint, #8a8a8a)" stroke-width="1.6" stroke-dasharray="3 2.5"/>
            <path d="M${x} 19 L${x} 28" stroke="var(--faint, #8a8a8a)" stroke-width="1.6" stroke-dasharray="3 2.5" fill="none"/>
          </svg></div>`;
        }
        if (key === "desc") {
          return `<div class="col-desc"><span class="subject">未提交的更改</span><span class="uncommitted-count">${state.dirtyCount} 个文件</span></div>`;
        }
        if (key === "stat") {
          return `<div class="col-stat" title="未提交改动，行数未统计">${state.cols.statMode === "files" && state.dirtyCount ? `${state.dirtyCount} 文件` : "—"}</div>`;
        }
        if (key === "date") return `<div class="col-date">当前</div>`;
        if (key === "author") return `<div class="col-author">工作副本</div>`;
        return `<div class="col-hash">—</div>`;
      }).join("");
      return `<div class="commit-row uncommitted" data-hash="__worktree__" title="点击回到文件状态">${cells}</div>`;
    }

    function applyColumnWidths() {
      const wrap = root.querySelector(".commit-table-wrap");
      if (!wrap) return;
      const lane = Math.max(32, state.laneW || 32);
      const available = wrap.clientWidth || 0;
      const graph = Math.max(COL_MIN.graph, Math.min(Number(state.cols.graph) || lane, lane));
      const widths = { graph };
      for (const key of OPTIONAL_COLS) {
        widths[key] = Math.max(
          COL_MIN[key],
          Math.min(COL_MAX[key] || Infinity, Number(state.cols[key]) || DEFAULT_COLS[key]),
        );
      }
      const order = visibleOrder(state.cols);
      const optionalWidth = order
        .filter((key) => key !== "graph" && key !== "desc")
        .reduce((sum, key) => sum + widths[key], 0);
      const desc = Math.max(COL_MIN.desc, available - graph - optionalWidth);
      widths.desc = desc;
      const template = order.map((key) => `${widths[key]}px`).join(" ");
      wrap.style.setProperty("--history-cols", template);
      const head = root.querySelector(".commit-head");
      const total = order.reduce((sum, key) => sum + widths[key], 0);
      if (head) head.style.width = `${total}px`;
      state.cols.graph = graph;
      state.cols.stat = widths.stat;
      state.cols.date = widths.date;
      state.cols.author = widths.author;
      state.cols.hash = widths.hash;
      state.currentCols = { order, widths, lane, available };
    }

    function resizeBoundary(kind, delta, start) {
      if (!start || !start.widths || !start.order) return;
      const idx = start.order.indexOf(kind);
      if (idx < 0 || idx >= start.order.length - 1) return;
      const next = start.order[idx + 1];
      const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
      const minOf = (key) => COL_MIN[key] || 40;
      const maxOf = (key) => COL_MAX[key] || Infinity;
      if (kind === "graph") {
        const cur = start.widths.graph;
        const maxDelta = start.widths.desc - minOf("desc");
        const d = clamp(delta, minOf("graph") - cur, maxDelta);
        state.cols.graph = cur + d;
        applyColumnWidths();
        return;
      }
      if (kind === "desc") {
        const nextWidth = start.widths[next];
        const low = Math.max(minOf("desc") - start.widths.desc, nextWidth - maxOf(next));
        const high = nextWidth - minOf(next);
        const d = clamp(delta, low, high);
        state.cols[next] = nextWidth - d;
        applyColumnWidths();
        return;
      }
      const cur = start.widths[kind];
      const nextWidth = start.widths[next];
      const low = Math.max(minOf(kind) - cur, nextWidth - maxOf(next));
      const high = Math.min(maxOf(kind) - cur, nextWidth - minOf(next));
      const d = clamp(delta, low, high);
      state.cols[kind] = cur + d;
      state.cols[next] = nextWidth - d;
      applyColumnWidths();
    }

    function renderHeader() {
      const head = root.querySelector(".commit-head");
      if (!head) return;
      const order = visibleOrder(state.cols);
      head.innerHTML = order.map((key) => `<div class="col-${key}">${COL_LABEL[key]}</div>`).join("");
      bindColumnResizers(order);
    }

    function openColumnMenu(e) {
      const old = document.querySelector(".history-col-menu");
      if (old) old.remove();
      const box = document.createElement("div");
      box.className = "history-col-menu";
      const close = () => {
        box.remove();
        document.removeEventListener("mousedown", outside, true);
        document.removeEventListener("keydown", onKey, true);
      };
      const outside = (ev) => {
        if (!box.contains(ev.target)) close();
      };
      const onKey = (ev) => {
        if (ev.key === "Escape") close();
      };
      const commitLayout = () => {
        saveCols(state.cols);
        renderHeader();
        render();
        draw();
      };
      const draw = () => {
        box.replaceChildren();
        const title = document.createElement("div");
        title.className = "history-col-title";
        title.textContent = "显示列";
        box.appendChild(title);
        for (const key of FIXED_COLS) {
          const row = document.createElement("div");
          row.className = "history-col-row fixed";
          row.innerHTML = `<input type="checkbox" checked disabled><span class="history-col-name">${COL_LABEL[key]}</span><span class="history-col-lock">固定</span>`;
          box.appendChild(row);
        }
        for (const key of state.cols.order) {
          const row = document.createElement("div");
          row.className = "history-col-row" + (key === "stat" ? " stat" : "");
          const check = document.createElement("input");
          check.type = "checkbox";
          check.checked = key === "stat" ? state.cols.visible.stat !== false : state.cols.visible[key] !== false;
          check.onchange = () => {
            if (key === "stat") {
              state.cols.visible.stat = check.checked;
            } else {
              state.cols.visible[key] = check.checked;
            }
            commitLayout();
          };
          const name = document.createElement("span");
          name.className = "history-col-name";
          name.textContent = COL_LABEL[key];
          const actions = document.createElement("span");
          actions.className = "history-col-actions";
          const up = document.createElement("button");
          up.type = "button";
          up.textContent = "↑";
          up.title = "上移";
          up.disabled = state.cols.order.indexOf(key) === 0;
          up.onclick = () => {
            const i = state.cols.order.indexOf(key);
            if (i <= 0) return;
            [state.cols.order[i - 1], state.cols.order[i]] = [state.cols.order[i], state.cols.order[i - 1]];
            commitLayout();
          };
          const down = document.createElement("button");
          down.type = "button";
          down.textContent = "↓";
          down.title = "下移";
          down.disabled = state.cols.order.indexOf(key) === state.cols.order.length - 1;
          down.onclick = () => {
            const i = state.cols.order.indexOf(key);
            if (i < 0 || i >= state.cols.order.length - 1) return;
            [state.cols.order[i + 1], state.cols.order[i]] = [state.cols.order[i], state.cols.order[i + 1]];
            commitLayout();
          };
          actions.append(up, down);
          row.append(check, name);
          if (key === "stat" || key === "date") {
            const sub = document.createElement("span");
            sub.className = "history-col-subchecks";
            const parts = key === "date" ? [["absolute", "具体日期"], ["relative", "相对时间"]] : [
              ["files", "文件数"],
              ["lines", "行数"],
            ];
            for (const [mode, label] of parts) {
              const toggle = document.createElement("label");
              toggle.className = "history-col-subcheck";
              const input = document.createElement("input");
              input.type = "radio";
              input.name = `history-${key}-mode`;
              input.checked = state.cols[`${key}Mode`] === mode;
              input.onchange = () => {
                state.cols[`${key}Mode`] = mode;
                state.cols.visible[key] = true;
                commitLayout();
              };
              toggle.append(input, document.createTextNode(label));
              sub.appendChild(toggle);
            }
            row.appendChild(sub);
          } else if (key === "author") {
            const sub = document.createElement("span");
            sub.className = "history-col-subchecks";
            const parts = [
              ["name", "名字"],
              ["email", "邮箱"],
              ["both", "名+邮箱"],
            ];
            for (const [mode, label] of parts) {
              const toggle = document.createElement("label");
              toggle.className = "history-col-subcheck";
              const input = document.createElement("input");
              input.type = "radio";
              input.name = "history-author-mode";
              input.checked = state.cols.authorMode === mode;
              input.onchange = () => {
                state.cols.authorMode = mode;
                state.cols.visible.author = true;
                if (mode === "both" && state.cols.author < 160) state.cols.author = 160;
                if (mode === "email" && state.cols.author < 120) state.cols.author = 120;
                commitLayout();
              };
              toggle.append(input, document.createTextNode(label));
              sub.appendChild(toggle);
            }
            row.appendChild(sub);
          }
          row.appendChild(actions);
          box.appendChild(row);
        }
        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "history-col-reset";
        reset.textContent = "重置列顺序和显示";
        reset.onclick = () => {
          state.cols = defaultColumnState();
          commitLayout();
        };
        box.appendChild(reset);
      };
      draw();
      document.body.appendChild(box);
      const r = box.getBoundingClientRect();
      box.style.left = `${Math.min(Math.max(4, e.clientX), Math.max(4, window.innerWidth - r.width - 8))}px`;
      box.style.top = `${Math.min(Math.max(4, e.clientY), Math.max(4, window.innerHeight - r.height - 8))}px`;
      setTimeout(() => {
        document.addEventListener("mousedown", outside, true);
        document.addEventListener("keydown", onKey, true);
      }, 0);
    }

    function bindColumnResizers(order) {
      const head = root.querySelector(".commit-head");
      if (!head) return;
      for (const kind of order.slice(0, -1)) {
        const cell = head.querySelector(`.col-${kind}`);
        if (!cell) continue;
        const handle = document.createElement("span");
        handle.className = "col-resizer";
        handle.dataset.col = kind;
        handle.tabIndex = 0;
        handle.setAttribute("role", "separator");
        handle.setAttribute("aria-orientation", "vertical");
        handle.setAttribute("aria-label", `调整${COL_LABEL[kind]}列宽`);
        handle.title = `拖动调整${COL_LABEL[kind]}列宽；双击恢复默认`;
        handle.addEventListener("pointerdown", (event) => {
          if (event.button !== 0 || !state.currentCols) return;
          event.preventDefault();
          const start = {
            order: [...state.currentCols.order],
            widths: { ...state.currentCols.widths },
          };
          const startX = event.clientX;
          handle.classList.add("dragging");
          try { handle.setPointerCapture(event.pointerId); } catch (error) {}
          const move = (ev) => resizeBoundary(kind, ev.clientX - startX, start);
          const finish = () => {
            handle.classList.remove("dragging");
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", finish);
            window.removeEventListener("pointercancel", finish);
            saveCols(state.cols);
          };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", finish);
          window.addEventListener("pointercancel", finish);
        });
        handle.addEventListener("keydown", (event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const delta = (event.key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 30 : 10);
          if (!state.currentCols) return;
          const start = {
            order: [...state.currentCols.order],
            widths: { ...state.currentCols.widths },
          };
          resizeBoundary(kind, delta, start);
          saveCols(state.cols);
        });
        handle.addEventListener("dblclick", () => {
          state.cols = defaultColumnState();
          renderHeader();
          render();
          saveCols(state.cols);
        });
        cell.appendChild(handle);
      }
    }

    function render() {
      const layout = window.GitGraph.layoutLanes(state.commits);
      const visible = Math.min(state.visible, state.commits.length);
      state.laneW = layout.width;
      const showUncommitted = state.dirtyCount > 0 && !state.path && !state.q;
      body.classList.toggle("has-uncommitted", showUncommitted);
      const svg = window.GitGraph.renderSvg(layout, visible);
      const rows = [];
      for (let i = 0; i < visible; i++) {
        const c = state.commits[i];
        const sel = state.selected === c.hash ? " selected" : "";
        const cells = visibleOrder(state.cols).map((key) => {
          if (key === "graph") return `<div class="col-graph"></div>`;
          if (key === "desc") {
            const move = c.old_path ? `${c.old_path} → ${c.path} · ` : "";
            return `<div class="col-desc" title="${esc(move + c.subject)}">${refsHtml(c.refs)}<span class="subject">${esc(move + c.subject)}</span></div>`;
          }
          if (key === "stat") return `<div class="col-stat" title="${esc(statTitle(c))}">${statHtml(c)}</div>`;
          if (key === "date") {
            const exact = esc(fmtDate(c.date));
            const time = Date.parse(c.date);
            if (state.cols.dateMode === "relative" && Number.isFinite(time)) {
              return `<div class="col-date" data-time="${time}" title="${exact}">${relativeDate(time)}</div>`;
            }
            return `<div class="col-date">${exact}</div>`;
          }
          if (key === "author") return `<div class="col-author" title="${esc(authorTitle(c))}">${esc(authorText(c))}</div>`;
          return `<div class="col-hash" title="${esc(c.hash)}">${esc(c.hash.slice(0, 7))}</div>`;
        }).join("");
        rows.push(`<div class="commit-row${sel}" data-hash="${esc(c.hash)}">${cells}</div>`);
      }
      const firstLane = layout.rows.length ? layout.rows[0].lane : 0;
      body.innerHTML = `<div class="commit-graph">${svg}</div>` + (showUncommitted ? uncommittedRow(firstLane) : "") + rows.join("");
      applyColumnWidths();
      if (!state.currentCols || !state.currentCols.available) requestAnimationFrame(applyColumnWidths);
      for (const row of body.querySelectorAll(".commit-row")) {
        const hash = row.getAttribute("data-hash");
        row.onclick = () => {
          if (hash === "__worktree__") { opts.onOpenStatus && opts.onOpenStatus(); return; }
          if (opts.onClearRef) opts.onClearRef();
          select(hash);
        };
        row.oncontextmenu = (e) => {
          if (hash === "__worktree__") {
            e.preventDefault();
            if (window.GitCtx) GitCtx.menu(e, [
              { label: "回到文件状态", run: () => opts.onOpenStatus && opts.onOpenStatus() },
            ]);
            return;
          }
          e.preventDefault();
          contextMenu(e, hash);
        };
      }
      if (!state.commits.length) {
        if (!showUncommitted) body.innerHTML = `<div class="hint pad">没有提交</div>`;
      }
      if (visible < state.commits.length || state.hasMore) {
        const more = document.createElement("div");
        more.className = "load-more";
        more.textContent = "加载更多";
        more.onclick = () => loadMore();
        body.appendChild(more);
      }
    }

    function relativeDate(time) {
      const delta = Date.now() - time;
      const minutes = Math.abs(delta) / 60000;
      if (minutes < 1) return "刚刚";
      const days = minutes / 1440;
      const [value, unit] = days >= 365 ? [days / 365, "年"]
        : days >= 30 ? [days / 30, "个月"]
        : days >= 1 ? [days, "天"]
        : minutes >= 60 ? [minutes / 60, "小时"] : [minutes, "分钟"];
      return `${Math.floor(value)}${unit}${delta >= 0 ? "前" : "后"}`;
    }

    function fmtDate(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso || "";
      const p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function loadMore() {
      if (state.visible < state.commits.length) {
        state.visible += 50;
        render();
        return;
      }
      if (state.hasMore) fetchPage(false);
    }

    scroll.onscroll = () => {
      if (scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 40) loadMore();
    };

    function fileMenu(e, selectedPaths) {
      if (!window.GitCtx) return;
      const paths = selectedPaths || [];
      if (!paths.length) return;
      const single = paths.length === 1;
      const items = [];
      if (single) {
        items.push({ label: "在文件管理中打开", run: () => opts.onOpenFile && opts.onOpenFile(paths[0]) });
        items.push(null);
        items.push({ label: "查看此文件历史", run: () => setPath(paths[0]) });
        items.push({ label: "打开所在文件夹", run: () => openFolder(paths[0]) });
        items.push(null);
      }
      items.push({ label: single ? "复制路径" : `复制 ${paths.length} 个路径`, run: () => GitCtx.copy(paths.join("\n")) });
      GitCtx.menu(e, items);
    }

    function openFolder(path) {
      post("/api/open-folder", { repo, path }).catch((err) =>
        window.GitWeb.toast("打开文件夹失败：" + err.message, "err"));
    }

    function commitFileSummary(files) {
      const list = files || [];
      let additions = 0;
      let deletions = 0;
      const counts = {};
      for (const f of list) {
        additions += Number(f.additions) || 0;
        deletions += Number(f.deletions) || 0;
        const code = String(f.status || "M").toUpperCase();
        counts[code] = (counts[code] || 0) + 1;
      }
      const order = ["A", "M", "D", "R", "C", "T", "U"];
      const labels = order
        .filter((code) => counts[code])
        .map((code) => `${window.GitBadges ? GitBadges.statusLabel(code) : code} ${counts[code]}`);
      const breakdownHtml = order
        .filter((code) => counts[code])
        .map((code) => {
          const label = window.GitBadges ? GitBadges.statusLabel(code) : code;
          return `<span class="st st-${esc(code.toLowerCase())}">${counts[code]} ${esc(label)}</span>`;
        })
        .join(" ");
      return {
        files: list.length,
        additions,
        deletions,
        breakdown: labels.join(" · ") || "—",
        breakdownHtml: breakdownHtml || "—",
        title: `${list.length} 个文件，新增 ${additions} 行，删除 ${deletions} 行${labels.length ? `；${labels.join(" · ")}` : ""}`,
      };
    }

    function openMetaMenu(e, d, message) {
      const old = document.querySelector(".history-meta-menu");
      if (old) old.remove();
      const meta = $("commit-meta");
      const box = document.createElement("div");
      box.className = "history-col-menu history-meta-menu";
      const close = () => {
        box.remove();
        document.removeEventListener("mousedown", outside, true);
        document.removeEventListener("keydown", onKey, true);
      };
      const outside = (ev) => {
        if (!box.contains(ev.target)) close();
      };
      const onKey = (ev) => {
        if (ev.key === "Escape") close();
      };
      const title = document.createElement("div");
      title.className = "history-col-title";
      title.textContent = state.metaOpen ? "详情显示内容" : "提交详情";
      box.appendChild(title);
      if (state.metaOpen) {
        for (const [key, label] of META_FIELDS) {
          const row = document.createElement("div");
          row.className = "history-col-row";
          const input = document.createElement("input");
          input.type = "checkbox";
          input.checked = state.metaFields[key] !== false;
          input.onchange = () => {
            state.metaFields[key] = input.checked;
            saveMetaFields(state.metaFields);
            const line = meta.querySelector(`[data-meta-field="${key}"]`);
            if (line) line.classList.toggle("hidden", !input.checked);
            const any = META_FIELDS.some(([k]) => state.metaFields[k] !== false);
            const empty = meta.querySelector(".meta-empty");
            if (empty) empty.classList.toggle("hidden", any);
          };
          const name = document.createElement("span");
          name.className = "history-col-name";
          name.textContent = label;
          row.append(input, name);
          box.appendChild(row);
        }
      } else {
        const hint = document.createElement("div");
        hint.className = "history-meta-hint";
        hint.textContent = "展开详情后可设置显示内容";
        box.appendChild(hint);
      }
      const copyHash = document.createElement("button");
      copyHash.type = "button";
      copyHash.className = "history-meta-action";
      copyHash.textContent = "复制提交号";
      copyHash.onclick = () => { close(); if (window.GitCtx) GitCtx.copy(d.hash); };
      const copyMessage = document.createElement("button");
      copyMessage.type = "button";
      copyMessage.className = "history-meta-action";
      copyMessage.textContent = "复制提交说明";
      copyMessage.onclick = () => { close(); if (window.GitCtx) GitCtx.copy(message); };
      box.append(copyHash, copyMessage);
      document.body.appendChild(box);
      const r = box.getBoundingClientRect();
      box.style.left = `${Math.min(Math.max(4, e.clientX), Math.max(4, window.innerWidth - r.width - 8))}px`;
      box.style.top = `${Math.min(Math.max(4, e.clientY), Math.max(4, window.innerHeight - r.height - 8))}px`;
      setTimeout(() => {
        document.addEventListener("mousedown", outside, true);
        document.addEventListener("keydown", onKey, true);
      }, 0);
    }

    async function select(hash, filePath) {
      const token = ++state.selectToken;
      state.selected = hash;
      state.files = [];
      fileHunks.clear();
      body.querySelectorAll(".commit-row").forEach((r) => r.classList.toggle("selected", r.getAttribute("data-hash") === hash));
      const meta = $("commit-meta");
      meta.innerHTML = `<div class="hint">加载中…</div>`;
      try {
        const d = await get("/api/commit", { repo, hash });
        if (token !== state.selectToken || state.selected !== hash) return;
        const body = String(d.body || "").trim();
        const message = [String(d.subject || "").trim(), body].filter(Boolean).join("\n\n");
        const stat = commitFileSummary(d.files);
        const parents = d.parents || [];
        const parentHtml = parents.length
          ? parents.map((p) => `<button type="button" class="parent-link" data-parent="${esc(p)}" title="切换到父提交 ${esc(p)}">${esc(p.slice(0, 7))}</button>`).join(" ")
          : "—";
        const detailsClass = state.metaOpen ? "" : " hidden";
        meta.classList.toggle("details-open", state.metaOpen);
        meta.innerHTML = `
          <div class="commit-summary">
            <button type="button" class="commit-short" title="复制完整提交号">${esc(d.hash.slice(0, 7))}</button>
            <span class="commit-summary-sep">·</span>
            <span class="commit-summary-date">${esc(fmtDate(d.date))}</span>
            <span class="commit-summary-sep">·</span>
            <span class="commit-summary-author" title="${esc(d.email)}">${esc(d.author)}</span>
            <span class="sp"></span>
            <button type="button" class="link-btn commit-detail-toggle" aria-expanded="${state.metaOpen ? "true" : "false"}">${state.metaOpen ? "收起 ▴" : "详情 ▸"}</button>
          </div>
          <div class="commit-details${detailsClass}">
            <div class="hint meta-empty${META_FIELDS.some(([key]) => state.metaFields[key] !== false) ? " hidden" : ""}">未选择显示内容；右键可勾选</div>
            <div class="${metaFieldClass("hash")}" data-meta-field="hash"><b>提交号</b> <button type="button" class="hash-copy" title="复制完整提交号">${esc(d.hash)}</button></div>
            <div class="${metaFieldClass("parents")}" data-meta-field="parents"><b>父提交</b> ${parentHtml}</div>
            <div class="${metaFieldClass("author")}" data-meta-field="author"><b>作者</b> ${esc(d.author)} &lt;${esc(d.email)}&gt;</div>
            <div class="${metaFieldClass("date")}" data-meta-field="date"><b>日期</b> ${esc(fmtDate(d.date))}</div>
            <div class="${metaFieldClass("tags")}" data-meta-field="tags"><b>标签</b> ${refsHtml(d.refs)}</div>
            <div class="${metaFieldClass("stat")}" data-meta-field="stat"><b>改动规模</b> ${esc(`${stat.files} 文件 · +${stat.additions} −${stat.deletions}`)}</div>
            <div class="${metaFieldClass("breakdown")}" data-meta-field="breakdown"><b>改动构成</b> <span class="commit-breakdown">${stat.breakdownHtml}</span></div>
          </div>
          <div class="commit-message">${esc(message)}</div>`;
        const copyHash = () => window.GitCtx && GitCtx.copy(d.hash);
        meta.querySelector(".commit-short").onclick = copyHash;
        meta.querySelector(".hash-copy").onclick = copyHash;
        for (const parent of meta.querySelectorAll(".parent-link")) {
          parent.onclick = () => focusRef(parent.getAttribute("data-parent"), parent.textContent);
        }
        const details = meta.querySelector(".commit-details");
        const toggle = meta.querySelector(".commit-detail-toggle");
        toggle.onclick = () => {
          const open = details.classList.contains("hidden");
          state.metaOpen = open;
          writeMetaOpen(open);
          details.classList.toggle("hidden", !open);
          meta.classList.toggle("details-open", open);
          toggle.textContent = open ? "收起 ▴" : "详情 ▸";
          toggle.setAttribute("aria-expanded", String(open));
        };        meta.oncontextmenu = (e) => {
          e.preventDefault();
          openMetaMenu(e, d, message);
        };
        state.files = d.files || [];
        const tracked = state.commits.find(c => c.hash === hash);
        if (filePath && !state.files.some(f => f.path === filePath)) {
          await fileHunks.setFiles(state.files, {selectFirst: false});
          GitWeb.toast(`此提交的文件列表中未找到 ${filePath}`, "err");
          return;
        }
        await fileHunks.setFiles(state.files, {path: filePath || tracked?.path || state.path});
      } catch (e) {
        if (token !== state.selectToken) return;
        meta.innerHTML = `<div class="hint err">${esc(e.message)}</div>`;
      }
    }

    function setPath(path) {
      const next = path || "";
      const changed = next !== state.path;
      if (changed) state.follow = true;
      state.path = next;
      updateChips();
      if (opts.onPathChange) opts.onPathChange(next);
      if (changed && opts.onClearRef) opts.onClearRef();
      reload();
    }

    function clearFilters() {
      if (timer) clearTimeout(timer);
      state.q = "";
      state.path = "";
      state.pendingSelection = null;
      state.selected = null;
      search.value = "";
      updateChips();
      if (opts.onPathChange) opts.onPathChange("");
      if (opts.onClearRef) opts.onClearRef();
      const p = reload();
      if (p && p.then) p.then(() => { scroll.scrollTop = 0; }).catch(() => {});
    }

    async function waitIdle() {
      while (state.loading) await new Promise((resolve) => setTimeout(resolve, 40));
    }

    async function focusRef(hash, name, filePath) {
      if (!hash) return;
      if (timer) clearTimeout(timer);
      if (state.initialLoad) {
        try { await state.initialLoad; } catch (e) {}
        state.initialLoad = null;
      }
      state.q = "";
      state.path = "";
      state.pendingSelection = null;
      search.value = "";
      updateChips();
      if (opts.onPathChange) opts.onPathChange("");
      state.suppressAutoSelect = true;
      try {
        await waitIdle();
        await reset();
        await waitIdle();
        let guard = 0;
        while (!state.commits.some((c) => c.hash === hash) && state.hasMore && guard < 30) {
          await fetchPage(false);
          await waitIdle();
          guard++;
        }
      } finally {
        state.suppressAutoSelect = false;
      }
      const index = state.commits.findIndex((c) => c.hash === hash);
      if (index < 0) {
        if (window.GitWeb && window.GitWeb.toast) window.GitWeb.toast(`没有在当前历史里找到 ${name || hash.slice(0, 7)}`, "err");
        return;
      }
      state.visible = Math.max(state.visible, index + 51);
      render();
      await select(hash, filePath);
      if (state.selected !== hash) return;
      const row = body.querySelector(`.commit-row[data-hash="${hash}"]`);
      if (row) {
        const top = row.offsetTop - scroll.clientHeight / 2 + row.offsetHeight / 2;
        scroll.scrollTop = Math.max(0, top);
      }
    }

    function contextMenu(e, hash) {
      if (!window.GitCtx) return;
      const commit = state.commits.find((c) => c.hash === hash);
      GitCtx.menu(e, [
        { label: "合并到当前分支", run: () => mergeCommit(hash) },
        { label: "在此建分支…", run: () => branchAt(hash) },
        { label: "在此打标签…", run: () => tagAt(hash) },
        null,
        { label: "复制提交号", run: () => GitCtx.copy(hash) },
        { label: "复制短提交号", run: () => GitCtx.copy(hash.slice(0, 7)) },
        { label: "复制提交说明", run: () => GitCtx.copy(commit ? commit.subject : "") },
        null,
        { label: "重置当前分支到此次提交…", danger: true, run: () => resetMenu(hash) },
      ]);
    }

    async function mergeCommit(hash) {
      if (!(await window.GitWeb.confirm("合并提交", "把这个提交合并到当前分支？", { okLabel: "合并" }))) return;
      post("/api/merge", { repo, branch: hash }).then((r) => {
        if (r.status === "conflicts") {
          const bodyEl = document.createElement("div");
          bodyEl.innerHTML = `<p>合并暂停，以下文件有冲突：</p><ul>${(r.conflicts || []).map((x) => `<li><code>${esc(x)}</code></li>`).join("")}</ul><p class="hint">在文件管理里打开冲突文件处理；或中止合并。</p>`;
          window.GitWeb.showModal({
            title: "合并有冲突",
            body: bodyEl,
            actions: [
              { label: "中止合并", kind: "danger", onClick: async () => {
                try { await post("/api/merge-abort", { repo }); window.GitWeb.hideModal(); window.GitWeb.toast("已中止合并"); reload(); if (opts.onChanged) opts.onChanged(); }
                catch (e) { window.GitWeb.toast("中止失败：" + e.message, "err"); }
              } },
              { label: "关闭", onClick: () => window.GitWeb.hideModal() },
            ],
          });
        } else {
          window.GitWeb.toast("已合并");
        }
        reload();
        window.GitWeb.refreshRepo().catch(() => {});
      }).catch((err) => window.GitWeb.toast("合并失败：" + err.message, "err"));
    }

    async function branchAt(hash) {
      const name = await window.GitWeb.prompt("在此建分支", "分支名：", "");
      if (!name) return;
      post("/api/branch", { repo, name, at: hash }).then(() => {
        window.GitWeb.toast("已建分支 " + name);
        reload();
        window.GitWeb.refreshRepo().catch(() => {});
      }).catch((err) => window.GitWeb.toast(err.message, "err"));
    }

    function isSyncTagMode() {
      try {
        return localStorage.getItem("git-web.tagMode") === "sync";
      } catch (error) {
        return false;
      }
    }

    async function createSyncedTag(hash, name, message) {
      const GitWeb = window.GitWeb;
      const body = document.createElement("div");
      body.className = "task-dialog";
      const line = document.createElement("div");
      line.className = "task-line";
      const spinner = document.createElement("span");
      spinner.className = "task-spinner";
      const text = document.createElement("span");
      text.className = "task-text";
      text.textContent = "正在创建本地标签…";
      line.append(spinner, text);
      body.appendChild(line);
      const errBox = document.createElement("div");
      errBox.className = "task-error";
      errBox.hidden = true;
      body.appendChild(errBox);
      const hint = document.createElement("div");
      hint.className = "dialog-note";
      hint.hidden = true;
      body.appendChild(hint);

      const modal = GitWeb.showModal({
        title: "创建标签（自动同步）",
        body,
        actions: [],
        locked: true,
      });
      const setText = (value) => { text.textContent = value; };
      const setSpinning = (on) => { spinner.style.display = on ? "" : "none"; };
      const setActions = (actions) => {
        modal.actions.replaceChildren();
        for (const action of actions) {
          const button = document.createElement("button");
          button.className = "btn" + (action.kind ? " " + action.kind : "");
          button.textContent = action.label;
          button.onclick = action.onClick;
          modal.actions.appendChild(button);
        }
      };
      const showError = (titleText, detail, note) => {
        setSpinning(false);
        errBox.hidden = false;
        errBox.replaceChildren();
        const title = document.createElement("b");
        title.textContent = titleText;
        const span = document.createElement("span");
        span.textContent = detail;
        errBox.append(title, span);
        hint.hidden = !note;
        hint.textContent = note || "";
      };
      const clearError = () => {
        errBox.hidden = true;
        errBox.replaceChildren();
        hint.hidden = true;
        hint.textContent = "";
      };
      const close = () => GitWeb.hideModal(true);
      const refreshLocalTag = async () => {
        const results = await Promise.allSettled([refreshQuiet(), opts.onChanged?.()]);
        if (results.some(r => r.status === "rejected" || r.value === false)) {
          GitWeb.toast("标签已变更，但视图刷新失败", "err", {label:"重新刷新", run:refreshLocalTag});
        }
      };
      const pushed = [];
      const failed = [];
      const updateRemote = (remote, removed) => {
        try { opts.onTagRemote?.(remote, name, removed); }
        catch (e) { GitWeb.toast("远程标签已变更，但列表刷新失败：" + e.message, "err"); }
      };
      const progress = document.createElement("div");
      progress.className = "dialog-note";
      body.append(progress);
      const showProgress = () => {
        progress.textContent = [
          pushed.length && `已推送：${pushed.join("、")}`,
          failed.length && `未推送：${failed.join("、")}`,
        ].filter(Boolean).join("；");
      };
      const rollback = async () => {
        setSpinning(true);
        setActions([]);
        clearError();
        setText("正在回滚…");
        const errors = [];
        for (const remote of pushed) {
          try {
            await post("/api/remote-tag-delete", { repo, remote, name });
            updateRemote(remote, true);
          } catch (error) {
            errors.push(`${remote}：${error.message}`);
          }
        }
        try {
          await post("/api/tag-delete", { repo, name });
        } catch (error) {
          errors.push(`本地：${error.message}`);
        }
        setSpinning(false);
        close();
        await refreshLocalTag();
        if (!errors.length) {
          GitWeb.toast(`已取消创建 ${name}`);
          return;
        }
        const detail = document.createElement("div");
        detail.className = "dialog-text";
        detail.textContent = errors.join("\n");
        await GitWeb.dialog({
          title: "回滚没有全部完成",
          body: detail,
          actions: [{ label: "关闭", value: null }],
        });
      };
      const askContinue = (remote, error) => new Promise((resolve) => {
        setSpinning(false);
        setText(`标签已在本地创建，但推送到 ${remote} 失败。`);
        showError(
          "推送失败",
          error.message,
          `继续创建会跳过 ${remote}，保留本地和已推送的远程；回滚会删除本地标签和本次已推送的远程。不想让本地和远程标签保持一致，可在标签菜单切回「也显示远程标签」。`,
        );
        setActions([
          { label: "继续创建", kind: "primary", onClick: () => resolve("continue") },
          { label: "删除并回滚", kind: "danger", onClick: () => resolve("rollback") },
        ]);
      });

      let created = false;
      try {
        await post("/api/tag", { repo, name, commit:hash, message });
        created = true;
        setText("本地标签已创建，正在检查包含该提交的远程…");
        await refreshLocalTag();
        const targets = await get("/api/remotes-with-commit", { repo, commit: hash });
        const remotes = (targets.remotes || [])
          .filter((item) => item.contains)
          .map((item) => item.name);
        for (const remote of remotes) {
          setSpinning(true);
          clearError();
          setActions([]);
          setText(`正在推送到 ${remote}…`);
          try {
            await post("/api/tag-push", { repo, remote, name });
            pushed.push(remote);
            showProgress();
            updateRemote(remote, false);
          } catch (error) {
            failed.push(remote);
            showProgress();
            const choice = await askContinue(remote, error);
            if (choice === "rollback") {
              await rollback();
              return;
            }
          }
        }
        close();
        if (failed.length) {
          GitWeb.toast(`已创建标签 ${name}；${failed.join("、")} 未推送`, "err");
        } else if (pushed.length) {
          GitWeb.toast(`已创建标签 ${name}，并推送到 ${pushed.join("、")}`);
        } else {
          GitWeb.toast(`已创建本地标签 ${name}（没有远程包含该提交）`);
        }
      } catch (error) {
        if (!created) {
          setSpinning(false);
          setText("创建本地标签失败。");
          showError("创建失败", error.message);
          setActions([{ label: "关闭", onClick: close }]);
          return;
        }
        setSpinning(false);
        setText("本地标签已创建，但无法检查远程。");
        showError("检查远程失败", error.message, "可保留本地标签，或删除后重试。");
        setActions([
          {
            label: "保留本地标签",
            kind: "primary",
            onClick: () => {
              close();
              GitWeb.toast(`已创建本地标签 ${name}`);
            },
          },
          {
            label: "删除本地标签",
            kind: "danger",
            onClick: async () => {
              try {
                await post("/api/tag-delete", { repo, name });
              } catch (e) {
                GitWeb.toast("删除本地标签失败：" + e.message, "err");
                return;
              }
              close();
              await refreshLocalTag();
              GitWeb.toast(`已取消创建 ${name}`);
            },
          },
        ]);
      }
    }

    async function tagAt(hash) {
      const body = document.createElement("div");
      body.className = "dialog-fields";
      const nameField = document.createElement("label");
      nameField.className = "dialog-field";
      const nameLabel = document.createElement("span");
      nameLabel.textContent = "标签名";
      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.placeholder = "例如 v1.0";
      nameField.append(nameLabel, nameInput);
      const msgField = document.createElement("label");
      msgField.className = "dialog-field";
      const msgLabel = document.createElement("span");
      msgLabel.textContent = "说明（可选）";
      const msgInput = document.createElement("textarea");
      msgInput.rows = 4;
      msgInput.placeholder = "例如：1.0 里程碑，完成登录和部署流程";
      msgField.append(msgLabel, msgInput);
      const note = document.createElement("div");
      note.className = "dialog-note";
      note.textContent = "填写说明会创建附注标签；留空创建轻量标签。标签名是标题，说明里可以写长句。";
      if (isSyncTagMode()) {
        note.textContent += " 本地和远程标签自动保持一致已开启：创建后会推送到包含该提交的远程。";
      }
      const error = document.createElement("div");
      error.className = "dialog-note push-error";
      error.hidden = true;
      body.append(nameField, msgField, note, error);
      const result = await window.GitWeb.dialog({
        title: isSyncTagMode() ? "在此打标签（自动同步）" : "在此打标签",
        body,
        actions: [
          { label: "取消", value: null },
          {
            label: "打标签",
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
      if (!result) return;
      if (isSyncTagMode()) {
        await createSyncedTag(hash, result.name, result.message);
        return;
      }
      try {
        await post("/api/tag", {
          repo, name: result.name, commit: hash, message: result.message,
        });
        window.GitWeb.toast("已打标签 " + result.name);
        reload();
        if (opts.onChanged) opts.onChanged();
      } catch (err) {
        window.GitWeb.toast("打标签失败：" + err.message, "err");
      }
    }

    async function resetMenu(hash) {
      const shown = window.GitWeb.state?.info || info;
      let expected;
      try {
        expected = (await get("/api/reset-snapshot", {repo})).snapshot;
      } catch (e) {
        return window.GitWeb.toast("无法核对仓库状态：" + e.message, "err");
      }
      if (!root.isConnected) return;
      const branch = expected.branch.replace(/^refs\/heads\//, "");
      if (shown.head !== expected.head || (shown.detached ? "" : shown.branch) !== branch) {
        return window.GitWeb.toast("当前分支或提交已变化，请刷新后重试", "err");
      }
      const bodyEl = document.createElement("div");
      bodyEl.className = "reset-body";
      bodyEl.innerHTML = `
        <p>把 <b>${esc(branch || "分离的 HEAD")}</b> 从 <code>${esc(expected.head.slice(0, 7))}</code> 重置到 <code>${esc(hash.slice(0, 7))}</code>。</p>
        <div class="reset-options">
          <button class="btn" data-mode="soft"><b>软重置</b><span>保留暂存区和工作区</span></button>
          <button class="btn" data-mode="mixed"><b>混合重置</b><span>重置暂存区，保留工作区</span></button>
          <button class="btn danger" data-mode="hard"><b>硬重置</b><span>丢弃暂存区和工作区改动</span></button>
        </div>`;
      window.GitWeb.showModal({
        title: "重置当前分支到此次提交",
        body: bodyEl,
        actions: [{ label: "取消", onClick: () => window.GitWeb.hideModal() }],
      });
      bodyEl.querySelectorAll("[data-mode]").forEach((b) => {
        b.onclick = async () => {
          const mode = b.getAttribute("data-mode");
          if (mode === "hard" && !(await window.GitWeb.confirm("硬重置", `将 ${branch || "分离的 HEAD"} 重置到 ${hash.slice(0, 7)}，暂存和已跟踪文件的本地修改将丢失。如需覆盖未跟踪或已忽略的文件，操作会停止。继续？`, { okLabel: "硬重置", danger: true }))) return;
          try {
            await post("/api/reset", { repo, commit: hash, mode, expected, confirm: mode === "hard" });
            window.GitWeb.hideModal();
            window.GitWeb.toast("已重置（" + mode + "）");
            reload();
            window.GitWeb.refreshRepo().catch(() => {});
          } catch (e) {
            window.GitWeb.toast("重置失败：" + e.message, "err");
          }
        };
      });
    }

    let timer = null;
    search.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        state.q = search.value.trim();
        if (opts.onClearRef) opts.onClearRef();
        reset();
      }, 250);
    };
    $("hist-clear").onclick = clearFilters;

    if (window.GitSplit) {
      GitSplit.drag($("history-split"), (ev) => {
        const main = detail.parentElement.getBoundingClientRect();
        const filterH = root.querySelector(".history-filter").getBoundingClientRect().height;
        const max = Math.max(120, main.height - filterH - 100);
        const h = GitSplit.clamp(main.bottom - ev.clientY, 100, max);
        state.detailH = h;
        detail.style.height = h + "px";
      }, () => GitSplit.save(LS_DETAIL, state.detailH));
      GitSplit.drag($("commit-meta-split"), (ev) => {
        const r = detail.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientY - r.top) / Math.max(1, r.height)) * 100, 18, 78);
        state.metaH = pct;
        detail.style.setProperty("--meta-h", pct + "%");
      }, () => GitSplit.save(LS_META, state.metaH));
      GitSplit.drag($("commit-side-split"), (ev) => {
        const r = detail.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientX - r.left) / Math.max(1, r.width)) * 100, 24, 68);
        state.sideW = pct;
        detail.style.setProperty("--history-side-w", pct + "%");
      }, () => GitSplit.save("git-web.historySideW", state.sideW));
    }

    function clampDetail() {
      const main = detail.parentElement;
      if (!main || !main.clientHeight) return;
      const filterH = root.querySelector(".history-filter").getBoundingClientRect().height;
      const max = Math.max(100, main.clientHeight - filterH - 100);
      if (state.detailH > max) {
        state.detailH = max;
        detail.style.height = max + "px";
      }
    }
    const onWindowResize = () => {
      clampDetail();
      applyColumnWidths();
    };
    requestAnimationFrame(() => {
      clampDetail();
      applyColumnWidths();
    });
    window.addEventListener("resize", onWindowResize);

    root.__refresh = () => { updateChips(); return reset(); };
    root.__refreshQuiet = () => refreshQuiet();
    root.__setPath = (path) => { setPath(path); };
    root.__focusRef = focusRef;
    root.__clearFilters = () => clearFilters();
    const dateTimer = setInterval(() => {
      if (state.cols.dateMode !== "relative") return;
      for (const cell of root.querySelectorAll(".col-date[data-time]")) {
        const text = relativeDate(Number(cell.dataset.time));
        if (cell.textContent !== text) cell.textContent = text;
      }
    }, 60000);
    root.__destroy = () => {
      clearInterval(dateTimer);
      query?.abort();
      query = new AbortController();
      query.abort();
      state.selectToken++;
      clearTimeout(timer);
      window.removeEventListener("resize", onWindowResize);
      fileHunks.destroy();
    };

    state.initialLoad = reset();
  }

  window.GitHistory = { mount, refresh: (root) => root?.__refresh?.() };
})();
