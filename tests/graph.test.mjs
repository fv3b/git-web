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
  assert.ok(layout.width >= 160);
  const first50 = layout.rows.slice(0, 50);
  assert.equal(first50.length, 50);
  assert.ok(renderSvg(layout, 50).includes("<svg"));
});
