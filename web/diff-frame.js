(function () {
  "use strict";
  const CM = window.CM;
  const host = document.getElementById("editor");
  if (!CM || !CM.EditorView) { host.textContent = "CodeMirror missing"; return; }
  let view = null;
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
  }
  function render(oldText, newText) {
    if (view) { view.destroy(); view = null; }
    host.innerHTML = "";
    if (oldText == null || newText == null) {
      host.innerHTML = "<div class='hint' style='padding:20px'>二进制文件，无法显示文本 diff</div>";
      return;
    }
    const ext = [
      ...window.GitEditorCore.extensions(CM, { readOnly: true }),
      CM.unifiedMergeView({
        original: oldText, gutter: true, highlightChanges: true, mergeControls: false, allowInlineDiffs: false,
        diffConfig: (window.CM && window.CM.customMergeDiff) ? { override: window.CM.customMergeDiff } : undefined,
      }),
    ];
    view = new CM.EditorView({
      state: CM.EditorState.create({ doc: newText, extensions: ext }),
      parent: host,
    });
    window.GitEditorCore.installCopy(view, CM);
  }
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (!window.GitCtx) return;
    const v = view;
    if (!v) { GitCtx.menu(e, [{ label: "全选", run: () => {} }]); return; }
    const ranges = v.state.selection.ranges.filter((r) => !r.empty);
    const selected = ranges.map((r) => v.state.sliceDoc(r.from, r.to)).join("\n");
    const copyText = window.GitEditorCore ? window.GitEditorCore.copySelection(v, CM) : selected;
    GitCtx.menu(e, [
      { label: "复制", disabled: !selected, run: () => GitCtx.copy(copyText) },
      { label: "全选", run: () => { v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } }); v.focus(); } },
    ]);
  });
  window.addEventListener("message", (ev) => {
    const msg = ev.data || {};
    if (msg.source !== "git-web-parent") return;
    if (msg.type === "init") { applyTheme(msg.theme); render(msg.oldText, msg.newText); }
    if (msg.type === "setTheme") applyTheme(msg.theme);
    if (msg.type === "destroy" && view) { view.destroy(); view = null; }
  });
  window.GitEditorCore.bindCopyControls(document, () => view, CM);
  window.GitEditorCore.bindFontSizeControl(document);
  parent.postMessage({ source: "git-web-diff", type: "ready" }, "*");
})();
