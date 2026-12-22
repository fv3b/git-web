window.openFileHistory = async function (repo, path, source, range, options = {}) {
  const current = source.text();
  const dialog = document.createElement("dialog");
  dialog.className = "file-history";
  dialog.innerHTML = `
    <header><button class="btn" data-back>← 返回编辑</button><strong></strong>
      <form><input type="search" maxlength="512" aria-label="搜索历史内容" placeholder="搜索历史增删的文字" required>
        <button class="btn" disabled>搜索</button></form>
      <button class="btn" data-scope hidden></button>
    </header>
    <aside aria-label="文件历史">正在读取历史…</aside>
    <section></section>
    <div class="line-history" hidden></div>
    <footer><span></span>
      操作版本<div class="diff-switch" role="group" aria-label="操作版本">
        <button data-side="before">提交前</button><button data-side="after">提交后</button>
      </div>
      <button class="btn" disabled data-copy>复制此版本</button>
      <button class="btn" disabled data-restore>恢复此版本</button></footer>`;
  const el = selector => dialog.querySelector(selector);
  const list = el("aside"), host = el("section");
  const copy = el("[data-copy]"), restore = el("[data-restore]"), info = el("footer span");
  const compare = document.createElement("button");
  const sideKey = "git-web.fileHistorySide";
  let side = "before";
  try {
    if (localStorage.getItem(sideKey) === "after") side = "after";
  } catch {}
  let pair;
  const sides = dialog.querySelectorAll("[data-side]");
  function updateSide() {
    for (const button of sides) {
      const active = button.dataset.side === side;
      button.classList.toggle("on", active);
      button.setAttribute("aria-pressed", String(active));
      if (button.dataset.side === "before") button.textContent = selected && !selected.previous ? "提交前（空文件）" : "提交前";
    }
  }
  for (const button of sides) button.onclick = () => {
    if (side === button.dataset.side) return;
    side = button.dataset.side;
    try { GitShared.set(sideKey, side); } catch {}
    updateSide();
    if (pair) {
      text = pair[side];
      restore.disabled = normalize(text) === current;
      info.textContent = pair.label;
    }
  };
  if (options.compare) {
    compare.className = "btn primary";
    compare.textContent = "在编辑器中对比";
    compare.disabled = true;
    restore.after(compare);
    compare.onclick = () => {
      if (!source.ready()) {
        info.textContent = "编辑器暂不可用，请稍后重试";
        return;
      }
      dialog.close();
      options.compare(selected, text, side);
    };
  }
  el("strong").textContent = path;
  el("[data-back]").onclick = () => dialog.close();
  let selected, preview, revision = 0, text;
  updateSide();
  let versions;
  const timeline = el(".line-history"), scope = el("[data-scope]");
  let traceId = 0, savedScroll = 0, searching = false;
  function showTimeline(show) {
    if (!timeline.hidden) savedScroll = timeline.scrollTop;
    timeline.hidden = !show;
    list.hidden = host.hidden = el("footer").hidden = show;
    scope.hidden = false;
    scope.textContent = show ? "查看文件历史" : searching ? "← 返回搜索结果" : "← 返回行历史";
    if (show) timeline.scrollTop = savedScroll;
  }
  scope.onclick = () => {
    showTimeline(timeline.hidden);
    if (timeline.hidden && !selected) list.firstElementChild?.click();
  };
  const request = new AbortController();
  dialog.onclose = () => {
    if (dialog.querySelector(".git-ctx")) GitCtx.close();
    request.abort();
    revision++;
    traceId++;
    preview?.destroy();
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();

  const cache = new Map();
  const read = async blob => {
    if (!blob) return "";
    if (!cache.has(blob)) {
      const { text } = await GitApi.get("/api/file-version", { repo, blob });
      if (cache.size >= 3) cache.delete(cache.keys().next().value);
      cache.set(blob, text);
      return text;
    }
    return cache.get(blob);
  };
  const normalize = value => value.replace(/\r\n?/g, "\n");
  async function trace(lines, base) {
    searching = false;
    const id = ++traceId;
    savedScroll = 0;
    timeline.textContent = "正在追踪相关提交…";
    showTimeline(true);
    try {
      const version = base || versions[0];
      if (!version) { timeline.textContent = "该文件还没有提交记录"; return; }
      const original = normalize(await read(version.blob));
      const mapped = base ? lines : source.map(current, original, lines);
      if (id !== traceId) return;
      if (mapped.missing || !original || mapped.start > original.split("\n").length - Number(original.endsWith("\n"))) {
        timeline.textContent = "无法唯一匹配选区。请右键查看修改来源，或搜索历史文字。";
        return;
      }
      const { records } = await GitApi.get("/api/line-history", {
        repo, path: version.path, hash: version.hash, start: mapped.start,
        end: Math.min(mapped.end, original.split("\n").length - Number(original.endsWith("\n"))),
      });
      if (id !== traceId) return;
      const label = lines.start === lines.end ? lines.start : `${lines.start}–${lines.end}`;
      results(records, `第 ${label} 行 · ${records.length} 次相关提交 · 从 ${version.hash.slice(0, 8)} 追溯`);
    } catch (error) { if (id === traceId) timeline.textContent = error.message; }
  }
  const search = el("input");
  el("form").onsubmit = async event => {
    event.preventDefault();
    const term = search.value;
    searching = true;
    const id = ++traceId;
    timeline.textContent = "正在搜索提交中的增删行…";
    showTimeline(true);
    try {
      const {records} = await GitApi.post("/api/history-search", {repo, path, term});
      if (id === traceId) results(records, `“${term}” · ${records.length} 次相关提交`);
    } catch (error) { if (id === traceId) timeline.textContent = error.message; }
  };
  function results(records, heading) {
      const rows = new Map(versions.map((v, i) => [v.hash, list.children[i]]));
      const title = document.createElement("h3");
      title.textContent = heading;
      timeline.replaceChildren(title);
      timeline.scrollTop = 0;
      for (const record of records) {
        const row = rows.get(record.hash);
        const card = document.createElement("article");
        const button = document.createElement("button");
        button.className = "btn";
        button.textContent = row ? "查看完整上下文 →" : "文件历史未收录此提交";
        button.disabled = !row;
        const open = line => {
          showTimeline(false);
          row.openAt(line);
          row.scrollIntoView({block: "nearest"});
        };
        button.onclick = () => open(record.hunks[0].line);
        card.append(button);
        const meta = document.createElement("b");
        meta.textContent = row ? Array.from(row.children, n => n.textContent).join(" · ") : record.hash;
        card.append(meta);
        for (const hunk of record.hunks) {
          if (row && record.hunks.length > 1) {
            const jump = document.createElement("button");
            jump.className = "btn";
            jump.textContent = `查看第 ${hunk.line} 行附近`;
            jump.onclick = () => open(hunk.line);
            card.append(jump);
          }
          const block = document.createElement("pre");
          for (const line of hunk.lines) {
            const span = document.createElement("span");
            span.className = line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : "";
            span.textContent = line + "\n";
            block.append(span);
          }
          card.append(block);
        }
        timeline.append(card);
      }
  }
  async function render(targetLine) {
    if (!selected) return;
    const token = ++revision;
    pair = null;
    updateSide();
    preview?.destroy();
    preview = null;
    host.textContent = "加载中…";
    compare.disabled = copy.disabled = restore.disabled = true;
    info.textContent = `${selected.hash.slice(0, 8)} · 提交前 → 提交后`;
    try {
      const [before, after] = await Promise.all([read(selected.previous), read(selected.blob)]);
      if (token !== revision) return;
      preview = GitEditor.mountDiff(host, {
        oldText: normalize(before), newText: normalize(after), navigate: true, line: targetLine,
        onTrace: lines => trace(lines, selected),
      });
      pair = {before, after, label: info.textContent};
      text = pair[side];
      compare.disabled = copy.disabled = false;
      restore.disabled = normalize(text) === current;
    } catch (error) {
      if (token === revision) host.textContent = error.message;
    }
  }
  copy.onclick = async () => {
    try { await navigator.clipboard.writeText(text); info.textContent = "已复制此版本"; }
    catch { info.textContent = "复制失败，请检查浏览器剪贴板权限"; }
  };
  restore.onclick = () => {
    if (!source.ready() || current !== source.text()) {
      info.textContent = "编辑内容已变化，请重新打开历史";
      return;
    }
    const emptyBase = side === "before" && !selected.previous;
    if ((source.dirty() || emptyBase) && !window.confirm(`用${emptyBase ? "空文件" : side === "before" ? "提交前版本" : "提交后版本"}替换当前编辑内容？可按 Ctrl+Z 撤销，磁盘文件保持不变。`)) return;
    dialog.close();
    source.restore(text);
    GitWeb.toast("已载入历史版本，可撤销，保存后写入磁盘");
  };
  try {
    ({ versions } = await GitApi.get("/api/file-history", { repo, path }, request.signal));
    if (!dialog.open) return;
    list.textContent = versions.length ? "" : "当前分支暂无此文件的提交记录";
    for (const version of versions) {
      const row = document.createElement("button");
      row.innerHTML = "<small></small><b></b><small></small>";
      row.firstChild.textContent = new Date(version.date).toLocaleString("zh-CN", { hour12: false });
      row.querySelector("b").textContent = version.subject || "（无提交说明）";
      row.lastChild.textContent = `${version.author} · ${version.hash.slice(0, 8)}`;
      row.title = `${version.subject}\n${version.path}`;
      if (version.old_path) {
        const move = document.createElement("small");
        move.textContent = `${version.old_path} → ${version.path}`;
        row.append(move);
        row.title += `\n${move.textContent}`;
      }
      row.openAt = line => {
        el("[aria-current]")?.removeAttribute("aria-current");
        row.setAttribute("aria-current", "true");
        selected = version;
        render(line);
      };
      row.onclick = () => row.openAt();
      row.oncontextmenu = event => {
        event.preventDefault();
        GitCtx.menu(event, [{
          label: "在 Git 树图中定位此提交",
          run() {
            dialog.close();
            GitWeb.navigate({repo, view: "git", tab: "history", path: ""}, {hash: version.hash, path: version.path});
          },
        }]);
      };
      list.append(row);
    }
    el("form button").disabled = false;
    if (options.term) {
      search.value = options.term;
      return el("form").requestSubmit();
    }
    if (options.hash) {
      const row = list.children[versions.findIndex(v => v.hash === options.hash)];
      if (!row) { host.textContent = "当前文件历史未收录此提交"; return; }
      row.openAt(options.line);
      row.scrollIntoView({block: "nearest"});
      return;
    }
    if (range) return trace(range);
    const active = versions.findIndex(v => v.hash === options.activeHash);
    if (active >= 0) {
      list.children[active].click();
      list.children[active].scrollIntoView({block: "nearest"});
      return;
    }
    list.firstElementChild?.click();
  } catch (error) { list.textContent = error.message; }
};
