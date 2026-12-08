import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { layoutLanes, renderSvg } = require("../web/graph.js");

const c = (hash, parents = []) => ({ hash, parents, subject: hash, author: "a", date: "2026-01-01", refs: [] });

test("linear history uses one lane", () => {
  const layout = layoutLanes([c("c3", ["c2"]), c("c2", ["c1"]), c("c1")]);
  assert.equal(layout.rows.length, 3);
  assert.deepEqual(layout.rows.map((r) => r.lane), [0, 0, 0]);
});

test("branch and merge get distinct lanes and a curve edge", () => {
  const layout = layoutLanes([
    c("m", ["a", "b"]),
    c("a", ["base"]),
    c("b", ["base"]),
    c("base"),
  ]);
  const lanes = new Set(layout.rows.map((r) => r.lane));
  assert.ok(lanes.size >= 2);
  assert.ok(layout.edges.some((e) => e.fromLane !== e.toLane));
});

test("octopus merge keeps all parents", () => {
  const layout = layoutLanes([
    c("m", ["a", "b", "c"]),
    c("a", []), c("b", []), c("c", []),
  ]);
  assert.equal(layout.edges.filter((e) => e.fromLane === 0).length, 3);
});

test("multiple roots do not lose rows", () => {
  const layout = layoutLanes([c("a"), c("b"), c("c", ["b"])]);
  assert.equal(layout.rows.length, 3);
  assert.equal(new Set(layout.rows.map((r) => r.hash)).size, 3);
});

test("200 commits stay bounded and first 50 lanes match", () => {
  const commits = [];
  for (let i = 0; i < 200; i++) commits.push(c(`c${i}`, i < 199 ? [`c${i + 1}`] : []));
  const layout = layoutLanes(commits);
  assert.equal(layout.rows.length, 200);
  assert.ok(layout.width < 160);
  const first50 = layout.rows.slice(0, 50);
  assert.equal(first50.length, 50);
  assert.ok(renderSvg(layout, 50).includes("<svg"));
});

test("fork and merge edges use one branch color", () => {
  const layout = layoutLanes([
    c("m", ["a", "b"]),
    c("a", ["base"]),
    c("b", ["base"]),
    c("base"),
  ]);
  const paths = [...renderSvg(layout).matchAll(/<path d="([^"]+)" stroke="([^"]+)"/g)]
    .map((m) => ({ d: m[1], stroke: m[2] }));
  const fork = paths.find((p) => p.d === "M16 14 C16 28, 29 28, 29 42 L29 70");
  const merge = paths.find((p) => p.d === "M29 70 C29 84, 16 84, 16 98");
  assert.ok(fork);
  assert.ok(merge);
  assert.equal(fork.stroke, "var(--lane-1, #4caf50)");
  assert.equal(merge.stroke, "var(--lane-1, #4caf50)");
});

test("mainline keeps lane 0 when a side branch already waits for the merge base", () => {
  const layout = layoutLanes([
    c("m", ["main", "side"]),
    c("side", ["base"]),
    c("main", ["base"]),
    c("base"),
  ]);
  assert.equal(layout.rows.find((r) => r.hash === "main").lane, 0);
  assert.equal(layout.rows.find((r) => r.hash === "base").lane, 0);
  assert.equal(layout.rows.find((r) => r.hash === "side").lane, 1);
});

test("repeated merges reuse lanes instead of growing forever", () => {
  const commits = [];
  const n = 12;
  for (let i = 0; i < n; i++) {
    const next = i + 1 < n ? `m${i + 1}` : "base";
    commits.push(c(`m${i}`, [`p${i}`, `s${i}`]));
    commits.push(c(`p${i}`, [next]));
    commits.push(c(`s${i}`, [next]));
  }
  commits.push(c("base"));
  const layout = layoutLanes(commits);
  assert.equal(layout.rows.length, n * 3 + 1);
  assert.equal(layout.maxLane, 1);
  assert.ok(layout.width < 160);
});
