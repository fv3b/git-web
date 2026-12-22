/* Stash detail view. The stash list lives in the Git sidebar. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;

  function mount(root, repo, info, options) {
    const opts = options || {};
    const state = {
      repo, info, ref: null, detail: null, fileHunks: null,
      sideW: window.GitSplit ? GitSplit.num("git-web.stashSideW", 40) : 40,
      metaH: window.GitSplit ? GitSplit.num("git-web.stashMetaH", 36) : 36,
    };

    root.innerHTML = `
      <div class="stash-view">
        <div class="stash-filter">
          <span class="pane-actions" id="stash-actions"></span>
          <span class="sp"></span>
        </div>
        <div class="stash-detail" id="stash-detail">
          <div class="stash-meta" id="stash-meta"><div class="hint pad">选择左侧贮藏查看详情</div></div>
          <div class="split-h" id="stash-meta-split" role="separator" aria-orientation="horizontal" title="拖动调整说明 / 文件列表高度"></div>
          <div class="stash-files" id="stash-files"></div>
          <div class="split-v" id="stash-side-split" role="separator" aria-orientation="vertical" title="拖动调整详情 / 改动块宽度"></div>
          <div class="stash-diff" id="stash-diff"><div class="hint pad">选择文件查看改动块</div></div>
        </div>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const detailEl = $("stash-detail");
    detailEl.style.setProperty("--stash-side-w", state.sideW + "%");
    detailEl.style.setProperty("--stash-meta-h", state.metaH + "%");

    state.fileHunks = window.GitFileHunks.mount({
      listHost: $("stash-files"),
      hunksHost: $("stash-diff"),
      emptyListText: "这条贮藏没有可显示的文件",
      emptyHunksText: "选择文件查看改动块",
      loadGroup: async (path) => {
        const hash = state.detail.hash;
        const d = await get("/api/stash-diff", { repo, ref: hash, path, source:1 });
        const f = ((state.detail && state.detail.files) || []).find((x) => x.path === path);
        const blobUrl = (side) => `/api/blob?${new URLSearchParams({ repo, path, stash: hash, side })}`;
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
      onContextMenu: (e, paths) => {
        if (!window.GitCtx || !paths.length) return;
        const single = paths.length === 1;
        const items = [];
        if (single) {
          items.push({ label: "打开所在文件夹", run: () => openFolder(paths[0]) });
          items.push(null);
        }
        items.push({
          label: single ? "复制路径" : `复制 ${paths.length} 个路径`,
          run: () => GitCtx.copy(paths.join("\n")),
        });
        GitCtx.menu(e, items);
      },
    });

    if (window.GitSplit) {
      GitSplit.drag($("stash-side-split"), (ev) => {
        const r = detailEl.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientX - r.left) / Math.max(1, r.width)) * 100, 24, 68);
        state.sideW = pct;
        detailEl.style.setProperty("--stash-side-w", pct + "%");
      }, () => GitSplit.save("git-web.stashSideW", state.sideW));
      GitSplit.drag($("stash-meta-split"), (ev) => {
        const r = detailEl.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientY - r.top) / Math.max(1, r.height)) * 100, 18, 72);
        state.metaH = pct;
        detailEl.style.setProperty("--stash-meta-h", pct + "%");
      }, () => GitSplit.save("git-web.stashMetaH", state.metaH));
    }

    function fmtDate(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso || "";
      const p = (n) => String(n).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function cleanMessage(message) {
      const text = String(message || "");
      return text.replace(/^On .*?: /, "").replace(/^WIP on .*?: /, "") || "（无说明）";
    }

    function clear() {
      state.ref = null;
      state.detail = null;
      state.fileHunks.clear();
      $("stash-meta").innerHTML = `<div class="hint pad">选择左侧贮藏查看详情</div>`;
    }

    async function select(ref, quiet) {
      if (!ref) { clear(); return; }
      const expected = opts.hashFor(ref);
      if (quiet && state.ref === ref && state.detail?.hash === expected && expected) return;
      state.ref = ref;
      state.detail = null;
      const meta = $("stash-meta");
      state.fileHunks.clear();
      meta.innerHTML = `<div class="hint pad">加载中…</div>`;
      try {
        const d = await get("/api/stash", { repo, ref });
        if (state.ref !== ref) return;
        if (d.hash !== expected || d.hash !== opts.hashFor(ref)) throw Error("贮藏列表已变化，请刷新后重新选择");
        state.detail = d;
        meta.innerHTML = `
          <div class="commit-hash">${esc(d.ref)}</div>
          <div class="commit-line"><b>说明</b> ${esc(cleanMessage(d.message))}</div>
          <div class="commit-line"><b>日期</b> ${esc(fmtDate(d.date))}</div>
          <div class="stash-actions">
            <button class="btn small" id="stash-apply">应用</button>
            <button class="btn small" id="stash-pop">弹出</button>
            <button class="btn small danger" id="stash-drop">删除…</button>
          </div>`;
        $("stash-apply").onclick = () => opts.onApply && opts.onApply(d, false);
        $("stash-pop").onclick = () => opts.onApply && opts.onApply(d, true);
        $("stash-drop").onclick = () => opts.onDrop && opts.onDrop(d);
        await state.fileHunks.setFiles(d.files || []);
      } catch (e) {
        if (state.ref !== ref) return;
        meta.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    function openFolder(path) {
      post("/api/open-folder", { repo, path }).catch((err) =>
        window.GitWeb.toast("打开文件夹失败：" + err.message, "err"));
    }

    root.__select = (ref, quiet) => select(ref, quiet);
    root.__clear = clear;
    root.__refresh = () => { if (state.ref) select(state.ref); else clear(); };
    root.__destroy = () => {
      state.fileHunks.destroy();
    };
  }

  window.GitStashView = { mount };
})();
