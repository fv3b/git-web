import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { statusBadge, statusLabel, pendingBadge } = require("../web/badges.js");
const { html } = require("../web/badges.js");

test("file status badges use Chinese labels", () => {
  assert.equal(statusLabel("M"), "修改");
  assert.equal(statusLabel("A"), "新增");
  assert.equal(statusLabel("D"), "删除");
  assert.equal(statusLabel("R"), "移动");
  assert.equal(statusLabel("U"), "未跟踪");
  assert.equal(statusLabel("?"), "未跟踪");
  assert.equal(statusLabel("I"), "忽略");
  assert.equal(statusLabel("C"), "冲突");
  assert.equal(statusLabel("T"), "类型变更");
  assert.equal(statusLabel("X"), "其他");
  assert.equal(statusLabel(""), "");
});

test("status badge keeps code colors but not the letter", () => {
  const badge = statusBadge("M");
  assert.match(badge, /class="st st-m"/);
  assert.match(badge, />修改</);
  assert.doesNotMatch(badge, />M</);
  assert.match(statusBadge("U"), />未跟踪</);
  assert.match(statusBadge("?"), /class="st st-u"/);
  assert.match(statusBadge("C"), />冲突</);
});

test("conflict badge is distinct and pending is separate", () => {
  assert.match(statusBadge("C"), /class="st st-c"/);
  assert.match(statusBadge("C"), />冲突</);
  assert.match(pendingBadge(), /class="st st-pending"/);
  assert.match(pendingBadge(), />待暂存</);
});

test("unlinked badge has no fake count", () => {
  const badge = html({ ahead: 22, unlinked: true });
  assert.match(badge, /待推 22/);
  assert.match(badge, />未关联</);
  assert.doesNotMatch(badge, /未关联 1/);
});
