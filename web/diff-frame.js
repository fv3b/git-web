(function () {
  "use strict";
  const CM = window.CM;
  const host = document.getElementById("editor");
  if (!CM || !CM.EditorView) { host.textContent = "CodeMirror missing"; return; }
  let view = null;
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
  }
  function render(oldText, newText, plain, navigate, line) {
    if (view) { view.destroy(); view = null; }
    host.innerHTML = "";
    if (oldText == null || newText == null) {
      host.innerHTML = "<div class='hint' style='padding:20px'>二进制文件，无法显示文本 diff</div>";
      return;
    }
    const ext = [
      ...window.GitEditorCore.extensions(CM, { readOnly: true }),
      !plain && CM.unifiedMergeView({
        original: oldText, gutter: true, highlightChanges: true, mergeControls: false, allowInlineDiffs: false,
        diffConfig: (window.CM && window.CM.customMergeDiff) ? { override: window.CM.customMergeDiff } : undefined,
      }),
    ].filter(Boolean);
    view = new CM.EditorView({
      state: CM.EditorState.create({ doc: newText, extensions: ext }),
      parent: host,
    });
    window.GitEditorCore.installCopy(view, CM);
    if (navigate) {
      window.readingLine = () => GitEditorCore.readingLine(view);
      if (line) {
        const pos = view.state.doc.line(Math.min(line, view.state.doc.lines)).from;
        view.dispatch({selection: {anchor: pos}, effects: CM.EditorView.scrollIntoView(pos,
          {y: "start", yMargin: Math.round(view.scrollDOM.clientHeight * .35)})});
      }
    }
    if (navigate && !plain) {
      const chunks = CM.getChunks(view.state)?.chunks || [];
      const bar = document.createElement("div");
      bar.style.marginLeft = "auto";
      document.querySelector(".copybar").append(bar);
      if (!chunks.length) { bar.textContent = "内容相同"; return; }
      bar.innerHTML = '<button title="上一处改动">‹</button> <span></span> <button title="下一处改动">›</button>';
      let index = 0;
      const jump = delta => {
        index = (index + delta + chunks.length) % chunks.length;
        bar.querySelector("span").textContent = `${index + 1} / ${chunks.length}`;
        const anchor = Math.min(chunks[index].fromB, view.state.doc.length);
        view.dispatch({selection: {anchor}, effects: CM.EditorView.scrollIntoView(anchor, {y: "center"})});
      };
      bar.firstChild.onclick = () => jump(-1);
      bar.lastChild.onclick = () => jump(1);
      if (!line) jump(0);
      else {
        const pos = view.state.selection.main.head;
        index = chunks.findLastIndex(c => c.fromB <= pos);
        bar.querySelector("span").textContent = `${index + 1} / ${chunks.length}`;
      }
    }
  }
  host.addEventListener("mousedown", e => {
    if (e.button !== 2 || !view || !window.readingLine) return;
    const pos = view.posAtCoords({x: e.clientX, y: e.clientY});
    if (pos != null && view.state.selection.ranges.some(r => !r.empty && r.from <= pos && pos <= r.to)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (!window.GitCtx) return;
    const v = view;
    if (!v) { GitCtx.menu(e, [{ label: "全选", run: () => {} }]); return; }
    const ranges = v.state.selection.ranges.filter((r) => !r.empty);
    const selected = ranges.map((r) => v.state.sliceDoc(r.from, r.to)).join("\n");
    const copyText = window.GitEditorCore ? window.GitEditorCore.copySelection(v, CM) : selected;
    const items = [
      { label: "复制", disabled: !selected, run: () => GitCtx.copy(copyText) },
      { label: "全选", run: () => { v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } }); v.focus(); } },
    ];
    if (window.readingLine && e.target.closest(".cm-line") && !e.target.closest(".cm-deletedChunk")) {
      const range = GitEditorCore.historyRange(v, e);
      items.unshift({label: range.label, run: () => parent.postMessage({
        source: "git-web-diff", type: "trace", range,
      }, location.origin)});
    }
    GitCtx.menu(e, items);
  });
  window.addEventListener("message", (ev) => {
    const msg = ev.data || {};
    if (msg.source !== "git-web-parent") return;
    if (msg.type === "init") { applyTheme(msg.theme); render(msg.oldText, msg.newText, msg.plain, msg.navigate, msg.line); }
    if (msg.type === "setTheme") applyTheme(msg.theme);
    if (msg.type === "destroy" && view) { view.destroy(); view = null; }
  });
  window.GitEditorCore.bindCopyControls(document, () => view, CM);
  window.GitEditorCore.bindFontSizeControl(document);
  parent.postMessage({ source: "git-web-diff", type: "ready" }, "*");
})();
