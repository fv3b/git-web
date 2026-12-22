/* Read-only paged viewer for text files above the editor's size limit. */
(function () {
  "use strict";

  const { get } = window.GitApi;
  const PAGE_LINES = 1000;
  const MAX_CLIENT_LINES = 8000;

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

  function mount(host, repo, path) {
    let offset = 0;
    let line = 1;
    let loaded = 0;
    let eof = false;
    let loading = false;
    let token = 0;
    let searchToken = 0;

    host.innerHTML = `<div class="large-text">
      <div class="large-text-bar">
        <span class="large-text-meta">大文本只读 · 加载中…</span>
        <span class="sp"></span>
        <input class="large-text-q" placeholder="搜索文件内容" autocomplete="off">
        <button type="button" class="btn tiny large-text-search-btn">搜索</button>
      </div>
      <div class="large-text-results hidden"></div>
      <div class="large-text-lines"><div class="hint pad">加载中…</div></div>
      <div class="large-text-foot">
        <button type="button" class="btn tiny large-text-more">加载更多</button>
        <span class="hint large-text-status"></span>
      </div>
    </div>`;
    const root = host.querySelector(".large-text");
    const metaEl = root.querySelector(".large-text-meta");
    const linesEl = root.querySelector(".large-text-lines");
    const moreEl = root.querySelector(".large-text-more");
    const statusEl = root.querySelector(".large-text-status");
    const qEl = root.querySelector(".large-text-q");
    const searchBtn = root.querySelector(".large-text-search-btn");
    const resultsEl = root.querySelector(".large-text-results");

    function updateMeta(size, truncatedLines) {
      const bits = ["大文本只读", formatSize(size)];
      if (truncatedLines) bits.push(`${truncatedLines} 行过长已截断`);
      metaEl.textContent = bits.filter(Boolean).join(" · ");
    }

    function setStatus(text) {
      statusEl.textContent = text || "";
    }

    function appendLines(rows) {
      const frag = document.createDocumentFragment();
      for (const item of rows) {
        const row = document.createElement("div");
        row.className = "large-text-line";
        const ln = document.createElement("span");
        ln.className = "ln";
        ln.textContent = item.n;
        const code = document.createElement("span");
        code.className = "code";
        code.textContent = item.text;
        row.append(ln, code);
        frag.appendChild(row);
      }
      linesEl.appendChild(frag);
    }

    async function load(reset, startOffset, startLine) {
      if (loading) return;
      if (!reset && (eof || loaded >= MAX_CLIENT_LINES)) return;
      loading = true;
      const my = ++token;
      if (reset) {
        offset = startOffset == null ? 0 : startOffset;
        line = startLine == null ? 1 : startLine;
        loaded = 0;
        eof = false;
        linesEl.innerHTML = `<div class="hint pad">加载中…</div>`;
      }
      moreEl.disabled = true;
      setStatus("加载中…");
      try {
        const d = await get("/api/text-window", {
          repo, path, offset, line, lines: PAGE_LINES,
        });
        if (my !== token) return;
        if (reset) linesEl.innerHTML = "";
        if (d.lines && d.lines.length) {
          appendLines(d.lines);
          loaded += d.lines.length;
          offset = d.next_offset;
          line = d.next_line;
        }
        eof = !!d.eof || !!d.limit_reached || loaded >= MAX_CLIENT_LINES;
        updateMeta(d.size, d.truncated_lines);
        if (!d.lines || !d.lines.length) {
          if (!loaded) linesEl.innerHTML = `<div class="hint pad">空文件或没有可显示的内容</div>`;
          eof = true;
        }
        moreEl.hidden = eof;
        moreEl.disabled = false;
        if (loaded >= MAX_CLIENT_LINES) setStatus(`已显示 ${loaded} 行，达到预览上限`);
        else if (d.limit_reached) setStatus(`已显示 ${loaded} 行，有超长行或内容过大，已停止`);
        else if (eof) setStatus(`已显示 ${loaded} 行，已到文件末尾`);
        else setStatus(`已显示 ${loaded} 行`);
      } catch (e) {
        if (my !== token) return;
        if (reset) linesEl.innerHTML = "";
        const div = document.createElement("div");
        div.className = "hint err pad";
        div.textContent = e.message;
        linesEl.appendChild(div);
        moreEl.hidden = true;
        setStatus("");
      } finally {
        if (my === token) {
          loading = false;
          moreEl.disabled = false;
        }
      }
    }

    function renderResults(d) {
      resultsEl.replaceChildren();
      resultsEl.classList.toggle("hidden", !d.results.length);
      if (!d.results.length) {
        setStatus(d.truncated ? "搜索达到上限，没有找到" : "没有找到");
        return;
      }
      const frag = document.createDocumentFragment();
      for (const item of d.results) {
        const row = document.createElement("div");
        row.className = "large-text-result";
        row.title = `跳到第 ${item.line} 行`;
        const ln = document.createElement("span");
        ln.className = "ln";
        ln.textContent = item.line;
        const code = document.createElement("span");
        code.className = "code";
        code.textContent = item.text || " ";
        row.append(ln, code);
        row.onclick = () => load(true, item.offset, item.line);
        frag.appendChild(row);
      }
      resultsEl.appendChild(frag);
      const bits = [`找到 ${d.results.length} 条`];
      if (d.truncated) bits.push("搜索达到上限，结果可能不全");
      setStatus(bits.join(" · "));
    }

    async function search() {
      const q = qEl.value.trim();
      if (!q) {
        resultsEl.classList.add("hidden");
        resultsEl.replaceChildren();
        return;
      }
      const my = ++searchToken;
      searchBtn.disabled = true;
      searchBtn.textContent = "搜索中…";
      try {
        const d = await get("/api/text-search", { repo, path, q });
        if (my !== searchToken) return;
        renderResults(d);
      } catch (e) {
        if (my !== searchToken) return;
        resultsEl.classList.remove("hidden");
        resultsEl.textContent = e.message;
      } finally {
        if (my === searchToken) {
          searchBtn.disabled = false;
          searchBtn.textContent = "搜索";
        }
      }
    }

    moreEl.onclick = () => load(false);
    searchBtn.onclick = search;
    qEl.onkeydown = (e) => {
      if (e.key === "Enter") { e.preventDefault(); search(); }
    };
    linesEl.onscroll = () => {
      if (linesEl.scrollTop + linesEl.clientHeight >= linesEl.scrollHeight - 200) load(false);
    };

    load(true);

    return {
      setDiffView: () => {},
      setAutoReveal: () => {},
      refresh: () => load(true),
      save: () => {},
      destroy() {
        token++;
        searchToken++;
        host.innerHTML = "";
      },
    };
  }

  window.GitLargeText = { mount };
})();
