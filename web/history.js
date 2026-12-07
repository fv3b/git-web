/* SourceTree-style history view. */
(function () {
  "use strict";
  const { get, post } = window.GitApi;
  const esc = window.esc;

  function mount(root, repo, info, pathFilter) {
    const state = {
      repo, info, path: pathFilter || "", branch: "", q: "",
      commits: [], total: 0, hasMore: false, visible: 50,
      selected: null, refs: null, loading: false, diff: null,
    };
    root.innerHTML = `
      <div class="history">
        <aside class="refs-pane">
          <div class="refs-head"><b>Branches / Tags / Remotes</b><button id="refs-all" class="btn tiny">全部</button></div>
          <div id="refs-list" class="refs-list"><div class="hint">加载中…</div></div>
        </aside>
        <section class="history-main">
          <div class="history-filter">
            <input id="hist-search" placeholder="搜索说明、作者或 hash" autocomplete="off">
            <span id="hist-path-chip" class="path-chip" style="display:none"></span>
            <span id="hist-count" class="hint"></span>
          </div>
          <div class="commit-table-wrap" id="commit-scroll">
            <div class="commit-head">
              <div class="col-graph">Graph</div><div class="col-desc">Description</div><div class="col-date">Date</div><div class="col-author">Author</div><div class="col-hash">Commit</div>
            </div>
            <div class="commit-body" id="commit-body"></div>
          </div>
          <div class="commit-detail">
            <div class="commit-meta" id="commit-meta"><div class="hint">选择一条提交查看详情</div></div>
            <div class="commit-files" id="commit-files"></div>
            <div class="commit-diff" id="commit-diff"><div class="hint">选择文件查看 diff</div></div>
          </div>
        </section>
      </div>`;

    const $ = (id) => root.querySelector("#" + id);
    const scroll = $("commit-scroll");
    const body = $("commit-body");
    const search = $("hist-search");
    const chip = $("hist-path-chip");

    if (state.path) {
      chip.style.display = "";
      chip.innerHTML = `${esc(state.path)} <button class="chip-x" title="清除">×</button>`;
      chip.querySelector(".chip-x").onclick = () => { state.path = ""; chip.style.display = "none"; reload(); };
    }

    async function loadRefs() {
      try {
        const data = await get("/api/branches", { repo });
        state.refs = data;
        const list = $("refs-list");
        list.replaceChildren();
        const group = (label, items, kind) => {
          if (!items || !items.length) return;
          const h = document.createElement("div");
          h.className = "refs-group-title";
          h.textContent = label;
          list.appendChild(h);
          for (const b of items) {
            const row = document.createElement("button");
            row.className = "ref-row" + (state.branch === b.name ? " on" : "") + (kind === "branch" && b.name === data.current ? " current" : "");
            row.textContent = b.name;
            row.title = b.name;
            row.onclick = () => {
              state.branch = state.branch === b.name ? "" : b.name;
              list.querySelectorAll(".ref-row").forEach((x) => x.classList.toggle("on", x.textContent === state.branch));
              reload();
            };
            list.appendChild(row);
          }
        };
        group("Branches", data.local, "branch");
        group("Tags", data.tags, "tag");
        group("Remotes", data.remote, "remote");
        $("refs-all").onclick = () => { state.branch = ""; list.querySelectorAll(".ref-row").forEach((x) => x.classList.remove("on")); reload(); };
      } catch (e) {
        $("refs-list").innerHTML = `<div class="hint err">${esc(e.message)}</div>`;
      }
    }

    function reset() {
      state.commits = [];
      state.total = 0;
      state.hasMore = false;
      state.visible = 50;
      state.selected = null;
      return fetchPage(true);
    }
    const reload = () => reset();

    async function fetchPage(first) {
      if (state.loading) return;
      state.loading = true;
      try {
        const skip = first ? 0 : state.commits.length;
        const data = await get("/api/log", {
          repo, skip, limit: 200, q: state.q, branch: state.branch, path: state.path,
        });
        if (first) state.commits = data.commits || [];
        else state.commits = state.commits.concat(data.commits || []);
        state.total = data.total || state.commits.length;
        state.hasMore = !!data.has_more;
        $("hist-count").textContent = `${state.total} 条`;
        render();
        if (!state.selected && state.commits.length) select(state.commits[0].hash);
      } catch (e) {
        body.innerHTML = `<div class="hint err pad">${esc(e.message)}</div>`;
      } finally {
        state.loading = false;
      }
    }

    function refsHtml(refs) {
      return (refs || []).map((r) => `<span class="ref-pill ref-${esc(r.kind)}">${esc(r.name)}</span>`).join("");
    }

    function render() {
      const layout = window.GitGraph.layoutLanes(state.commits);
      const visible = Math.min(state.visible, state.commits.length);
      const tableWrap = root.querySelector(".commit-table-wrap");
      if (tableWrap) tableWrap.style.setProperty("--graph-width", layout.width + "px");
      const svg = window.GitGraph.renderSvg(layout, visible);
      const rows = [];
      for (let i = 0; i < visible; i++) {
        const c = state.commits[i];
        const sel = state.selected === c.hash ? " selected" : "";
        rows.push(`<div class="commit-row${sel}" data-hash="${esc(c.hash)}">
          <div class="col-graph"></div>
          <div class="col-desc">${refsHtml(c.refs)}<span class="subject">${esc(c.subject)}</span></div>
          <div class="col-date">${esc(fmtDate(c.date))}</div>
          <div class="col-author" title="${esc(c.email)}">${esc(c.author)}</div>
          <div class="col-hash" title="${esc(c.hash)}">${esc(c.hash.slice(0, 7))}</div>
        </div>`);
      }
      body.innerHTML = `<div class="commit-graph">${svg}</div>` + rows.join("");
      for (const row of body.querySelectorAll(".commit-row")) {
        row.onclick = () => select(row.getAttribute("data-hash"));
        row.oncontextmenu = (e) => { e.preventDefault(); contextMenu(e, row.getAttribute("data-hash")); };
      }
      if (visible < state.commits.length || state.hasMore) {
        const more = document.createElement("div");
        more.className = "load-more";
        more.textContent = state.loading ? "加载中…" : "加载更多";
        more.onclick = () => loadMore();
        body.appendChild(more);
      }
    }

    function fmtDate(iso) {
      const d = new Date(iso);
      if (isNaN(d.getTime())) return iso || "";
      const p = (n) => String(n).padStart(2, "0");
      const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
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

    async function select(hash) {
      state.selected = hash;
      body.querySelectorAll(".commit-row").forEach((r) => r.classList.toggle("selected", r.getAttribute("data-hash") === hash));
      const meta = $("commit-meta");
      const files = $("commit-files");
      const diff = $("commit-diff");
      meta.innerHTML = `<div class="hint">加载中…</div>`;
      files.replaceChildren();
      diff.innerHTML = `<div class="hint">选择文件查看 diff</div>`;
      try {
        const d = await get("/api/commit", { repo, hash });
        meta.innerHTML = `
          <div class="commit-hash">${esc(d.hash)}</div>
          <div class="commit-line"><b>Parents</b> ${esc((d.parents || []).map((x) => x.slice(0, 7)).join(" ") || "—")}</div>
          <div class="commit-line"><b>Author</b> ${esc(d.author)} &lt;${esc(d.email)}&gt;</div>
          <div class="commit-line"><b>Date</b> ${esc(fmtDate(d.date))}</div>
          <div class="commit-line"><b>Labels</b> ${refsHtml(d.refs)}</div>
          <div class="commit-message">${esc(d.body || d.subject)}</div>`;
        for (const f of d.files || []) {
          const row = document.createElement("button");
          row.className = "commit-file-row";
          row.innerHTML = `<span class="st st-${esc((f.status || "m").toLowerCase())}">${esc(f.status || "M")}</span><span class="fname">${esc(f.path)}</span><span class="num">${f.additions == null ? "" : "+" + f.additions} ${f.deletions == null ? "" : "-" + f.deletions}</span>`;
          row.onclick = () => {
            files.querySelectorAll(".commit-file-row").forEach((x) => x.classList.remove("on"));
            row.classList.add("on");
            showDiff(hash, f.path);
          };
          files.appendChild(row);
        }
        if ((d.files || []).length) {
          files.querySelector(".commit-file-row").click();
        }
      } catch (e) {
        meta.innerHTML = `<div class="hint err">${esc(e.message)}</div>`;
      }
    }

    async function showDiff(hash, path) {
      const host = $("commit-diff");
      host.innerHTML = `<div class="hint">加载 diff…</div>`;
      try {
        const d = await get("/api/commit-diff", { repo, hash, path });
        if (state.diff) { state.diff.destroy(); state.diff = null; }
        if (d.binary) { host.innerHTML = `<div class="hint">二进制文件，无法显示文本 diff</div>`; return; }
        host.innerHTML = "";
        state.diff = window.GitEditor.mountDiff(host, { oldText: d.old_text || "", newText: d.new_text || "" });
      } catch (e) {
        host.innerHTML = `<div class="hint err">${esc(e.message)}</div>`;
      }
    }

    function contextMenu(e, hash) {
      const old = document.querySelector(".ctx-menu");
      if (old) old.remove();
      const menu = document.createElement("div");
      menu.className = "ctx-menu";
      menu.style.left = e.clientX + "px";
      menu.style.top = e.clientY + "px";
      const add = (label, fn, danger) => {
        const b = document.createElement("button");
        b.textContent = label;
        if (danger) b.className = "danger";
        b.onclick = () => { menu.remove(); fn(); };
        menu.appendChild(b);
      };
      add("合并到当前分支", () => {
        if (!confirm("把这个提交合并到当前分支？")) return;
        post("/api/merge", { repo, branch: hash }).then((r) => {
          if (r.status === "conflicts") {
            const body = document.createElement("div");
            body.innerHTML = `<p>合并暂停，以下文件有冲突：</p><ul>${(r.conflicts || []).map((x) => `<li><code>${esc(x)}</code></li>`).join("")}</ul><p class="hint">在文件树里打开冲突文件，解决后暂存并提交；或中止合并。</p>`;
            window.GitWeb.showModal({
              title: "合并有冲突",
              body,
              actions: [
                { label: "中止合并", kind: "danger", onClick: async () => {
                  try { await post("/api/merge-abort", { repo }); window.GitWeb.hideModal(); window.GitWeb.toast("已中止合并"); reload(); loadRefs(); window.GitWeb.refreshRepo().catch(() => {}); }
                  catch (e) { window.GitWeb.toast("中止失败：" + e.message, "err"); }
                } },
                { label: "关闭", onClick: () => window.GitWeb.hideModal() },
              ],
            });
          } else {
            window.GitWeb.toast("已合并");
          }
          loadRefs(); reload();
          window.GitWeb.refreshRepo().catch(() => {});
        }).catch((err) => window.GitWeb.toast("合并失败：" + err.message, "err"));
      });
      add("在此建分支…", () => {
        const name = prompt("分支名：");
        if (!name) return;
        post("/api/branch", { repo, name, at: hash }).then(() => { window.GitWeb.toast("已建分支 " + name); loadRefs(); reload(); window.GitWeb.refreshRepo().catch(() => {}); }).catch((err) => window.GitWeb.toast(err.message, "err"));
      });
      add("在此打标签…", () => {
        const name = prompt("标签名：");
        if (!name) return;
        post("/api/tag", { repo, name, commit: hash }).then(() => { window.GitWeb.toast("已打标签 " + name); loadRefs(); reload(); }).catch((err) => window.GitWeb.toast(err.message, "err"));
      });
      add("复制 hash", () => { navigator.clipboard.writeText(hash).then(() => window.GitWeb.toast("已复制")); });
      add("重置当前分支到此次提交…", () => resetMenu(hash), true);
      document.body.appendChild(menu);
      setTimeout(() => document.addEventListener("click", () => menu.remove(), { once: true }), 0);
    }

    function resetMenu(hash) {
      const bodyEl = document.createElement("div");
      bodyEl.className = "reset-body";
      bodyEl.innerHTML = `
        <p>把 <b>${esc(state.info.branch || "当前分支")}</b> 重置到 <code>${esc(hash.slice(0, 7))}</code>。</p>
        <div class="reset-options">
          <button class="btn" data-mode="soft"><b>软合并</b><span>保留暂存区和工作区</span></button>
          <button class="btn" data-mode="mixed"><b>混合合并</b><span>重置暂存区，保留工作区</span></button>
          <button class="btn danger" data-mode="hard"><b>强行合并</b><span>丢弃暂存区和工作区改动</span></button>
        </div>`;
      window.GitWeb.showModal({
        title: "重置当前分支到此次提交",
        body: bodyEl,
        actions: [{ label: "取消", onClick: () => window.GitWeb.hideModal() }],
      });
      bodyEl.querySelectorAll("[data-mode]").forEach((b) => {
        b.onclick = async () => {
          const mode = b.getAttribute("data-mode");
          if (mode === "hard" && !confirm("强行合并会丢弃所有未提交改动，且不可恢复。继续？")) return;
          try {
            await post("/api/reset", { repo, commit: hash, mode, confirm: mode === "hard" });
            window.GitWeb.hideModal();
            window.GitWeb.toast("已重置（" + mode + "）");
            reload(); loadRefs(); window.GitWeb.refreshRepo().catch(() => {});
          } catch (e) {
            window.GitWeb.toast("重置失败：" + e.message, "err");
          }
        };
      });
    }

    let timer = null;
    search.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { state.q = search.value.trim(); reset(); }, 250);
    };

    root.__refresh = () => { loadRefs(); return reload(); };
    root.__destroy = () => {
      clearTimeout(timer);
      if (state.diff) { state.diff.destroy(); state.diff = null; }
    };

    loadRefs();
    reset();
  }

  window.GitHistory = { mount, refresh: (root) => root?.__refresh?.() };
})();
