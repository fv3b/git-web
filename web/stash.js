/* Stash detail view. The stash list lives in the Git sidebar. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;

  function mount(root, repo, info, options) {
    const opts = options || {};
    const state = {
      repo, info, ref: null, detail: null, diff: null,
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
          <div class="split-v" id="stash-side-split" role="separator" aria-orientation="vertical" title="拖动调整详情 / diff 宽度"></div>
          <div class="stash-diff" id="stash-diff"><div class="hint pad">选择文件查看差异</div></div>
        </div>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const detailEl = $("stash-detail");
    detailEl.style.setProperty("--stash-side-w", state.sideW + "%");
    detailEl.style.setProperty("--stash-meta-h", state.metaH + "%");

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
      if (state.diff) { state.diff.destroy(); state.diff = null; }
      $("stash-meta").innerHTML = `<div class="hint pad">选择左侧贮藏查看详情</div>`;
      $("stash-files").replaceChildren();
      $("stash-diff").innerHTML = `<div class="hint pad">选择文件查看差异</div>`;
    }

    async function select(ref, quiet) {
      if (!ref) { clear(); return; }
      if (quiet && state.ref === ref && state.detail) return;
      state.ref = ref;
      const meta = $("stash-meta");
      const files = $("stash-files");
      const diff = $("stash-diff");
      meta.innerHTML = `<div class="hint pad">加载中…</div>`;
      files.replaceChildren();
      diff.innerHTML = `<div class="hint pad">选择文件查看差异</div>`;
      if (state.diff) { state.diff.destroy(); state.diff = null; }
      try {
        const d = await get("/api/stash", { repo, ref });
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
        $("stash-apply").onclick = () => opts.onApply && opts.onApply(d.ref, false);
        $("stash-pop").onclick = () => opts.onApply && opts.onApply(d.ref, true);
        $("stash-drop").onclick = () => opts.onDrop && opts.onDrop(d.ref);
        for (const f of d.files || []) {
          const row = document.createElement("button");
          row.className = "commit-file-row";
          row.title = f.path;
          row.innerHTML = `<span class="st st-${esc((f.status || "m").toLowerCase())}">${esc(f.status || "M")}</span><span class="fname">${esc(f.path)}</span><span class="num">${f.additions == null ? "" : "+" + f.additions} ${f.deletions == null ? "" : "-" + f.deletions}</span>`;
          row.onclick = () => {
            files.querySelectorAll(".commit-file-row").forEach((x) => x.classList.remove("on"));
            row.classList.add("on");
            showDiff(d.ref, f.path);
          };
          row.oncontextmenu = (e) => {
            e.preventDefault();
            if (!window.GitCtx) return;
            GitCtx.menu(e, [
              { label: "查看差异", run: () => row.click() },
              { label: "打开所在文件夹", run: () => openFolder(f.path) },
              { label: "复制路径", run: () => GitCtx.copy(f.path) },
            ]);
          };
          files.appendChild(row);
        }
        if ((d.files || []).length) files.querySelector(".commit-file-row").click();
        else diff.innerHTML = `<div class="hint pad">这条贮藏没有可显示的文件</div>`;
      } catch (e) {
        meta.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    function openFolder(path) {
      post("/api/open-folder", { repo, path }).catch((err) =>
        window.GitWeb.toast("打开文件夹失败：" + err.message, "err"));
    }

    async function showDiff(ref, path) {
      const host = $("stash-diff");
      host.innerHTML = `<div class="hint pad">加载差异…</div>`;
      try {
        const d = await get("/api/stash-diff", { repo, ref, path });
        if (state.diff) { state.diff.destroy(); state.diff = null; }
        if (d.binary) { host.innerHTML = `<div class="hint pad">二进制文件，无法显示文本差异</div>`; return; }
        host.innerHTML = "";
        state.diff = window.GitEditor.mountDiff(host, { oldText: d.old_text || "", newText: d.new_text || "" });
      } catch (e) {
        host.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    root.__select = (ref, quiet) => select(ref, quiet);
    root.__clear = clear;
    root.__refresh = () => { if (state.ref) select(state.ref); else clear(); };
    root.__destroy = () => {
      if (state.diff) { state.diff.destroy(); state.diff = null; }
    };
  }

  window.GitStashView = { mount };
})();
