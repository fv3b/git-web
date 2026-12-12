import test from "node:test";
import assert from "node:assert/strict";

// editor-core.js is a browser IIFE. Give it the small globals it touches at
// load time, then exercise copySelection with a fake CodeMirror document.
globalThis.window = globalThis;
const store = new Map();
globalThis.localStorage = {
  getItem: (key) => store.has(key) ? store.get(key) : null,
  setItem: (key, value) => store.set(key, String(value)),
};
globalThis.document = { cookie: "" };
await import("../web/editor-core.js");
const core = globalThis.window.GitEditorCore;

function makeDoc(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") starts.push(i + 1);
  }
  const lineAt = (pos) => {
    const p = Math.max(0, Math.min(Number(pos) || 0, text.length));
    let n = 0;
    while (n + 1 < starts.length && starts[n + 1] <= p) n += 1;
    const from = starts[n];
    const to = n + 1 < starts.length ? starts[n + 1] - 1 : text.length;
    return { number: n + 1, from, to, text: text.slice(from, to) };
  };
  return {
    length: text.length,
    lines: starts.length,
    lineAt,
    line: (n) => lineAt(starts[Math.max(0, Math.min(n - 1, starts.length - 1))]),
    sliceString: (from, to) => text.slice(from, to),
  };
}

function makeView(text, ranges) {
  const doc = makeDoc(text);
  const source = typeof ranges[0] === "number" ? [ranges] : ranges;
  const list = source.map(([from, to]) => ({ from, to, empty: from === to }));
  return {
    state: {
      doc,
      selection: { main: list[0], ranges: list },
      sliceDoc: (from, to) => text.slice(from, to),
    },
  };
}

const plainCM = { getChunks: () => null, getOriginalDoc: () => null };
const diffCM = (origText, chunks) => ({
  getChunks: () => ({ chunks }),
  getOriginalDoc: () => makeDoc(origText),
});

function cookie(name, on) {
  globalThis.document.cookie = `${name}=${on ? "1" : "0"}`;
}

test("plain editor copies the exact selection even when 含删除行 is on", () => {
  cookie("gitweb_copy_deleted", true);
  const view = makeView("alpha beta\nsecond\n", [0, 1]);
  assert.equal(core.copySelection(view, plainCM), "a");
});

test("plain editor ignores a stale merge baseline setting", () => {
  cookie("gitweb_copy_deleted", true);
  const view = makeView("alpha beta\nsecond\n", [0, 11]);
  assert.equal(core.copySelection(view, plainCM), "alpha beta\n");
});

test("复制含行号 keeps a partial selection instead of expanding the line", () => {
  cookie("gitweb_copy_lines", true);
  const view = makeView("alpha beta\nsecond\n", [0, 1]);
  assert.equal(core.copySelection(view, plainCM), "     1 a");
});

test("复制含行号 in a diff keeps the +/- sign without 含删除行", () => {
  cookie("gitweb_copy_deleted", false);
  cookie("gitweb_copy_lines", true);
  const view = makeView("new line\n", [0, 3]);
  const cm = diffCM("old line\n", [{ fromA: 0, toA: 9, fromB: 0, toB: 9 }]);
  assert.equal(core.copySelection(view, cm), "+    1 new");
});

test("merge copy of a partial line copies only the selected characters", () => {
  cookie("gitweb_copy_deleted", true);
  const view = makeView("new line\n", [0, 3]);
  const cm = diffCM("old line\n", [{ fromA: 0, toA: 9, fromB: 0, toB: 9 }]);
  assert.equal(core.copySelection(view, cm), "new");
});

test("merge copy of whole lines still includes deleted lines", () => {
  cookie("gitweb_copy_deleted", true);
  const view = makeView("new line\n", [0, 9]);
  const cm = diffCM("old line\n", [{ fromA: 0, toA: 9, fromB: 0, toB: 9 }]);
  assert.equal(core.copySelection(view, cm), "old line\nnew line");
});

test("multiple selections are copied together", () => {
  cookie("gitweb_copy_deleted", false);
  cookie("gitweb_copy_lines", false);
  const view = makeView("alpha beta\nsecond\n", [[0, 1], [6, 10]]);
  assert.equal(core.copySelection(view, plainCM), "a\nbeta");
});

test("editor font size defaults to 13 and clamps to the supported range", () => {
  store.delete("git-web.editorFontSize");
  assert.equal(core.fontSize(), 13);
  core.setFontSize(99);
  assert.equal(core.fontSize(), 18);
  core.setFontSize(1);
  assert.equal(core.fontSize(), 11);
  core.setFontSize(14);
  assert.equal(core.fontSize(), 14);
});
