import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { formatSize, formatKind, sideState, modeEnabled, scaledSize, diffPercent, isAnimatedPath, overlayWidth, kindForPath } = require("../web/image-diff.js");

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

test("diff helpers", () => {
  assert.equal(diffPercent(25, 100), 25);
  const s = scaledSize(4000, 3000, 4_000_000);
  assert.ok(s.width * s.height <= 4_000_000);
  assert.ok(Math.abs(s.width / s.height - 4 / 3) < 0.01);
});

test("diff mode requires equal dimensions", () => {
  assert.equal(modeEnabled("diff", { old: true, new: true, oldW: 10, oldH: 10, newW: 10, newH: 10 }), true);
  assert.equal(modeEnabled("diff", { old: true, new: true, oldW: 10, oldH: 10, newW: 20, newH: 10 }), false);
});

test("animated formats use the first frame", () => {
  assert.equal(isAnimatedPath("a.gif"), true);
  assert.equal(isAnimatedPath("a.webp"), true);
  assert.equal(isAnimatedPath("a.avif"), true);
  assert.equal(isAnimatedPath("a.png"), false);
});

test("overlay width fits the image, not the whole panel", () => {
  assert.equal(overlayWidth(120, 80, 120, 80, 691, 500), 120);
  assert.equal(overlayWidth(1416, 861, 1336, 801, 1000, 500), 822);
  assert.equal(overlayWidth(100, 400, 100, 400, 1000, 500), 100);
  assert.equal(overlayWidth(1000, 100, 1000, 100, 500, 500), 500);
});

test("formatKind and sideState handle SVG/LFS", () => {
  assert.equal(formatKind({ kind: "svg", path: "icon.svg" }), "SVG");
  assert.equal(formatKind({ kind: "lfs", path: "photo.png" }), "LFS");
  assert.deepEqual(sideState({ old_size: 130, new_size: 4, old_lfs: true }), { old: false, new: true });
  assert.deepEqual(sideState({ old_size: 130, new_size: 200, old_lfs: true, new_lfs: true }), { old: false, new: false });
});

test("kindForPath covers file-manager fallback", () => {
  assert.equal(kindForPath("a.png"), "image");
  assert.equal(kindForPath("a.SVG"), "svg");
  assert.equal(kindForPath("a.pdf"), "pdf");
  assert.equal(kindForPath("a.txt"), null);
});
