import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { formatSize, formatKind, sideState, modeEnabled } = require("../web/image-diff.js");

test("formatSize and formatKind", () => {
  assert.equal(formatSize(999), "999 B");
  assert.equal(formatSize(1536), "1.5 KB");
  assert.equal(formatKind({ kind: "image", mime: "image/png", path: "a.png" }), "PNG");
  assert.equal(formatKind({ kind: "image", path: "a.webp" }), "WEBP");
  assert.equal(formatKind({ kind: "svg", path: "a.svg" }), "SVG");
});

test("sideState hides missing and LFS sides", () => {
  assert.deepEqual(sideState({ old_size: 3, new_size: 4 }), { old: true, new: true });
  assert.deepEqual(sideState({ old_size: null, new_size: 4 }), { old: false, new: true });
  assert.deepEqual(sideState({ old_size: 130, new_size: 4, old_lfs: true }), { old: false, new: true });
});

test("swipe and onion need both sides", () => {
  assert.equal(modeEnabled("swipe", { old: true, new: true }), true);
  assert.equal(modeEnabled("swipe", { old: false, new: true }), false);
  assert.equal(modeEnabled("onion", { old: true, new: false }), false);
});
