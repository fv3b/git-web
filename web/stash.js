/* Stash view: list stashes, inspect changed files and diff, apply/pop/drop. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;

  function mount(root, repo, info, options) {
    const opts = options || {};
    const state = { repo, info, stashes: [], selected: null, detail: null, diff: null, listW: 38 };
    state.listW = window.GitSplit ? GitSplit.num("git-web.stashListW", 38) : 38;

    root.innerHTML = `
      <div class="stash-view">
        <div class="stash-head">
          <b>贮藏</b>
          <span id="stash-count" class="hint"></span>
          <span class="sp"></span>
          <button id="stash-new" class="btn small">贮藏当前改动</button>
        </div>
        <div class="stash-body">
          <div class="stash-list" id="stash-list"></div>
          <div class="split-v" id="stash-split-v" role="separator" aria-orientation="vertical" title="拖动调整贮藏列表 / 详情宽度"></div>
          <div class="stash-detail">
            <div class="stash-meta" id="stash-meta"><div class="hint pad">选择一条贮藏查看详情</div></div>
            <div class="stash-files" id="stash-files"></div>
            <div class="stash-diff" id="stash-diff"><div class="hint pad">选择文件查看差异</div></div>
          </div>
        </div>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const body = root.querySelector(".stash-body");

    if (window.GitSplit) {
      const saved = state.listW;
      body.style.setProperty("--stash-list-w", saved + "%");
      GitSplit.drag($("stash-split-v"), (ev) => {
        const r = body.getBoundingClientRect();
        const pct = GitSplit.clamp(((ev.clientX - r.left) / Math.max(1, r.width)) * 100, 24, 62);
        body.style.setProperty("--stash-list-w", pct + "%");
        state.listW = pct;
      }, () => GitSplit.save("git-web.stashListW", state.listW));
    }

    function fmtDate(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso || "";
      const p = (n) => String(n).padStart(2, "0");
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
    }

    function cleanMessage(message) {
      const text = String(message || "");
      return text.replace(/^On .*?: /, "").replace(/^WIP on .*?: /, "") || "（无说明）";
    }

    function renderList() {
      const list = $("stash-list");
      list.replaceChildren();
      $("stash-count").textContent = state.stashes.length ? `${state.stashes.length} 条` : "";
      if (!state.stashes.length) {
        list.innerHTML = `<div class="hint pad">没有贮藏</div>`;
        return;
      }
      for (const s of state.stashes) {
        const row = document.createElement("div");
        row.className = "stash-row" + (state.selected === s.ref ? " on" : "");
        row.title = cleanMessage(s.message);
        row.innerHTML = `<span class="stash-ref">${esc(s.ref)}</span>
          <span class="stash-msg">${esc(cleanMessage(s.message))}</span>
          <span class="stash-date">${esc(fmtDate(s.date))}</span>`;
        row.onclick = () => select(s.ref);
        row.oncontextmenu = (e) => {
          e.preventDefault();
          if (!window.GitCtx) return;
          GitCtx.menu(e, [
            { label: "应用", run: () => applyStash(s.ref, false) },
            { label: "弹出", run: () => applyStash(s.ref, true) },
            null,
            { label: "复制引用", run: () => GitCtx.copy(s.ref) },
            { label: "删除…", danger: true, run: () => dropStash(s.ref) },
          ]);
        };
        list.appendChild(row);
      }
    }

    async function refresh(keep) {
      try {
        const data = await get("/api/stashes", { repo });
        state.stashes = data.stashes || [];
        if (keep && state.selected && state.stashes.some((s) => s.ref === state.selected)) {
          renderList();
          return;
        }
        renderList();
        if (state.stashes.length) select(state.stashes[0].ref);
        else clearDetail();
      } catch (e) {
        $("stash-list").innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      }
    }

    function clearDetail() {
      state.selected = null;
      state.detail = null;
      if (state.diff) { state.diff.destroy(); state.diff = null; }
      $("stash-meta").innerHTML = `<div class="hint pad">没有贮藏</div>`;
      $("stash-files").replaceChildren();
      $("stash-diff").innerHTML = `<div class="hint pad">选择文件查看差异</div>`;
    }

    async function select(ref) {
      state.selected = ref;
      renderList();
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
        $("stash-apply").onclick = () => applyStash(d.ref, false);
        $("stash-pop").onclick = () => applyStash(d.ref, true);
        $("stash-drop").onclick = () => dropStash(d.ref);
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

    async function applyStash(ref, pop) {
      try {
        await post("/api/stash-apply", { repo, ref, pop });
        window.GitWeb.toast(pop ? "已弹出贮藏" : "已应用贮藏");
        if (opts.onChanged) opts.onChanged();
        await refresh(true);
      } catch (e) {
        window.GitWeb.toast((pop ? "弹出" : "应用") + "失败：" + e.message, "err");
        if (opts.onChanged) opts.onChanged();
      }
    }

    async function dropStash(ref) {
      if (!confirm(`删除 ${ref}？删除后不可恢复。`)) return;
      try {
        await post("/api/stash-drop", { repo, ref });
        window.GitWeb.toast("已删除贮藏 " + ref);
        state.selected = null;
        await refresh(false);
        if (opts.onChanged) opts.onChanged();
      } catch (e) {
        window.GitWeb.toast("删除失败：" + e.message, "err");
      }
    }

    $("stash-new").onclick = () => { if (opts.onCreate) opts.onCreate(); };
    root.__refresh = () => refresh(true);
    root.__destroy = () => {
      if (state.diff) { state.diff.destroy(); state.diff = null; }
    };
    refresh(false);
  }

  window.GitStashView = { mount, refresh: (root) => root?.__refresh?.() };
})();
