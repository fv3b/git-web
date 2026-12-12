/* git-web editor iframe: archive CodeMirror editor/diff, one file per iframe. */
(function () {
  "use strict";
  const CM = window.CM;
  const $ = (id) => document.getElementById(id);
  const host = $("editor");

  if (!CM || !CM.EditorView) {
    host.innerHTML = "<div class='hint' style='padding:20px'>CodeMirror 内核加载失败：缺少 /vendor/cm-bundle.js</div>";
    return;
  }

  let repo = "";
  let path = "";
  let cur = null;
  let view = null;
  let buffer = null;
  let lastStat = null;
  let lastGit = { head: null, index: {} };
  let baselines = {};
  let baselineInflight = false;
  let switchToken = 0;
  let diffView = "all";
  let stagedPreview = false;
  let statTimer = null;
  let stageTimer = null;
  let composing = false;
  let readonly = false;
  let newFile = false;
  let activeTab = true;
  let draftTimer = null;
  let eol = "\n";
  let autoReveal = false;
  let deletedFile = false;
  let deletedSource = "";
  let confirmSeq = 0;
  const pendingConfirms = new Map();

  function normText(t) {
    return String(t == null ? "" : t).replace(/\r+\n?/g, "\n");
  }
  function withEol(t) {
    return eol === "\n" ? String(t) : String(t).replace(/\n/g, eol);
  }
  function detectEol(text) {
    const found = String(text).match(/\r+\n|\r(?!\n)|\n/g) || [];
    if (!found.length) return "\n";
    const counts = new Map();
    for (const item of found) counts.set(item, (counts.get(item) || 0) + 1);
    let best = "\n", bestCount = -1;
    for (const [item, count] of counts) {
      if (count > bestCount) { best = item; bestCount = count; }
    }
    return best;
  }

  const send = (type, payload = {}) => parent.postMessage({ source: "git-web-editor", type, ...payload }, "*");

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
  }

  async function request(method, url, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({ ok: false, error: "响应不是 JSON" }));
    if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
  const get = (url) => request("GET", url);
  const post = (url, body) => request("POST", url, body);

  function flashToast(msg, kind) {
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.style.opacity = "1";
    clearTimeout(t._h);
    t._h = setTimeout(() => { t.style.opacity = "0"; }, 2600);
    send("toast", { message: msg, kind: kind || "" });
  }
  function notify(msg) {
    send("alert", { message: msg });
  }
  function askConfirm(message, okLabel) {
    const id = ++confirmSeq;
    return new Promise((resolve) => {
      pendingConfirms.set(id, resolve);
      send("confirm", {
        id,
        title: "保存已删除的文件",
        message,
        okLabel: okLabel || "保存",
      });
    });
  }
  function showError(msg) {
    const b = $("err-banner");
    if (!b) return;
    b.textContent = msg;
    b.style.display = msg ? "block" : "none";
    if (msg) send("error", { message: msg });
  }
  function setDiskState(cls, txt) {
    const s = $("sb-disk");
    if (s) { s.className = "st-diskstate " + cls; s.textContent = txt; }
    send("diskState", { cls, text: txt });
  }
  function curText() { return view ? view.state.doc.toString() : (buffer ? buffer.text : ""); }
  function isDirty() { return !!buffer && curText() !== buffer.savedText; }
  function realLineCount(doc) {
    const total = doc.length;
    if (total === 0) return 0;
    return doc.lines - (doc.sliceString(total - 1, total) === "\n" ? 1 : 0);
  }
  function setText(t) {
    if (!view) return;
    const iso = CM.isolateHistory ? CM.isolateHistory.of(true) : null;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: t }, annotations: iso ? [iso] : [] });
  }
  function origDocOf(v) {
    if (!CM.getOriginalDoc) return null;
    try { return CM.getOriginalDoc(v); } catch (e) { try { return CM.getOriginalDoc(v.state); } catch (e2) { return null; } }
  }
  function sideRange(doc, from, to) {
    const total = doc.length;
    const f = Math.min(Math.max(from, 0), total), t = Math.min(Math.max(to, f), total);
    let l1 = doc.lineAt(f).number, l2 = doc.lineAt(t).number;
    if (t > f && t === doc.lineAt(t).from && l2 > l1) l2 -= 1;
    return [l1, Math.max(1, Math.max(l1, l2))];
  }
  // 0-based, end-exclusive line range for a chunk side.  An empty range (pure
  // insertion/deletion) collapses to [line, line].
  function chunkLineRange(doc, from, to) {
    const total = doc.length;
    const f = Math.min(Math.max(from, 0), total), t = Math.min(Math.max(to, f), total);
    const start = doc.lineAt(f).number - 1;
    const end = t > f ? doc.lineAt(t - 1).number : start;
    return [start, end];
  }
  function baselineTextFor(v, d) {
    if (d && d.conflict) {
      if (d.index != null) return d.index;
      return d.snapshot != null ? d.snapshot : "";
    }
    if (v === "unstaged") return d && d.index != null ? d.index : "";
    return d && d.snapshot != null ? d.snapshot : "";
  }
  function lcsDiff(a, b) {
    const n = a.length, m = b.length;
    const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    const out = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) { out.push({ type: "same", text: a[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ type: "del", text: a[i] }); i++; }
      else { out.push({ type: "add", text: b[j] }); j++; }
    }
    while (i < n) { out.push({ type: "del", text: a[i] }); i++; }
    while (j < m) { out.push({ type: "add", text: b[j] }); j++; }
    return out;
  }
  function splitLines(t) {
    const x = String(t == null ? "" : t).split("\n");
    if (x.length && x[x.length - 1] === "") x.pop();
    return x;
  }
  function diffBlocks(aText, bText, maxCells) {
    const a = splitLines(aText), b = splitLines(bText);
    if (a.length * b.length > (maxCells == null ? 3000000 : maxCells)) return null;
    const ops = lcsDiff(a, b);
    const out = []; let i = 0, pa = 0, pb = 0;
    while (i < ops.length) {
      if (ops[i].type === "same") { pa++; pb++; i++; continue; }
      const a1 = pa, b1 = pb;
      while (i < ops.length && ops[i].type !== "same") { if (ops[i].type === "del") pa++; else pb++; i++; }
      out.push({ a1: a1, a2: pa, b1: b1, b2: pb });
    }
    return out;
  }
  function sideHit(s1, s2, k1, k2) {
    if (s1 < s2 && k1 < k2) return s1 < k2 && k1 < s2;
    if (s1 === s2 && k1 === k2) return s1 === k1;
    if (s1 === s2) return k1 <= s1 <= k2;
    return s1 <= k1 <= s2;
  }
  function rangesHit(blocks, l1, l2, side) {
    const k1 = l1 - 1, k2 = l2;
    for (const r of blocks || []) {
      if (side === "a" ? sideHit(r.a1, r.a2, k1, k2) : sideHit(r.b1, r.b2, k1, k2)) return true;
    }
    return false;
  }
  function computeStageInfo() {
    const index = cur && cur.index != null ? cur.index : "";
    const head = cur && cur.snapshot != null ? cur.snapshot : "";
    return { u: diffBlocks(index, curText()), s: diffBlocks(head, index), head, index };
  }
  const setStageInfo = CM.StateEffect.define({});
  const stageInfoField = CM.StateField.define({
    create: () => ({ u: null, s: null, head: "", index: "" }),
    update(v, tr) { for (const e of tr.effects) if (e.is(setStageInfo)) return e.value; return v; },
  });
  function scheduleStageSets(delay) {
    if (stageTimer) clearTimeout(stageTimer);
    stageTimer = setTimeout(flushStageSets, delay == null ? 500 : delay);
  }
  function flushStageSets() {
    if (stageTimer) { clearTimeout(stageTimer); stageTimer = null; }
    if (!view || !cur || diffView === "staged") return;
    view.dispatch({ effects: [setStageInfo.of(computeStageInfo())] });
  }
  function findChunkAt(state, pos) {
    try {
      const g = CM.getChunks(state);
      if (g && g.chunks) return g.chunks.find(c => c.fromB <= pos && c.endB >= pos) || null;
    } catch (e) {}
    return null;
  }
  function scrollToFirstChange() {
    if (!autoReveal || !view) return;
    try {
      const g = CM.getChunks ? CM.getChunks(view.state) : null;
      const chunks = (g && g.chunks) || [];
      if (!chunks.length) return;
      let pos = Infinity;
      for (const c of chunks) {
        const from = typeof c.fromB === "number" ? c.fromB : 0;
        const to = typeof c.toB === "number" ? c.toB : from;
        pos = Math.min(pos, from, to);
      }
      if (!Number.isFinite(pos)) return;
      pos = Math.max(0, Math.min(pos, view.state.doc.length));
      const line = view.state.doc.lineAt(pos);
      view.dispatch({ selection: { anchor: line.from } });
      const block = view.lineBlockAt(line.from);
      const scroller = view.scrollDOM;
      const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      // Slightly above the middle: the change line sits around 35% down the viewport.
      const anchor = scroller.clientHeight * 0.35;
      const target = block.top + block.height / 2 - anchor;
      scroller.scrollTop = Math.max(0, Math.min(target, maxTop));
    } catch (e) {}
  }
  let revealTimer = 0;
  function scrollToFirstChangeSoon() {
    if (!autoReveal) return;
    if (revealTimer) { clearTimeout(revealTimer); revealTimer = 0; }
    const run = () => {
      scrollToFirstChange();
      // CodeMirror may not have measured the full scroll height on the first pass
      // (especially with the bottom reveal padding); settle it once more shortly after.
      revealTimer = setTimeout(() => {
        revealTimer = 0;
        if (autoReveal) scrollToFirstChange();
      }, 120);
    };
    if (window.requestAnimationFrame) requestAnimationFrame(run);
    else setTimeout(run, 0);
  }

  function makeEditExtensions() {
    return window.GitEditorCore.extensions(CM, {
      onSave: () => { saveNow(); },
    });
  }

  function buildActionGutter() {
    if (!CM.GutterMarker || !CM.getChunks || !CM.rejectChunk) return [];
    const conflict = !!(cur && cur.conflict);
    const revertTitle = () => conflict
      ? "回退这一小块到冲突基线"
      : (diffView === "unstaged"
        ? "丢弃这处改动，回退到暂存版本（只动这一小块）"
        : "回退这一处改动到 git 快照（只动这一小块）");
    class ActMark extends CM.GutterMarker {
      constructor(from, btns) { super(); this.from = from; this.btns = btns; }
      eq(o) { return o instanceof ActMark && o.from === this.from && o.btns === this.btns; }
      toDOM(view) {
        const wrap = document.createElement("div");
        wrap.className = "cm-acts";
        const addBtn = (cls, txt, title, fn) => {
          const b = document.createElement("button");
          b.className = cls; b.title = title; b.textContent = txt;
          b.onmousedown = (e) => { e.preventDefault(); fn(); };
          wrap.appendChild(b);
        };
        for (const c of this.btns) {
          if (c === "r") addBtn("cm-revert-btn", "↶", revertTitle(), () => CM.rejectChunk(view, this.from));
          else if (c === "s") addBtn("cm-stage-btn", "＋", "暂存这一处改动（只动这一小块，写进暂存区，未 commit）", () => stageBlock(view, this.from));
          else if (c === "u") addBtn("cm-unstage-btn", "−", "取消暂存这一处改动（退回未暂存）", () => unstageBlock(view, this.from));
        }
        return wrap;
      }
    }
    return [CM.gutter({
      class: "cm-gutter-revert",
      markers: (view) => {
        const builder = new CM.RangeSetBuilder();
        let chunks = [];
        try { const g = CM.getChunks(view.state); chunks = (g && g.chunks) ? g.chunks : []; } catch (e) { chunks = []; }
        const info = (view.state.field(stageInfoField, false)) || null;
        const u = info ? info.u : null;
        const s = info ? info.s : null;
        for (const { from, to } of view.visibleRanges) {
          for (let pos = from; pos <= to; ) {
            const line = view.state.doc.lineAt(pos);
            const c = chunks.find(c => c.fromB < line.to && c.toB > line.from);
            if (c) {
              let btns;
              if (conflict) btns = readonly ? "" : "r";
              else if (diffView === "staged") btns = "u";
              else if (diffView === "unstaged") btns = readonly ? "s" : "rs";
              else if (u === null && s === null) btns = readonly ? "" : "rsu";
              else {
                const [b1, b2] = sideRange(view.state.doc, c.fromB, c.toB);
                const showU = rangesHit(u, b1, b2, "b");
                let showS = false;
                const orig = origDocOf(view);
                if (orig && s) {
                  if (diffView === "unstaged") showS = rangesHit(s, b1, b2, "b");
                  else {
                    const [a1, a2] = sideRange(orig, c.fromA, c.toA);
                    showS = rangesHit(s, a1, a2, "a");
                  }
                }
                btns = "r" + (showU ? "s" : "") + (showS ? "u" : "");
                if (!showU && !showS) btns = "";
              }
              builder.add(line.from, line.from, new ActMark(line.from, btns));
            }
            pos = line.to + 1;
          }
        }
        return builder.finish();
      }
    })];
  }

  function stageBlock(view, pos) {
    if (!cur || !view) return;
    const c = findChunkAt(view.state, pos);
    if (!c) { flashToast("这一处没有可暂存的改动"); return; }
    const doIt = async () => {
      const info = computeStageInfo();
      const [b1, b2] = chunkLineRange(view.state.doc, c.fromB, c.toB);
      let block = (info.u || []).find((r) => sideHit(r.b1, r.b2, b1, b2));
      if (!block && diffView === "unstaged") {
        const orig = origDocOf(view) || view.state.doc;
        const [a1, a2] = chunkLineRange(orig, c.fromA, c.toA);
        block = { a1, a2, b1, b2 };
      }
      if (!block) { flashToast("这一处没有可暂存的改动"); return; }
      try {
        const r = await post("/api/git-block", {
          repo, path: cur.path, action: "stage",
          base_from: block.a1, base_to: block.a2,
          other_from: block.b1, other_to: block.b2,
          n_lines: realLineCount(view.state.doc), text: curText(),
        });
        if (r.index_sha) lastGit.index[cur.path] = r.index_sha;
        if (r.work_sha && lastStat) { lastStat.sha = r.work_sha; if (buffer) buffer.diskSha = r.work_sha; }
        await refreshBaselines();
        flashToast("已暂存这一处改动（未 commit）");
        send("changed");
      } catch (e) { flashToast("暂存失败：" + e.message); }
    };
    if (isDirty()) saveNow().then((ok) => { if (ok) doIt(); else flashToast("这一处改动未保存，已中止暂存"); });
    else doIt();
  }
  function unstageBlock(view, pos) {
    if (!cur || !view) return;
    const c = findChunkAt(view.state, pos);
    if (!c) { flashToast("这一处没有已暂存的内容可取消"); return; }
    const info = computeStageInfo();
    const orig = origDocOf(view) || view.state.doc;
    let block = null;
    if (diffView === "unstaged") {
      const [b1, b2] = chunkLineRange(view.state.doc, c.fromB, c.toB);
      block = (info.s || []).find((r) => sideHit(r.b1, r.b2, b1, b2));
    } else {
      const [a1, a2] = chunkLineRange(orig, c.fromA, c.toA);
      block = (info.s || []).find((r) => sideHit(r.a1, r.a2, a1, a2));
    }
    if (!block && diffView === "staged") {
      const [a1, a2] = chunkLineRange(orig, c.fromA, c.toA);
      const [b1, b2] = chunkLineRange(view.state.doc, c.fromB, c.toB);
      block = { a1, a2, b1, b2 };
    }
    if (!block) { flashToast("这一处没有可暂存的改动"); return; }
    post("/api/git-block", {
      repo, path: cur.path, action: "unstage",
      base_from: block.a1, base_to: block.a2,
      other_from: block.b1, other_to: block.b2,
      n_lines: realLineCount(view.state.doc),
    }).then(async (r) => {
      lastGit.index[cur.path] = r.index_sha;
      if (r.work_sha && lastStat) { lastStat.sha = r.work_sha; if (buffer) buffer.diskSha = r.work_sha; }
      await refreshBaselines();
      if (diffView === "staged") applyDiffView();
      else flashToast("已取消这一处暂存");
      send("changed");
    }).catch((e) => flashToast("取消暂存失败：" + e.message));
  }

  function swapBaseline(newText) {
    if (!view || !CM.updateOriginalDoc) return false;
    try {
      const oldOrig = origDocOf(view);
      if (!oldOrig) return false;
      if (oldOrig.toString() === newText) return true;
      const tmp = CM.EditorState.create({ doc: oldOrig });
      const cs = tmp.update({ changes: { from: 0, to: oldOrig.length, insert: newText } }).changes;
      view.dispatch({ effects: CM.updateOriginalDoc.of({ doc: cs.apply(oldOrig), changes: cs }) });
      return true;
    } catch (e) { return false; }
  }

  function deletedFileDecorations() {
    const lineDeco = CM.Decoration.line({ class: "cm-deletedFileLine" });
    const textDeco = CM.Decoration.mark({ class: "cm-deletedFileText" });
    return CM.ViewPlugin.fromClass(class {
      constructor(v) { this.decorations = this.build(v); }
      update(u) { if (u.docChanged) this.decorations = this.build(u.view); }
      build(v) {
        const b = new CM.RangeSetBuilder();
        const doc = v.state.doc;
        for (let i = 1; i <= doc.lines; i++) {
          const line = doc.line(i);
          if (i === doc.lines && line.length === 0 && doc.length > 0) continue;
          b.add(line.from, line.from, lineDeco);
          if (line.length) b.add(line.from, line.to, textDeco);
        }
        return b.finish();
      }
    }, { decorations: (v) => v.decorations });
  }

  function rebuildEditor() {
    if (!CM || !CM.EditorView) { host.innerHTML = "CM missing"; return; }
    if (view) { view.destroy(); view = null; }
    host.innerHTML = "";
    const t = buffer ? buffer.text : "";
    host.classList.remove("dv-all", "dv-unstaged", "dv-staged");
    host.classList.add("dv-" + diffView);
    host.classList.toggle("deleted-file", !!deletedFile);
    const snapshot = deletedFile ? t : baselineTextFor(diffView, cur);
    const mergeExt = CM.unifiedMergeView({
      original: snapshot, gutter: true, highlightChanges: true, mergeControls: false, allowInlineDiffs: false,
      diffConfig: (window.CM && window.CM.customMergeDiff) ? { override: window.CM.customMergeDiff } : undefined,
    });
    const updateExt = CM.ViewPlugin.fromClass(class {
      update(u) {
        if (u.docChanged) {
          if (buffer) buffer.text = u.state.doc.toString();
          markDirty();
          scheduleStageSets(500);
        }
        if (u.selectionSet) updateStatusBar();
      }
    });
    const ext = [makeEditExtensions()];
    if (readonly) ext.push(CM.EditorState.readOnly.of(true), CM.EditorView.editable.of(false));
    if (deletedFile) ext.push(deletedFileDecorations());
    else ext.push(mergeExt, stageInfoField, ...buildActionGutter());
    ext.push(updateExt);
    view = new CM.EditorView({
      state: CM.EditorState.create({ doc: t, extensions: ext }),
      parent: host,
    });
    window.GitEditorCore.installCopy(view, CM);
    if (!deletedFile) view.dispatch({ effects: [setStageInfo.of(computeStageInfo())] });
    view.focus();
    markDirty();
    updateStatusBar();
  }

  function buildNewEditor() {
    if (!CM || !CM.EditorView) { host.innerHTML = "CM missing"; return; }
    if (view) { view.destroy(); view = null; }
    host.innerHTML = "";
    host.classList.remove("dv-all", "dv-unstaged", "dv-staged");
    host.classList.add("dv-all");
    const updateExt = CM.ViewPlugin.fromClass(class {
      update(u) {
        if (u.docChanged) {
          if (buffer) buffer.text = u.state.doc.toString();
          markDirty();
          scheduleDraft();
        }
        if (u.selectionSet) updateStatusBar();
      }
    });
    view = new CM.EditorView({
      state: CM.EditorState.create({
        doc: buffer ? buffer.text : "",
        extensions: [makeEditExtensions(), updateExt],
      }),
      parent: host,
    });
    window.GitEditorCore.installCopy(view, CM);
    view.focus();
    markDirty();
    updateStatusBar();
  }

  function renderStagedPreview() {
    if (!cur) return;
    const indexText = cur.index != null ? cur.index : "";
    const headText = cur.snapshot != null ? cur.snapshot : "";
    if (view) { view.destroy(); view = null; }
    host.innerHTML = "";
    if (indexText === "" && headText === "") {
      host.innerHTML = "<div class='hint' style='padding:20px'>暂存区里还没有这个文件的内容</div>";
      return;
    }
    const ext = [
      makeEditExtensions(),
      CM.unifiedMergeView({
        original: headText, gutter: true, highlightChanges: true, mergeControls: false, allowInlineDiffs: false,
        diffConfig: (window.CM && window.CM.customMergeDiff) ? { override: window.CM.customMergeDiff } : undefined,
      }),
      CM.EditorState.readOnly.of(true),
      CM.EditorView.editable.of(false),
      stageInfoField,
      ...(cur && cur.conflict ? [] : buildActionGutter()),
    ];
    view = new CM.EditorView({ state: CM.EditorState.create({ doc: indexText, extensions: ext }), parent: host });
    window.GitEditorCore.installCopy(view, CM);
    updateStatusBar();
  }

  function applyDiffView() {
    stagedPreview = diffView === "staged";
    host.classList.remove("dv-all", "dv-unstaged", "dv-staged");
    host.classList.add("dv-" + diffView);
    const sd = $("sb-dv");
    if (sd) {
      if (deletedFile && !stagedPreview) {
        sd.style.display = "";
        sd.textContent = "删除差异 · 整文件";
      } else if (readonly && !stagedPreview) {
        sd.style.display = "";
        sd.textContent = "只读差异 · ＋ 暂存这一处";
      } else {
        sd.style.display = stagedPreview ? "" : "none";
        sd.textContent = stagedPreview ? "暂存差异（暂存区 ↔ HEAD）" : "";
      }
    }
    const sc = $("sb-shortcuts");
    if (sc) sc.style.display = readonly ? "none" : "";
    if (stagedPreview) { renderStagedPreview(); return; }
    if (deletedFile) { rebuildEditor(); return; }
    if (!view) { rebuildEditor(); return; }
    if (!swapBaseline(baselineTextFor(diffView, cur))) rebuildEditor();
    flushStageSets();
    updateStatusBar();
  }
  function setDiffView(v) {
    if (newFile) return;
    if (!["all", "unstaged", "staged"].includes(v) || v === diffView || !cur) return;
    diffView = v;
    applyDiffView();
    send("diffView", { view: diffView });
  }

  function checkGitDrift(git) {
    if (!git || typeof git.head !== "string" || !git.index || !(cur.path in git.index)) return false;
    const headChanged = lastGit.head !== git.head;
    const idxChanged = lastGit.index[cur.path] !== git.index[cur.path];
    if (!headChanged && !idxChanged) return false;
    lastGit.head = git.head;
    lastGit.index[cur.path] = git.index[cur.path];
    refreshBaselines();
    return true;
  }

  async function refreshBaselines() {
    if (!cur || baselineInflight || newFile || !cur.path) return;
    baselineInflight = true;
    const my = ++switchToken;
    try {
      const r = await post("/api/baselines", { repo, docs: [cur.path] });
      if (my !== switchToken || !cur || !r.baselines) return;
      const bl = r.baselines[cur.path];
      if (!bl || bl.error) return;
      baselines[cur.path] = bl;
      if (bl.head !== undefined) cur.snapshot = bl.head == null ? "" : normText(bl.head);
      if (bl.index !== undefined) cur.index = bl.index == null ? "" : normText(bl.index);
      cur.conflict = !!bl.conflict;
      if (bl.head_sha != null) lastGit.head = bl.head_sha;
      lastGit.index[cur.path] = bl.index_sha ?? null;
      if (deletedFile) {
        if (stagedPreview) applyDiffView();
        return;
      }
      if (stagedPreview) { applyDiffView(); return; }
      if (view) {
        if (!swapBaseline(baselineTextFor(diffView, cur))) rebuildEditor();
        flushStageSets();
      }
    } finally { baselineInflight = false; }
  }

  function scheduleDraft() {
    if (!newFile || !buffer) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      if (newFile && buffer) send("draft", { text: buffer.text });
    }, 350);
  }

  let dirtyUI = false;
  function markDirty() {
    const now = isDirty();
    if (dirtyUI !== now) {
      dirtyUI = now;
      send("dirty", { dirty: now });
    }
    const d = $("sb-dirty");
    if (d) d.style.display = now ? "" : "none";
  }
  function updateStatusBar() {
    if (!view) return;
    const pos = view.state.selection.main.head;
    const line = view.state.doc.lineAt(pos);
    const col = pos - line.from + 1;
    $("sb-pos").textContent = "行 " + line.number + " : 列 " + col;
    $("sb-cnt").textContent = view.state.doc.length + " 字符";
    send("caret", { line: line.number, col });
  }

  function showConflict() {
    const b = $("conf-banner");
    if (b) b.style.display = "block";
    document.body.classList.add("conflict-open");
    setDiskState("", "磁盘已变 · 需处理");
    send("conflict", { on: true });
  }
  function hideConflict() {
    const b = $("conf-banner");
    if (b) b.style.display = "none";
    document.body.classList.remove("conflict-open");
    send("conflict", { on: false });
  }

  async function readDisk() {
    const r = await get(`/api/file?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(cur.path)}`);
    return typeof r.text === "string" ? normText(r.text) : null;
  }
  async function statNow() {
    const r = await post("/api/stat", { repo, docs: [cur.path] });
    return r.stats ? r.stats[cur.path] : null;
  }

  function doSave(preStat) {
    if (!cur || !view || !buffer) return Promise.resolve(false);
    if (newFile) {
      send("saveAs", { text: curText() });
      return Promise.resolve(false);
    }
    if (curText() === buffer.savedText) return Promise.resolve(false);
    const text = curText();
    const check = preStat ? Promise.resolve(preStat) : statNow();
    return check.then((st) => {
      if (!deletedFile && st && st.sha == null && !st.error) {
        notify("磁盘上的文件已被删除/移动，不能保存。");
        return false;
      }
      const ready = deletedFile
        ? askConfirm(
            deletedSource === "head"
              ? "这个文件已删除，且删除已进入暂存区。保存会在原路径重建文件，但暂存区里的删除记录仍会保留，需要你之后自行取消暂存或重新暂存。"
              : "这个文件在工作区已删除，暂存区里还有它。保存会在原路径重建文件；内容与暂存版本相同则删除记录消失，不同则变成修改。",
            "保存并重建",
          )
        : Promise.resolve(true);
      return ready.then((ok) => {
        if (!ok) return false;
        return post("/api/save", { repo, path: cur.path, text: withEol(text) }).then((r) => {
          const wasDeleted = deletedFile;
          deletedFile = false;
          deletedSource = "";
          buffer.savedText = text;
          buffer.diskSha = r.sha;
          lastStat = { sha: r.sha, size: r.size, mtime_ns: r.mtime_ns };
          markDirty();
          hideConflict();
          setDiskState("synced", "已同步");
          send("saved", { path: cur.path });
          if (wasDeleted) {
            if (view) { view.destroy(); view = null; }
            applyDiffView();
            startStatWatch();
            refreshBaselines();
            send("toast", { message: "已按原路径重建文件", kind: "" });
          }
          return true;
        }).catch((e) => {
          showError("保存失败：" + e.message);
          return false;
        });
      });
    });
  }
  function saveNow() {
    if (!cur || !view || !buffer) return Promise.resolve(false);
    if (newFile) {
      send("saveAs", { text: curText() });
      return Promise.resolve(false);
    }
    if (!isDirty()) return Promise.resolve(false);
    if (deletedFile) return doSave(null);
    return statNow().then((st) => {
      if (st && st.sha == null && !st.error) { notify("磁盘上的文件已被删除/移动，不能保存。"); return false; }
      if (st && st.sha && buffer.diskSha && st.sha !== buffer.diskSha) { showConflict(); return false; }
      return doSave(st);
    });
  }

  async function pollDisk() {
    if (!cur || !view || composing || newFile || deletedFile || !cur.path || !activeTab) return;
    try {
      const r = await post("/api/stat", { repo, docs: [cur.path] });
      if (!r.stats) return;
      checkGitDrift(r.git);
      lastStat = r.stats[cur.path];
      if (diffView === "staged") { setDiskState("synced", "只读预览 · 磁盘同步暂停"); return; }
      const st = lastStat;
      if (!st || !buffer) return;
      if (st.error) { setDiskState("", "读取磁盘出错"); return; }
      if (st.sha == null) {
        if (curText() !== buffer.savedText) { showConflict(); return; }
        setDiskState("", "文件已被删除/移动");
        return;
      }
      if (st.sha === buffer.diskSha) { setDiskState("synced", "已同步"); return; }
      if (curText() !== buffer.savedText) { showConflict(); return; }
      const t = await readDisk();
      if (t == null || !cur) return;
      buffer.text = t;
      buffer.savedText = t;
      buffer.diskSha = st.sha;
      setText(t);
      markDirty();
      setDiskState("synced", "已同步");
      flashToast("磁盘上的文件已被外部修改，已自动加载最新内容");
    } catch (e) { /* network hiccup: keep editing */ }
  }

  function startStatWatch() {
    if (statTimer) clearInterval(statTimer);
    statTimer = setInterval(pollDisk, 1500);
    window.addEventListener("focus", pollDisk);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) pollDisk(); });
  }

  function loadNew(text) {
    path = "";
    eol = "\n";
    cur = { path: "", label: "未命名", snapshot: "", index: "", newFile: true };
    buffer = { text: normText(text || ""), savedText: "", diskSha: null };
    lastStat = null;
    lastGit = { head: null, index: {} };
    newFile = true;
    deletedFile = false;
    deletedSource = "";
    buildNewEditor();
    setDiskState("", "新文件 · 未保存");
    send("loaded", { path: "", newFile: true });
  }

  function adoptPath(nextPath, text, sha) {
    path = nextPath;
    newFile = false;
    deletedFile = false;
    deletedSource = "";
    clearTimeout(draftTimer);
    draftTimer = null;
    cur = { path: nextPath, label: nextPath, snapshot: "", index: "", newFile: false };
    const saved = normText(text || "");
    buffer.savedText = saved;
    if (buffer.text !== saved) buffer.text = curText();
    buffer.diskSha = sha || null;
    lastStat = sha ? { sha } : null;
    lastGit = { head: null, index: { [nextPath]: null } };
    startStatWatch();
    setDiskState("synced", "已保存");
    markDirty();
    send("saved", { path: nextPath });
    send("loaded", { path: nextPath });
  }

  async function load() {
    try {
      showError("");
      const r = await get(`/api/file?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`);
      deletedFile = !!r.deleted;
      deletedSource = r.source || "";
      if (r.binary) {
        host.innerHTML = `<div class='hint' style='padding:20px'>${deletedFile
          ? "工作区已删除；显示的是 Git 里的快照，二进制/超大文件只读。"
          : "二进制/超大文件，只读；可在左侧文件树右键整文件暂存。"}</div>`;
        send("binary", { path, deleted: deletedFile });
        return;
      }
      const rawText = r.text;
      eol = detectEol(rawText);
      const text = normText(rawText);
      const bl = await post("/api/baselines", { repo, docs: [path] });
      const b = bl.baselines && bl.baselines[path] ? bl.baselines[path] : {};
      cur = { path, label: path, snapshot: b.head == null ? "" : normText(b.head), index: b.index == null ? "" : normText(b.index), conflict: !!b.conflict };
      baselines[path] = b;
      buffer = { text, savedText: text, diskSha: r.sha };
      lastStat = deletedFile ? null : { sha: r.sha, size: r.size, mtime_ns: r.mtime_ns };
      lastGit = { head: b.head_sha || null, index: { [path]: b.index_sha ?? null } };
      applyDiffView();
      if (autoReveal) scrollToFirstChangeSoon();
      if (readonly) setDiskState("", "只读");
      else if (deletedFile) setDiskState("warn", "工作区已删除 · 整文件删除差异");
      else { setDiskState("synced", "已同步"); startStatWatch(); }
      if (deletedFile) {
        send("toast", {
          message: "工作区已删除，整文件按删除差异标红；编辑后保存会确认并重建文件",
          kind: "",
        });
      }
      send("loaded", { path, binary: false, deleted: deletedFile });
    } catch (e) {
      showError("打开文件失败：" + e.message);
      host.innerHTML = "<div class='hint' style='padding:20px'>打开失败</div>";
      send("error", { message: e.message });
    }
  }

  // conflict actions
  $("conf-reload").onclick = async () => {
    const t = await readDisk();
    if (t == null) { notify("读取磁盘失败"); return; }
    buffer.text = t; buffer.savedText = t; buffer.diskSha = lastStat ? lastStat.sha : null;
    setText(t); markDirty(); hideConflict(); setDiskState("synced", "已同步");
    flashToast("已重新加载磁盘上的版本：未保存的修改已丢弃");
  };
  $("conf-overwrite").onclick = () => doSave().then((ok) => { if (ok) hideConflict(); });
  $("conf-compare").onclick = async () => {
    const diskText = await readDisk();
    if (diskText == null) { notify("读取磁盘失败"); return; }
    send("compare", { path: cur.path, oldText: diskText, newText: curText() });
  };

  document.addEventListener("compositionstart", () => { composing = true; });
  document.addEventListener("compositionend", () => { composing = false; });
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === "p" && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      send("shortcut", { name: "quickOpen" });
    } else if (key === "f" && e.shiftKey) {
      e.preventDefault();
      send("shortcut", { name: "search" });
    } else if (key === "g" && !e.shiftKey) {
      e.preventDefault();
      send("shortcut", { name: "gotoLine" });
    }
  }, true);

  window.addEventListener("message", (ev) => {
    const msg = ev.data || {};
    if (msg.source !== "git-web-parent") return;
    if (msg.type === "confirmResult") {
      const resolve = pendingConfirms.get(msg.id);
      if (resolve) { pendingConfirms.delete(msg.id); resolve(!!msg.ok); }
      return;
    }
    if (msg.type === "init") {
      applyTheme(msg.theme);
      repo = msg.repo;
      readonly = !!msg.readonly;
      autoReveal = !!msg.autoReveal;
      if (msg.view && ["all", "unstaged", "staged"].includes(msg.view)) diffView = msg.view;
      if (msg.newFile) { loadNew(msg.text || ""); return; }
      path = msg.path;
      newFile = false;
      load();
    } else if (msg.type === "setTheme") {
      applyTheme(msg.theme);
    } else if (msg.type === "setAutoReveal") {
      autoReveal = !!msg.autoReveal;
      if (msg.revealNow) scrollToFirstChangeSoon();
    } else if (msg.type === "setActive") {
      activeTab = !!msg.active;
      if (activeTab) pollDisk();
    } else if (msg.type === "setDiffView") {
      setDiffView(msg.view);
    } else if (msg.type === "save") {
      saveNow();
    } else if (msg.type === "saveNow") {
      saveNow().then((ok) => send("saveResult", { id: msg.id, ok: !!ok }));
    } else if (msg.type === "adoptPath") {
      adoptPath(msg.path, msg.text, msg.sha);
    } else if (msg.type === "goto") {
      if (!view) return;
      const lines = view.state.doc.lines;
      const lineNo = Math.max(1, Math.min(Number(msg.line) || 1, lines));
      const line = view.state.doc.line(lineNo);
      const col = Math.max(1, Number(msg.column) || 1);
      const pos = Math.min(line.to, line.from + col - 1);
      view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
      view.focus();
    } else if (msg.type === "refresh") {
      refreshBaselines();
    } else if (msg.type === "destroy") {
      if (statTimer) clearInterval(statTimer);
      clearTimeout(draftTimer);
      for (const resolve of pendingConfirms.values()) resolve(false);
      pendingConfirms.clear();
      if (view) { view.destroy(); view = null; }
    }
  });

  // context menu inside the editor (avoid the browser-native menu)
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (!window.GitCtx) return;
    const v = view;
    if (!v) { GitCtx.menu(e, [{ label: "全选", run: () => {} }]); return; }
    const ranges = v.state.selection.ranges.filter((r) => !r.empty);
    const selected = ranges.map((r) => v.state.sliceDoc(r.from, r.to)).join("\n");
    const copyText = window.GitEditorCore ? window.GitEditorCore.copySelection(v, CM) : selected;
    const replaceRanges = (text, onlySelected) => {
      const ranges = v.state.selection.ranges.filter((r) => !onlySelected || !r.empty);
      if (!ranges.length) return;
      v.dispatch({
        changes: ranges.map((r) => ({ from: r.from, to: r.to, insert: text })),
        selection: { anchor: ranges[0].from + text.length },
      });
      v.focus();
    };
    const items = [
      { label: "复制", disabled: !selected, run: () => GitCtx.copy(copyText) },
    ];
    if (!readonly) {
      items.push(
        { label: "剪切", disabled: !selected, run: () => { GitCtx.copy(selected); replaceRanges("", true); } },
        { label: "粘贴", run: async () => {
          try { replaceRanges(await navigator.clipboard.readText(), false); } catch (err) {}
        } },
      );
    }
    if (selected) {
      items.push(
        null,
        { label: "选下一处相同文本", run: () => { if (CM.selectNextOccurrence) CM.selectNextOccurrence(v); v.focus(); } },
        { label: "全选相同文本", run: () => { window.GitEditorCore.selectAllOccurrences(v); v.focus(); } },
      );
    }
    items.push(
      null,
      { label: "全选", run: () => { v.dispatch({ selection: { anchor: 0, head: v.state.doc.length } }); v.focus(); } },
    );
    if (!readonly) items.push(null, { label: "保存", run: () => saveNow() });
    GitCtx.menu(e, items);
  });

  // small debug/QA hook (same-origin iframe only)
  window.__gitweb = {
    getView: () => view,
    getPath: () => cur?.path,
    getDiff: () => diffView,
    save: () => saveNow(),
    setDiff: (v) => setDiffView(v),
  };

  window.GitEditorCore.bindCopyControls(document, () => view, CM);
  window.GitEditorCore.bindFontSizeControl(document);

  // parent waits for this before sending init
  send("ready", { path: "" });
})();
