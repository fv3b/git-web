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
  let lastGit = { head: null, index: {} };
  let baselines = {};
  let switchToken = 0;
  let diffView = "all";
  let stagedPreview = false;
  let workState = null;
  const comparison = new CM.Compartment();
  const editModes = ["all", "unstaged", "plain", "staged", "history"];
  let historyBase = "";
  let statTimer = null;
  const actions = window.GitLineActions;
  let actionBusy = false;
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
    const opts = { method, headers: {}, cache: "no-store" };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    if ((url === "/api/drafts" || url === "/api/edit-session") && body?.action !== "list" &&
        body?.op !== "load" && new Blob([opts.body]).size < 60000) opts.keepalive = true;
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({
      ok: false, error: `编辑器接口 ${url.split("?")[0]} ${res.ok ? "返回了无法解析的数据" : "请求失败"}（HTTP ${res.status}）`,
    }));
    if (!res.ok || !data.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { code: data.code });
    return data;
  }
  const get = (url) => request("GET", url);
  const post = (url, body) => request("POST", url, body);
  // The vendored bundle exports the history extension, including its StateField.
  const historyField = CM.history().find(x => x instanceof CM.StateField && x.spec.toJSON);
  const fields = {history:historyField};
  const sessionId = crypto.randomUUID();
  let resumed, position, sessionTimer, sessionEnded = false, sessionDirty = false;
  let sessionQueue = Promise.resolve(), requestedSession, lastDraftId = "";
  const sessionKey = () => "git-web.undo:" + JSON.stringify([repo, path || shared?.snapshot().ref.id]);
  function historyDraft() {
    return newFile || buffer.text !== buffer.savedText ? shared?.snapshot().ref.id || "" : "";
  }
  async function resumeSession() {
    if (!repo || readonly || !historyField || !buffer || deletedFile) return;
    try {
      const key = sessionKey();
      const sid = requestedSession || sessionStorage.getItem(key) || "";
      const result = await post("/api/edit-session", {repo, path, sid, op:"load", text:buffer.text, draft:historyDraft()});
      resumed = result.state;
      if (result.state && requestedSession) sessionStorage.setItem(key, requestedSession);
    } catch (e) { console.warn("编辑历史未恢复", e); }
  }
  function editorState(doc, extensions) {
    if (resumed) {
      const data = resumed;
      resumed = null;
      try {
        const state = CM.EditorState.fromJSON({...data, doc}, {extensions}, fields);
        position = data.scroll;
        return state;
      } catch (e) { console.warn("跳过不兼容的编辑历史", e); }
    }
    return CM.EditorState.create({doc, extensions});
  }
  function restorePosition() {
    if (!position || !view || stagedPreview) return;
    const v = view, target = position;
    requestAnimationFrame(() => {
      if (position !== target || view !== v || !v.scrollDOM.clientHeight) return;
      v.scrollDOM.scrollTo(target.left, target.top);
      position = null;
    });
  }
  function scheduleSession() {
    if (!repo || readonly || stagedPreview || sessionEnded) return;
    sessionDirty = true;
    clearTimeout(sessionTimer);
    sessionTimer = setTimeout(() => flushSession(), 400);
  }
  function flushSession(op = "save") {
    if (!repo || readonly || sessionEnded || !buffer || !view || !historyField) return sessionQueue;
    if (op === "save" && !sessionDirty) return sessionQueue;
    clearTimeout(sessionTimer);
    sessionDirty = false;
    if (op !== "save") {
      sessionEnded = true;
      try { sessionStorage.removeItem(sessionKey()); } catch {}
    }
    try {
      const state = stagedPreview ? workState?.state : view.state;
      if (!state || (newFile && !buffer.text && op === "save")) return sessionQueue;
      const payload = {repo, path, op, sid:sessionId, draft:historyDraft(), text:state.doc.toString()};
      lastDraftId = payload.draft;
      if (op === "save") {
        try { sessionStorage.setItem(sessionKey(), sessionId); } catch {}
      }
      if (op !== "discard") {
        const {selection, history} = state.toJSON(fields);
        history.done = history.done.slice(-500);
        history.undone = history.undone.slice(-500);
        const scroll = position || {top:view.scrollDOM.scrollTop, left:view.scrollDOM.scrollLeft};
        payload.state = {selection, history, scroll, mode:diffView};
        while (new Blob([JSON.stringify(payload.state)]).size > 10*1024**2) {
          for (const stack of [history.done, history.undone]) stack.splice(0, Math.ceil(stack.length/2));
          if (!history.done.length && !history.undone.length) break;
        }
      }
      const write = () => post("/api/edit-session", payload);
      const task = sessionQueue.then(write);
      sessionQueue = task.catch(e => {
        sessionDirty = true;
        send("toast", {message:"编辑历史未同步：" + e.message, kind:"err"});
      });
    } catch (e) { console.warn("跳过无法保存的编辑历史", e); }
    return sessionQueue;
  }
  window.finishSession = discard => flushSession(discard || newFile ? "discard" : "close");
  document.addEventListener("scroll", e => {
    if (e.target === view?.scrollDOM && !position && view.scrollDOM.clientHeight) scheduleSession();
  }, true);
  const origins = window.createLineSource({
    getView: () => view,
    request: data => post("/api/line-source", {repo, path, ...data}),
    history: options => parent.openFileHistory(repo, path, window.fileHistorySource, null, options),
    error: message => flashToast(message, "error"),
  });

  function flashToast(msg, kind) {
    if (window.parent !== window) {
      send("toast", { message: msg, kind: kind || "" });
      return;
    }
    const t = $("toast");
    if (!t) return;
    t.textContent = msg;
    t.style.opacity = "1";
    clearTimeout(t._h);
    t._h = setTimeout(() => { t.style.opacity = "0"; }, 2600);
  }
  function notify(msg) {
    send("alert", { message: msg });
  }
  function askConfirm(message, okLabel, title = "保存已删除的文件") {
    const id = ++confirmSeq;
    return new Promise((resolve) => {
      pendingConfirms.set(id, resolve);
      send("confirm", {
        id,
        title,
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
  function curText() { return buffer ? buffer.text : ""; }
  function isDirty() { return !!pending || (!!buffer && curText() !== buffer.savedText); }
  function setText(t) {
    if (!view) return;
    const old = view.state.doc.toString();
    if (old === t) return;
    // Keep unchanged lines in place so CodeMirror can map the selection,
    // scroll anchor and undo history through an external file update.
    const changes = CM.customMergeDiff(old, t).map(c => ({
      from: c.fromA, to: c.toA, insert: t.slice(c.fromB, c.toB),
    }));
    view.dispatch({ changes, annotations: CM.isolateHistory.of("full") });
  }
  function origDocOf(v) {
    if (!CM.getOriginalDoc) return null;
    try { return CM.getOriginalDoc(v); } catch (e) { try { return CM.getOriginalDoc(v.state); } catch (e2) { return null; } }
  }
  function baselineTextFor(v, d) {
    if (v === "history") return historyBase;
    if (d && d.conflict) {
      if (d.index != null) return d.index;
      return d.snapshot != null ? d.snapshot : "";
    }
    if (v === "unstaged") return d && d.index != null ? d.index : "";
    return d && d.snapshot != null ? d.snapshot : "";
  }
  function changes() {
    return view ? CM.getChunks(view.state)?.chunks || [] : [];
  }
  let lastCount = "";
  function reportChanges() {
    const chunks = changes();
    const current = chunks.length ? actions.locate(chunks, view.state.selection.main.head).current + 1 : 0;
    const key = current + "/" + chunks.length;
    if (key === lastCount) return;
    lastCount = key;
    send("changes", { current, total: chunks.length });
  }
  function jumpChange(direction) {
    const chunks = changes();
    if (!chunks.length) return;
    const at = actions.locate(chunks, view.state.selection.main.head);
    const c = chunks[direction === "first" ? 0 : at[direction]];
    if (!c) return;
    const anchor = Math.min(c.fromB, view.state.doc.length);
    view.dispatch({ selection: { anchor }, effects: CM.EditorView.scrollIntoView(anchor, { y: "center" }) });
    if (direction === "first") {
      const scroller = view.scrollDOM;
      requestAnimationFrame(() => {
        if (view?.scrollDOM === scroller && view.state.selection.main.head === anchor) {
          scroller.scrollTop = Math.max(0, view.lineBlockAt(anchor).top - scroller.clientHeight * 0.35);
        }
      });
    }
    if (direction !== "first") view.focus();
  }
  function scrollToFirstChangeSoon() {
    const state = view?.state;
    requestAnimationFrame(() => {
      if (autoReveal && state === view?.state) jumpChange("first");
    });
  }

  function makeEditExtensions() {
    let stationaryHistory = null;
    return [window.GitEditorCore.extensions(CM, {
      onSave: () => { saveNow(); },
    }), CM.EditorView.scrollHandler.of((v, range) => {
      // An undo of an external edit can leave a distant caret untouched.
      // Only suppress the implicit scroll for that exact history update.
      if (stationaryHistory !== v.state || range.head !== v.state.selection.main.head) return false;
      stationaryHistory = null;
      return true;
    }), CM.EditorView.updateListener.of(u => {
      if (u.docChanged || u.selectionSet) scheduleSession();
      if (u.docChanged) queueMicrotask(() => enableNativeUndo(u.view));
      const before = u.startState.selection.main;
      stationaryHistory = u.docChanged && u.transactions.some(t => t.isUserEvent("undo") || t.isUserEvent("redo")) &&
        !u.changes.touchesRange(before.from, before.to) &&
        before.map(u.changes).eq(u.state.selection.main) ? u.state : null;
      if (u.docChanged || u.selectionSet || CM.getChunks(u.startState)?.chunks !== CM.getChunks(u.state)?.chunks) reportChanges();
    })];
  }

  const actionNames = { stage: "暂存", unstage: "取消暂存", revert: "回退" };
  const refreshActions = CM.StateEffect.define({});
  let currentModel = null;
  function modelFor(state) {
    const m = currentModel;
    if (m && m.doc === state.doc && m.head === cur.snapshot && m.index === cur.index &&
        m.mode === diffView && m.conflict === cur.conflict) return m;
    const model = actions.model(state, diffView, cur.snapshot, cur.index, cur.conflict);
    currentModel = model;
    return model;
  }

  function confirmRange(action, change, target, expand) {
    const dialog = $("range-preview");
    $("range-note").textContent = change.manual ? "未自动套用改动。请在下方直接编辑当前暂存区全文，确认后仅更新暂存区。" : change.newline
      ? "单独处理会把两行拼在一起。确认后将一并处理下方显示的换行和相邻改动。↵ 表示末尾有换行。"
      : change.block ? "本次替换涉及多行。请核对整个范围；只改其中一行时，可取消后选中该行操作。"
      : expand ? "请核对暂存区将发生的变化，必要时直接编辑下方全文。"
      : "无法自动确定对应行。请核对将被替换的原文及替换结果。";
    if(change.hiddenEdit) $("range-note").textContent="实际改动与当前选区展示的不同。请核对暂存区将被替换的内容。" +
      (change.newline ? $("range-note").textContent : "");
    if(change.partialMove) $("range-note").textContent="另有未选中的增删。若这是移动，只处理一端可能重复或遗漏内容。"+
      (change.hiddenEdit || change.newline ? $("range-note").textContent : "");
    $("range-title").textContent = `${actionNames[action]} · ${action==="revert"?"编辑器":"暂存区"}` +
      (change.count ? `共 ${change.count} 处，请核对下方全文差异` : `第 ${change.line} 行`);
    for (const key of ["before","after"]) {
      const el = $("range-"+key);
      el.textContent = change[key].replace(/\n$/, "");
      el.classList.toggle("has-lf",change[key].endsWith("\n"));
    }
    const full=$("range-full"), apply=$("range-apply");
    const label=change.manual?"写入暂存区":(change.newline ? "一并" : "确认") + actionNames[action];
    apply.textContent=label;
    full.hidden=action==="revert";
    let editor;
    full.ontoggle=()=>{
      if(!full.open || !dialog.open || editor || full.hidden)return;
      editor=actions.resultEditor($("range-editor"),target,change.line,false,text=>{
        apply.textContent=text===target.after?label:"写入编辑后的暂存结果";
        $("range-fragment").hidden=!!change.count || change.manual || text!==target.after;
      });
    };
    dialog.returnValue = "";
    $("range-fragment").hidden=!!change.manual || !!change.count;
    dialog.showModal();
    full.open=!!expand;
    return new Promise(resolve => dialog.addEventListener("close", () => {
      const result=editor?.state.doc.toString() ?? target.after;
      editor?.destroy();
      full.ontoggle=null;
      full.open=false;
      resolve(dialog.returnValue==="apply"?result:null);
    }, {once:true}));
  }
  let indexHistory=actions.historyFor("",""),indexUndo=indexHistory.undo,indexRedo=indexHistory.redo;
  function bindHistory(){
    indexHistory=(window.parent.GitLineActions || actions).historyFor(repo,path);
    indexUndo=indexHistory.undo;
    indexRedo=indexHistory.redo;
    showIndexHistory();
  }
  function showIndexHistory(){
    $("index-history").hidden=!indexUndo.length && !indexRedo.length;
    $("index-undo").disabled=actionBusy || !indexUndo.length;
    $("index-redo").disabled=actionBusy || !indexRedo.length;
  }
  async function restoreIndex(from,to){
    if(actionBusy || !from.length || !cur) return;
    actionBusy=true;
    showIndexHistory();
    try{
      const res=await post("/api/index-restore",{repo,path:cur.path,history:from.at(-1)});
      from.pop();
      to.push(res.history);
      send("changed");
      await refreshBaselines();
      flashToast(from===indexUndo?"已撤销暂存区修改":"已重做暂存区修改");
    }catch(e){
      if(e.code==="stale_history") indexUndo.length=indexRedo.length=0;
      flashToast(e.message,"err");
      refreshBaselines().catch(()=>{});
    }finally{
      actionBusy=false;
      showIndexHistory();
    }
  }
  $("index-undo").onclick=()=>restoreIndex(indexUndo,indexRedo);
  $("index-redo").onclick=()=>restoreIndex(indexRedo,indexUndo);
  async function runAction(model, action, ranges, clickedLine, expand=false, parts) {
    if (actionBusy) return flashToast("正在更新暂存区，请稍候");
    const valid = () => view && model.doc === view.state.doc && model.mode === diffView &&
      model.head === cur.snapshot && model.index === cur.index && model.conflict === cur.conflict;
    if (!valid()) return flashToast("内容已变化，请重新选择");
    let preview;
    if (!ranges && expand && action!=="revert") {
      preview={manual:true,line:(clickedLine??0)+1,before:"",after:""};
    } else if (!model.safe(action, ranges)) {
      preview = model.preview(action,ranges);
      if (!preview && expand && action!=="revert") preview={manual:true,line:(clickedLine??0)+1,before:"",after:""};
      if (!preview) return flashToast("无法确认所选行，未执行。请选完整改动，或通过「⋯」编辑暂存结果。", "err");
      if (preview.ranges) {
        ranges = preview.ranges;
        if (!model.safe(action,ranges)) return flashToast("换行范围无法确认，未执行操作", "err");
      }
    }
    const target=preview?.manual ? {before:model.index??"",after:model.index??""}:model.target(action,ranges);
    const hiddenEdit=!preview?.manual && model.needsReview(action,ranges,parts);
    const partialMove=!preview?.manual && model.partialMove(action,ranges);
    if(partialMove && action!=="revert") expand=true;
    if(hiddenEdit && ranges.length>1) expand=true;
    const block=ranges?.length===1 && ranges[0].a2>ranges[0].a1 && ranges[0].b2>ranges[0].b1 &&
      ranges[0].a2-ranges[0].a1!==ranges[0].b2-ranges[0].b1;
    if((expand || block || hiddenEdit || partialMove) && !preview){
      const r=ranges[0], stage=action==="stage";
      const i=stage?r.a1:r.b1, j=stage?r.a2:r.b2;
      preview={block,line:i+1,before:actions.rows(target.before).slice(i,j).join(""),
        after:actions.rows(target.after).slice(i,i+(stage?r.b2-r.b1:r.a2-r.a1)).join("")};
    }
    if(hiddenEdit) preview.hiddenEdit=true;
    if(partialMove) preview.partialMove=true;
    if(preview && ranges?.length>1) {
      if(action==="revert") {
        preview.before=target.before;
        preview.after=target.after;
        preview.line=1;
      } else preview.count=ranges.length;
    }
    const result=preview ? await confirmRange(action,preview,target,expand) : target.after;
    if(result===null)return;
    if(!valid() || actionBusy)return flashToast("内容已变化，请重新选择");
    if(result===target.before)return flashToast("内容没有变化，未执行操作");
    if (action === "revert") {
      if (!readonly && !stagedPreview) actions.revert(view, ranges, clickedLine);
      return;
    }
    actionBusy = true;
    try {
      if (action === "stage" && result===target.after && isDirty() && !await saveNow()) return flashToast("未保存，已中止暂存");
      if (!valid()) return flashToast("内容已变化，请重新选择");
      const edited=result!==target.after;
      // An explicit index edit is a full replacement against the same
      // verified snapshot. It never changes the editor's working text.
      const response=await post("/api/git-block", {
        repo, path: cur.path, ...actions.indexRequest(action,ranges,target,result,model.head,
          baselines[cur.path]?.index_sha,model.doc.toString()),
      });
      indexHistory.record(response.history);
      try {
        await refreshBaselines();
        flashToast(edited?"已更新暂存区":"已" + actionNames[action] + " · " + ranges.length + " 处");
      } catch {
        flashToast("已" + actionNames[action] + "，但显示未更新，请刷新");
      }
      send("changed");
    } catch (e) {
      const reason = e.message === "缺少 path/行号/n_lines"
        ? "git-web 后台版本过旧，请重新运行启动脚本后重试" : e.message;
      flashToast(actionNames[action] + "失败：" + reason, "err");
      refreshBaselines().catch(() => {});
    } finally { actionBusy = false; showIndexHistory(); }
  }

  function selectionItems(v, deleted, block) {
    if (v !== view || !CM.getChunks(v.state) || newFile || (deletedFile && !stagedPreview) ||
        (stagedPreview && cur.conflict)) return [];
    const model = modelFor(v.state);
    const spans = deleted ? [deleted] : v.state.selection.ranges.filter(r => !r.empty)
      .map(r => actions.lineRange(v.state.doc, r.from, r.to));
    if (block && !spans.some(([a, b]) => a < block.b2 && b > block.b1)) return [];
    const parts = actions.selected(model.selectable, spans, deleted ? "a" : "b");
    if (!parts) return [{ label: "此替换无法拆分，请选完整改动块", disabled: true }];
    if (!parts.length) return [];
    const items = [];
    for (const [action, ranges] of Object.entries(model.plan(parts))) {
      if (readonly && action === "revert") continue;
      if (!ranges) {
        items.push({ label: action === "stage" ? "请切到「对比暂存区」操作" : "请在「查看已暂存改动」中操作", disabled: true });
      } else if (ranges.length) {
        const count = ranges.reduce((n, r) => n + (r.b2 - r.b1 || r.a2 - r.a1), 0);
        const target = action === "revert" ? "到" + revertTarget(model) : "";
        items.push({ label: `${actionNames[action]}选中改动${target}（${count} 行）`, run: () => runAction(model, action, ranges, undefined, false, parts) });
      }
    }
    return items;
  }

  function clearPreview(v) {
    v.contentDOM.querySelectorAll(".git-range").forEach(el => el.classList.remove("git-range"));
  }
  function revertTarget(model) {
    return model.conflict ? "冲突基线" : model.mode === "unstaged" ? "暂存区版本" : "当前提交版本";
  }
  function preview(v, model, r, action) {
    clearPreview(v);
    for (const el of v.contentDOM.querySelectorAll(".cm-line, .cm-deletedChunk")) {
      const n = v.state.doc.lineAt(v.posAtDOM(el)).number - 1;
      if (el.classList.contains("cm-line")) {
        if (n < r.b1 || n >= r.b2) continue;
        if (model.affects(r, action, "b", n)) el.classList.add("git-range");
      } else if (r.a1 < r.a2 && n === r.b1) {
        el.querySelectorAll(".cm-deletedLine").forEach((line, i) => {
          if (model.affects(r, action, "a", r.a1 + i)) line.classList.add("git-range");
        });
      }
    }
  }

  function buildActionGutter() {
    const plans = new WeakMap();
    let dismiss;
    class ActMark extends CM.GutterMarker {
      constructor(model, block, line) { super(); this.model = model; this.block = block; this.line = line; }
      eq(o) { return o.model === this.model && o.block === this.block && o.line === this.line; }
      toDOM(v) {
        const { model, block } = this;
        if (!plans.has(block)) plans.set(block, model.plan([block]));
        const plan = plans.get(block);
        const wrap = document.createElement("div");
        wrap.className = "cm-acts";
        const status = model.conflict ? "冲突" : plan.stage?.length && plan.unstage?.length ? "部分已暂存" :
          plan.unstage?.length ? "已暂存" : plan.stage?.length ? "未暂存" : "范围交叠";
        wrap.dataset.status = status;
        const [start, end] = block.b1 === block.b2 ? [block.a1, block.a2] : [block.b1, block.b2];
        const where = (block.b1 === block.b2 ? "原文" : "") + `第 ${start + 1}${end > start + 1 ? "–" + end : ""} 行`;
        const trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "cm-change-mark";
        trigger.tabIndex = this.line === block.b1 ? 0 : -1;
        trigger.textContent = this.line === block.b1 ? ({ "已暂存": "✓", "部分已暂存": "◩", "冲突": "!", "范围交叠": "?" }[status] || "") : "";
        trigger.title = `${where} · ${status} · 显示操作`;
        trigger.setAttribute("aria-label", trigger.title);
        wrap.appendChild(trigger);
        let leaveTimer, shownSelection;
        const open = e => {
          clearTimeout(leaveTimer);
          if (v !== view || (wrap.lastChild !== trigger && shownSelection === v.state.selection)) return;
          dismiss?.();
          dismiss = close;
          shownSelection = v.state.selection;
          const bar = document.createElement("div");
          bar.className = "cm-block-tools";
          bar.setAttribute("role", "group");
          bar.setAttribute("aria-label", where + " · " + status);
          const rect = wrap.getBoundingClientRect();
          const y = e.clientY || rect.top + 9;
          // Leave the target line readable. A transparent bridge keeps the
          // controls open while the pointer travels diagonally to them.
          const below = y < 42;
          bar.classList.toggle("below", below);
          bar.style.top = `${y + (below ? 10 : -38) - rect.top}px`;
          bar.onmousedown = ev => { if (ev.button === 0) ev.preventDefault(); };
          const add = (cls, text, title, run) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = cls;
            btn.textContent = text;
            btn.title = title;
            btn.setAttribute("aria-label", title);
            btn.onclick = run;
            bar.appendChild(btn);
            return btn;
          };
          const menu = (btn, items) => {
            const rect = btn.getBoundingClientRect();
            const box = GitCtx.menu({ clientX: rect.left, clientY: rect.bottom }, items);
            box.querySelector("button:not(:disabled)")?.focus({ preventScroll: true });
          };
          const selected = selectionItems(v, null, block);
          if (selected.length) {
            const choice = add("cm-selection-actions", "选区", "仅操作选中的改动行", () => {
              const items = selectionItems(v, null, block);
              if (items.length) menu(choice, items);
            });
          }
          const copy = [];
          for (const [side, label] of [["a","复制修改前的内容"], ["b","复制修改后的内容"]]) {
            if (block[side + "1"] === block[side + "2"]) continue;
            const state = v.state;
            copy.push({ label, run: () => GitCtx.copy(actions.blockText(state, block, side)) });
          }
          for(const action of ["stage","unstage"]) if(plan[action]===null || plan[action]?.length) {
            copy.push({label:`预览并编辑${actionNames[action]}结果`,run:()=>runAction(model,action,plan[action],this.line,true,[block])});
          }
          const more = add("cm-block-copy", "⋯", "复制内容或编辑暂存结果", () => menu(more, copy));
          for (const [action, ranges] of Object.entries(plan)) {
            if ((readonly && action === "revert") || ranges?.length === 0) continue;
            const note = action === "revert" ? `到${revertTarget(model)}（可撤销）` : action === "unstage" ? "，保留本地修改" : "";
            const scope = plan.stage?.length && plan.unstage?.length && action !== "revert" ? "高亮部分" : where;
            const title = ranges ? `${status} · ${actionNames[action]}${scope}${note}` :
              action === "stage" ? "范围交叠，请切到「对比暂存区」操作" : "范围交叠，请在「查看已暂存改动」中操作";
            const b = add(`cm-${action}-btn`, { stage: "＋", unstage: "−", revert: "↶" }[action], title,
              () => { clearPreview(v); runAction(model, action, ranges, this.line,false,[block]); });
            b.disabled = !ranges;
            b.onmouseenter = b.onfocus = () => { if (ranges) preview(v, model, block, action); };
            b.onmouseleave = b.onblur = () => clearPreview(v);
            bar.insertBefore(b, bar.querySelector(".cm-selection-actions") || more);
          }
          wrap.appendChild(bar);
        };
        const close = () => {
          clearTimeout(leaveTimer);
          wrap.querySelector(".cm-block-tools")?.remove();
          if (dismiss === close) {
            dismiss = null;
            clearPreview(v);
          }
        };
        trigger.onmousedown = e => { if (e.button === 0) e.preventDefault(); };
        wrap.onmouseenter = trigger.onfocus = trigger.onclick = open;
        wrap.onmousemove = e => {
          if (e.target !== trigger || wrap.offsetHeight < 45) return;
          const bar = wrap.querySelector(".cm-block-tools");
          if (bar && Math.abs(e.clientY - bar.getBoundingClientRect().top) > 48) { close(); open(e); }
        };
        wrap.onmouseleave = () => {
          if (!wrap.contains(document.activeElement)) leaveTimer = setTimeout(close, 160);
        };
        wrap.onfocusout = e => { if (!wrap.contains(e.relatedTarget) && !wrap.matches(":hover")) close(); };
        wrap.onkeydown = e => {
          if (e.key === "Escape") { close(); v.focus(); }
        };
        return wrap;
      }
    }
    function mark(v, line, deletion) {
      const model = modelFor(v.state);
      const n = v.state.doc.lineAt(line.from).number - 1;
      const i = actions.locate(CM.getChunks(v.state).chunks, line.from).current;
      const r = model.visible[i];
      return r && (r.b1 === r.b2) === deletion ? new ActMark(model, r, n) : null;
    }
    return [CM.gutter({
      class: "cm-gutter-revert",
      lineMarker: (v, line) => mark(v, line, false),
      widgetMarker: (v, widget, line) => mark(v, line, true),
      lineMarkerChange: update => update.docChanged || update.transactions.some(t =>
        t.effects.some(e => e.is(refreshActions) || e.is(CM.updateOriginalDoc))),
    })];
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

  function comparisonExtensions() {
    if (diffView === "plain") return [];
    if (deletedFile) return [deletedFileDecorations()];
    return [
      CM.unifiedMergeView({
        original: baselineTextFor(diffView, cur), gutter: true, highlightChanges: true,
        mergeControls: false, allowInlineDiffs: false,
        diffConfig: CM.customMergeDiff ? { override: CM.customMergeDiff } : undefined,
      }),
      ...buildActionGutter(),
    ];
  }

  function rebuildEditor() {
    if (!CM || !CM.EditorView) { host.innerHTML = "CM missing"; return; }
    if (view) { view.destroy(); view = null; }
    host.innerHTML = "";
    const t = buffer ? buffer.text : "";
    const updateExt = CM.ViewPlugin.fromClass(class {
      update(u) {
        if (u.docChanged) {
          if (buffer) buffer.text = u.state.doc.toString();
          markDirty();
          scheduleDraft();
          clearPreview(u.view);
        }
        if (u.selectionSet) updateStatusBar();
      }
    });
    const ext = [makeEditExtensions(), origins.extension];
    if (readonly) ext.push(CM.EditorState.readOnly.of(true), CM.EditorView.editable.of(false));
    ext.push(comparison.of(comparisonExtensions()));
    ext.push(updateExt);
    view = new CM.EditorView({
      state: editorState(t, ext),
      parent: host,
    });
    window.GitEditorCore.installCopy(view, CM, selectionItems);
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
      state: editorState(buffer ? buffer.text : "", [makeEditExtensions(), updateExt]),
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
    if (indexText === headText) {
      host.innerHTML = "<div class='hint' style='padding:20px'>此文件没有已暂存的改动。返回编辑可查看本地内容。</div>";
      $("sb-pos").textContent = "";
      $("sb-cnt").textContent = "";
      reportChanges();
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
      CM.EditorView.contentAttributes.of({ tabindex: "0" }),
      ...(cur && cur.conflict ? [] : buildActionGutter()),
    ];
    view = new CM.EditorView({ state: CM.EditorState.create({ doc: indexText, extensions: ext }), parent: host });
    window.GitEditorCore.installCopy(view, CM, selectionItems);
    updateStatusBar();
  }

  function applyDiffView() {
    const wasStaged = stagedPreview;
    stagedPreview = diffView === "staged";
    showCandidates();
    host.classList.remove(...editModes.map(mode => "dv-" + mode));
    host.classList.add("dv-" + diffView);
    host.classList.toggle("deleted-file", deletedFile && !stagedPreview && diffView !== "plain");
    const sd = $("sb-dv");
    if (sd) {
      if (deletedFile && !stagedPreview) {
        sd.style.display = "";
        sd.textContent = diffView === "plain" ? "已删除文件 · 保存将重建" : "删除差异 · 整文件";
      } else if (readonly && !stagedPreview) {
        sd.style.display = "";
        sd.textContent = "只读差异 · ＋ 暂存这一处";
      } else {
        sd.style.display = "";
        sd.textContent = stagedPreview
          ? (cur.index === cur.snapshot ? "无已暂存改动" : "只读 · 暂存区与当前提交的差异")
          : "编辑本地文件";
      }
    }
    const sc = $("sb-shortcuts");
    if (sc) sc.style.display = readonly || stagedPreview ? "none" : "";
    if (stagedPreview) {
      if (!wasStaged && view) {
        position = {top:view.scrollDOM.scrollTop, left:view.scrollDOM.scrollLeft};
        workState = { state: view.state, scrollTo: view.scrollSnapshot() };
      }
      const top = wasStaged && view ? view.scrollDOM.scrollTop : 0;
      renderStagedPreview();
      if (view) view.scrollDOM.scrollTop = top;
      return;
    }
    if (wasStaged) {
      if (view) view.destroy();
      view = null;
      host.innerHTML = "";
      const saved = workState;
      workState = null;
      if (saved) {
        view = new CM.EditorView({ ...saved, parent: host });
        window.GitEditorCore.installCopy(view, CM, selectionItems);
        view.focus();
      }
    }
    if (!view || comparison.get(view.state) === undefined) {
      rebuildEditor();
    } else {
      const plain = comparison.get(view.state).length === 0;
      if (plain !== (diffView === "plain")) {
        view.dispatch({ effects: comparison.reconfigure(comparisonExtensions()) });
      } else if (!plain && !deletedFile && !swapBaseline(baselineTextFor(diffView, cur))) {
        rebuildEditor();
      }
      if (!deletedFile && diffView !== "plain") view.dispatch({ effects: refreshActions.of(null) });
      updateStatusBar();
    }
    if (wasStaged) restorePosition();
    if (wasStaged && !readonly && !deletedFile) pollDisk();
  }
  function setDiffView(v) {
    if (newFile || saving || recovery || pending?.disk !== undefined) return;
    if (!editModes.includes(v) || v === diffView) return;
    diffView = v;
    if (!cur) return;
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
    if (!cur || newFile || !cur.path) return;
    const my = ++switchToken;
    const r = await post("/api/baselines", { repo, docs: [cur.path] });
    if (my !== switchToken || !cur || !r.baselines) return;
    const bl = r.baselines[cur.path];
    if (!bl || bl.error) return;
    baselines[cur.path] = bl;
    const { snapshot, index, conflict } = cur;
    if (bl.head !== undefined) cur.snapshot = bl.head == null ? "" : normText(bl.head);
    if (bl.index !== undefined) cur.index = bl.index == null ? "" : normText(bl.index);
    cur.conflict = !!bl.conflict;
    // Only /stat supplies the commit ID. /baselines.head_sha is a file blob.
    lastGit.index[cur.path] = bl.index_sha ?? null;
    if (snapshot === cur.snapshot && index === cur.index && conflict === cur.conflict) return;
    if (stagedPreview) { applyDiffView(); return; }
    if (deletedFile || diffView === "plain" || !view) return;
    if (!swapBaseline(baselineTextFor(diffView, cur))) rebuildEditor();
    view.dispatch({ effects: refreshActions.of(null) });
  }

  let shared, candidates = [], recovery;
  function connectDrafts(name) {
    shared = window.editorDrafts({repo, path, name: name || path, post,
      warn: message => showError(message), saved: () => {
        if (lastDraftId !== historyDraft()) scheduleSession();
        send("draft", newFile ? {text:curText()} : {});
      }});
  }
  window.editorSnapshot = () => {
    if (!buffer || readonly) return undefined;
    if (newFile) return {text: buffer.text, ...shared?.snapshot()};
    if (pending?.disk !== undefined || buffer.text === buffer.savedText) return null;
    return {path, text: buffer.text, base: buffer.savedText, sha: buffer.diskSha, eol, ...shared?.snapshot()};
  };
  window.flushDraft = () => {
    const history = flushSession();
    if (!shared || pending || !buffer || !view || saving || recovery) return history;
    const snapshot = window.editorSnapshot();
    return Promise.all([history, shared.write(newFile && !snapshot?.text ? null : snapshot)]);
  };
  window.discardDraft = () => {
    clearTimeout(draftTimer);
    return shared?.clear(true);
  };
  window.addEventListener("pagehide", window.flushDraft);
  document.addEventListener("visibilitychange", () => { if (document.hidden) window.flushDraft(); });
  function scheduleDraft() {
    if (readonly || !buffer) return;
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      send("draft", newFile ? { text: buffer.text } : {});
      window.flushDraft();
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
    reportChanges();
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
    return !r.deleted && typeof r.text === "string" ? r : null;
  }
  function applyDiskFile(file) {
    const text = normText(file.text);
    setText(text);
    eol = detectEol(file.text);
    buffer.text = buffer.savedText = text;
    buffer.diskSha = file.sha;
    markDirty();
    hideConflict();
    setDiskState("synced", "已同步");
  }
  async function statNow() {
    const r = await post("/api/stat", { repo, docs: [cur.path] });
    return r.stats ? r.stats[cur.path] : null;
  }

  let pending, draftStore, saving = false;
  const review = SaveReview.review({
    persist: () => draftStore(pending),
    confirm: () => recovery ? applyRecovery() : checkAndWrite(),
    refresh: () => previewLatest(),
    later: () => {
      if (!recovery) return pauseReview();
      recovery = null;
      host.inert = false;
      view.focus();
    },
  });
  function showCandidates() {
    $("draft-banner").style.display = candidates.length && !pending && !stagedPreview ? "block" : "none";
    $("draft-label").textContent = `${candidates.length} 份未合并草稿`;
    $("draft-list").replaceChildren(...candidates.map((d,i) =>
      new Option(`${new Date(d.updated).toLocaleString()} · ${d.text.length} 字符 · ${d.id.slice(0,5)}`, i)));
  }
  async function mergeText(base, mine, disk) {
    const {result, conflicts} = await post("/api/text-merge", {base, mine, disk});
    return {result, conflicts};
  }
  let previewing = false;
  async function previewDraft(d) {
    if (!d || pending || recovery || saving || stagedPreview || previewing) return;
    const mine = curText();
    previewing = true;
    try {
      const merged = await mergeText(d.base, mine, d.text);
      if (pending || recovery || saving || stagedPreview || !candidates.includes(d) || mine !== curText()) {
        return flashToast("内容已变化，请重新预览草稿");
      }
      recovery = {recover:true, source:d, base:d.base, mine, disk:d.text, ...merged};
      host.inert = true;
      review.open(recovery, path);
    } catch (e) { showError(e.message); }
    finally { previewing = false; }
  }
  async function applyRecovery() {
    const {source, result} = recovery;
    // A changed disk version interrupted an existing draft. Continue that
    // draft's own history, then record the merge as one isolated edit.
    const resumeSource = !isDirty() && source.sha !== buffer.diskSha && result !== curText();
    if (resumeSource) {
      try {
        const loaded = await post("/api/edit-session", {repo, path, op:"load", draft:source.id, text:source.text});
        if (recovery?.source !== source) return;
        resumed = loaded.state;
      } catch { /* The source text remains usable without its history. */ }
      if (recovery?.source !== source) return;
    }
    review.close();
    recovery = null;
    host.inert = false;
    candidates = candidates.filter(d => d !== source);
    if (result !== curText()) shared.consume(source);
    else if (result !== source.text) candidates.push(source);
    showCandidates();
    if (resumeSource) {
      buffer.text = source.text;
      rebuildEditor();
      restorePosition();
      scheduleSession();
    }
    setText(result);
    markDirty();
    await window.flushDraft();
    view.focus();
    flashToast(candidates.includes(source) ? "保留当前内容，原草稿仍可查看" : "已应用到编辑器，磁盘文件未修改");
  }
  $("draft-review").onclick = () => previewDraft(candidates[$("draft-list").selectedIndex]);
  $("draft-discard").onclick = async () => {
    const d = candidates[$("draft-list").selectedIndex];
    if (!d || !await askConfirm("丢弃这份草稿？磁盘文件不会改变。", "丢弃草稿", "丢弃草稿")) return;
    try {
      await shared.discard(d);
      candidates = candidates.filter(x => x !== d);
      showCandidates();
    } catch (e) { showError(e.message); }
  };
  function pauseReview() {
    showConflict();
    $("conf-banner").querySelector("b").textContent = "待确认保存 · 草稿已保留，请在合并结果中继续编辑。";
    $("conf-review").textContent = "继续审阅";
    setDiskState("warn", "待确认保存");
  }
  function openReview() {
    host.inert = true;
    review.open(pending, cur.path);
  }
  async function previewLatest() {
    const file = await readDisk();
    if (!file) throw Error("文件已删除或无法读取，请先检查磁盘。草稿已保留。");
    const again = pending.disk !== undefined;
    if (again && pending.sha === file.sha) { openReview(); return false; }
    const base = again ? pending.disk : pending.base;
    const mine = pending.result, disk = normText(file.text);
    const next = { base, mine, disk, sha: file.sha, again, eol: detectEol(file.text), shared:pending.shared,
      ...await mergeText(base, mine, disk) };
    await draftStore(next);
    pending = next;
    openReview();
    return false;
  }
  async function checkAndWrite() {
    const { result, sha } = pending;
    // A click always gets its own disk read. The server checks again after
    // preparing the temporary file, immediately before replacing the target.
    const st = await statNow();
    if (!st || st.error) throw Error("无法确认磁盘版本，未写入文件");
    if (st.sha !== sha) return previewLatest();
    const text = result.replace(/\n/g, pending.eol);
    let r;
    try {
      r = await post("/api/save", { repo, path: cur.path, text, expectedSha: sha });
    } catch (e) {
      if (e.code === "disk_changed") return previewLatest();
      throw e;
    }
    review.close();
    const wasDeleted = deletedFile;
    deletedFile = false;
    deletedSource = "";
    pending = null;
    showCandidates();
    applyDiskFile({ text, sha: r.sha });
    $("conf-banner").querySelector("b").textContent = "磁盘上的文件刚被外部修改";
    $("conf-review").textContent = "审阅并保存";
    if (wasDeleted) {
      view.destroy();
      view = null;
      applyDiffView();
      startStatWatch();
      refreshBaselines();
    }
    try { await draftStore(null); }
    catch (e) { showError("已写入文件，但草稿未清理：" + e.message); }
    await shared?.clear();
    sessionDirty = true;
    await flushSession();
    send("saved", { path: cur.path });
    host.inert = false;
    view?.focus();
    return true;
  }
  async function saveNow() {
    if (stagedPreview || readonly || !cur || !view || !buffer || saving || $("review").open) return false;
    if (newFile) { send("saveAs", { text: curText() }); return false; }
    if (!isDirty()) return false;
    saving = true;
    host.inert = true;
    try {
      showError("");
      draftStore ||= SaveReview.store([repo, cur.path]);
      if (pending?.disk !== undefined) {
        openReview();
        const st = await statNow();
        if (!st || st.error || st.sha !== pending.sha) review.changed();
        return false;
      }
      const draft = { base: buffer.savedText, result: curText(), eol, shared:shared?.snapshot(),
        sha: deletedFile ? null : buffer.diskSha };
      await draftStore(draft);
      pending = draft;
      if (deletedFile && !await askConfirm("文件已删除，保存将在原路径重建文件，暂存区保持不变。", "保存并重建")) {
        await draftStore(null);
        pending = null;
        return false;
      }
      return await checkAndWrite();
    } catch (e) {
      showError("保存未完成：" + e.message);
      return false;
    } finally {
      saving = false;
      host.inert = pending?.disk !== undefined;
      if (!host.inert && !stagedPreview) view?.focus();
    }
  }

  async function pollDisk() {
    if (!cur || (!view && !stagedPreview) || composing || recovery || newFile || deletedFile || !cur.path || !activeTab) return;
    try {
      const r = await post("/api/stat", { repo, docs: [cur.path] });
      if (!r.stats) return;
      if (!actionBusy) checkGitDrift(r.git);
      if (diffView === "staged") { setDiskState("synced", "只读预览 · 磁盘同步暂停"); return; }
      const st = r.stats[cur.path];
      if (!st || !buffer) return;
      if (pending || saving) {
        if (pending?.disk !== undefined && (st.error || st.sha !== pending.sha)) review.changed();
        return;
      }
      if (st.error) { setDiskState("", "读取磁盘出错"); return; }
      if (st.sha == null) {
        if (curText() !== buffer.savedText) { showConflict(); return; }
        setDiskState("", "文件已被删除/移动");
        return;
      }
      if (st.sha === buffer.diskSha) { if (document.body.classList.contains("conflict-open")) hideConflict(); setDiskState("synced", "已同步"); return; }
      if (curText() !== buffer.savedText) { showConflict(); return; }
      const previousSha = buffer.diskSha;
      const file = await readDisk();
      if (!cur || stagedPreview || recovery || isDirty() || buffer.diskSha !== previousSha) return;
      if (!file) { setDiskState("warn", "无法加载本地正文"); return; }
      applyDiskFile(file);
      flashToast("磁盘上的文件已被外部修改，已自动加载最新内容");
    } catch (e) { setDiskState("warn", "无法确认磁盘版本"); }
  }

  function startStatWatch() {
    if (statTimer) clearInterval(statTimer);
    statTimer = setInterval(pollDisk, 1500);
    window.addEventListener("focus", pollDisk);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) pollDisk(); });
  }

  async function loadNew(text, restoring, name) {
    path = "";
    if (repo) {
      connectDrafts(name);
      if (restoring) shared.resume(restoring);
    }
    eol = "\n";
    cur = { path: "", label: "未命名", snapshot: "", index: "", newFile: true };
    buffer = { text: normText(text || ""), savedText: "", diskSha: null };
    lastGit = { head: null, index: {} };
    newFile = true;
    deletedFile = false;
    deletedSource = "";
    await resumeSession();
    buildNewEditor();
    restorePosition();
    if (text && !restoring) scheduleDraft();
    setDiskState("", "新文件 · 未保存");
    send("loaded", { path: "", newFile: true });
  }

  function adoptPath(nextPath, text, sha) {
    shared?.clear(true);
    path = nextPath;
    bindHistory();
    connectDrafts();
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
    scheduleSession();
    lastGit = { head: null, index: { [nextPath]: null } };
    startStatWatch();
    setDiskState("synced", "已保存");
    markDirty();
    if (isDirty()) scheduleDraft();
    send("saved", { path: nextPath });
    send("loaded", { path: nextPath });
  }

  async function load(restoring) {
    try {
      showError("");
      const r = await get(`/api/file?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent(path)}`);
      deletedFile = !!r.deleted;
      deletedSource = r.source || "";
      if (r.binary) {
        host.innerHTML = `<div class='hint' style='padding:20px'>${deletedFile
          ? "工作区已删除；显示的是 Git 里的快照，二进制/超大文件只读。"
          : "二进制/超大文件，只读；可在 Git 管理页暂存。"}</div>`;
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
      if (!readonly) {
        connectDrafts();
        if (restoring) shared.resume(restoring);
        try {
          const rows = await shared.list();
          const match = rows.find(d => d.text === restoring?.text && d.base === restoring?.base &&
            (!restoring.ref?.id || restoring.ref.id === d.id));
          if (match && !restoring.ref?.revision) {
            restoring.ref = {id:match.id, revision:match.revision};
            shared.resume(restoring);
          }
          const consumed = restoring?.merged || [];
          candidates = rows.filter(d => d.text !== text && d.text !== restoring?.text &&
            !consumed.some(c => c.id === d.id && c.revision === d.revision));
          if (!restoring && candidates.length === 1 && candidates[0].sha === r.sha && !deletedFile) {
            restoring = candidates.pop();
            shared.resume(restoring);
          }
        } catch (e) { showError("跨浏览器草稿读取失败：" + e.message); }
        draftStore = SaveReview.store([repo, path]);
        try {
          pending = await draftStore();
          if (pending) {
            if (pending.shared) shared.resume({...pending.shared, text:pending.mine ?? pending.result});
            candidates = candidates.filter(d => d.text !== (pending.mine ?? pending.result));
            if (diffView === "staged") diffView = "unstaged";
            buffer.text = pending.mine ?? pending.result;
            buffer.savedText = pending.base;
            buffer.diskSha = pending.sha;
            eol = pending.eol;
          }
        } catch (e) { showError("读取待保存草稿失败：" + e.message); }
      }
      lastGit = { head: null, index: { [path]: b.index_sha ?? null } };
      if (!readonly && restoring?.path === path) {
        if (pending) {
          if (restoring.text !== (pending.mine ?? pending.result)) {
            send("recovered", {text: restoring.text});
          }
        } else if (restoring.text !== text && (restoring.sha !== r.sha || deletedFile)) {
          if (!shared.snapshot().ref.revision) {
            shared.resume({...restoring, text:undefined});
            await shared.write(restoring);
          }
          candidates.unshift({...restoring, ...shared.snapshot().ref, updated:restoring.updated || Date.now()});
          connectDrafts();
          send("dirty", {dirty:false});
        } else if (restoring.text !== text) {
          buffer = {text: restoring.text, savedText: restoring.base, diskSha: restoring.sha};
          eol = restoring.eol;
        } else send("dirty", {dirty:false});
      }
      await resumeSession();
      bindHistory();
      applyDiffView();
      if (position) restorePosition();
      else if (autoReveal && !resumed) scrollToFirstChangeSoon();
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
      showCandidates();
      if (!pending && !isDirty() && !deletedFile && (candidates.length === 1 || restoring && candidates.length)) previewDraft(candidates[0]);
      if (!pending && isDirty() && buffer.diskSha !== r.sha) showConflict();
      if (pending?.disk !== undefined) {
        pauseReview();
        openReview();
        if (deletedFile || pending.sha !== r.sha) review.changed();
      } else if (pending) {
        if (!deletedFile && pending.sha !== r.sha) await previewLatest();
        else setDiskState("warn", "已恢复草稿 · 请重新保存");
      }
    } catch (e) {
      showError("打开文件失败：" + e.message);
      host.innerHTML = "<div class='hint' style='padding:20px'>打开失败</div>";
      send("error", { message: e.message });
    }
  }

  // conflict actions
  $("conf-review").onclick = saveNow;
  $("conf-compare").onclick = async () => {
    const file = await readDisk();
    if (!file) { notify("读取磁盘失败"); return; }
    send("compare", { path: cur.path, oldText: normText(file.text), newText: curText() });
  };

  document.addEventListener("compositionstart", () => { composing = true; });
  document.addEventListener("compositionend", () => {
    composing = false;
    if (view?.hasFocus) setTimeout(() => enableNativeUndo(view), 30);
  });
  function runHistory(redo) {
    if (!view || readonly || stagedPreview || host.inert || saving) return;
    const command = CM.historyKeymap.find(b => b.key === (redo ? "Mod-y" : "Mod-z"));
    command?.run(view);
    view.focus();
  }
  $("sb-undo").onclick = () => runHistory(false);
  $("sb-redo").onclick = () => runHistory(true);
  // Some embedded hosts consume keydown but still forward keyup or native history events.
  let historyKey = "";
  // Hosts may issue Blink's Undo command without dispatching a key. Blink
  // won't send beforeinput until there is a native edit in this document.
  let undoTarget, priming = false;
  document.addEventListener("focusin", e => {
    if (!priming && view?.contentDOM === e.target && historyField) {
      const h = view.state.field(historyField, false);
      if (h?.done.length || h?.undone.length) setTimeout(() => enableNativeUndo(view), 0);
    }
  });
  function enableNativeUndo(v) {
    if (priming || !v || v !== view || !v.hasFocus || v.composing || composing || readonly || stagedPreview ||
        host.inert || !document.queryCommandSupported("insertText")) return;
    const needRedo = historyField && v.state.field(historyField, false)?.undone.length;
    if (document.queryCommandEnabled("undo") && (!needRedo || document.queryCommandEnabled("redo"))) return;
    if (!undoTarget) {
      undoTarget = document.createElement("span");
      undoTarget.contentEditable = "true";
      undoTarget.tabIndex = -1;
      undoTarget.style.cssText = "position:fixed;left:-100px;top:0;opacity:0;pointer-events:none";
      // Some hosts perform the edit directly and emit only input, moving
      // focus back to the native target. Re-arm after the command finishes.
      undoTarget.oninput = e => {
        if (priming) return;
        if (e.inputType !== "historyUndo" && e.inputType !== "historyRedo") return;
        historyKey = "native";
        runHistory(e.inputType === "historyRedo");
        setTimeout(() => enableNativeUndo(view), 0);
      };
      document.body.append(undoTarget);
    }
    priming = true;
    try {
      undoTarget.focus({preventScroll:true});
      if (document.activeElement !== undoTarget) return;
      // Two distinct native edits; undo only the second to leave both
      // commands available even when the host never sends a keyboard event.
      if (document.execCommand("insertText", false, ".") &&
          document.execCommand("insertHTML", false, ".")) document.execCommand("undo");
    } finally { v.focus(); priming = false; }
  }
  function historyShortcut(e) {
    if (!view || !view.contentDOM.contains(e.target) || e.isComposing || e.altKey ||
        !(e.ctrlKey || e.metaKey)) return "";
    const key = e.code === "KeyZ" ? "z" : e.code === "KeyY" ? "y" : e.key.toLowerCase();
    return key === "z" || key === "y" ? key : "";
  }
  window.addEventListener("blur", () => { historyKey = ""; });
  document.addEventListener("beforeinput", e => {
    if (priming) return;
    if ((view?.contentDOM.contains(e.target) || (e.target === undoTarget && view?.hasFocus)) &&
        /^history(Undo|Redo)$/.test(e.inputType)) {
      if (historyKey === "z" || historyKey === "y") {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      historyKey = "native";
      if (e.cancelable) {
        e.preventDefault();
        e.stopPropagation();
        runHistory(e.inputType === "historyRedo");
      }
    }
  }, true);
  document.addEventListener("keyup", e => {
    const key = historyShortcut(e);
    if (key && !historyKey) runHistory(key === "y" || e.shiftKey);
    if (key || ["Control", "Meta"].includes(e.key)) historyKey = "";
  }, true);
  document.addEventListener("keydown", (e) => {
    const history = historyShortcut(e);
    if (history || (e.key === "Backspace" && e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing && view?.contentDOM.contains(e.target))) {
      historyKey = history;
      e.preventDefault();
      e.stopPropagation();
      runHistory(history === "y" || e.shiftKey);
      return;
    }
    if (e.key === "F7" && !e.ctrlKey && !e.metaKey && !e.altKey && changes().length) {
      e.preventDefault();
      jumpChange(e.shiftKey ? "prev" : "next");
      return;
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    const key = e.key.toLowerCase();
    if (key === "t" && e.shiftKey && !e.altKey) {
      e.preventDefault();
      send("shortcut", {name:"reopen"});
    } else if (key === "p" && !e.shiftKey && !e.altKey) {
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
      requestedSession = msg.sessionId;
      readonly = !!msg.readonly;
      autoReveal = !!msg.autoReveal;
      if (editModes.includes(msg.view)) diffView = msg.view;
      if (msg.newFile) { loadNew(msg.text || "", msg.restoring, msg.name); return; }
      path = msg.path;
      newFile = false;
      load(msg.restoring);
    } else if (msg.type === "setTheme") {
      applyTheme(msg.theme);
    } else if (msg.type === "setAutoReveal") {
      autoReveal = !!msg.autoReveal;
      if (msg.revealNow) scrollToFirstChangeSoon();
    } else if (msg.type === "setActive") {
      activeTab = !!msg.active;
      if(activeTab && cur) showIndexHistory();
      if (activeTab) restorePosition();
      if (activeTab) pollDisk();
    } else if (msg.type === "setDiffView") {
      setDiffView(msg.view);
    } else if (msg.type === "jumpChange") {
      jumpChange(msg.direction);
    } else if (msg.type === "save") {
      saveNow();
    } else if (msg.type === "saveNow") {
      saveNow().then((ok) => send("saveResult", { id: msg.id, ok: !!ok }));
    } else if (msg.type === "adoptPath") {
      adoptPath(msg.path, msg.text, msg.sha);
    } else if (msg.type === "goto") {
      if (!view) return;
      position = null;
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

  // Preserve a selection when opening its menu, including read-only previews.
  host.addEventListener("mousedown", e => {
    if (!view || e.button !== 2 || !e.target.closest(".cm-line")) return;
    const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
    if (pos != null && view.state.selection.ranges.some(r => !r.empty && r.from <= pos && pos <= r.to)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  // context menu inside the editor (avoid the browser-native menu)
  host.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (e.target.closest(".cm-gutter-revert")) return;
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
        annotations: CM.isolateHistory.of("full"),
        userEvent: onlySelected ? "delete.cut" : "input.paste",
      });
      v.focus();
    };
    const items = [
      { label: "复制", disabled: !selected, run: () => GitCtx.copy(copyText) },
    ];
    if (!readonly && !stagedPreview) {
      items.push(
        { label: "剪切", disabled: !selected, run: async () => {
          const {doc, selection} = v.state;
          if (await GitCtx.copy(selected) && v === view && v.state.doc === doc && v.state.selection.eq(selection)) replaceRanges("", true);
        } },
        { label: "粘贴", run: async () => {
          try { replaceRanges(await navigator.clipboard.readText(), false); }
          catch { v.focus(); flashToast("浏览器未允许读取剪贴板，请按 Ctrl+V 或 ⌘V 粘贴"); }
        } },
        null,
        { label: "撤销", run: () => runHistory(false) },
        { label: "重做", run: () => runHistory(true) },
      );
    }
    if (selected) {
      const lineItems = selectionItems(v);
      if (lineItems.length) items.push(null, ...lineItems);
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
    if (window.fileHistorySource.ready() && e.target.closest(".cm-line") && !e.target.closest(".cm-deletedChunk")) {
      const range = GitEditorCore.historyRange(v, e);
      const at = v.posAtCoords({x:e.clientX, y:e.clientY}) ?? v.state.selection.main.head;
      const number = v.state.doc.lineAt(at).number;
      items.push(null, {label: "查看修改来源", run: () => origins.show(number, range)},
        {label: range.label, run: () => parent.openFileHistory(repo, path, window.fileHistorySource, range)},
        {label: "查看文件历史", run: () => parent.openFileHistory(repo, path, window.fileHistorySource)});
      if (selected.trim() && !selected.includes("\n") && selected.length <= 512) {
        items.push({label: "搜索此内容的历史", run: () =>
          parent.openFileHistory(repo, path, window.fileHistorySource, null, {term: selected})});
      }
    }
    if (!readonly && !stagedPreview) items.push(null, { label: "保存", run: () => saveNow() });
    GitCtx.menu(e, items);
  });

  // small debug/QA hook (same-origin iframe only)
  window.fileHistorySource = {
    ready: () => !!view && !!buffer && !pending && !saving && !stagedPreview && !readonly && !newFile,
    text: curText,
    toggleOrigins: origins.toggle,
    map: GitEditorCore.mapLines,
    line: () => GitEditorCore.readingLine(view),
    dirty: isDirty,
    compare(text) {
      historyBase = normText(text);
      currentModel = null;
      if (diffView === "history") applyDiffView();
      else setDiffView("history");
      view.focus();
    },
    restore(text) {
      setText(normText(text));
      view.focus();
    },
  };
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
