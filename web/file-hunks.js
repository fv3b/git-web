/* Shared commit/stash file list + read-only hunk pane.
   History and stash use the same selection, multi-select and GitHunks mount. */
(function () {
  "use strict";
  const esc = window.esc;

  function mount(options) {
    const o = options || {};
    const listHost = o.listHost;
    const hunksHost = o.hunksHost;
    const loadGroup = o.loadGroup;
    const onContextMenu = o.onContextMenu || null;
    const emptyListText = o.emptyListText || "没有改动文件";
    const emptyHunksText = o.emptyHunksText || "选择文件查看改动块";
    const loadingText = o.loadingText || "加载改动块…";
    const hunkOptions = o.hunkOptions || {};
    if (!listHost || !hunksHost || typeof loadGroup !== "function") {
      throw new Error("GitFileHunks.mount 缺少 listHost/hunksHost/loadGroup");
    }

    let files = [];
    let selected = new Set();
    let anchor = null;
    let hunks = null;
    let token = 0;
    let destroyed = false;

    function destroyHunks() {
      if (hunks) { hunks.destroy(); hunks = null; }
    }
    function clearHunks(text) {
      destroyHunks();
      hunksHost.innerHTML = `<div class="hint pad-sm">${esc(text)}</div>`;
    }
    function renderList() {
      listHost.replaceChildren();
      if (!files.length) {
        listHost.innerHTML = `<div class="hint pad-sm">${esc(emptyListText)}</div>`;
        return;
      }
      for (const f of files) {
        const row = document.createElement("button");
        row.className = "commit-file-row" + (selected.has(f.path) ? " on" : "");
        row.title = f.old_path ? `${f.old_path} → ${f.path}` : f.path;
        row.innerHTML = `${window.GitBadges.statusBadge(f.status || "M")}<span class="fname">${esc(f.path)}</span><span class="num">${f.additions == null ? "" : "+" + f.additions} ${f.deletions == null ? "" : "-" + f.deletions}</span>`;
        row.onclick = (e) => select(f.path, e);
        row.oncontextmenu = (e) => {
          e.preventDefault();
          if (!selected.has(f.path)) select(f.path, null, true);
          if (onContextMenu) onContextMenu(e, [...selected], f);
        };
        listHost.appendChild(row);
      }
    }

    function select(path, e, silent) {
      const order = files.map((f) => f.path);
      if (e && e.shiftKey && anchor) {
        const a = order.indexOf(anchor);
        const b = order.indexOf(path);
        if (a >= 0 && b >= 0) {
          if (!(e.ctrlKey || e.metaKey)) selected.clear();
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          for (let i = lo; i <= hi; i++) selected.add(order[i]);
        } else {
          selected.clear();
          selected.add(path);
        }
      } else if (e && (e.ctrlKey || e.metaKey)) {
        if (selected.has(path)) selected.delete(path);
        else selected.add(path);
        anchor = path;
      } else {
        selected.clear();
        selected.add(path);
        anchor = path;
      }
      if (!selected.size) anchor = null;
      renderList();
      if (!silent) return showHunks();
      return Promise.resolve();
    }

    async function showHunks() {
      const paths = [...selected];
      if (!paths.length) {
        clearHunks(emptyHunksText);
        return;
      }
      const my = ++token;
      clearHunks(loadingText);
      try {
        const groups = (await Promise.all(paths.map((path) => loadGroup(path)))).filter(Boolean);
        if (destroyed || my !== token) return;
        destroyHunks();
        hunksHost.innerHTML = "";
        hunks = window.GitHunks.mount(hunksHost, groups, hunkOptions);
      } catch (e) {
        if (destroyed || my !== token) return;
        destroyHunks();
        hunksHost.innerHTML = `<div class="hint err pad-sm">${esc(e.message)}</div>`;
      }
    }

    function setFiles(nextFiles, setOptions) {
      files = Array.isArray(nextFiles) ? nextFiles : [];
      selected.clear();
      anchor = null;
      const selectFirst = !setOptions || setOptions.selectFirst !== false;
      if (selectFirst && files.length) {
        anchor = files.find(f => f.path === setOptions?.path)?.path || files[0].path;
        selected.add(anchor);
      }
      renderList();
      if (anchor && setOptions?.path === anchor) {
        listHost.querySelector(".commit-file-row.on")?.scrollIntoView({block: "nearest"});
      }
      if (selected.size) return showHunks();
      clearHunks(emptyHunksText);
      return Promise.resolve();
    }

    function clear() {
      token++;
      files = [];
      selected.clear();
      anchor = null;
      listHost.replaceChildren();
      clearHunks(emptyHunksText);
    }

    function destroy() {
      destroyed = true;
      token++;
      destroyHunks();
      listHost.replaceChildren();
      hunksHost.replaceChildren();
    }

    return {
      setFiles,
      clear,
      destroy,
      refresh: showHunks,
      selectedPaths: () => [...selected],
    };
  }

  window.GitFileHunks = { mount };
})();
