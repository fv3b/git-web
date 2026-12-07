/* Shared CodeMirror extensions for archive review.html and git-web frames.
   Call GitEditorCore.extensions(CM, { onSave, readOnly, extraKeymap }). */
(function () {
  "use strict";

  function redoRun(CM) {
    const binding = (CM.historyKeymap || []).find(
      (b) => b && (b.key === "Mod-y" || b.mac === "Mod-Shift-z"),
    );
    return binding && binding.run;
  }

  function extraBindings(CM, opts) {
    const o = opts || {};
    const out = [];
    const redo = redoRun(CM);
    if (redo) {
      out.push({ key: "Mod-Shift-z", run: redo });
      out.push({ key: "Ctrl-Shift-z", run: redo });
    }
    if (CM.selectNextOccurrence) out.push({ key: "Mod-d", run: CM.selectNextOccurrence });
    if (o.onSave) {
      out.push({
        key: "Mod-s",
        preventDefault: true,
        run: () => { o.onSave(); return true; },
      });
    }
    for (const item of o.extraKeymap || []) out.push(item);
    return out;
  }

  function extensions(CM, opts) {
    const o = opts || {};
    const list = [
      CM.lineNumbers && CM.lineNumbers(),
      CM.history && CM.history(),
      CM.keymap && CM.keymap.of(CM.defaultKeymap),
      CM.keymap && CM.keymap.of(CM.historyKeymap),
      CM.highlightActiveLine && CM.highlightActiveLine(),
      CM.drawSelection && CM.drawSelection(),
      CM.syntaxHighlighting && CM.defaultHighlightStyle && CM.syntaxHighlighting(CM.defaultHighlightStyle),
      CM.markdown && CM.markdown(),
      CM.highlightSelectionMatches && CM.highlightSelectionMatches(),
      CM.highlightSpecialChars && CM.highlightSpecialChars(),
      CM.highlightTrailingWhitespace && CM.highlightTrailingWhitespace(),
      CM.EditorView && CM.EditorView.lineWrapping,
      CM.rectangularSelection && CM.rectangularSelection(),
      CM.dropCursor && CM.dropCursor(),
      CM.search && CM.search({ top: true }),
      CM.keymap && CM.searchKeymap && CM.keymap.of(CM.searchKeymap),
      CM.keymap && CM.keymap.of(extraBindings(CM, o)),
    ].filter(Boolean);
    if (o.readOnly) {
      list.push(CM.EditorState.readOnly.of(true));
      list.push(CM.EditorView.editable.of(false));
    }
    return list;
  }

  window.GitEditorCore = { extensions, extraBindings };
})();
