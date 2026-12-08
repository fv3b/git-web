/* Lane layout + SVG rendering for the SourceTree-style commit graph. */
(function () {
  "use strict";
  const PALETTE = [
    "var(--lane-0, #4a90e2)", "var(--lane-1, #4caf50)", "var(--lane-2, #9c27b0)", "var(--lane-3, #ff9800)",
    "var(--lane-4, #f44336)", "var(--lane-5, #00acc1)", "var(--lane-6, #8d6e63)", "var(--lane-7, #3f51b5)",
  ];
  const LANE_STEP = 13;

  function layoutLanes(commits, opts) {
    const rowHeight = (opts && opts.rowHeight) || 28;
    const minWidth = (opts && opts.minWidth) || 48;
    const active = [];
    const rows = [];
    const edges = [];
    const known = new Set(commits.map((commit) => commit.hash));
    let maxLane = 0;

    function freeLane() {
      const idx = active.indexOf(null);
      if (idx >= 0) return idx;
      active.push(null);
      return active.length - 1;
    }
    function laneFor(hash) {
      let idx = active.indexOf(hash);
      if (idx < 0) {
        idx = freeLane();
        active[idx] = hash;
      }
      return idx;
    }

    commits.forEach((commit, i) => {
      let lane = active.indexOf(commit.hash);
      if (lane < 0) lane = laneFor(commit.hash);
      // Several branches can reach the same commit. Keep the first lane and
      // release the duplicates; otherwise those lanes stay occupied forever
      // and every later fork has to open a new one.
      for (let j = 0; j < active.length; j++) {
        if (j !== lane && active[j] === commit.hash) active[j] = null;
      }
      maxLane = Math.max(maxLane, lane);
      const row = {
        hash: commit.hash,
        lane,
        y: i * rowHeight + rowHeight / 2,
        commit,
      };
      rows.push(row);
      const parents = commit.parents || [];
      if (!parents.length) {
        active[lane] = null;
        return;
      }
      const first = parents[0];
      let firstLane = lane;
      if (!known.has(first)) {
        // The parent is outside the loaded history. End this lane instead of
        // reserving a column for a commit that is not in the current graph.
        active[lane] = null;
      } else {
        const existing = active.indexOf(first);
        if (existing >= 0 && existing !== lane) {
          // This branch merges into a lane that already waits for the parent.
          // Keep the lower lane (the mainline) and release the other one, so a
          // first-parent chain never jumps to a side lane/color.
          const keep = Math.min(lane, existing);
          const drop = Math.max(lane, existing);
          active[keep] = first;
          active[drop] = null;
          firstLane = keep;
        } else {
          active[lane] = first;
        }
      }
      edges.push({ from: lane, fromLane: lane, fromY: row.y, toHash: first, toLane: firstLane });
      const temporary = [];
      for (let p = 1; p < parents.length; p++) {
        const parent = parents[p];
        let pl = active.indexOf(parent);
        if (pl < 0) {
          pl = freeLane();
          active[pl] = parent;
          if (!known.has(parent)) temporary.push(pl);
        }
        maxLane = Math.max(maxLane, pl);
        edges.push({ from: lane, fromLane: lane, fromY: row.y, toHash: parent, toLane: pl });
      }
      for (const pl of temporary) active[pl] = null;
    });

    const byHash = new Map(rows.map((r) => [r.hash, r]));
    for (const e of edges) {
      const target = byHash.get(e.toHash);
      if (target) {
        e.toY = target.y;
        e.toLane = target.lane;
      } else {
        e.toY = e.fromY + rowHeight;
      }
    }
    const width = Math.max(minWidth, 24 + (maxLane + 1) * LANE_STEP);
    const height = Math.max(rowHeight, rows.length * rowHeight);
    return { rows, edges, width, height, rowHeight, maxLane };
  }

  function renderSvg(layout, visibleCount) {
    const n = visibleCount == null ? layout.rows.length : Math.min(visibleCount, layout.rows.length);
    const height = n * layout.rowHeight;
    const parts = [];
    parts.push(`<svg class="graph-svg" width="${layout.width}" height="${height}" viewBox="0 0 ${layout.width} ${height}" aria-hidden="true">`);
    for (const e of layout.edges) {
      if (e.fromY >= height) continue;
      const from = e.fromLane ?? e.from;
      const to = e.toLane;
      const x1 = 16 + from * LANE_STEP;
      const x2 = 16 + to * LANE_STEP;
      const y1 = e.fromY;
      const y2 = Math.min(e.toY, height);
      // A branch line keeps the color of its branch lane (the wider lane) from
      // the fork point all the way into the merge node.
      const color = PALETTE[Math.max(from, to) % PALETTE.length];
      if (x1 === x2) {
        parts.push(`<path d="M${x1} ${y1} L${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"/>`);
      } else if (to > from) {
        // Fork: leave the source lane immediately, then run in the new lane.
        const turn = Math.min(Math.max(1, y2 - y1), layout.rowHeight);
        const endY = y1 + turn;
        if (endY >= y2) {
          const mid = Math.max(1, (y2 - y1) / 2);
          parts.push(`<path d="M${x1} ${y1} C${x1} ${y1 + mid}, ${x2} ${y2 - mid}, ${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"/>`);
        } else {
          parts.push(`<path d="M${x1} ${y1} C${x1} ${y1 + turn / 2}, ${x2} ${endY - turn / 2}, ${x2} ${endY} L${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"/>`);
        }
      } else {
        // Merge: stay in the branch lane, then join the target lane at the end.
        const turn = Math.min(Math.max(1, y2 - y1), layout.rowHeight);
        const startY = y2 - turn;
        if (startY <= y1) {
          const mid = Math.max(1, (y2 - y1) / 2);
          parts.push(`<path d="M${x1} ${y1} C${x1} ${y1 + mid}, ${x2} ${y2 - mid}, ${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"/>`);
        } else {
          parts.push(`<path d="M${x1} ${y1} L${x1} ${startY} C${x1} ${startY + turn / 2}, ${x2} ${y2 - turn / 2}, ${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"/>`);
        }
      }
    }
    for (let i = 0; i < n; i++) {
      const r = layout.rows[i];
      const cx = 16 + r.lane * LANE_STEP;
      const cy = r.y;
      const color = PALETTE[r.lane % PALETTE.length];
      const merge = (r.commit.parents || []).length > 1;
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${merge ? 4.5 : 4}" fill="${merge ? "var(--bg, #fff)" : color}" stroke="${color}" stroke-width="${merge ? 2.5 : 1.5}"/>`);
    }
    parts.push("</svg>");
    return parts.join("");
  }

  const api = { layoutLanes, renderSvg, PALETTE, LANE_STEP };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.GitGraph = api;
})();
