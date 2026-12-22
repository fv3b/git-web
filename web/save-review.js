// One outstanding save per repository/path. A second window cannot silently
// overwrite (or delete) another window's newer draft.
(() => {
  const $ = id => document.getElementById(id);
  let db;
  function store(key) {
    const remote = GitShared.store(key[0], "review:" + key[1]);
    return async value => {
      const result = await remote(value);
      if (value !== undefined || result) return result;
      const old = legacyStore(key);
      const previous = await old().catch(() => null);
      if (previous) {
        await remote(previous);
        await old(null);
      }
      return previous;
    };
  }
  function legacyStore(key) {
    let revision;
    db ||= new Promise((resolve, reject) => {
      const req = indexedDB.open("git-web.pending", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("saves");
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
    return async value => {
      const conn = await db;
      const read = value === undefined;
      const tx = conn.transaction("saves", read ? "readonly" : "readwrite", { durability: "strict" });
      const saves = tx.objectStore("saves");
      const req = saves.get(key);
      return new Promise((resolve, reject) => {
        let next;
        req.onsuccess = () => {
          const current = req.result?.revision;
          if (read) { next = current; return; }
          if (current !== revision) { tx.abort(); return; }
          if (!value) saves.delete(key);
          else {
            next = crypto.randomUUID();
            saves.put({ revision: next, value }, key);
          }
        };
        tx.oncomplete = () => { revision = next; resolve(req.result?.value); };
        tx.onabort = () => reject(tx.error || Error("其他窗口已更新此草稿，请保留当前内容并检查另一窗口"));
      });
    };
  }

  // Only disjoint ranges can be replaced independently. Never mutate rows
  // held by history; an undo must be able to separate a group again.
  function checked(rows, length) {
    const result = [];
    for (const c of rows) {
      if (!Number.isInteger(c.from) || !Number.isInteger(c.to) ||
          c.from < 0 || c.to < c.from || c.to > length) {
        // Older drafts can contain negative offsets. Keep the full text,
        // with no guessed replacement position.
        return [{from:0,to:length,start:null,mineStart:null,diskStart:null,
          manualOnly:true,invalid:true}];
      }
      let next = c;
      while (result.length && result.at(-1).to > next.from) {
        const prev = result.pop();
        next = {...prev,from:Math.min(prev.from,next.from),to:Math.max(prev.to,next.to),
          manualOnly:true,groupSize:(prev.groupSize || 1)+(next.groupSize || 1)};
      }
      result.push(next);
    }
    return result;
  }

  function review({ persist, confirm, refresh, later }) {
    const dialog = $("review"), button = $("review-confirm");
    let data, views = [], chunks, index, stale, busy, failed, serial = 0;
    const restore = CM.StateEffect.define();
    const conflicts = CM.StateField.define({
      create: () => data.conflicts,
      update(rows, tr) {
        // A grouped undo lists inverse effects newest first.
        const snapshot = tr.effects.findLast(e => e.is(restore));
        if (snapshot) return checked(snapshot.value,tr.newDoc.length);
        if (!tr.docChanged) return rows;
        return checked(rows.map(c => {
          let from = tr.changes.mapPos(c.from,-1), to = tr.changes.mapPos(c.to,1);
          let manualOnly = c.manualOnly;
          tr.changes.iterChanges((a,b,x,y,text) => {
            if (a < c.from && b > c.from || a < c.to && b > c.to) manualOnly = true;
            if (a !== b || x === y || c.from === c.to) return;
            if (a === c.from && text.line(text.lines).length === 0) from = y;
            if (a === c.to && tr.startState.doc.lineAt(a).from === a) to = x;
            else if (a === c.to && text.lines > 1) to = x + text.line(1).length + 1;
          });
          return {...c,from,to,manualOnly};
        }),tr.newDoc.length);
      },
      provide: field => CM.EditorView.decorations.from(field, rows => {
        const c = rows[0];
        return c && c.from < c.to ? CM.Decoration.set([
          CM.Decoration.mark({class:"review-current"}).range(c.from,c.to)
        ]) : CM.Decoration.none;
      })
    });
    function status(text, alert = false) {
      $("review-status").textContent = text;
      $("review-status").classList.toggle("alert", alert);
    }
    function controls() {
      const n = data.conflicts.length;
      const line = n && views[2].state.doc.lineAt(data.conflicts[0].from).number;
      const c = data.conflicts[0];
      const count = s => s ? s.split("\n").length - Number(s.endsWith("\n")) : 0;
      const scope = n && !c.manualOnly && Math.max(count(c.own),count(c.other))>1
        ? ` · 整块选择：${count(c.own)} 行 / ${count(c.other)} 行，可手动编辑` : "";
      $("review-conflicts").textContent = n ? `剩 ${n} 处冲突 · 处理结果第 ${line} 行${scope}` : "";
      if (c?.invalid) $("review-conflicts").textContent += " · 冲突位置无效，已保留全文，请手动核对全文";
      else if (c?.groupSize) $("review-conflicts").textContent += ` · 当前区域包含 ${c.groupSize} 处重叠冲突，请手动解决或撤销`;
      else if (c?.manualOnly) $("review-conflicts").textContent += " · 编辑跨越冲突边界，请手动解决或撤销";
      for (const id of ["own", "other", "manual"]) {
        $("review-" + id).hidden = !n;
        $("review-" + id).disabled = busy || (id !== "manual" && !!c?.manualOnly);
      }
      $("review-later").disabled = busy || failed;
      button.disabled = busy || !!n || failed;
      const unread = chunks.length - (data.visited?.length || 0);
      button.textContent = data.recover ? "应用到编辑器" : stale ? "查看最新变化" :
        data.again && !data.seen ? (unread > 0 ? `查看下一处新增变化（剩 ${unread} 处）` : "已查看新增变化") :
          "确认合并并保存";
      if (stale && !failed) status("磁盘又有变化，旧确认已失效。请先完成当前调整，再查看最新变化。", true);
    }
    async function saveDraft() {
      if (data.recover) {
        controls();
        status("预览中的调整尚未应用 · 不写入磁盘");
        return;
      }
      const id = ++serial;
      status("保存草稿中…");
      try {
        await persist();
        if (id !== serial) return;
        failed = false;
        status("草稿已保存 · 原文件未写入");
      } catch (e) {
        failed = true;
        status("草稿未保存：" + e.message, true);
      }
      controls();
    }
    function pane(id, doc, original, readOnly) {
      const extensions = [
        GitEditorCore.extensions(CM, { readOnly, onSave: saveDraft }),
        CM.unifiedMergeView({ original, mergeControls: false, allowInlineDiffs: false,
          diffConfig: { override: CM.customMergeDiff } }),
      ];
      if (!readOnly) extensions.push(conflicts, CM.invertedEffects.of(tr =>
        tr.docChanged || tr.effects.some(e => e.is(restore))
          ? [restore.of(tr.startState.field(conflicts))] : []
      ), CM.EditorView.updateListener.of(u => {
        const rows = u.state.field(conflicts);
        if (!u.docChanged && rows === data.conflicts) return;
        data.conflicts = rows;
        data.result = u.state.doc.toString();
        controls();
        saveDraft();
      }));
      return new CM.EditorView({ parent: $("review-" + id), doc, extensions });
    }
    function jump(i, conflict) {
      index = (i + chunks.length) % (chunks.length || 1);
      const h = chunks[index];
      if (data.again && h && !conflict && !data.seen) {
        data.visited ||= [];
        if (!data.visited.includes(index)) data.visited.push(index);
        controls();
      }
      $("review-info").textContent = h ? `${data.recover ? "草稿改动" : "外部变化"} ${index + 1}/${chunks.length}` : "版本指纹变化，请检查换行符";
      const scroll = (v, p) => v.dispatch({ effects: CM.EditorView.scrollIntoView(
        Math.min(p, v.state.doc.length), { y: "center" }) });
      const map = (v, p) => {
        let delta = 0;
        for (const c of CM.getChunks(v.state).chunks) {
          if (p < c.fromA) break;
          if (p < c.toA) return c.fromB;
          delta = c.toB - c.toA;
        }
        return p + delta;
      };
      if (conflict && [conflict.start,conflict.mineStart,conflict.diskStart].includes(null)) {
        $("review-info").textContent = "上方定位不完整，请核对下方冲突";
        if (conflict.mineStart != null) scroll(views[0],conflict.mineStart);
        if (conflict.diskStart != null) scroll(views[1],conflict.diskStart);
        scroll(views[2],conflict.from);
        return;
      }
      const p = conflict?.start ?? h?.fromA ?? 0;
      const own = conflict?.mineStart ?? map(views[0], p);
      scroll(views[0], own);
      scroll(views[1], conflict ? (conflict.diskStart ?? map(views[1], p)) : h?.fromB ?? 0);
      scroll(views[2], conflict?.from ?? map(views[2], own));
    }
    function focusConflict() {
      const c = data.conflicts[0];
      if (!c) return;
      jump(Math.max(0, chunks.findIndex(h => h.fromA >= c.start || h.toA > c.start)), c);
      views[2].dispatch({ selection: { anchor: c.from }, scrollIntoView: true });
      views[2].focus();
    }
    function resolve(replace) {
      const [c,...rest] = data.conflicts, v = views[2];
      if (!c || busy || (replace && c.manualOnly)) return;
      const current = v.state.sliceDoc(c.from,c.to);
      let insert = replace ? c[replace] : current;
      const doc = v.state.doc;
      const left = doc.lineAt(c.from), right = doc.lineAt(c.to);
      const changed = current !== insert;
      // A former EOF can now have a suffix. Keep the neighbouring text
      // outside the splice, and require consent for any new separator.
      const before = changed && left.from < c.from && (insert.length > 0 || c.to < doc.length);
      const after = changed && insert.length > 0 && !insert.endsWith("\n") && c.to < doc.length;
      if (before) insert = "\n" + insert;
      if (after) insert += "\n";
      if (before || after || (current !== c.own && changed)) {
        const box = $("review-overwrite");
        box.querySelector("b").textContent = before || after
          ? "直接替换会拼接两行。确认后将按预览替换并保留行间换行（↵）。"
          : "将覆盖手动编辑的内容";
        const prefix = before ? v.state.sliceDoc(left.from,c.from) : "";
        const suffix = after || before ? v.state.sliceDoc(c.to,Math.min(doc.length,right.to+1)) : "";
        box.querySelectorAll("pre").forEach((el,i) => {
          const text = prefix + (i ? insert : current) + suffix;
          el.textContent = text ? text.replace(/\n/g, "↵\n") : "（空）";
        });
        box.querySelector("form").onsubmit = event => {
          event.preventDefault();
          box.close();
          if (event.submitter?.value === "apply") apply();
        };
        box.showModal();
        return;
      }
      apply();
      function apply() {
        if (views[2] !== v || data.conflicts[0] !== c || busy) return;
        const delta = insert.length - current.length;
        v.dispatch({
          changes: insert === current ? [] : {from:c.from,to:c.to,insert},
          selection: {anchor:c.from + insert.length - Number(insert.endsWith("\n"))},
          effects: restore.of(rest.map(r => ({...r,from:r.from+delta,to:r.to+delta}))),
          annotations: CM.isolateHistory.of("full")
        });
        v.focus();
        focusConflict();
      }
    }
    $("review-own").onclick = () => resolve("own");
    $("review-other").onclick = () => resolve("other");
    $("review-manual").onclick = () => resolve();
    $("review-next").onclick = () => jump(index + 1);
    $("review-prev").onclick = () => jump(index - 1);
    function close() {
      dialog.close();
      views.forEach(v => v.destroy());
      views = [];
    }
    async function run(action) {
      if (busy) return;
      busy = true;
      controls();
      $("review-result").inert = true;
      try {
        if (!data.recover) await persist();
        if (dialog.open) await action();
      } catch (e) { status(e.message, true); }
      finally {
        busy = false;
        $("review-result").inert = false;
        if (dialog.open) controls();
      }
    }
    $("review-later").onclick = () => run(() => { close(); later(); });
    dialog.oncancel = e => { e.preventDefault(); $("review-later").click(); };
    dialog.onkeydown = e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault(); e.stopPropagation();
        if (!busy) saveDraft();
      }
    };
    button.onclick = () => run(async () => {
      if (stale) return refresh();
      if (data.again && !data.seen) {
        const next = chunks.findIndex((_, i) => !data.visited?.includes(i));
        if (next >= 0) {
          jump(next);
          await saveDraft();
          return;
        }
        data.seen = true;
        await saveDraft();
        return;
      }
      await confirm();
    });
    function open(d, name) {
      close();
      d.conflicts = checked(d.conflicts,d.result.length);
      data = d;
      stale = failed = false;
      $("review-title").textContent = `${d.recover ? "合并草稿" : "合并并保存"} · ${name}`;
      $("mine-title").textContent = d.recover ? "当前内容 · 相对草稿原文" : d.again ? "上轮合并结果（含手动调整）" : "我的版本";
      $("disk-title").textContent = d.recover ? "所选草稿 · 相对草稿原文" : d.again ? "最新磁盘 · 相对上轮磁盘的新增变化" : "磁盘最新版本 · 外部变化";
      $("review-own").textContent = d.recover ? "采用当前内容" : "采用我的";
      $("review-other").textContent = d.recover ? "采用草稿" : "采用磁盘";
      $("review-later").textContent = d.recover ? "取消预览" : "稍后处理";
      dialog.showModal();
      views = [pane("mine", d.mine, d.base, true), pane("disk", d.disk, d.base, true),
        pane("result", d.result, d.mine, false)];
      chunks = CM.getChunks(views[1].state).chunks;
      status(d.recover ? "检查下方合并结果，应用后仍需手动保存" : "草稿已保存 · 原文件未写入");
      controls();
      if (d.conflicts.length) focusConflict();
      else jump(0);
    }
    return { open, close, changed() { if (dialog.open) { stale = true; controls(); } } };
  }
  window.SaveReview = { store, review };
})();
