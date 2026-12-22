/* CodeMirror chunks define what the user saw. Before executing an action,
   check its boundaries against both complete documents, not widget positions. */
(function () {
  "use strict";
  const CM = window.CM;

  function lineRange(doc, from, to) {
    const count = doc.length && doc.line(doc.lines).length ? doc.lines : doc.lines - 1;
    const first = Math.min(count, doc.lineAt(Math.min(from, doc.length)).number - 1);
    return [first, to <= from ? first : Math.min(count, doc.lineAt(Math.min(to - 1, doc.length)).number)];
  }

  function pos(doc, i) {
    return i < doc.lines ? doc.line(i + 1).from : doc.length;
  }

  function blockText(state, r, side) {
    const doc = side === "a" ? CM.getOriginalDoc(state) : state.doc;
    return doc.sliceString(pos(doc, r[side + "1"]), pos(doc, r[side + "2"]));
  }

  function locate(chunks, cursor) {
    if (!chunks.length) return { current: -1, next: -1, prev: -1 };
    let lo = 0, hi = chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (chunks[mid].fromB <= cursor) lo = mid + 1;
      else hi = mid;
    }
    const current = lo && chunks[lo - 1].endB >= cursor ? lo - 1 : -1;
    return { current, next: lo % chunks.length, prev: ((current < 0 ? lo : current) + chunks.length - 1) % chunks.length };
  }

  function blocks(state) {
    const old = CM.getOriginalDoc(state);
    return CM.getChunks(state).chunks.map(c => {
      const [a1, a2] = lineRange(old, c.fromA, c.toA);
      const [b1, b2] = lineRange(state.doc, c.fromB, c.toB);
      return { a1, a2, b1, b2 };
    });
  }

  function compare(original, doc) {
    if (original === doc) return [];
    return GitEditorCore.operationRanges(original.toString(),doc.toString());
  }

  function rows(text) { return text.match(/[^\n]*\n|[^\n]+$/g) || []; }
  // Materialise the exact target from immutable snapshots, including untouched
  // context. No visual diff or re-alignment after confirmation.
  function splice(original,doc,ranges,forward) {
    const target=rows(forward?original:doc), source=rows(forward?doc:original);
    const parts=[];
    let cursor=0,previous=0;
    for(const {a1,a2,b1,b2} of ranges) {
      const [i,j,k,l]=forward?[a1,a2,b1,b2]:[b1,b2,a1,a2];
      if(![i,j,k,l].every(Number.isInteger) || i<cursor || k<previous ||
         i>j || k>l || j>target.length || l>source.length) throw Error("无效的改动范围");
      parts.push(target.slice(cursor,i).join(""),source.slice(k,l).join(""));
      cursor=j;previous=l;
    }
    parts.push(target.slice(cursor).join(""));
    return parts.join("");
  }

  // Partition at literal anchors only. No positional or similarity fallback.
  function editPair(original, doc) {
    const a=rows(original), b=rows(doc), result=[], links=[];
    function add(a1,a2,b1,b2) {
      while(a1<a2 && b1<b2 && a[a1]===b[b1]) {a1++; b1++}
      while(a1<a2 && b1<b2 && a[a2-1]===b[b2-1]) {a2--; b2--}
      if (a1<a2 || b1<b2) result.push({a1,a2,b1,b2});
    }
    const fixed=GitEditorCore.landmarks(a,b,links);
    function region(start,end,from,to) {
      while (start<end && from<to && a[start]===b[from]) { start++; from++; }
      while (start<end && from<to && a[end-1]===b[to-1]) { end--; to--; }
      for(let i=start;i<end;i++) {
        const j=fixed.get(i);
        if(j==null || j<from || j>=to) continue;
        add(start,i,from,j);
        if (a[i]!==b[j]) add(i,i+1,j,j+1);
        start=i+1; from=j+1;
      }
      add(start,end,from,to);
    }
    // Only use exact unique anchors that do not cross any other anchor.
    function unique(rows) {
      const pos=new Map();
      rows.forEach((s,i)=>{if(s.trim()) pos.set(s,pos.has(s)?-1:i);});
      return pos;
    }
    const left=unique(a), right=unique(b), anchors=[];
    for(const [s,i] of left) if(i>=0 && right.get(s)>=0) {
      const match=[i,right.get(s)];
      anchors.push(match);
      // Even crossing anchors are evidence of a move. Keep the literal pair
      // for review regardless of script, punctuation or tokenization.
      links.push(match);
    }
    let min=b.length;
    for(let p=anchors.length-1;p>=0;p--) {
      anchors[p].push(min);
      min=Math.min(min,anchors[p][1]);
    }
    let start=0,from=0,max=-1;
    for(const [i,j,after] of anchors) {
      if(j>max && j<after) {
        region(start,i,from,j);
        start=i+1; from=j+1;
      }
      max=Math.max(max,j);
    }
    region(start,a.length,from,b.length);
    return {original,doc,plan:result,links};
  }

  // Simulate the line splice in its actual direction. Never silently add
  // a newline or drop the remaining lines of the target.
  function boundary(pair, ranges, forward) {
    const {original,doc}=pair;
    const target = rows(forward ? original : doc);
    const source = rows(forward ? doc : original);
    let cursor = 0, last = "", joined = false;
    function append(rows, start, end) {
      if (start === end) return;
      if (last && !last.endsWith("\n")) joined = true;
      last = rows[end-1];
    }
    for (const r of ranges) {
      append(target,cursor,forward ? r.a1 : r.b1);
      append(source,forward ? r.b1 : r.a1,forward ? r.b2 : r.a2);
      cursor = forward ? r.a2 : r.b2;
    }
    append(target,cursor,target.length);
    if (!joined) return null;
    if (ranges.length !== 1) return {blocked:true};
    const r = {...ranges[0]};
    const t = forward ? "a" : "b", s = forward ? "b" : "a";
    const start = r[t+"1"], from = r[s+"1"];
    if (start === target.length && start && !target[start-1].endsWith("\n")) {
      if (!from || source[from-1] !== target[start-1]+"\n") return {blocked:true};
      r.a1--; r.b1--;
    } else {
      // Taking the source EOF without its dependent deletion would glue
      // the target suffix onto that line. Show the full deletion first.
      r[t+"2"] = target.length;
    }
    if (!safeRanges(pair,[r])) return {blocked:true};
    return {line:r[t+"1"]+1, before:target.slice(r[t+"1"],r[t+"2"]).join(""),
      after:source.slice(r[s+"1"],r[s+"2"]).join(""), ranges:[r], newline:true};
  }

  function safeRanges({plan,links}, ranges) {
    if (!ranges?.length) return false;
    let k=0, prevA=0, prevB=0;
    for (const part of ranges) {
      const {a1,a2,b1,b2} = part;
      if (![a1,a2,b1,b2].every(Number.isInteger) || a1<prevA || b1<prevB ||
          a2<a1 || b2<b1 || (a1===a2 && b1===b2)) return false;
      prevA=a2; prevB=b2;
      while (k<plan.length && plan[k].a2<=a1 && plan[k].b2<=b1) k++;
      const first=plan[k];
      if (!first) return false;
      if (a1===a2 || b1===b2) {
        if (first.a1!==first.a2 && first.b1!==first.b2) return false;
        if (a1<first.a1 || a2>first.a2 || b1<first.b1 || b2>first.b2) return false;
        continue;
      }
      if (first.a1!==a1 || first.b1!==b1) return false;
      let end=first;
      while (end.a2<a2 || end.b2<b2) {
        const next=plan[++k];
        if (!next || next.a1!==end.a2 || next.b1!==end.b2) return false;
        end=next;
      }
      if (end.a2!==a2 || end.b2!==b2) return false;
    }
    // Moving a retained record can look like two independent edits. Neither
    // half may be applied automatically without the corresponding other end.
    function selectedLine(i,side) {
      let lo=0,hi=ranges.length;
      while(lo<hi) {
        const mid=(lo+hi)>>1;
        if(ranges[mid][side+"2"]<=i) lo=mid+1;
        else hi=mid;
      }
      return lo<ranges.length && ranges[lo][side+"1"]<=i;
    }
    return links.every(([i,j])=>selectedLine(i,"a")===selectedLine(j,"b"));
  }

  // A zero-length side is a gap, never a hit on its neighbouring line.
  // A partial many-to-many replacement has no reliable opposite boundary.
  function clip(r, side, start, end) {
    const a = side === "a";
    const lo = a ? r.a1 : r.b1, hi = a ? r.a2 : r.b2;
    if (lo === hi || start === end) return lo === start && hi === end ? r : null;
    const left = Math.max(start, lo), right = Math.min(end, hi);
    if (left >= right) return null;
    if (left === lo && right === hi) return r;
    const other = a ? r.b2 - r.b1 : r.a2 - r.a1;
    if (other) return false;
    return {
      a1: r.a1 + (a || other ? left - lo : 0), a2: r.a2 - (a || other ? hi - right : 0),
      b1: r.b1 + (!a || other ? left - lo : 0), b2: r.b2 - (!a || other ? hi - right : 0),
    };
  }

  function selected(visible, spans, side = "b") {
    const merged = [];
    for (const [start, end] of spans) {
      const last = merged.at(-1);
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else merged.push([start, end]);
    }
    const result = [];
    for (const [start, end] of merged) {
      let lo = 0, hi = visible.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (visible[mid][side + "2"] < start) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < visible.length && visible[i][side + "1"] <= end; i++) {
        const r = visible[i];
        const part = clip(r, side, start, end);
        if (part === false) return null;
        if (part) result.push(part);
      }
    }
    return result;
  }

  function model(state, mode, head, index, conflict) {
    return buildModel(state.doc,blocks(state),()=>CM.getOriginalDoc(state).toString(),
      mode,head,index,conflict);
  }

  function buildModel(doc,visible,original,mode,head,index,conflict) {
    const work = doc.toString();
    // Views translate selections only. Validation, preview and execution
    // use the same immutable pair, even when another version is visible.
    const pairs = new Map();
    function pair(action) {
      if (!pairs.has(action)) {
        const [a,b]=action==="stage"?[index,work]:action==="unstage"?[head,index]:
          [original(),work];
        pairs.set(action,editPair(a??"",b??""));
      }
      return pairs.get(action);
    }
    // CodeMirror can attach an adjacent deletion to a changed line. Split
    // only when the literal operations exactly tile the displayed chunk.
    const selectable = visible.slice();
    if(visible.some(r=>r.a2>r.a1 && r.b2>r.b1 && r.a2-r.a1!==r.b2-r.b1)){
      const edits=pair(mode==="staged"?"unstage":mode==="unstaged"?"stage":"revert").plan;
      let k=0;
      for(let i=0;i<visible.length;i++){
        const r=visible[i];
        if(r.a1===r.a2 || r.b1===r.b2 || r.a2-r.a1===r.b2-r.b1)continue;
        while(k<edits.length && edits[k].a2<=r.a1 && edits[k].b2<=r.b1) k++;
        let a=r.a1,b=r.b1;
        const parts=[];
        for(let j=k;j<edits.length;j++){
          const e=edits[j];
          if(e.a1!==a || e.b1!==b || e.a2>r.a2 || e.b2>r.b2)break;
          parts.push(e);a=e.a2;b=e.b2;
        }
        if(a===r.a2 && b===r.b2 && parts.length>1)selectable[i]=parts;
      }
    }
    const mixed = mode === "all" && !conflict && index !== head && index !== work;
    const unstaged = mixed ? pair("stage").plan : [];
    const staged = mixed ? pair("unstage").plan : null;

    // When HEAD has no lines at an insertion (or work has none at a
    // deletion), map the selected lines through unchanged parts of the
    // third version. A shared insertion point alone is not an identity.
    function atGap(part, match, side) {
      const adding = side === "a";
      const opposite = adding ? "b" : "a";
      const bridge = adding ? unstaged : staged;
      const from = part[opposite + "1"], to = part[opposite + "2"];
      const spans = [];
      let pos = 0, offset = 0;
      for (const r of bridge) {
        const lo = r[opposite + "1"], hi = r[opposite + "2"];
        if (lo >= to) break;
        if (lo > Math.max(from, pos)) spans.push([Math.max(from, pos) + offset, lo + offset]);
        if (hi > from && hi > lo && r[side + "2"] !== r[side + "1"]) return null;
        pos = hi;
        offset = r[side + "2"] - hi;
      }
      if (to > Math.max(from, pos)) spans.push([Math.max(from, pos) + offset, to + offset]);
      return selected([match], spans, opposite);
    }

    // In HEAD → work mode, staging shares the work coordinates, while
    // unstaging shares the HEAD coordinates. Never guess across a partial
    // overlap: switch to the direct comparison for ambiguous edits.
    function project(parts, source, side) {
      const result = [];
      for (const part of parts) {
        const start = part[side + "1"], end = part[side + "2"];
        const matches = selected(source, [[start, end]], side);
        if (!matches) return null;
        if (start === end && matches.length) {
          if (matches.length !== 1) return null;
          const mapped = atGap(part, matches[0], side);
          if (!mapped) return null;
          result.push(...mapped);
        } else {
          result.push(...matches);
        }
      }
      return result;
    }

    function projected(parts,action) {
      const stage=action==="stage";
      const mapped=project(parts,stage?unstaged:staged,stage?"b":"a");
      if(mapped!==null || parts.length!==1) return mapped;
      // A single literal replacement can be proposed for confirmation only
      // when both displayed strings match and automatic execution is excluded.
      if(safe(action,parts) || needsReview(action,parts,parts)) return null;
      const change=preview(action,parts);
      return change && !change.newline ? parts : null;
    }
    function plan(parts) {
      if (conflict || mode === "history") return { revert: parts };
      if (mode === "staged") return { unstage: parts };
      if (mode === "unstaged" || head === index) return { stage: parts, revert: parts };
      if (index === work) return { unstage: parts, revert: parts };
      return {
        stage: projected(parts,"stage"),
        unstage: projected(parts,"unstage"),
        revert: parts,
      };
    }
    function affects(r, action, side, line) {
      if (!mixed || action === "revert") return true;
      const part = clip(r, side, line, line + 1);
      if (part === false) return true;
      if (!part) return false;
      const matches = action === "stage" ? project([part], unstaged, "b") : project([part], staged, "a");
      return !!matches?.length;
    }
    function safe(action,ranges) {
      const p=pair(action);
      if(!ranges?.length) return false;
      if(safeRanges(p,ranges)) return !boundary(p,ranges,action==="stage");
      // Two valid alignments may describe opposite halves of a swap. A
      // complete, reversible transformation needs no inferred identities.
      return ranges.every(r=>(r.a1===r.a2)!==(r.b1===r.b2)) &&
        ranges.some(r=>r.a1===r.a2) && ranges.some(r=>r.b1===r.b2) && complete(p,ranges);
    }
    function complete(p,ranges) {
      if(p.original===p.doc) return false;
      try {
        return splice(p.original,p.doc,ranges,true)===p.doc &&
          splice(p.original,p.doc,ranges,false)===p.original;
      } catch { return false; }
    }
    // A complete single replacement can also have conflicting movement links.
    // A conflicting verified boundary must never be overridden.
    function preview(action,ranges) {
      if (!ranges?.length) return null;
      const p=pair(action), {original:a,doc:b}=p;
      const dependency=boundary(p,ranges,action==="stage");
      if (dependency) return dependency.blocked || !safeRanges(p,ranges) ? null : dependency;
      if (ranges.length!==1) return null;
      const [{a1,a2,b1,b2}]=ranges;
      if (a2!==a1+1 || b2!==b1+1) return null;
      const region=p.plan.find(r=>r.a1<=a1 && r.a2>=a2 && r.b1<=b1 && r.b2>=b2);
      if (!region || (region.a2-region.a1===1)!==(region.b2-region.b1===1)) return null;
      const left=a.match(/[^\n]*\n|[^\n]+$/g)[a1], right=b.match(/[^\n]*\n|[^\n]+$/g)[b1];
      if (left.endsWith("\n")!==right.endsWith("\n")) return null;
      return action==="stage" ? {line:a1+1,before:left,after:right} : {line:b1+1,before:right,after:left};
    }
    function target(action,ranges){
      const {original:a,doc:b}=pair(action);
      return {before:action==="stage"?a:b,after:splice(a,b,ranges,action==="stage")};
    }
    // The shared side fixes the location. Compare the other side literally,
    // including line endings, before allowing a projected edit without review.
    function needsReview(action,ranges,parts) {
      if(!mixed || action==="revert") return false;
      if(parts?.length!==ranges.length) return true;
      const stage=action==="stage", shown=rows(stage?head??"":work), actual=rows(index??"");
      return ranges.some((r,i)=>{
        const v=parts[i];
        return stage ? v.b1!==r.b1 || v.b2!==r.b2 ||
          shown.slice(v.a1,v.a2).join("")!==actual.slice(r.a1,r.a2).join("") :
          v.a1!==r.a1 || v.a2!==r.a2 ||
          shown.slice(v.b1,v.b2).join("")!==actual.slice(r.b1,r.b2).join("");
      });
    }
    // Separate insertions and deletions can represent a move or independent
    // changes. Show the proposed result; never add the other half implicitly.
    function partialMove(action,ranges) {
      if(!ranges?.length) return false;
      const insert=ranges.some(r=>r.a1===r.a2), remove=ranges.some(r=>r.b1===r.b2);
      if(!insert && !remove) return false;
      const p=pair(action);
      if(complete(p,ranges)) return false;
      const plan=p.plan;
      let k=0;
      for(const r of plan) {
        if(!(insert && r.b1===r.b2 || remove && r.a1===r.a2)) continue;
        while(k<ranges.length && ranges[k].a2<=r.a1 && ranges[k].b2<=r.b1) k++;
        const p=ranges[k];
        if(!p || p.a1>r.a1 || p.b1>r.b1 || p.a2<r.a2 || p.b2<r.b2) return true;
      }
      return false;
    }
    return { visible, selectable:selectable.flat(), plan, safe, preview, target, needsReview, partialMove, affects, head, index, mode, conflict, staged, doc };
  }

  function revert(view, parts, clickedLine) {
    const doc = view.state.doc;
    const changes = parts.map(r => ({
      from: pos(doc, r.b1), to: pos(doc, r.b2),
      insert: blockText(view.state, r, "a"),
    }));
    // History restores the selection from BEFORE a change. A gutter click
    // doesn't move the caret, so it can still point at the top of the file.
    const visible = position => {
      const rect = view.coordsAtPos(position);
      const viewport = view.scrollDOM.getBoundingClientRect();
      return rect && rect.bottom > viewport.top && rect.top < viewport.bottom;
    };
    if (!visible(view.state.selection.main.head)) {
      const anchor = clickedLine == null ? (changes.find(c => visible(c.from)) || changes[0]).from
        : pos(doc, clickedLine);
      view.dispatch({ selection: { anchor } });
    }
    view.dispatch({ changes, userEvent: "revert", annotations: CM.isolateHistory.of("full") });
    view.focus();
  }

  // The compact view selects literal +/- rows. Consecutive selected rows
  // form one splice. An unselected row always ends the splice.
  function hunkPlan(group,action,selection) {
    const {original,current}=group;
    const forward=action==="stage",staged=action==="unstage";
    const op=action==="discard"?"revert":action;
    const m=buildModel(current,[],()=>original,staged?"staged":"unstaged",original,
      staged?current:original,false);
    const ranges=[];
    let open;
    const selected=new Set(selection);
    // Discard restores a displayed one-to-one replacement as a unit; the
    // mandatory preview shows both sides. Staging keeps +/- independent.
    const restore=new Set(action==="discard" ? selection.map(row=>row.range)
      .filter(r=>r?.paired && r.a2-r.a1===1 && r.b2-r.b1===1) : []);
    for(const h of group.hunks){
      let a=h.a1,b=h.b1;
      open=null;
      for(const row of h.rows){
        if(row.type==="equal" || !(selected.has(row) || restore.has(row.range))) open=null;
        else if(!open) {
          open={a1:a,b1:b};
          ranges.push(open);
        }
        if(row.old!=null) a++;
        if(row.new!=null) b++;
        if(open) {open.a2=a;open.b2=b;}
      }
    }
    if(!ranges.length) throw Error("没有选择改动行");
    const target=m.target(op,ranges);
    const expected=rows(target.before).length+ranges.reduce((n,r)=>
      n+(forward?1:-1)*(r.b2-r.b1-r.a2+r.a1),0);
    if(rows(target.after).length!==expected) {
      if(action==="discard") throw Error("选区会拼接相邻行，请一并选择换行或编辑完整文件");
      return {ranges:[],target:{before:target.before,after:target.before},review:true,manual:true,
        line:(forward?ranges[0].a1:ranges[0].b1)+1};
    }
    const review=!m.safe(op,ranges) || m.partialMove(op,ranges) ||
      ranges.some(r=>r.a2>r.a1 && r.b2>r.b1 && r.a2-r.a1!==r.b2-r.b1);
    return {ranges,target,review,line:(forward?ranges[0].a1:ranges[0].b1)+1};
  }

  function resultEditor(parent,target,line,readOnly,onChange) {
    const editor=new CM.EditorView({parent,doc:target.after,extensions:[
      GitEditorCore.extensions(CM,{readOnly,onSave:()=>{}}),
      CM.unifiedMergeView({original:target.before,mergeControls:false,allowInlineDiffs:false,
        diffConfig:{override:CM.customMergeDiff}}),
      CM.EditorView.updateListener.of(u=>{
        if(u.docChanged) onChange?.(u.state.doc.toString());
      })
    ]});
    const doc=editor.state.doc,pos=doc.line(Math.min(line,doc.lines)).from;
    editor.dispatch({selection:{anchor:pos},effects:CM.EditorView.scrollIntoView(pos,{y:"center"})});
    return editor;
  }

  function indexRequest(action,ranges,target,result,head,indexSha,work) {
    const edited=result!==target.after;
    return {action:edited?"stage":action,
      ranges:edited?[{a1:0,a2:rows(target.before).length,b1:0,b2:rows(result).length}]:ranges,
      expected:{head,index:target.before,indexSha,result},
      text:edited?result:action==="stage"?work:""};
  }

  const histories=new Map();
  function historyFor(repo,path) {
    const key=JSON.stringify([repo,path]);
    if(!histories.has(key)){
      const undo=[],redo=[];
      histories.set(key,{undo,redo,record(token){
        redo.length=0;
        if(token) undo.push(token);
        if(undo.length>100) undo.shift();
      }});
    }
    return histories.get(key);
  }
  window.GitLineActions = { model, selected, lineRange, revert, blockText, locate, compare, rows,
    hunkPlan,resultEditor,indexRequest,historyFor };
})();
