/* SourceTree-style hunk list: one selectable hunk at a time, row-level actions. */
(function () {
  "use strict";
  const esc = window.esc;
  const WRAP_KEY = "git-web.hunkWrap";
  const COPY_LINES_KEY = "git-web.copyWithLines";
  const WRAP_EVENT = "git-web:hunk-wrap";
  const MODE_LABEL = { stage: "未暂存", unstage: "已暂存", readonly: "提交差异", conflict: "冲突未解决" };

  function wrapEnabled() {
    try { return localStorage.getItem(WRAP_KEY) !== "0"; } catch (e) { return true; }
  }
  function copyLinesEnabled() {
    try {
      const hit = document.cookie.split("; ").find((x) => x.startsWith("gitweb_copy_lines="));
      if (hit) return hit.endsWith("=1");
    } catch (e) {}
    try { return localStorage.getItem(COPY_LINES_KEY) === "1"; } catch (e) { return false; }
  }
  function saveWrap(on) {
    try { GitShared.set(WRAP_KEY, on ? "1" : "0"); } catch (e) {}
    window.dispatchEvent(new CustomEvent(WRAP_EVENT, { detail: on }));
  }
  function saveCopyLines(on) {
    try { GitShared.set(COPY_LINES_KEY, on ? "1" : "0"); } catch (e) {}
    try { document.cookie = `gitweb_copy_lines=${on ? "1" : "0"}; path=/; max-age=31536000; SameSite=Lax`; } catch (e) {}
  }

  function changedRows(hunk) {
    return (hunk.rows || []).filter((r) => r.type !== "equal");
  }

  function formatSize(value) {
    const bytes = Number(value);
    if (value == null || !Number.isFinite(bytes)) return "";
    if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let size = bytes / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit++;
    }
    return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
  }

  function fileKind(path) {
    const name = String(path || "").split(/[\\/]/).pop() || "";
    const dot = name.lastIndexOf(".");
    if (dot <= 0 || dot === name.length - 1) return "二进制";
    return name.slice(dot + 1).toUpperCase();
  }

  function groupMeta(group) {
    const parts = [fileKind(group.path)];
    const oldSize = group.old_size;
    const newSize = group.new_size;
    if (oldSize != null && newSize != null) {
      parts.push(oldSize === newSize
        ? `大小 ${formatSize(newSize)}`
        : `${formatSize(oldSize)} → ${formatSize(newSize)}`);
    } else if (oldSize != null) {
      parts.push(`删除 ${formatSize(oldSize)}`);
    } else if (newSize != null) {
      parts.push(`新增 ${formatSize(newSize)}`);
    }
    return parts.filter(Boolean).join(" · ");
  }

  function groupMetaTitle(group) {
    const oldSize = group.old_size;
    const newSize = group.new_size;
    if (oldSize == null && newSize == null) return "";
    const left = oldSize == null ? "无" : `${oldSize} B`;
    const right = newSize == null ? "无" : `${newSize} B`;
    return `${left} → ${right}`;
  }

  function codeHtml(row) {
    if (Array.isArray(row.segments)) {
      const cls = row.type === "del" ? "frag-del" : "frag-add";
      return row.segments.map((s) =>
        `<span${s.changed ? ` class="${cls}${s.whole ? " whole" : ""}"` : ""}>${esc(s.text)}</span>`
      ).join("");
    }
    return esc(row.text);
  }

  function mount(host, groups, options) {
    const opts = options || {};
    const state = {
      selected: new Set(),
      anchor: null,
      activeHunk: null,
      dragging: false,
      dragBase: null,
      wrap: wrapEnabled(),
      copyLines: copyLinesEnabled(),
    };
    const rowsIndex = new Map();
    let hunkActions = new Map();
    let imageByGroup = new Map();
    let svgPreview = new Map();

    host.innerHTML = `<div class="hunks-view">
      <div class="hunks-toolbar" id="hunks-toolbar"></div>
      <div class="hunks-scroll" id="hunks-scroll"></div>
    </div>`;
    const toolbar = host.querySelector("#hunks-toolbar");
    const scroll = host.querySelector("#hunks-scroll");
    scroll.tabIndex = 0;

    const hunkKey = (gi, hi) => `${gi}:${hi}`;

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
      hunkActions = new Map();
      scroll.querySelectorAll(".hunk-actions").forEach((el) => {
        hunkActions.set(el.getAttribute("data-hunk-key"), el);
      });
    }

    function renderToolbar() {
      const largeCount = groups.filter((g) => g.large_text).length;
      const binaryCount = groups.filter((g) => g.binary && !g.large_text).length;
      const hunkCount = groups.reduce((n, g) => n + (g.hunks || []).length, 0);
      let summary;
      if (binaryCount || largeCount) {
        const parts = [`${groups.length} 个文件`];
        if (hunkCount) parts.push(`${hunkCount} 处改动`);
        if (largeCount) parts.push(`${largeCount} 个大文本`);
        if (binaryCount) parts.push(`${binaryCount} 个二进制`);
        summary = parts.join(" · ");
      } else {
        summary = `${groups.length} 个文件 · ${hunkCount} 处改动`;
      }
      toolbar.innerHTML = `
        <span class="hunks-summary">${summary}</span>
        ${opts.onEditGroup ? `<span class="hint hunk-edit-tip">双击未暂存块编辑</span>` : ""}
        <span class="sp"></span>
        <label class="hunk-wrap-toggle" title="所有改动块共用这个设置">
          <input type="checkbox" id="hunks-wrap"${state.wrap ? " checked" : ""}> 自动换行
        </label>
        <label class="hunk-wrap-toggle" title="复制时带行号和 +/−；与编辑器共用设置">
          <input type="checkbox" id="hunks-copy-lines"${state.copyLines ? " checked" : ""}> 复制含行号
        </label>`;
      const box = toolbar.querySelector("#hunks-wrap");
      if (box) {
        box.onchange = () => {
          state.wrap = box.checked;
          applyWrap();
          saveWrap(state.wrap);
        };
      }
      const copyBox = toolbar.querySelector("#hunks-copy-lines");
      if (copyBox) {
        copyBox.onchange = () => {
          state.copyLines = copyBox.checked;
          saveCopyLines(state.copyLines);
        };
      }
    }

    function applyWrap() {
      scroll.classList.toggle("wrap", state.wrap);
      scroll.classList.toggle("no-wrap", !state.wrap);
      const box = toolbar.querySelector("#hunks-wrap");
      if (box && box.checked !== state.wrap) box.checked = state.wrap;
    }

    function actionsHtml(gi, hi) {
      const g = groups[gi];
      const h = g && (g.hunks || [])[hi];
      if (!g || !h || g.mode === "readonly" || g.mode === "conflict") return "";
      if(g.old_path && g.old_path!==g.path) return '<span class="hint">移动文件请在文件列表整文件操作</span>';
      const selected = selectedRowsInHunk(gi, hi).length > 0;
      const preview=`<button class="btn tiny" data-hunk-act="preview" data-group="${gi}" data-hunk="${hi}" title="预览并编辑${selected?"选中行":"区块"}的暂存结果">预览并编辑</button>`;
      if (g.mode === "stage") {
        return `${preview}<button class="btn tiny" data-hunk-act="stage" data-group="${gi}" data-hunk="${hi}">${selected ? "暂存行" : "暂存区块"}</button>
          <button class="btn tiny danger" data-hunk-act="discard" data-group="${gi}" data-hunk="${hi}">${selected ? "丢弃行" : "丢弃区块"}</button>`;
      }
      return `${preview}<button class="btn tiny" data-hunk-act="unstage" data-group="${gi}" data-hunk="${hi}">${selected ? "取消暂存行" : "取消暂存区块"}</button>`;
    }

    function refreshActions() {
      for (const [key, el] of hunkActions) {
        const [gi, hi] = key.split(":").map(Number);
        el.innerHTML = actionsHtml(gi, hi);
      }
    }

    function toggleSvgPreview(gi, btn) {
      const host = scroll.querySelector(`[data-svg-group="${gi}"]`);
      const g = groups[gi];
      if (!host || !g) return;
      const section = btn.closest(".hunk-group");
      const showing = !host.classList.contains("hidden");
      if (showing) {
        const inst = svgPreview.get(gi);
        if (inst) inst.destroy();
        svgPreview.delete(gi);
        host.classList.add("hidden");
        btn.textContent = "预览";
        if (section) section.querySelectorAll(".hunk").forEach((el) => el.classList.remove("hidden"));
        return;
      }
      if (!window.GitImageDiff) return;
      host.classList.remove("hidden");
      if (section) section.querySelectorAll(".hunk").forEach((el) => el.classList.add("hidden"));
      btn.textContent = "源码";
      svgPreview.set(gi, window.GitImageDiff.mount(host, g));
    }

    function render() {
      const parts = [];
      groups.forEach((g, gi) => {
        const mode = g.mode || "readonly";
        const conflictResolved = mode === "conflict" && g.resolved;
        const modeLabel = conflictResolved ? "已解决 · 待暂存" : (MODE_LABEL[mode] || "");
        const hunks = g.hunks || [];
        parts.push(`<section class="hunk-group${mode === "conflict" ? " conflict-group" : ""}" data-group="${gi}">
          <div class="hunk-group-head">
            ${window.GitBadges.statusBadge(g.status || "M")}
            ${conflictResolved ? window.GitBadges.pendingBadge() : ""}
            <span class="hunk-file" title="${esc(g.path)}">${esc(g.path)}</span>
            ${g.old_path ? `<span class="move-from" title="从 ${esc(g.old_path)} 移动到 ${esc(g.path)}">← ${esc(g.old_path)}</span>` : ""}
            <span class="hunk-mode ${mode}${conflictResolved ? " resolved" : ""}">${modeLabel}</span>
            <span class="sp"></span>
            ${mode === "conflict" && !conflictResolved ? `<button class="btn tiny hunk-resolve" data-group-act="resolve" data-group="${gi}" title="标记冲突已解决">标记已解决</button>
              <button class="btn tiny danger hunk-reset" data-group-act="reset" data-group="${gi}" title="丢弃本地解决改动，恢复 Git 生成的冲突标记（冲突仍然存在）">还原冲突</button>` : ""}
            ${conflictResolved ? `<button class="btn tiny hunk-stage" data-group-act="stage-resolved" data-group="${gi}" title="暂存整个文件">暂存</button>
              <button class="btn tiny hunk-unmark" data-group-act="unmark" data-group="${gi}" title="撤销“已解决”标记">取消标记</button>
              <button class="btn tiny danger hunk-reset" data-group-act="reset" data-group="${gi}" title="丢弃本地解决改动，恢复 Git 生成的冲突标记（冲突仍然存在）">还原冲突</button>` : ""}
            ${g.kind === "svg" ? `<button class="link-btn hunk-svg-toggle" data-svg-toggle="${gi}">预览</button>` : ""}
            ${g.binary ? "" : `<span class="hint">${hunks.length} 处</span>`}
          </div>`);
        if (g.large_text) {
          const s = g.diff_summary;
          const delta = s && Number.isFinite(s.additions) && Number.isFinite(s.deletions)
            ? `+${s.additions} / −${s.deletions}` : "";
          parts.push(`<div class="hunk-empty hint pad-sm">
            <div>文本文件过大，未做逐行 diff</div>
            ${delta ? `<div class="hunk-file-meta">${esc(delta)}</div>` : ""}
          </div>`);
        } else if (g.kind === "image" || g.kind === "pdf" || g.kind === "lfs") {
          parts.push(`<div class="image-diff-host" data-image-group="${gi}"></div>`);
        } else if (g.binary) {
          const meta = groupMeta(g);
          parts.push(`<div class="hunk-empty hint pad-sm">
            <div>二进制文件，无法显示文本差异</div>
            ${meta ? `<div class="hunk-file-meta" title="${esc(groupMetaTitle(g))}">${esc(meta)}</div>` : ""}
          </div>`);
        } else if (!hunks.length) {
          const meta = groupMeta(g);
          if (mode === "conflict") {
            parts.push(`<div class="hunk-empty hint pad-sm">
              <div>${conflictResolved
                ? "已标记冲突已解决。"
                : "冲突文件没有可显示的行级改动，可能是一方删除、一方修改。"}</div>
              ${meta ? `<div class="hunk-file-meta" title="${esc(groupMetaTitle(g))}">${esc(meta)}</div>` : ""}
            </div>`);
          } else {
            parts.push(`<div class="hunk-empty hint pad-sm">
              <div>没有可显示的改动</div>
              ${meta ? `<div class="hunk-file-meta" title="${esc(groupMetaTitle(g))}">${esc(meta)}</div>` : ""}
            </div>`);
          }
        } else {
          hunks.forEach((h, hi) => {
            const key = hunkKey(gi, hi);
            parts.push(`<div class="hunk" data-hunk-key="${key}">
              <div class="hunk-head">
                <span class="hunk-range">${esc(h.header || "")}</span>
                <span class="sp"></span>
                <span class="hunk-actions" data-hunk-key="${key}"></span>
              </div>
              <div class="hunk-rows">`);
            (h.rows || []).forEach((r, ri) => {
              const rowKey = `${key}:${ri}`;
              const cls = r.type === "del" ? "del" : r.type === "ins" ? "ins" : "same";
              parts.push(`<div class="hunk-row ${cls}" data-row="${rowKey}" data-group="${gi}" data-hunk="${hi}" data-row-index="${ri}" data-type="${r.type}">
                <span class="ln old">${r.old == null ? "" : r.old}</span>
                <span class="ln new">${r.new == null ? "" : r.new}</span>
                <span class="sign">${r.type === "del" ? "−" : r.type === "ins" ? "+" : " "}</span>
                <span class="code">${codeHtml(r)}${r.noLF?'<span class="hint">　无末尾换行</span>':""}</span>
              </div>`);
            });
            parts.push(`</div></div>`);
          });
        }
        if (g.kind === "svg") {
          parts.push(`<div class="image-diff-host hidden" data-svg-group="${gi}"></div>`);
        }
        parts.push(`</section>`);
      });
      scroll.innerHTML = parts.join("");
      imageByGroup.forEach((inst) => inst.destroy());
      imageByGroup = new Map();
      svgPreview.forEach((inst) => inst.destroy());
      svgPreview = new Map();
      scroll.querySelectorAll("[data-image-group]").forEach((el) => {
        const gi = Number(el.getAttribute("data-image-group"));
        if (groups[gi] && window.GitImageDiff) {
          imageByGroup.set(gi, window.GitImageDiff.mount(el, groups[gi]));
        }
      });
      scroll.querySelectorAll("[data-svg-toggle]").forEach((btn) => {
        btn.onclick = () => toggleSvgPreview(Number(btn.getAttribute("data-svg-toggle")), btn);
      });
      indexRows();
      refreshActions();
      applySelection();
      applyWrap();
    }

    function selectedRowsInHunk(gi, hi) {
      const out = [];
      for (const key of state.selected) {
        const info = rowsIndex.get(key);
        if (!info || info.group !== gi || info.hunk !== hi) continue;
        const g = groups[gi];
        const h = g && (g.hunks || [])[hi];
        const r = h && (h.rows || [])[info.row];
        if (r && r.type !== "equal") out.push(r);
      }
      return out;
    }

    function applySelection() {
      for (const [key, info] of rowsIndex) {
        info.el.classList.toggle("on", state.selected.has(key));
      }
      refreshActions();
    }

    function rangeSelect(fromEl, toEl) {
      if (fromEl.getAttribute("data-hunk") !== toEl.getAttribute("data-hunk")) return;
      if (fromEl.getAttribute("data-group") !== toEl.getAttribute("data-group")) return;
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
      const gi = Number(el.getAttribute("data-group"));
      const hi = Number(el.getAttribute("data-hunk"));
      const hk = hunkKey(gi, hi);
      const ctrl = e.ctrlKey || e.metaKey;
      if (state.activeHunk !== hk) {
        state.selected.clear();
        state.activeHunk = hk;
        state.anchor = key;
        state.selected.add(key);
      } else if (e.shiftKey && state.anchor) {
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
      if (!state.selected.size) {
        state.activeHunk = null;
        state.anchor = null;
      }
      state.dragging = true;
      state.dragBase = new Set(state.selected);
      try { scroll.focus({ preventScroll: true }); } catch (e) {}
      applySelection();
    }

    function onRowOver(e) {
      if (!state.dragging || !state.anchor) return;
      const el = e.target.closest(".hunk-row");
      if (!el) return;
      const hk = hunkKey(Number(el.getAttribute("data-group")), Number(el.getAttribute("data-hunk")));
      if (state.activeHunk !== hk) return;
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

    function hunkAction(gi, hi, action) {
      const g = groups[gi];
      const h = g && (g.hunks || [])[hi];
      if (!g || !h || g.mode === "readonly") return;
      const selected = selectedRowsInHunk(gi, hi);
      const rows = selected.length ? selected : changedRows(h);
      if (!rows.length) return;
      if (opts.onAction) opts.onAction(g, action==="preview"?g.mode:action, rows, action==="preview");
    }

    scroll.addEventListener("click", (e) => {
      const gb = e.target.closest("[data-group-act]");
      if (gb) {
        const g = groups[Number(gb.getAttribute("data-group"))];
        if (g && opts.onGroupAction) opts.onGroupAction(g, gb.getAttribute("data-group-act"));
        return;
      }
      const b = e.target.closest("[data-hunk-act]");
      if (!b) return;
      hunkAction(Number(b.getAttribute("data-group")), Number(b.getAttribute("data-hunk")), b.getAttribute("data-hunk-act"));
    });
    scroll.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      const groupEl = e.target.closest(".hunk-group");
      if (!groupEl || !opts.onEditGroup) return;
      const gi = Number(groupEl.getAttribute("data-group"));
      const g = groups[gi];
      if (!g || (g.mode !== "stage" && g.mode !== "conflict") || g.binary || g.large_text) return;
      e.preventDefault();
      const el=e.target.closest(".hunk-row");
      const row=el && g.hunks[Number(el.dataset.hunk)].rows[Number(el.dataset.rowIndex)];
      opts.onEditGroup(g, row ? row.new ?? row.range.b1+1 : null);
    });
    scroll.addEventListener("mousedown", (e) => {
      if (e.target.closest("button")) return;
      onRowDown(e);
    });
    scroll.addEventListener("mouseover", onRowOver);
    scroll.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && state.selected.size) {
        e.preventDefault();
        copySelected();
      }
    });
    document.addEventListener("mouseup", endDrag);

    scroll.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!window.GitCtx) return;
      const items = [];
      if (state.selected.size) items.push({ label: "复制选中行", run: () => copySelected() });
      if (state.selected.size) items.push({ label: "清空选择", run: () => clearSelection() });
      if (!items.length) return;
      window.GitCtx.menu(e, items);
    });

    function copySelected() {
      const lines = [];
      // Copy in document order, not Set insertion order: Shift-selecting from
      // bottom to top otherwise puts the anchor row first.
      const selected = [...state.selected]
        .map((key) => rowsIndex.get(key))
        .filter(Boolean)
        .sort((a, b) => a.group - b.group || a.hunk - b.hunk || a.row - b.row);
      for (const info of selected) {
        const g = groups[info.group];
        const h = g && (g.hunks || [])[info.hunk];
        const r = h && (h.rows || [])[info.row];
        if (!r) continue;
        const sign = r.type === "del" ? "-" : r.type === "ins" ? "+" : " ";
        if (state.copyLines) {
          const num = r.new != null ? r.new : (r.old != null ? r.old : "");
          lines.push(`${sign} ${String(num).padStart(4, " ")} ${r.text}`);
        } else {
          lines.push(r.text);
        }
      }
      if (!lines.length) return;
      const text = lines.join("\n");
      if (window.GitCtx && window.GitCtx.copy) {
        window.GitCtx.copy(text);
        return;
      }
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (e) {}
      ta.remove();
      if (window.GitWeb) window.GitWeb.toast("已复制选中行");
    }

    function clearSelection() {
      state.selected.clear();
      state.activeHunk = null;
      state.anchor = null;
      applySelection();
    }

    const onWrapEvent = (ev) => {
      state.wrap = !!ev.detail;
      applyWrap();
    };
    const onStorage = (ev) => {
      if (ev.key === WRAP_KEY) {
        state.wrap = ev.newValue !== "0";
        applyWrap();
      } else if (ev.key === COPY_LINES_KEY) {
        state.copyLines = ev.newValue === "1";
        const box = toolbar.querySelector("#hunks-copy-lines");
        if (box) box.checked = state.copyLines;
      }
    };
    window.addEventListener(WRAP_EVENT, onWrapEvent);
    window.addEventListener("storage", onStorage);

    renderToolbar();
    render();
    return {
      isDragging: () => state.dragging,
      destroy: () => {
        imageByGroup.forEach((inst) => inst.destroy());
        imageByGroup.clear();
        svgPreview.forEach((inst) => inst.destroy());
        svgPreview.clear();
        document.removeEventListener("mouseup", endDrag);
        window.removeEventListener(WRAP_EVENT, onWrapEvent);
        window.removeEventListener("storage", onStorage);
      },
      clear: clearSelection,
    };
  }

  window.GitHunks = { mount };
})();
