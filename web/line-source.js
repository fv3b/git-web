// All line numbers crossing this boundary are 1-based and tied to a document or commit.
window.createLineSource = function ({getView, request, history, error}) {
  const CM = window.CM;
  const gutter = new CM.Compartment();
  let pending = 0, seq = 0;
  const panel = document.createElement("div");
  panel.className = "line-source";
  panel.popover = "auto";
  document.body.append(panel);
  let resize;
  panel.addEventListener("beforetoggle", event => {
    if (event.newState === "closed") {
      seq++;
      resize = null;
    }
  });
  window.addEventListener("resize", () => resize?.());

  const date = row => new Date(Number(row.date) * 1000).toLocaleDateString("zh-CN");
  function action(parent, text, run) {
    const button = document.createElement("button");
    button.className = "btn";
    button.textContent = text;
    button.onclick = run;
    parent.append(button);
    return button;
  }
  // Suggest a previous line only when its text stands out. It never determines
  // which parent line to trace: that remains an explicit click.
  function similarOld(row) {
    if (row.removed.length <= 1) return row.removed.length - 1;
    const pairs = text => {
      const s = text.trim().replace(/\s+/g, " ").slice(0, 2000);
      return new Set(s.length < 4 ? [] : Array.from(s.slice(1), (_, i) => s.slice(i, i + 2)));
    };
    const keys = pairs(row.content);
    if (!keys.size) return -1;
    let best = 0, second = 0, index = -1;
    // Long rewrites can retain several distinctive phrases but few pairs
    // relative to the length of the original. Count shared triples as well.
    const triples = text => {
      const s = text.replace(/\s+/g, "").slice(0, 2000);
      const out = new Set();
      for (let i = 2; i < s.length; i++) out.add(s.slice(i - 2, i + 1));
      return out;
    };
    const phrases = triples(row.content);
    row.removed.forEach((line, i) => {
      const other = pairs(line);
      let shared = 0;
      for (const pair of other) if (keys.has(pair)) shared++;
      let common = 0;
      for (const phrase of triples(line)) if (phrases.has(phrase)) common++;
      const score = Math.max(2 * shared / (keys.size + other.size),
        common >= 6 ? Math.min(.85, 3 * common / phrases.size) : 0);
      if (score > best) { second = best; best = score; index = i; }
      else second = Math.max(second, score);
    });
    return best >= .6 && best - second >= .12 ? index : -1;
  }

  function show(number, range = {start: number, end: number}) {
    const view = getView();
    const doc = view.state.doc;
    const line = doc.line(number);
    function place() {
      const box = view.coordsAtPos(line.from);
      const below = (box?.bottom ?? 0) + 4;
      const above = (box?.top ?? 0) - panel.offsetHeight - 4;
      const top = below + panel.offsetHeight <= innerHeight - 6 ? below :
        above >= 6 ? above : (innerHeight - panel.offsetHeight) / 2;
      panel.style.top = `${Math.max(4, top)}px`;
    }
    panel.showPopover();
    resize = place;
    const stack = [];
    function header() {
      panel.replaceChildren();
      const bar = document.createElement("header");
      panel.append(bar);
      action(bar, "关闭", () => panel.hidePopover());
      if (stack.length > 1) action(bar, "← 上一步", () => { seq++; stack.pop(); draw(); });
      bar.append(`第 ${number} 行 · ${stack.length > 1 ? `向前追溯 ${stack.length - 1} 次` : "修改来源"}`);
      return bar;
    }
    async function load(data, expected) {
      const id = ++seq;
      header();
      panel.append("正在读取 Git 记录…");
      place();
      try {
        const row = await request(data);
        if (id !== seq || !panel.matches(":popover-open")) return;
        if (doc !== getView()?.state.doc || row.content !== expected) {
          throw new Error("内容已变化，无法核实来源，请重新选择。");
        }
        stack.push(GitEditorCore.sourceBlock(row));
        draw();
      } catch (err) {
        if (id !== seq) return;
        header();
        panel.append(err.message);
        if (stack.length) action(panel, "返回", draw);
        place();
      }
    }
    function draw() {
      const row = stack.at(-1);
      const bar = header();
      if (row.hash) action(bar, "完整上下文", () => history({hash: row.hash, line: row.line}));
      const meta = document.createElement("div");
      meta.className = "source-meta";
      meta.textContent = row.hash
        ? `${row.author} · ${date(row)} · ${row.hash.slice(0, 8)} · 当时第 ${row.line} 行 · ${row.subject}`
        : "尚未提交 · 与 HEAD 比较";
      meta.title = `${row.path}:${row.line}\n${meta.textContent}`;
      panel.append(meta);
      const choose = row.removed.length > 1;
      const block = document.createElement("div");
      block.className = "source-block";
      block.classList.toggle("many", row.removed.length > 0 && row.added.length + row.removed.length > 12);
      panel.append(block);
      function pane(label) {
        const section = document.createElement("section");
        const caption = document.createElement("div");
        caption.className = "source-caption";
        caption.textContent = label;
        const body = document.createElement("div");
        body.className = "source-lines";
        section.append(caption, body);
        block.append(section);
        return body;
      }
      const candidate = similarOld(row);
      const oldLines = row.removed.length && pane(`修改前 · 删除 ${row.removed.length} 行` +
        (choose && candidate >= 0 ? ` · 相似旧文在第 ${row.old + candidate} 行` : "") + " · 点击旧行追溯");
      const newLines = pane(`修改后 · 新增 ${row.added.length} 行 · 定位到第 ${row.line} 行`);
      const trace = i => load({hash: row.previous, path: row.oldPath, line: row.old + i}, row.removed[i]);
      row.removed.forEach((text, i) => {
        const old = action(oldLines, text || "\u00a0", () => trace(i));
        old.className = "source-old";
        old.dataset.num = `${row.old + i} −`;
        if (choose && i === candidate) old.classList.add("source-similar");
        old.title = `追溯旧版第 ${row.old + i} 行`;
      });
      let target;
      row.added.forEach((text, i) => {
        const added = document.createElement("div");
        added.className = "source-new";
        added.dataset.num = `${row.new + i} +`;
        added.textContent = text || "\u00a0";
        const n = number + row.new + i - row.line;
        if (stack.length === 1 && n >= range.start && n <= range.end && doc.line(n).text === text) {
          added.classList.add("source-selected");
        }
        if (row.new + i === row.line) {
          target = added;
          added.classList.add("source-target");
        }
        newLines.append(added);
      });
      const footer = document.createElement("footer");
      panel.append(footer);
      if (!row.removed.length) footer.append("此处为新增行，没有对应的旧行。");
      else if (!choose) action(footer, "继续追溯旧行", () => trace(0));
      if (row.content.trim() && row.content.length <= 512) {
        action(footer, "搜索历史文字", () => history({term: row.content.trim()}));
      }
      function center(body, focus) {
        if (!focus) return;
        const selected = body.querySelectorAll(".source-selected");
        const first = selected[0] ?? focus;
        const last = selected[selected.length - 1] ?? focus;
        const height = last.offsetTop + last.offsetHeight - first.offsetTop;
        body.scrollTop = height <= body.clientHeight
          ? first.offsetTop - (body.clientHeight - height) / 2
          : focus.offsetTop - Math.max(0, (body.clientHeight - focus.offsetHeight) / 2);
      }
      const locate = () => {
        center(newLines, target);
        if (candidate >= 0) center(oldLines, oldLines.children[candidate]);
      };
      resize = () => {
        // In a stacked layout reserve space for the smaller side before
        // allowing a large block to consume the remaining height.
        const sections = Array.from(block.children);
        for (const section of sections) section.style.flexShrink = "";
        if (oldLines && getComputedStyle(block).flexDirection === "column") {
          const smaller = oldLines.scrollHeight < newLines.scrollHeight ? oldLines : newLines;
          if (smaller.scrollHeight < innerHeight * .30) smaller.parentElement.style.flexShrink = "0";
        }
        place();
        locate();
      };
      resize();
    }
    load({text: doc.toString(), line: number}, line.text);
  }

  class Origin extends CM.GutterMarker {
    constructor(row, number) { super(); this.row = row; this.number = number; }
    eq(other) { return this.row === other.row && this.number === other.number; }
    toDOM() {
      const {row, number} = this;
      const button = document.createElement("button");
      button.textContent = row.hash ? `${date(row)} ${row.author} ${row.hash.slice(0, 7)}` : "未提交";
      button.title = row.hash ? `${row.subject}\n${row.path}:${row.line}` : "查看未提交的改动";
      button.onclick = () => show(number);
      return button;
    }
  }
  async function toggle() {
    const view = getView();
    const doc = view.state.doc;
    const id = ++pending;
    if (gutter.get(view.state)?.length) {
      view.dispatch({effects: gutter.reconfigure([])});
      return;
    }
    try {
      const {rows} = await request({text: doc.toString()});
      if (id !== pending || getView() !== view || doc !== view.state.doc) return;
      view.dispatch({effects: gutter.reconfigure([CM.gutter({
        class: "cm-origins",
        lineMarker(v, line) {
          const n = v.state.doc.lineAt(line.from).number;
          return v.state.doc === doc && rows[n - 1] ? new Origin(rows[n - 1], n) : null;
        },
        lineMarkerChange: u => u.docChanged,
      })])});
    } catch (err) { error(err.message); }
  }
  const extension = [gutter.of([]), CM.EditorView.updateListener.of(update => {
    if (!update.docChanged) return;
    panel.hidePopover();
    if (gutter.get(update.state)?.length) queueMicrotask(() => {
      if (getView() === update.view) update.view.dispatch({effects: gutter.reconfigure([])});
    });
  })];
  return {extension, toggle, show};
};
