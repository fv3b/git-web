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

  function splitKeep(text) {
    const out = [];
    let start = 0;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) {
        out.push({ text: text.slice(start, i + 1), start, end: i + 1 });
        start = i + 1;
      }
    }
    if (start < text.length) out.push({ text: text.slice(start), start, end: text.length });
    return out;
  }

  function diffChunk(fromA, toA, fromB, toB) {
    return {
      fromA, toA, fromB, toB,
      offset(dA, dB) {
        const dy = dB === undefined ? dA : dB;
        return diffChunk(fromA + dA, toA + dA, fromB + dy, toB + dy);
      },
      get endA() { return Math.max(fromA, toA - 1); },
      get endB() { return Math.max(fromB, toB - 1); },
    };
  }

  // CodeMirror's character diff can align a moved identical line with the
  // wrong neighbour, leaving only a quote/semicolon highlighted.  Match exact
  // lines first; only run the character diff inside the changed gaps.
  let nativeMergeDiff = null;

  function mergeDiff(aText, bText, baseDiff) {
    const fallback = window.CM && (window.CM.customMergeDiff && !window.CM.customMergeDiff.__lineAligned
      ? window.CM.customMergeDiff
      : window.CM.cmDefaultDiff);
    const base = baseDiff || nativeMergeDiff || fallback;
    if (!base) return [];
    const a = String(aText == null ? "" : aText);
    const b = String(bText == null ? "" : bText);
    const aLines = splitKeep(a);
    const bLines = splitKeep(b);
    if (!aLines.length || !bLines.length) return base(a, b);
    if (aLines.length * bLines.length > 4000000) return base(a, b);

    const n = aLines.length, m = bLines.length;
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = aLines[i].text === bLines[j].text
          ? dp[i + 1][j + 1] + 1
          : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const matches = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (aLines[i].text === bLines[j].text) {
        matches.push([i, j]);
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i += 1;
      } else {
        j += 1;
      }
    }
    if (!matches.length) return base(a, b);

    const out = [];
    const push = (chunk) => {
      if (chunk && (chunk.fromA !== chunk.toA || chunk.fromB !== chunk.toB)) out.push(chunk);
    };
    const gap = (aFrom, aTo, bFrom, bTo) => {
      const aStart = aFrom < aTo ? aLines[aFrom].start : (aTo < aLines.length ? aLines[aTo].start : a.length);
      const aEnd = aFrom < aTo ? aLines[aTo - 1].end : aStart;
      const bStart = bFrom < bTo ? bLines[bFrom].start : (bTo < bLines.length ? bLines[bTo].start : b.length);
      const bEnd = bFrom < bTo ? bLines[bTo - 1].end : bStart;
      if (aFrom === aTo && bFrom === bTo) return;
      if (aFrom === aTo || bFrom === bTo) {
        push(diffChunk(aStart, aEnd, bStart, bEnd));
        return;
      }
      const chunks = base(a.slice(aStart, aEnd), b.slice(bStart, bEnd));
      for (const c of chunks || []) {
        push(diffChunk(aStart + c.fromA, aStart + c.toA, bStart + c.fromB, bStart + c.toB));
      }
    };

    let pa = 0, pb = 0;
    for (const [ai, bj] of matches) {
      gap(pa, ai, pb, bj);
      pa = ai + 1;
      pb = bj + 1;
    }
    gap(pa, n, pb, m);
    return out;
  }

  function patchMergeDiff(CM) {
    if (!CM || !CM.customMergeDiff || CM.customMergeDiff.__lineAligned) return;
    const base = CM.customMergeDiff;
    nativeMergeDiff = base;
    const wrapped = (aText, bText) => mergeDiff(aText, bText, base);
    wrapped.__lineAligned = true;
    CM.customMergeDiff = wrapped;
  }

  const COPY_LINES_KEY = "git-web.copyWithLines";
  const COPY_DELETED_KEY = "git-web.copyWithDeleted";

  function cookieGet(name) {
    try {
      const hit = document.cookie.split("; ").find((x) => x.startsWith(name + "="));
      return hit ? decodeURIComponent(hit.slice(name.length + 1)) : "";
    } catch (e) { return ""; }
  }
  function cookieSet(name, value) {
    try { document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`; } catch (e) {}
  }
  function readBool(key, cookie) {
    const fromCookie = cookieGet(cookie);
    if (fromCookie === "1" || fromCookie === "0") return fromCookie === "1";
    try { return localStorage.getItem(key) === "1"; } catch (e) { return false; }
  }
  function writeBool(key, cookie, value) {
    try { localStorage.setItem(key, value ? "1" : "0"); } catch (e) {}
    cookieSet(cookie, value ? "1" : "0");
  }
  function copyOptions() {
    return {
      lines: readBool(COPY_LINES_KEY, "gitweb_copy_lines"),
      deleted: readBool(COPY_DELETED_KEY, "gitweb_copy_deleted"),
    };
  }

  function lineRange(view, from, to) {
    const doc = view.state.doc;
    let a = doc.lineAt(from).number;
    let b = doc.lineAt(to).number;
    if (to === doc.lineAt(to).from && b > a) b -= 1;
    return [a, b];
  }

  function formatLine(sign, num, text, withLines) {
    return withLines ? `${sign} ${String(num).padStart(4, " ")} ${text}` : text;
  }

  function copySelection(view, CM) {
    if (!view) return "";
    const sel = view.state.selection.main;
    if (sel.empty) return "";
    const opts = copyOptions();
    if (!opts.lines && !opts.deleted) return view.state.sliceDoc(sel.from, sel.to);
    const doc = view.state.doc;
    const [startLine, endLine] = lineRange(view, sel.from, sel.to);
    let chunks = [];
    let orig = null;
    try {
      const g = CM.getChunks ? CM.getChunks(view.state) : null;
      chunks = (g && g.chunks) || [];
    } catch (e) { chunks = []; }
    if (CM.getOriginalDoc) {
      try { orig = CM.getOriginalDoc(view); } catch (e) {}
      if (!orig) {
        try { orig = CM.getOriginalDoc(view.state); } catch (e) {}
      }
    }
    const selectedChunks = [];
    const changedLines = new Set();
    for (const c of chunks) {
      if (!orig || c.fromB == null || c.toB == null) continue;
      const a = doc.lineAt(c.fromB).number;
      const b = doc.lineAt(Math.max(c.fromB, c.toB - 1)).number;
      if (b < startLine || a > endLine) continue;
      selectedChunks.push({ c, insertAt: Math.max(a, startLine) });
      for (let l = Math.max(a, startLine); l <= Math.min(b, endLine); l++) changedLines.add(l);
    }
    selectedChunks.sort((a, b) => a.insertAt - b.insertAt);
    const out = [];
    let ci = 0;
    const emitDeleted = (chunk) => {
      if (!opts.deleted || !orig) return;
      let text = "";
      try { text = orig.sliceString(chunk.fromA, chunk.toA); } catch (e) { return; }
      const lines = text.split(/\r?\n/);
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      let num = 1;
      try { num = orig.lineAt(chunk.fromA).number; } catch (e) {}
      for (let i = 0; i < lines.length; i++) {
        out.push(formatLine("-", num + i, lines[i], opts.lines));
      }
    };
    for (let l = startLine; l <= endLine; l++) {
      while (ci < selectedChunks.length && selectedChunks[ci].insertAt === l) {
        emitDeleted(selectedChunks[ci].c);
        ci++;
      }
      const text = doc.line(l).text;
      const sign = changedLines.has(l) ? "+" : " ";
      out.push(formatLine(sign, l, text, opts.lines));
    }
    while (ci < selectedChunks.length) { emitDeleted(selectedChunks[ci].c); ci++; }
    return out.join("\n");
  }

  function markDeletedSelection(view, CM) {
    if (!view) return;
    const opts = copyOptions();
    const spans = view.contentDOM ? view.contentDOM.querySelectorAll(".cm-deletedText") : [];
    if (!opts.deleted) {
      spans.forEach((el) => el.classList.remove("copy-selected"));
      return;
    }
    const sel = view.state.selection.main;
    let range = null;
    if (!sel.empty) range = lineRange(view, sel.from, sel.to);
    spans.forEach((el) => {
      let hit = false;
      if (range) {
        try {
          const pos = view.posAtDOM(el);
          const n = view.state.doc.lineAt(pos).number;
          hit = n >= range[0] && n <= range[1];
        } catch (e) {}
      }
      el.classList.toggle("copy-selected", hit);
    });
  }

  function installCopy(view, CM) {
    if (!view || !view.contentDOM) return () => {};
    const handler = (e) => {
      const opts = copyOptions();
      if (!opts.lines && !opts.deleted) return;
      const text = copySelection(view, CM);
      if (!text) return;
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
    };
    const refresh = () => markDeletedSelection(view, CM);
    view.contentDOM.addEventListener("copy", handler);
    view.dom.addEventListener("mouseup", refresh);
    view.dom.addEventListener("keyup", refresh);
    markDeletedSelection(view, CM);
    return () => {
      view.contentDOM.removeEventListener("copy", handler);
      view.dom.removeEventListener("mouseup", refresh);
      view.dom.removeEventListener("keyup", refresh);
    };
  }

  function bindCopyControls(root, getView, CM) {
    const lineBox = root.querySelector("#opt-copy-lines");
    const delBox = root.querySelector("#opt-copy-deleted");
    const refresh = () => {
      const opts = copyOptions();
      if (lineBox) lineBox.checked = opts.lines;
      if (delBox) delBox.checked = opts.deleted;
      markDeletedSelection(getView(), CM);
    };
    if (lineBox) lineBox.onchange = () => { writeBool(COPY_LINES_KEY, "gitweb_copy_lines", lineBox.checked); refresh(); };
    if (delBox) delBox.onchange = () => { writeBool(COPY_DELETED_KEY, "gitweb_copy_deleted", delBox.checked); refresh(); };
    document.addEventListener("selectionchange", refresh);
    window.addEventListener("storage", refresh);
    refresh();
  }

  patchMergeDiff(window.CM);
  window.GitEditorCore = {
    extensions, extraBindings, copySelection, installCopy, bindCopyControls,
    copyOptions, mergeDiff,
  };
})();
