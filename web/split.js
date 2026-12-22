/* Tiny draggable splitter helper. */
(function () {
  "use strict";
  function drag(handle, onMove, onDone) {
    if (!handle) return;
    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      handle.classList.add("dragging");
      document.body.classList.add("split-dragging");
      try { handle.setPointerCapture(e.pointerId); } catch (err) {}
      const move = (ev) => { onMove(ev); };
      const up = () => {
        handle.classList.remove("dragging");
        document.body.classList.remove("split-dragging");
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        if (onDone) onDone();
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    });
  }
  function num(key, fallback) {
    try {
      const v = parseFloat(localStorage.getItem(key));
      return Number.isFinite(v) ? v : fallback;
    } catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(key, String(value)); } catch (e) {}
  }
  function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }
  window.GitSplit = { drag, num, save, clamp };
})();
