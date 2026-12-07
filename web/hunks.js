/* SourceTree-style hunk list: read-only diff blocks with line selection. */
(function () {
  "use strict";
  const esc = window.esc;

  const MODE_LABEL = { stage: "未暂存", unstage: "已暂存", readonly: "提交差异" };

  function rowText(rows) {
    return rows.map((r) => (r.type === "del" ? "-" : r.type === "ins" ? "+" : " ") + r.text).join("\n");
  }

  function changedRows(hunk) {
    return (hunk.rows || []).filter((r) => r.type !== "equal");
  }

  function selectedLines(rows) {
    const oldLines = new Set();
    const newLines = new Set();
    for (const r of rows) {
      if (r.type === "equal") continue;
      if (r.old != null) oldLines.add(r.old);
      if (r.new != null) newLines.add(r.new);
    }
    return { oldLines: [...oldLines], newLines: [...newLines] };
  }

  function mount(host, groups, options) {
    const opts = options || {};
    const state = {
      selected: new Set(),
      anchor: null,
      dragging: false,
      dragBase: null,
      busy: false,
    };
    const rowsIndex = new Map();

    host.innerHTML = `<div class="hunks-view">
      <div class="hunks-toolbar" id="hunks-toolbar"></div>
      <div class="hunks-scroll" id="hunks-scroll"></div>
    </div>`;
    const toolbar = host.querySelector("#hunks-toolbar");
    const scroll = host.querySelector("#hunks-scroll");

    function keyFor(group, hunk, row) {
      return `${group}:${hunk}:${row}`;
    }

    function indexRows() {
      rowsIndex.clear();
      scroll.querySelectorAll(".hunk-row").forEach((el) => {
        rowsIndex.set(el.getAttribute("data-row"), {
          el,
          group: Number(el.getAttribute("data-group")),
          hunk: Number(el.getAttribute("data-hunk")),
          row: Number(el.getAttribute("data-row-index")),
          type: el.getAttribute("data-type"),
        });
      });
    }

    function actsForMode(mode) {
      if (mode === "stage") return [
        ["stage", "暂存"], ["discard", "丢弃"],
      ];
      if (mode === "unstage") return [["unstage", "取消暂存"]];
      return [];
    }

    function renderToolbar() {
      const modes = new Set(groups.map((g) => g.mode));
      const hasStage = modes.has("stage");
      const hasUnstage = modes.has("unstage");
      const hasReadonly = modes.has("readonly") || (!hasStage && !hasUnstage);
      const selectedCount = countSelectedChanged();
      toolbar.innerHTML = `
        <span class="hunks-summary">${groups.length} 个文件 · ${groups.reduce((n, g) => n + (g.hunks || []).length, 0)} 处改动</span>
        <span class="sp"></span>
        ${selectedCount ? `<span class="hint" id="hunks-sel-count">已选 ${selectedCount} 行</span>` : ""}
        ${hasStage ? `<button class="btn tiny" data-tool="stage"${selectedCount ? "" : " disabled"}>暂存选中行</button>
        <button class="btn tiny danger" data-tool="discard"${selectedCount ? "" : " disabled"}>丢弃选中行</button>` : ""}
        ${hasUnstage ? `<button class="btn tiny" data-tool="unstage"${selectedCount ? "" : " disabled"}>取消暂存选中行</button>` : ""}
        ${hasReadonly ? `<button class="btn tiny" data-tool="copy"${selectedCount ? "" : " disabled"}>复制选中行</button>` : ""}
        <button class="btn tiny" data-tool="clear"${selectedCount ? "" : " disabled"}>清空选择</button>`;
    }

    function render() {
      const parts = [];
      groups.forEach((g, gi) => {
        const mode = g.mode || "readonly";
        const hunks = g.hunks || [];
        parts.push(`<section class="hunk-group" data-group="${gi}">
          <div class="hunk-group-head">
            <span class="st st-${esc(String(g.status || "m").toLowerCase())}">${esc(g.status || "M")}</span>
            <span class="hunk-file" title="${esc(g.path)}">${esc(g.path)}</span>
            <span class="hunk-mode ${mode}">${MODE_LABEL[mode] || ""}</span>
            <span class="sp"></span>
            ${g.binary ? "" : `<span class="hint">${hunks.length} 处</span>`}
            ${actsForMode(mode).map(([act, label]) =>
              `<button class="btn tiny${act === "discard" ? " danger" : ""}" data-group-act="${act}" data-group="${gi}">${label}文件</button>`
            ).join("")}
          </div>`);
        if (g.binary) {
          parts.push(`<div class="hunk-empty hint pad-sm">二进制文件，无法显示文本差异</div>`);
        } else if (!hunks.length) {
          parts.push(`<div class="hunk-empty hint pad-sm">没有可显示的改动</div>`);
        } else {
          hunks.forEach((h, hi) => {
            parts.push(`<div class="hunk" data-group="${gi}" data-hunk="${hi}">
              <div class="hunk-head">
                <span class="hunk-range">${esc(h.header || "")}</span>
                <span class="sp"></span>
                ${actsForMode(mode).map(([act, label]) =>
                  `<button class="btn tiny${act === "discard" ? " danger" : ""}" data-hunk-act="${act}" data-group="${gi}" data-hunk="${hi}">${label}此块</button>`
                ).join("")}
              </div>
              <div class="hunk-rows">`);
            (h.rows || []).forEach((r, ri) => {
              const key = keyFor(gi, hi, ri);
              const cls = r.type === "del" ? "del" : r.type === "ins" ? "ins" : "same";
              parts.push(`<div class="hunk-row ${cls}" data-row="${key}" data-group="${gi}" data-hunk="${hi}" data-row-index="${ri}" data-type="${r.type}">
                <span class="ln old">${r.old == null ? "" : r.old}</span>
                <span class="ln new">${r.new == null ? "" : r.new}</span>
                <span class="sign">${r.type === "del" ? "−" : r.type === "ins" ? "+" : " "}</span>
                <span class="code">${esc(r.text)}</span>
              </div>`);
            });
            parts.push(`</div></div>`);
          });
        }
        parts.push(`</section>`);
      });
      scroll.innerHTML = parts.join("");
      indexRows();
      applySelection();
    }

    function selectedRows() {
      const out = new Map();
      for (const key of state.selected) {
        const info = rowsIndex.get(key);
        if (!info) continue;
        const g = groups[info.group];
        if (!g || g.mode === "readonly") continue;
        const h = (g.hunks || [])[info.hunk];
        const r = h && (h.rows || [])[info.row];
        if (!r || r.type === "equal") continue;
        if (!out.has(info.group)) out.set(info.group, []);
        out.get(info.group).push(r);
      }
      return out;
    }

    function countSelectedChanged() {
      let n = 0;
      for (const key of state.selected) {
        const info = rowsIndex.get(key);
        if (info && info.type !== "equal") n++;
      }
      return n;
    }

    function applySelection() {
      for (const [key, info] of rowsIndex) {
        info.el.classList.toggle("on", state.selected.has(key));
      }
      const count = countSelectedChanged();
      const label = toolbar.querySelector("#hunks-sel-count");
      if (label) label.textContent = count ? `已选 ${count} 行` : "";
      else if (count) renderToolbar();
      toolbar.querySelectorAll("[data-tool]").forEach((b) => {
        if (b.getAttribute("data-tool") === "clear") b.disabled = !state.selected.size;
        else b.disabled = !count;
      });
    }

    function rowIndexInHunk(el) {
      return Number(el.getAttribute("data-row-index"));
    }

    function rangeSelect(fromEl, toEl) {
      if (fromEl.getAttribute("data-hunk") !== toEl.getAttribute("data-hunk")) return;
      const hunkEl = fromEl.closest(".hunk");
      const rows = [...hunkEl.querySelectorAll(".hunk-row")];
      const a = rows.indexOf(fromEl);
      const b = rows.indexOf(toEl);
      if (a < 0 || b < 0) return;
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      for (let i = lo; i <= hi; i++) {
        const key = rows[i].getAttribute("data-row");
        if (key) state.selected.add(key);
      }
    }

    function onRowDown(e) {
      const el = e.target.closest(".hunk-row");
      if (!el || e.button !== 0) return;
      if (e.target.closest("button")) return;
      e.preventDefault();
      const key = el.getAttribute("data-row");
      const ctrl = e.ctrlKey || e.metaKey;
      state.dragging = true;
      state.dragBase = new Set(state.selected);
      if (e.shiftKey && state.anchor) {
        const anchorEl = rowsIndex.get(state.anchor)?.el;
        if (anchorEl) rangeSelect(anchorEl, el);
      } else if (ctrl) {
        if (state.selected.has(key)) state.selected.delete(key);
        else state.selected.add(key);
        state.anchor = key;
      } else {
        state.selected.clear();
        state.selected.add(key);
        state.anchor = key;
      }
      applySelection();
    }

    function onRowOver(e) {
      if (!state.dragging || !state.anchor) return;
      const el = e.target.closest(".hunk-row");
      if (!el) return;
      const anchorEl = rowsIndex.get(state.anchor)?.el;
      if (!anchorEl || anchorEl === el) return;
      state.selected = new Set(state.dragBase || []);
      state.selected.add(state.anchor);
      rangeSelect(anchorEl, el);
      applySelection();
    }

    function endDrag() {
      state.dragging = false;
      state.dragBase = null;
    }

    function groupAction(groupIndex, action, onlyHunk) {
      const g = groups[groupIndex];
      if (!g) return;
      if (action === "discard" && onlyHunk == null && opts.onDiscardFile) {
        opts.onDiscardFile(g);
        return;
      }
      const rows = [];
      const hunks = onlyHunk == null ? (g.hunks || []) : [(g.hunks || [])[onlyHunk]];
      for (const h of hunks) rows.push(...changedRows(h));
      if (!rows.length) return;
      const lines = selectedLines(rows);
      opts.onAction && opts.onAction(g, action, lines.oldLines, lines.newLines);
    }

    async function toolAction(action) {
      if (action === "clear") {
        state.selected.clear();
        state.anchor = null;
        applySelection();
        return;
      }
      if (action === "copy") {
        const lines = [];
        for (const key of state.selected) {
          const info = rowsIndex.get(key);
          if (!info) continue;
          const g = groups[info.group];
          const h = g && (g.hunks || [])[info.hunk];
          const r = h && (h.rows || [])[info.row];
          if (r) lines.push((r.type === "del" ? "-" : r.type === "ins" ? "+" : " ") + r.text);
        }
        if (lines.length && navigator.clipboard) navigator.clipboard.writeText(lines.join("\n")).then(
          () => window.GitWeb && window.GitWeb.toast("已复制选中行"),
          () => window.GitWeb && window.GitWeb.toast("复制失败", "err"),
        );
        return;
      }
      const byGroup = selectedRows();
      if (!byGroup.size) return;
      for (const [gi, rows] of byGroup) {
        const g = groups[gi];
        if (!g) continue;
        const want = action === "stage" ? "stage" : action === "unstage" ? "unstage" : "discard";
        if (g.mode !== want) continue;
        const lines = selectedLines(rows);
        if (opts.onAction) await opts.onAction(g, action, lines.oldLines, lines.newLines);
      }
    }

    toolbar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-tool]");
      if (!b) return;
      toolAction(b.getAttribute("data-tool"));
    });
    scroll.addEventListener("click", (e) => {
      const b = e.target.closest("[data-hunk-act]");
      if (b) {
        groupAction(Number(b.getAttribute("data-group")), b.getAttribute("data-hunk-act"), Number(b.getAttribute("data-hunk")));
        return;
      }
      const gb = e.target.closest("[data-group-act]");
      if (gb) groupAction(Number(gb.getAttribute("data-group")), gb.getAttribute("data-group-act"), null);
    });
    scroll.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return;
      onRowDown(e);
    });
    scroll.addEventListener("mouseover", onRowOver);
    document.addEventListener("mouseup", endDrag);
    scroll.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!window.GitCtx) return;
      const items = [];
      if (state.selected.size) items.push({ label: "复制选中行", run: () => toolAction("copy") });
      items.push({ label: "清空选择", run: () => toolAction("clear") });
      window.GitCtx.menu(e, items);
    });

    renderToolbar();
    render();
    return {
      destroy: () => {
        document.removeEventListener("mouseup", endDrag);
      },
      clear: () => {
        state.selected.clear();
        applySelection();
      },
    };
  }

  window.GitHunks = { mount, rowText };
})();
