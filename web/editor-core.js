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

  // Select every exact occurrence of the current selection.
  // Ctrl+Shift+D is not in the OpenCode browser pane's reserved shortcut list
  // (unlike Alt+F3 and Ctrl+Shift+L). CodeMirror only keeps multiple ranges
  // when the editor state allows them; see EditorState.allowMultipleSelections
  // in extensions().
  function selectAllOccurrences(view) {
    if (!view) return false;
    const state = view.state;
    if (state.selection.ranges.length > 1) return false;
    let from = state.selection.main.from;
    let to = state.selection.main.to;
    if (from === to && typeof state.wordAt === "function") {
      const word = state.wordAt(from);
      if (!word || word.from === word.to) return false;
      from = word.from;
      to = word.to;
    }
    const needle = state.sliceDoc(from, to);
    if (!needle) return false;
    const text = state.doc.toString();
    const found = [];
    let at = 0;
    while (found.length < 1000) {
      const hit = text.indexOf(needle, at);
      if (hit < 0) break;
      found.push({ from: hit, to: hit + needle.length });
      at = hit + Math.max(1, needle.length);
    }
    if (!found.length) return false;
    let main = found.findIndex((r) => r.from === from && r.to === to);
    if (main < 0) main = 0;
    const ES = state.selection.constructor;
    if (!ES || !ES.create || !ES.range) return false;
    view.dispatch({
      selection: ES.create(found.map((r) => ES.range(r.from, r.to)), main),
      userEvent: "select.search.matches",
    });
    return true;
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
    out.push({ key: "Ctrl-Shift-d", run: selectAllOccurrences });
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
    // Keep only one select-all-matches shortcut: Ctrl+Shift+D below. The
    // built-in Mod-Shift-l would be a second one (and is intercepted by the
    // OpenCode browser pane), so drop just that binding.
    const searchKeymap = (CM.searchKeymap || []).filter((b) => !b || b.key !== "Mod-Shift-l");
    const list = [
      CM.EditorState && CM.EditorState.allowMultipleSelections
        && CM.EditorState.allowMultipleSelections.of(true),
      CM.lineNumbers && CM.lineNumbers(),
      CM.history && CM.history({minDepth:500}),
      CM.keymap && CM.keymap.of(CM.defaultKeymap),
      CM.keymap && CM.keymap.of(CM.historyKeymap),
      CM.highlightActiveLine && CM.highlightActiveLine(),
      CM.drawSelection && CM.drawSelection(),
      CM.syntaxHighlighting && CM.defaultHighlightStyle && CM.syntaxHighlighting(CM.defaultHighlightStyle),
      CM.markdown && CM.markdown(),
      CM.highlightSelectionMatches && CM.highlightSelectionMatches({ maxMatches: 500 }),
      CM.highlightSpecialChars && CM.highlightSpecialChars(),
      CM.highlightTrailingWhitespace && CM.highlightTrailingWhitespace(),
      CM.EditorView && CM.EditorView.lineWrapping,
      CM.rectangularSelection && CM.rectangularSelection(),
      CM.dropCursor && CM.dropCursor(),
      CM.search && CM.search({ top: true }),
      CM.keymap && searchKeymap.length && CM.keymap.of(searchKeymap),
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

  // Score shared adjacent character pairs (including Chinese without spaces).
  // Bound the work per editor update; long/repetitive inputs keep exact anchors.
  function similarLines(a, b) {
    if (a.length * b.length > 1000000) return null;
    const tokens = (line) => {
      const s = line.text.trim().replace(/^[#>*+-]+\s+/, "").replace(/[*`\s]/g, "");
      if (s.length < 3 || s.length > 1000) return [];
      const chars = Array.from(s);
      return [...new Set(chars.slice(1).map((ch, i) => chars[i] + ch))];
    };
    const index = new Map();
    const right = b.map(tokens);
    right.forEach((keys, j) => {
      for (const key of keys) {
        if (!index.has(key)) index.set(key, []);
        index.get(key).push(j);
      }
    });
    let budget = 10000000;
    const scores = [];
    for (const line of a) {
      const keys = tokens(line);
      const row = new Uint16Array(b.length);
      for (const key of keys) {
        const hits = index.get(key);
        if (!hits) continue;
        if ((budget -= hits.length) < 0) return null;
        for (const j of hits) row[j]++;
      }
      for (let j = 0; j < b.length; j++) {
        const ratio = 2 * row[j] / (keys.length + right[j].length);
        row[j] = row[j] >= 2 && ratio >= 0.58 ? Math.round(100 * ratio) : 0;
      }
      scores.push(row);
    }
    return scores;
  }

  // Identical lines unique on both sides split a file into independent gaps.
  // Keep anchors in document order so moved text never crosses another match.
  function lineMatches(a, b, align = alignGap) {
    const positions = lines => {
      const map = new Map();
      lines.forEach(({ text }, i) => map.set(text, map.has(text) ? -1 : i));
      return map;
    };
    const left = positions(a), right = positions(b);
    const matches = [];
    let pa = 0, pb = 0;
    function gap(endA, endB) {
      while (pa < endA && pb < endB && a[pa].text === b[pb].text) {
        matches.push([pa++, pb++]);
      }
      let i = endA, j = endB;
      while (i > pa && j > pb && a[i - 1].text.trim() && a[i - 1].text === b[j - 1].text) { i--; j--; }
      if (i > pa && j > pb && (align === visualAlignment || (i - pa) * (j - pb) <= 4000000)) {
        for (const [x, y, width, height] of align(a.slice(pa, i), b.slice(pb, j))) {
          matches.push([pa + x, pb + y, width, height]);
        }
      }
      while (i < endA) matches.push([i++, j++]);
    }
    // Longest increasing subsequence: one moved heading must not displace
    // all the unchanged lines between its old and new positions.
    const tails = [];
    for (const [text, i] of left) {
      const j = right.get(text);
      if (i < 0 || j == null || j < 0 || !text.trim()) continue;
      let lo = 0, hi = tails.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (tails[mid].j < j) lo = mid + 1;
        else hi = mid;
      }
      tails[lo] = { i, j, prev: tails[lo - 1] };
    }
    const anchors = [];
    for (let p = tails.at(-1); p; p = p.prev) anchors.push(p);
    for (const { i, j } of anchors.reverse()) {
      gap(i, j);
      matches.push([i, j]);
      pa = i + 1;
      pb = j + 1;
    }
    gap(a.length, b.length);
    return matches;
  }

  function alignGap(aLines, bLines) {
    const n = aLines.length, m = bLines.length;
    const scores = similarLines(aLines, bLines);
    const exact = aLines.map(l => scores && !l.text.trim() ? 1 : 100000);
    const weight = (i, j) => aLines[i].text === bLines[j].text
      ? exact[i] : scores ? scores[i][j] : 0;
    const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i][j] = Math.max(dp[i + 1][j + 1] + weight(i, j), dp[i + 1][j], dp[i][j + 1]);
      }
    }
    const matches = [];
    let i = 0, j = 0;
    while (i < n && j < m) {
      const score = weight(i, j);
      if (score && dp[i][j] === dp[i + 1][j + 1] + score) {
        matches.push([i++, j++]);
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i++;
      } else {
        j++;
      }
    }
    return matches;
  }

  // Keep sourceBlock's exact boundaries independent of visual pairing.
  // Compare ordered runs. Each additional island costs one character:
  // scattered punctuation alone can't justify a replacement.
  function evidence(a, b) {
    if (!a.trim() || !b.trim()) return 0;
    if (a === b) return a.length;
    const edits = CM.cmDefaultDiff(a, b, {scanLimit: 160});
    let start = 0, kept = 0;
    for (let i = 0; i <= edits.length; i++) {
      const run = a.slice(start, edits[i]?.fromA ?? a.length).trim();
      if (/[\p{L}\p{N}]/u.test(run)) kept += Math.max(0, Array.from(run).length - 1);
      start = edits[i]?.toA;
    }
    return kept * (2 * kept / (a.length + b.length));
  }

  // Index low-frequency fragments in both directions. Positions are hints
  // measured in nonblank rows, never a window excluding distant matches.
  // Literal landmarks, independent of visual scores. Accept only reciprocal
  // matches in document order. Shared boilerplate gives no row identity.
  function landmarks(left,right,all) {
    function index(lines) {
      const map=new Map();
      lines.forEach((line,i)=>{
        const text=line.trim();
        if (!text) return;
        const keys=new Set(text.match(/[0-9]+|[a-zA-Z_]\w*/g));
        for (const [key] of text.matchAll(/\p{Script=Han}+\d+/gu)) keys.add(key);
        const lead=text.match(/^\p{Script=Han}{3}/u);
        if (lead) keys.add(lead[0]);
        for(const [part] of text.matchAll(/\p{Script=Han}{2,}/gu)) keys.add(part);
        for(const key of keys) {
          if (!map.has(key)) map.set(key,[]);
          map.get(key).push(i);
        }
      });
      return map;
    }
    const a=index(left), b=index(right);
    const forward=new Map(), backward=new Map();
    const record=(map,i,j)=>map.set(i,map.has(i)&&map.get(i)!==j?-1:j);
    for(const [key,x] of a) {
      const y=b.get(key);
      if (!y || x.length!==y.length) continue;
      if(x.length>1 && (!x.every(i=>left[i]===left[x[0]]) ||
                        !y.every(j=>right[j]===right[y[0]]))) continue;
      for(let k=0;k<x.length;k++){
        record(forward,x[k],y[k]); record(backward,y[k],x[k]);
        if(x.length===1)all?.push([x[k],y[k]]);
      }
    }
    const pairs=[];
    let max=-1;
    for(let i=0;i<left.length;i++) {
      const j=forward.get(i);
      if (j>=0 && backward.get(j)===i) {
        pairs.push([i,j,max]); max=Math.max(max,j);
      }
    }
    const ordered=new Map();
    let min=right.length;
    for(let k=pairs.length-1;k>=0;k--) {
      const [i,j,prior]=pairs[k];
      if(j>prior && j<min) ordered.set(i,j);
      min=Math.min(min,j);
    }
    return ordered;
  }

  function candidates(left, right) {
    const rows = left.map(() => new Set());
    const nonblank = lines => lines.flatMap((s,i) => s.trim() ? [i] : []);
    const a = nonblank(left), b = nonblank(right);
    const peer = new Map();
    if (a.length===b.length) a.forEach((i,k)=>peer.set(i,b[k]));
    if (a.length * b.length <= 64) {
      for (const i of a) for (const j of b) rows[i].add(j);
      return {rows,peer};
    }
    function index(lines, ids) {
      const map = new Map();
      for (const i of ids) {
        const s = lines[i].trim();
        const keys = new Set([s.slice(0,12), s.slice(-12)]);
        for (const match of s.matchAll(/\d+|[a-zA-Z_]\w*/g)) {
          keys.add(match[0]);
          if (keys.size >= 12) break;
        }
        for (let k=0; k+4<=s.length; k+=Math.max(1,Math.floor(s.length/16))) keys.add(s.slice(k,k+4));
        for (const key of keys) {
          if (!map.has(key)) map.set(key, []);
          map.get(key).push(i);
        }
      }
      return map;
    }
    const l = index(left,a), r = index(right,b);
    for (const [key,x] of l) {
      const y = r.get(key);
      if (!y) continue;
      if (x.length*y.length<=16) {
        for (const i of x) for (const j of y) rows[i].add(j);
      } else {
        // Repeated identifiers still locate their neighbouring rows.
        // Pair occurrences in both directions without a Cartesian product.
        for (let k=0;k<Math.min(x.length,y.length);k++) {
          rows[x[k]].add(y[k]);
          rows[x.at(-1-k)].add(y.at(-1-k));
        }
      }
    }
    for (let k=0; k<Math.min(a.length,b.length); k++) {
      rows[a[k]].add(b[k]);
      rows[a.at(-1-k)].add(b.at(-1-k));
    }
    // Carry a local offset across rows lacking distinctive tokens. Read
    // from a snapshot to prevent propagation across the whole document.
    const base = rows.map(row=>Array.from(row));
    const rank = new Map(b.map((j,k)=>[j,k]));
    for (let k=0;k<a.length;k++) {
      for (const j of base[a[k]]) {
        const q=rank.get(j);
        if (k && q) rows[a[k-1]].add(b[q-1]);
        if (k+1<a.length && q+1<b.length) rows[a[k+1]].add(b[q+1]);
      }
    }
    return {rows,peer};
  }

  // Sparse sequence alignment: the Fenwick tree stores the best chain
  // ending at or before each right boundary. Publish a candidate only
  // after its last left row so split/join candidates cannot overlap.
  function visualAlignment(a, b) {
    const parts = lines => lines.map(({text}) => text.replace(/\n$/, ""));
    const left = parts(a), right = parts(b);
    const {rows,peer} = candidates(left,right);
    const fixed=landmarks(left,right);
    for (const [i,j] of fixed) rows[i].add(j);
    const tree = new Array(b.length+1), pending = new Map();
    const better = (x,y) => x && (!y || x.score>y.score || (x.score===y.score && x.pairs>y.pairs));
    function best(j) {
      let result;
      for (;j>0;j-=j&-j) if (better(tree[j],result)) result=tree[j];
      return result;
    }
    for (let i=0;i<=a.length;i++) {
      for (const node of pending.get(i) || []) {
        for (let k=node.end;k<=b.length;k+=k&-k) if (better(node,tree[k])) tree[k]=node;
      }
      pending.delete(i);
      if (i===a.length) break;
      for (const j of rows[i]) {
        const prev=best(j);
        function take(x,y,value) {
          if (value<=0) return;
          if (!pending.has(i+x)) pending.set(i+x,[]);
          pending.get(i+x).push({prev,end:j+y,match:[i,j,x,y],
            score:(prev?.score||0)+value, pairs:(prev?.pairs||0)+(x===1 && y===1 ? 1 : 0)});
        }
        let score=evidence(left[i],right[j]);
        // One shared character is enough to highlight a short edit at a
        // matching position, but cannot choose among insertions/deletions.
        if (!score && peer.get(i)===j && Math.max(left[i].length,right[j].length)<=3 &&
            (left[i][0]===right[j][0] || left[i].at(-1)===right[j].at(-1))) score=1;
        take(1,1,a[i].text===b[j].text ? 100000 :
          score && fixed.get(i)===j && !left[i].startsWith(right[j]) && !right[j].startsWith(left[i])
            ? score + left[i].length + right[j].length : score);
        function join(single,many,offset,split) {
          let joined=many[offset];
          for (let count=2;count<=6 && joined.length<single.length;count++) {
            const next=many[offset+count-1];
            if (!next?.trim()) break;
            if (joined+next===single) {
              take(split?1:count,split?count:1,single.length);
              break;
            }
            if (!score || !evidence(single,next)) break;
            joined+=next;
            take(split?1:count,split?count:1,evidence(single,joined)-(count-1));
          }
        }
        join(left[i],right,j,true);
        join(right[j],left,i,false);
      }
    }
    const matches=[];
    for (let p=best(b.length);p;p=p.prev) matches.push(p.match);
    return matches.reverse();
  }

  // Keep the line plan before CodeMirror combines adjacent deletion widgets.
  // Both sides use half-open intervals, with no virtual line after a final LF.
  function linePlan(aLines,bLines) {
    const result=[];
    let pa=0,pb=0;
    function append(a2,b2,paired) {
      let endA=a2,endB=b2;
      if (!paired) {
        // Blank lines don't compete with text, but unchanged separators
        // still belong to the context, never to the editable change.
        while (pa<endA && pb<endB && aLines[pa].text===bLines[pb].text) { pa++; pb++; }
        while (pa<endA && pb<endB && aLines[endA-1].text===bLines[endB-1].text) { endA--; endB--; }
      }
      if (endA>pa || endB>pb) result.push({a1:pa,a2:endA,b1:pb,b2:endB,paired});
      pa=a2;
      pb=b2;
    }
    for (const [ai,bj,x=1,y=1] of lineMatches(aLines,bLines,visualAlignment)) {
      append(ai,bj,false);
      if (x!==1 || y!==1 || aLines[ai].text!==bLines[bj].text) append(ai+x,bj+y,true);
      else { pa++; pb++; }
    }
    append(aLines.length,bLines.length,false);
    return result;
  }

  function operationRanges(a,b) {
    return linePlan(splitKeep(a),splitKeep(b)).map(({a1,a2,b1,b2})=>({a1,a2,b1,b2}));
  }

  function mergeDiff(aText, bText, config, prepared) {
    const a = String(aText == null ? "" : aText);
    const b = String(bText == null ? "" : bText);
    const aLines = prepared?.left || splitKeep(a);
    const bLines = prepared?.right || splitKeep(b);
    if (!aLines.length || !bLines.length) return a === b ? [] : [diffChunk(0,a.length,0,b.length)];

    const out = [];
    let boundary = false;
    const push = (chunk) => {
      if (chunk.fromA === chunk.toA && chunk.fromB === chunk.toB) return;
      if (boundary) chunk.gitWebBreak = true;
      boundary = false;
      out.push(chunk);
    };
    const gap = (aFrom, aTo, bFrom, bTo, paired = false) => {
      const aStart = aFrom < aTo ? aLines[aFrom].start : (aTo < aLines.length ? aLines[aTo].start : a.length);
      const aEnd = aFrom < aTo ? aLines[aTo - 1].end : aStart;
      const bStart = bFrom < bTo ? bLines[bFrom].start : (bTo < bLines.length ? bLines[bTo].start : b.length);
      const bEnd = bFrom < bTo ? bLines[bTo - 1].end : bStart;
      if (aFrom === aTo && bFrom === bTo) return;
      // Keep trailing deletions attached to their replacement: they have
      // no editable line of their own for the action gutter.
      boundary = bFrom !== bTo;
      if (aFrom === aTo || bFrom === bTo) {
        push(diffChunk(aStart, aEnd, bStart, bEnd));
        return;
      }
      const left = a.slice(aStart, aEnd), right = b.slice(bStart, bEnd);
      if (!paired) {
        push(diffChunk(aStart, aEnd, bStart, bEnd));
        return;
      }
      const chunks = [];
      for (const edit of CM.cmDefaultDiff(left, right, {scanLimit: 500})) {
        const last = chunks.at(-1);
        const between = last && left.slice(last.toA, edit.fromA);
        // Suppress isolated characters between two substantial rewrites.
        if (last && between.length === 1 && !between.includes("\n") &&
            last.toA-last.fromA + last.toB-last.fromB >= 4 &&
            edit.toA-edit.fromA + edit.toB-edit.fromB >= 4) {
          last.toA = edit.toA;
          last.toB = edit.toB;
        } else chunks.push({...edit});
      }
      // Character highlighting may consume a neighbouring newline or omit
      // a blank line. Never let it change the line-level operation scope.
      let x = 0, y = 0;
      const valid = chunks.every(c => {
        if (c.fromA < x || c.fromB < y || c.toA > left.length || c.toB > right.length ||
            left.slice(x, c.fromA) !== right.slice(y, c.fromB)) return false;
        x = c.toA;
        y = c.toB;
        return true;
      });
      if (!valid || left.slice(x) !== right.slice(y)) {
        push(diffChunk(aStart, aEnd, bStart, bEnd));
        return;
      }
      for (const c of chunks) {
        push(diffChunk(aStart + c.fromA, aStart + c.toA, bStart + c.fromB, bStart + c.toB));
      }
    };

    for (const r of prepared?.plan || linePlan(aLines,bLines)) gap(r.a1,r.a2,r.b1,r.b2,r.paired);
    return out;
  }

  // Compact and full views use one line plan and the same character edits.
  function compactDiff(a,b) {
    const left=splitKeep(a), right=splitKeep(b), plan=linePlan(left,right);
    const edits=mergeDiff(a,b,null,{left,right,plan});
    const cursors={A:0,B:0};
    function row(type,i,j,range) {
      const side=type==="del"?"A":"B";
      const line=side==="A"?left[i]:right[j];
      const text=line.text.replace(/\n$/,"");
      const result={type,text,old:type==="ins"?null:i+1,new:type==="del"?null:j+1};
      if(!range) return result;
      result.range=range;
      result.noLF=!line.text.endsWith("\n");
      const segments=result.segments=[];
      const end=line.start+text.length;
      let at=line.start;
      const from="from"+side,to="to"+side;
      while(cursors[side]<edits.length && edits[cursors[side]][to]<=at) cursors[side]++;
      for(let k=cursors[side];k<edits.length && edits[k][from]<end;k++){
        const lo=Math.max(at,edits[k][from]),hi=Math.min(end,edits[k][to]);
        if(hi<=lo) continue;
        if(at<lo) segments.push({text:line.text.slice(at-line.start,lo-line.start)});
        segments.push({text:line.text.slice(lo-line.start,hi-line.start),changed:true,whole:!range.paired});
        at=hi;
      }
      if(at<end) segments.push({text:line.text.slice(at-line.start,end-line.start)});
      return result;
    }
    const hunks=[];
    let last;
    for(const r of plan){
      if(!last || r.a1-last.a2>6) {
        const context=Math.min(3,r.a1,r.b1);
        hunks.push({a1:r.a1-context,b1:r.b1-context,changes:[]});
      }
      last=r;
      hunks.at(-1).changes.push(r);
    }
    for(const h of hunks){
      let i=h.a1,j=h.b1;
      const rows=h.rows=[];
      for(const r of h.changes){
        while(i<r.a1) rows.push(row("equal",i++,j++));
        while(i<r.a2) rows.push(row("del",i++,j,r));
        while(j<r.b2) rows.push(row("ins",i,j++,r));
      }
      for(let k=0;k<3 && i<left.length && j<right.length;k++) rows.push(row("equal",i++,j++));
      h.old_count=i-h.a1; h.new_count=j-h.b1;
      h.old_start=h.a1+Number(!!h.old_count); h.new_start=h.b1+Number(!!h.new_count);
      h.header=`@@ -${h.old_start},${h.old_count} +${h.new_start},${h.new_count} @@`;
    }
    return hunks;
  }

  function patchMergeDiff(CM) {
    if (!CM || !CM.customMergeDiff || CM.customMergeDiff.__lineAligned) return;
    mergeDiff.__lineAligned = true;
    CM.customMergeDiff = mergeDiff;
  }

  const FONT_KEY = "git-web.editorFontSize";
  const FONT_DEFAULT = 13;
  const FONT_MIN = 11;
  const FONT_MAX = 18;

  function fontSizeValue() {
    try {
      const n = parseFloat(localStorage.getItem(FONT_KEY));
      if (Number.isFinite(n)) return Math.max(FONT_MIN, Math.min(FONT_MAX, n));
    } catch (e) {}
    return FONT_DEFAULT;
  }
  function applyFontSize(size) {
    const root = document.documentElement;
    if (!root || !root.style) return;
    root.style.setProperty("--editor-font-size", `${size}px`);
  }
  function setFontSize(size) {
    const n = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(Number(size) || FONT_DEFAULT)));
    try { localStorage.setItem(FONT_KEY, String(n)); } catch (e) {}
    applyFontSize(n);
    return n;
  }
  function bindFontSizeControl(root) {
    const select = root.querySelector("#opt-font-size");
    const refresh = () => {
      const size = fontSizeValue();
      applyFontSize(size);
      if (select) select.value = String(size);
    };
    if (select && !select.options.length) {
      for (let size = FONT_MIN; size <= FONT_MAX; size += 1) {
        const option = document.createElement("option");
        option.value = String(size);
        option.textContent = String(size);
        select.appendChild(option);
      }
    }
    if (select) {
      select.value = String(fontSizeValue());
      select.onchange = () => { setFontSize(select.value); refresh(); };
    }
    window.addEventListener("storage", (e) => {
      if (e.key === FONT_KEY) refresh();
    });
    refresh();
  }
  applyFontSize(fontSizeValue());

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
    try { GitShared.set(key, value ? "1" : "0"); } catch (e) {}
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

  // Whether the selection covers whole lines. Copy options may only add
  // hidden deleted lines when the user selected complete lines; a partial
  // selection is copied exactly as selected.
  function selectionLineInfo(view, sel) {
    const doc = view.state.doc;
    const [startLine, endLine] = lineRange(view, sel.from, sel.to);
    const first = doc.line(startLine);
    const last = doc.line(endLine);
    const startsAtLine = sel.from === first.from;
    const endsAtLine = sel.to === last.to
      || sel.to === Math.min(doc.length, last.to + 1);
    return { doc, startLine, endLine, fullLines: startsAtLine && endsAtLine };
  }

  function copyRange(view, CM, sel, opts) {
    const raw = view.state.sliceDoc(sel.from, sel.to);
    if (!opts.lines && !opts.deleted) return raw;

    let chunks = [];
    let orig = null;
    if (opts.lines || opts.deleted) {
      try {
        const g = CM.getChunks ? CM.getChunks(view.state) : null;
        chunks = (g && g.chunks) || [];
      } catch (e) { chunks = []; }
    }
    if (opts.deleted && CM.getOriginalDoc) {
      try { orig = CM.getOriginalDoc(view); } catch (e) {}
      if (!orig) {
        try { orig = CM.getOriginalDoc(view.state); } catch (e) {}
      }
    }
    // The plain editor has no merge baseline. "含删除行" must never turn a
    // normal text selection into whole-line copying there.
    const deleted = !!(opts.deleted && orig && chunks.length);
    if (!opts.lines && !deleted) return raw;

    const { doc, startLine, endLine, fullLines } = selectionLineInfo(view, sel);
    if (!opts.lines && !fullLines) return raw;

    const selectedChunks = [];
    const changedLines = new Set();
    if (chunks.length) {
      for (const c of chunks) {
        if (c.fromB == null || c.toB == null) continue;
        const a = doc.lineAt(c.fromB).number;
        const b = doc.lineAt(Math.max(c.fromB, c.toB - 1)).number;
        if (b < startLine || a > endLine) continue;
        for (let l = Math.max(a, startLine); l <= Math.min(b, endLine); l++) {
          changedLines.add(l);
        }
        if (deleted && fullLines) selectedChunks.push({ c, insertAt: Math.max(a, startLine) });
      }
    }
    selectedChunks.sort((a, b) => a.insertAt - b.insertAt);
    const out = [];
    let ci = 0;
    const emitDeleted = (chunk) => {
      if (!deleted || !orig) return;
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
      let text = doc.line(l).text;
      if (!fullLines) {
        const line = doc.line(l);
        text = doc.sliceString(
          Math.max(sel.from, line.from),
          Math.min(sel.to, line.to),
        );
      }
      const sign = changedLines.has(l) ? "+" : " ";
      out.push(formatLine(sign, l, text, opts.lines));
    }
    while (ci < selectedChunks.length) { emitDeleted(selectedChunks[ci].c); ci++; }
    return out.join("\n");
  }

  function copySelection(view, CM) {
    if (!view) return "";
    const ranges = view.state.selection.ranges.filter((r) => !r.empty);
    if (!ranges.length) return "";
    const opts = copyOptions();
    return ranges.map((r) => copyRange(view, CM, r, opts)).join("\n");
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
    if (!sel.empty) {
      const info = selectionLineInfo(view, sel);
      if (info.fullLines) range = [info.startLine, info.endLine];
    }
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

  function installCopy(view, CM, lineItems) {
    if (!view || !view.contentDOM) return () => {};
    // Deleted chunks are read-only widgets outside CodeMirror's document.
    // Give the browser ownership of selections started inside one.
    const startDeleted = (e) => {
      const chunk = e.target.closest(".cm-deletedChunk");
      if (!chunk || !e.target.closest(".cm-deletedLine")) return;
      e.stopPropagation();
      if (e.button !== 0) return;
      chunk.tabIndex = -1;
      chunk.focus({ preventScroll: true });
    };
    const deletedText = () => {
      const sel = view.contentDOM.ownerDocument.getSelection();
      const chunk = sel?.anchorNode?.parentElement?.closest(".cm-deletedChunk");
      return chunk && view.contentDOM.contains(chunk) ? sel.toString() : "";
    };
    const deletedMenu = (e) => {
      const text = deletedText();
      if (!text || !e.target.closest(".cm-deletedChunk") || !window.GitCtx) return;
      e.preventDefault();
      e.stopPropagation();
      const items = [{ label: "复制", run: () => GitCtx.copy(text) }];
      if (lineItems) {
        const sel = view.contentDOM.ownerDocument.getSelection();
        const chunk = e.target.closest(".cm-deletedChunk");
        const range = sel.getRangeAt(0);
        if (chunk.contains(range.commonAncestorContainer)) {
          const lines = [...chunk.querySelectorAll(".cm-deletedLine")];
          const hits = lines.filter(el => range.intersectsNode(el));
          const pos = view.posAtDOM(chunk);
          const c = CM.getChunks(view.state)?.chunks.find(c => c.fromB === pos);
          if (c && hits.length) {
            const start = CM.getOriginalDoc(view.state).lineAt(c.fromA).number - 1 + lines.indexOf(hits[0]);
            const extra = lineItems(view, [start, start + hits.length]);
            if (extra.length) items.push(null, ...extra);
          }
        }
      }
      GitCtx.menu(e, items);
    };
    const handler = (e) => {
      if (deletedText()) {
        e.stopPropagation();
        return;
      }
      const opts = copyOptions();
      if (!opts.lines && !opts.deleted) return;
      const text = copySelection(view, CM);
      if (!text) return;
      e.clipboardData.setData("text/plain", text);
      e.preventDefault();
    };
    const refresh = () => markDeletedSelection(view, CM);
    view.dom.addEventListener("mousedown", startDeleted, true);
    view.dom.addEventListener("contextmenu", deletedMenu, true);
    view.dom.addEventListener("copy", handler, true);
    view.dom.addEventListener("mouseup", refresh);
    view.dom.addEventListener("keyup", refresh);
    markDeletedSelection(view, CM);
    return () => {
      view.dom.removeEventListener("mousedown", startDeleted, true);
      view.dom.removeEventListener("contextmenu", deletedMenu, true);
      view.dom.removeEventListener("copy", handler, true);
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
  // Never infer identity from a relative offset inside a rewritten block.
  function mapLines(from, to, {start, end = start}) {
    if (from === to) return {start, end};
    const a = from.split("\n");
    const unique = (text, needle) => {
      const pos = text.indexOf(needle);
      return pos >= 0 && text.indexOf(needle, pos + 1) === -1 ? pos : -1;
    };
    const left = `\n${from}\n`, right = `\n${to}\n`;
    for (let pad = 0; pad <= 4; pad++) {
      const lo = Math.max(0, start - 1 - pad);
      const needle = `\n${a.slice(lo, end + pad).join("\n")}\n`;
      if (!needle.trim() || unique(left, needle) < 0) continue;
      const pos = unique(right, needle);
      if (pos < 0) continue;
      const line = right.slice(0, pos).split("\n").length + start - 1 - lo;
      return {start: line, end: line + end - start};
    }
    return {missing: true};
  }

  function historyRange(view, event) {
    const {doc, selection} = view.state;
    const at = view.posAtCoords({x: event.clientX, y: event.clientY}) ?? selection.main.head;
    const range = selection.ranges.find(r => !r.empty && r.from <= at && at <= r.to);
    const start = doc.lineAt(range?.from ?? at).number;
    const end = range ? doc.lineAt(range.to - 1).number : start;
    return {start, end, label: range ? `查看选区历史（${start}–${end} 行）` : "查看此行历史"};
  }

  function readingLine(view) {
    const box = view.scrollDOM.getBoundingClientRect();
    const pos = view.posAtCoords({x: view.contentDOM.getBoundingClientRect().left + 8,
      y: box.top + box.height * .35}, false);
    return view.state.doc.lineAt(pos ?? view.state.selection.main.head).number;
  }

  // Use the full diff's alignment, not Git's choice of which repeated blank
  // line separates two edits. Similar lines are changes, not boundaries.
  function sourceBlock(row) {
    const lines = side => side.map(text => ({text: text + "\n"}));
    const a = lines(row.removed), b = lines(row.added);
    const target = row.line - row.new;
    let left = 0, right = 0;
    for (const [i, j] of [...lineMatches(a, b), [a.length, b.length]]) {
      if (i < a.length && a[i].text !== b[j].text) continue;
      if (j > target) {
        return {...row, old: row.old + left, new: row.new + right,
          removed: row.removed.slice(left, i), added: row.added.slice(right, j)};
      }
      if (j === target) return row;
      left = i + 1;
      right = j + 1;
    }
    return row;
  }

  window.GitEditorCore = {
    sourceBlock, operationRanges, landmarks, compactDiff,
    mapLines, historyRange, readingLine,
    extensions, extraBindings, copySelection, installCopy, bindCopyControls,
    copyOptions, mergeDiff, selectAllOccurrences,
    fontSize: fontSizeValue, setFontSize, bindFontSizeControl,
  };
})();
