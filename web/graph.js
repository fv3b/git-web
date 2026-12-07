/* Lane layout + SVG rendering for the SourceTree-style commit graph. */
(function () {
  "use strict";
  const PALETTE = [
    "var(--lane-0, #4a90e2)", "var(--lane-1, #4caf50)", "var(--lane-2, #9c27b0)", "var(--lane-3, #ff9800)",
    "var(--lane-4, #f44336)", "var(--lane-5, #00acc1)", "var(--lane-6, #8d6e63)", "var(--lane-7, #3f51b5)",
  ];

  function layoutLanes(commits, opts) {
    const rowHeight = (opts && opts.rowHeight) || 28;
    const minWidth = (opts && opts.minWidth) || 160;
    const active = [];
    const rows = [];
    const edges = [];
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
      active[lane] = parents[0];
      let firstLane = lane;
      edges.push({ from: lane, fromLane: lane, fromY: row.y, toHash: parents[0], toLane: firstLane });
      for (let p = 1; p < parents.length; p++) {
        let pl = active.indexOf(parents[p]);
        if (pl < 0) {
          pl = freeLane();
          active[pl] = parents[p];
        }
        maxLane = Math.max(maxLane, pl);
        edges.push({ from: lane, fromLane: lane, fromY: row.y, toHash: parents[p], toLane: pl });
      }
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
    const width = Math.max(minWidth, 24 + (maxLane + 1) * 14);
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
      const x1 = 16 + e.from * 14;
      const x2 = 16 + e.toLane * 14;
      const y1 = e.fromY;
      const y2 = Math.min(e.toY, height);
      const color = PALETTE[e.from % PALETTE.length];
      if (x1 === x2) {
        parts.push(`<path d="M${x1} ${y1} L${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"/>`);
      } else {
        const mid = Math.max(6, (y2 - y1) / 2);
        parts.push(`<path d="M${x1} ${y1} C${x1} ${y1 + mid}, ${x2} ${y2 - mid}, ${x2} ${y2}" stroke="${color}" stroke-width="2" fill="none"/>`);
      }
    }
    for (let i = 0; i < n; i++) {
      const r = layout.rows[i];
      const cx = 16 + r.lane * 14;
      const cy = r.y;
      const color = PALETTE[r.lane % PALETTE.length];
      const merge = (r.commit.parents || []).length > 1;
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${merge ? 4.5 : 4}" fill="${merge ? "var(--bg, #fff)" : color}" stroke="${color}" stroke-width="${merge ? 2.5 : 1.5}"/>`);
    }
    parts.push("</svg>");
    return parts.join("");
  }

  const api = { layoutLanes, renderSvg, PALETTE };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.GitGraph = api;
})();
