/* Image diff panel: side-by-side, swipe, onion skin, pixel diff. */
(function () {
  "use strict";

  const MAX_INLINE_BYTES = 20 * 1024 * 1024;
  const MAX_INLINE_PIXELS = 40 * 1000 * 1000;
  const MAX_DIFF_PIXELS = 4 * 1000 * 1000;
  const MODE_KEY = "git-web.imageDiffMode";
  const MAX_LOADS = 2;

  const MIME_LABEL = {
    "image/png": "PNG",
    "image/apng": "PNG",
    "image/jpeg": "JPEG",
    "image/gif": "GIF",
    "image/webp": "WEBP",
    "image/bmp": "BMP",
    "image/x-icon": "ICO",
    "image/avif": "AVIF",
    "image/svg+xml": "SVG",
  };

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));
  }

  function formatSize(value) {
    const bytes = Number(value);
    if (value == null || !Number.isFinite(bytes)) return "";
    if (bytes < 1024) return `${Math.max(0, Math.round(bytes))} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let size = bytes / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
      size /= 1024;
      unit++;
    }
    return `${size >= 10 ? size.toFixed(0) : size.toFixed(1)} ${units[unit]}`;
  }

  function formatKind(group) {
    const mime = String((group && group.mime) || "");
    if (MIME_LABEL[mime]) return MIME_LABEL[mime];
    if (group && group.kind === "svg") return "SVG";
    if (group && group.kind === "lfs") return "LFS";
    if (group && group.kind === "pdf") return "PDF";
    const name = String((group && group.path) || "").split(/[\\/]/).pop() || "";
    const dot = name.lastIndexOf(".");
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toUpperCase() : "图片";
  }

  function isAnimatedPath(path) {
    const name = String(path || "").split(/[\\/]/).pop() || "";
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
    return ext === "gif" || ext === "webp" || ext === "avif" || ext === "apng";
  }

  const IMAGE_EXTS = new Set(["png", "apng", "jpg", "jpeg", "jfif", "gif", "webp", "bmp", "ico", "avif"]);
  function kindForPath(path) {
    const name = String(path || "").split(/[\\/]/).pop() || "";
    const ext = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1).toLowerCase() : "";
    if (IMAGE_EXTS.has(ext)) return "image";
    if (ext === "svg") return "svg";
    if (ext === "pdf") return "pdf";
    return null;
  }

  function sideState(group) {
    const g = group || {};
    return {
      old: g.old_size != null && !g.old_lfs,
      new: g.new_size != null && !g.new_lfs,
    };
  }

  function groupSizesText(group) {
    if (group.old_lfs && group.new_lfs) return "LFS 指针";
    if (group.old_lfs) {
      return group.new_size != null ? `旧 LFS 指针 · 新 ${formatSize(group.new_size)}` : "旧 LFS 指针";
    }
    if (group.new_lfs) {
      return group.old_size != null ? `旧 ${formatSize(group.old_size)} · 新 LFS 指针` : "新 LFS 指针";
    }
    if (group.old_size != null && group.new_size != null) {
      return group.old_size === group.new_size
        ? `大小 ${formatSize(group.new_size)}`
        : `${formatSize(group.old_size)} → ${formatSize(group.new_size)}`;
    }
    if (group.old_size != null) return `删除 ${formatSize(group.old_size)}`;
    if (group.new_size != null) return `新增 ${formatSize(group.new_size)}`;
    return "";
  }

  function unavailableHtml(group) {
    const message = group.kind === "pdf" ? "PDF 文件，暂不支持预览" : "Git LFS 文件，暂不支持预览";
    const meta = [formatKind(group), groupSizesText(group)].filter(Boolean).join(" · ");
    return `<div class="image-diff image-diff-unavailable">
      <div class="image-diff-empty">${esc(message)}</div>
      <div class="image-diff-meta">${esc(meta)}</div>
    </div>`;
  }

  function scaledSize(width, height, maxPixels) {
    const w = Number(width) || 0;
    const h = Number(height) || 0;
    const cap = Number(maxPixels) || 0;
    if (w <= 0 || h <= 0 || cap <= 0) return { width: 0, height: 0 };
    const scale = Math.min(1, Math.sqrt(cap / (w * h)));
    return {
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
    };
  }

  function diffPercent(count, total) {
    const n = Number(count) || 0;
    const t = Number(total) || 0;
    if (t <= 0) return 0;
    return Math.round((n / t) * 1000) / 10;
  }

  function overlayWidth(oldW, oldH, newW, newH, availW, maxH) {
    const ow = Number(oldW) || 0;
    const oh = Number(oldH) || 0;
    const nw = Number(newW) || 0;
    const nh = Number(newH) || 0;
    const avail = Number(availW) || 0;
    const capH = Number(maxH) || 0;
    if (ow <= 0 || oh <= 0 || nw <= 0 || nh <= 0 || avail <= 0 || capH <= 0) return 0;
    const minAspect = Math.min(ow / oh, nw / nh);
    return Math.max(1, Math.round(Math.min(avail, Math.max(ow, nw), capH * minAspect)));
  }

  function modeEnabled(mode, state) {
    const s = state || {};
    const hasOld = !!s.old;
    const hasNew = !!s.new;
    if (mode === "side") return hasOld || hasNew;
    if (mode === "swipe" || mode === "onion") return hasOld && hasNew;
    if (mode === "diff") {
      return hasOld && hasNew
        && s.oldW != null && s.oldH != null && s.newW != null && s.newH != null
        && s.oldW === s.newW && s.oldH === s.newH;
    }
    return false;
  }

  function storedMode() {
    try {
      const value = localStorage.getItem(MODE_KEY);
      if (value === "side" || value === "swipe" || value === "onion" || value === "diff") {
        return value;
      }
    } catch (e) {}
    return "side";
  }

  function saveMode(mode) {
    try { localStorage.setItem(MODE_KEY, mode); } catch (e) {}
  }

  let activeLoads = 0;
  const loadQueue = [];

  function pumpLoads() {
    while (activeLoads < MAX_LOADS && loadQueue.length) {
      const job = loadQueue.shift();
      activeLoads++;
      Promise.resolve()
        .then(job)
        .catch(() => {})
        .finally(() => {
          activeLoads--;
          pumpLoads();
        });
    }
  }

  function enqueueLoad(job) {
    return new Promise((resolve, reject) => {
      loadQueue.push(() => Promise.resolve().then(job).then(resolve, reject));
      pumpLoads();
    });
  }

  function mount(host, group) {
    if (group.kind === "pdf" || group.kind === "lfs") {
      host.innerHTML = unavailableHtml(group);
      return { destroy: () => { host.innerHTML = ""; } };
    }
    const preview = !!group.preview;
    const sides = preview
      ? { old: false, new: group.new_size != null }
      : sideState(group);
    const oversized = (
      (group.old_size != null && group.old_size > MAX_INLINE_BYTES)
      || (group.new_size != null && group.new_size > MAX_INLINE_BYTES)
    );
    const saved = storedMode();
    const state = {
      group,
      mode: preview ? "side" : (saved === "diff" ? "side" : saved),
      old: { width: 0, height: 0, failed: false, failedMessage: "", source: null, sourcePromise: null },
      new: { width: 0, height: 0, failed: false, failedMessage: "", source: null, sourcePromise: null },
      destroyed: false,
      split: 50,
      opacity: 0.5,
      threshold: 0.1,
      diffBase: null,
      diffToken: 0,
      diffTimer: 0,
    };
    let resizeObserver = null;

    host.innerHTML = `<div class="image-diff">
      <div class="image-diff-head">
        <span class="image-diff-meta"></span>
        <span class="sp"></span>
        <div class="image-diff-modes" role="tablist"></div>
      </div>
      <div class="image-diff-stage"></div>
      <div class="image-diff-foot"><span class="image-diff-note"></span></div>
    </div>`;
    const root = host.querySelector(".image-diff");
    const metaEl = root.querySelector(".image-diff-meta");
    const modesEl = root.querySelector(".image-diff-modes");
    const stage = root.querySelector(".image-diff-stage");
    const noteEl = root.querySelector(".image-diff-note");

    function usable() {
      return {
        old: sides.old && !state.old.failed,
        new: sides.new && !state.new.failed,
        oldW: state.old.width,
        oldH: state.old.height,
        newW: state.new.width,
        newH: state.new.height,
      };
    }

    function dimensionsText() {
      const old = state.old;
      const now = state.new;
      if (sides.old && sides.new && old.width && now.width) {
        return `${old.width}×${old.height} → ${now.width}×${now.height}`;
      }
      if (sides.old && old.width) return `${old.width}×${old.height}`;
      if (sides.new && now.width) return `${now.width}×${now.height}`;
      return (sides.old || sides.new) && !oversized ? "读取尺寸…" : "";
    }

    function updateMeta() {
      const parts = [formatKind(group), dimensionsText(), groupSizesText(group)].filter(Boolean);
      metaEl.textContent = parts.join(" · ");
      const title = [];
      if (group.old_lfs) title.push("旧：LFS 指针");
      else if (group.old_size != null) title.push(`旧：${group.old_size} B`);
      if (group.new_lfs) title.push("新：LFS 指针");
      else if (group.new_size != null) title.push(`新：${group.new_size} B`);
      metaEl.title = title.join(" → ");
    }

    function updateNote() {
      if (preview) {
        noteEl.textContent = group.preview_note || "未改动";
        return;
      }
      if (state.mode === "diff") return;
      if (!sides.old && !sides.new) {
        noteEl.textContent = "";
        return;
      }
      if (state.mode === "side") {
        noteEl.textContent = sides.old && sides.new ? "" : "只显示存在的一侧";
        return;
      }
      const differ = state.old.width && state.new.width
        && (state.old.width !== state.new.width || state.old.height !== state.new.height);
      noteEl.textContent = differ ? "尺寸不同，按左上角对齐" : "";
    }

    function paneHtml(side) {
      const isOld = side === "old";
      const label = preview ? "当前" : (isOld ? "旧" : "新");
      const lfs = isOld ? group.old_lfs : group.new_lfs;
      const added = group.status === "A" || group.status === "U" || group.status === "?";
      const badge = preview ? "" : (!isOld && added ? "新增" : isOld && group.status === "D" ? "删除" : "");
      if (state[side].failed) {
        return `<figure class="image-diff-pane ${side}">
          <figcaption><span class="image-diff-label">${label}</span>${badge ? `<span class="image-diff-badge">${badge}</span>` : ""}</figcaption>
          <div class="image-diff-empty">${esc(state[side].failedMessage || "无法预览")}</div>
        </figure>`;
      }
      if (lfs) {
        return `<figure class="image-diff-pane ${side} lfs">
          <figcaption><span class="image-diff-label">${label}</span>${badge ? `<span class="image-diff-badge">${badge}</span>` : ""}</figcaption>
          <div class="image-diff-empty">LFS 指针，无法预览</div>
        </figure>`;
      }
      const url = isOld ? group.old_url : group.new_url;
      return `<figure class="image-diff-pane ${side}">
        <figcaption><span class="image-diff-label">${label}</span>${badge ? `<span class="image-diff-badge">${badge}</span>` : ""}</figcaption>
        <a class="image-diff-link" href="${esc(url)}" target="_blank" rel="noopener" draggable="false">
          <span class="image-diff-loading">加载中…</span>
          <img data-side="${side}" alt="${esc(group.path)} ${label}" loading="lazy" draggable="false">
        </a>
      </figure>`;
    }

    function loadSide(side) {
      if (state.destroyed || !sides[side] || state[side].failed) return;
      const img = stage.querySelector(`img[data-side="${side}"]`);
      if (!img) return;
      const url = side === "old" ? group.old_url : group.new_url;
      img.onload = () => {
        if (state.destroyed) return;
        const loading = img.closest(".image-diff-link")?.querySelector(".image-diff-loading");
        if (loading) loading.remove();
        img.classList.add("loaded");
        state[side].width = img.naturalWidth;
        state[side].height = img.naturalHeight;
        if (state[side].width * state[side].height > MAX_INLINE_PIXELS) {
          state[side].failed = true;
          state[side].failedMessage = "图片像素过大，未内嵌预览";
          render();
          return;
        }
        updateMeta();
        updateNote();
        renderModes();
        syncOverlayWidth();
      };
      img.onerror = () => {
        if (state.destroyed) return;
        state[side].failed = true;
        state[side].failedMessage = "浏览器无法预览这个格式";
        render();
      };
      enqueueLoad(() => new Promise((resolve) => {
        let done = false;
        let timer = 0;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        timer = setTimeout(finish, 10000);
        img.addEventListener("load", finish, { once: true });
        img.addEventListener("error", finish, { once: true });
        if (state.destroyed) { finish(); return; }
        img.src = url;
        if (img.complete) finish();
      }));
    }

    function renderSide() {
      const panes = [];
      if (sides.old) panes.push(paneHtml("old"));
      if (sides.new) panes.push(paneHtml("new"));
      if (!panes.length) {
        stage.innerHTML = `<div class="image-diff-empty">没有可预览的图片</div>`;
        updateNote();
        return;
      }
      stage.innerHTML = `<div class="image-diff-side${panes.length === 1 ? " single" : ""}">${panes.join("")}</div>`;
      syncSideLayout();
      if (sides.old) loadSide("old");
      if (sides.new) loadSide("new");
      updateNote();
    }

    function syncSideLayout() {
      const side = stage.querySelector(".image-diff-side");
      if (!side) return;
      side.classList.toggle("narrow", stage.clientWidth < 560);
    }

    function overlayImage(side, extra) {
      return `<div class="image-diff-layer ${side} ${extra || ""}">
        <img data-side="${side}" alt="${esc(group.path)} ${side === "old" ? "旧" : "新"}" loading="lazy" draggable="false">
      </div>`;
    }

    function overlayControls(mode) {
      const value = mode === "swipe" ? Math.round(state.split) : Math.round(state.opacity * 100);
      const label = mode === "swipe" ? "分割位置" : "透明度";
      const links = [
        sides.old ? `<a href="${esc(group.old_url)}" target="_blank" rel="noopener">旧图</a>` : "",
        sides.new ? `<a href="${esc(group.new_url)}" target="_blank" rel="noopener">新图</a>` : "",
      ].filter(Boolean).join("");
      return `<div class="image-diff-controls">
        <span class="image-diff-control-label">${label}</span>
        <input type="range" min="0" max="100" step="1" value="${value}" aria-label="${label}">
        <div class="image-diff-controls-links">${links}</div>
      </div>`;
    }

    function wireOverlay(mode) {
      const overlay = stage.querySelector(".image-diff-overlay");
      const range = stage.querySelector(".image-diff-controls input[type=range]");
      if (!overlay || !range) return;
      const divider = overlay.querySelector(".image-diff-divider");
      function apply(value) {
        if (mode === "swipe") {
          state.split = value;
          overlay.style.setProperty("--split", `${value}%`);
          if (divider) divider.style.left = `${value}%`;
          range.value = String(Math.round(value));
        } else {
          state.opacity = value / 100;
          overlay.style.setProperty("--opacity", String(state.opacity));
          range.value = String(Math.round(value));
        }
      }
      range.oninput = () => apply(Number(range.value));
      if (mode !== "swipe") return;
      function fromEvent(ev) {
        const rect = overlay.getBoundingClientRect();
        if (!rect.width) return;
        apply(Math.max(0, Math.min(100, ((ev.clientX - rect.left) / rect.width) * 100)));
      }
      overlay.onpointerdown = (ev) => {
        if (ev.button !== 0) return;
        ev.preventDefault();
        fromEvent(ev);
        overlay.setPointerCapture(ev.pointerId);
        overlay.onpointermove = (e) => { if (e.buttons) fromEvent(e); };
        overlay.onpointerup = () => { overlay.onpointermove = null; overlay.onpointerup = null; };
        overlay.onpointercancel = () => { overlay.onpointermove = null; overlay.onpointerup = null; };
      };
      overlay.ondragstart = (ev) => ev.preventDefault();
      overlay.onselectstart = (ev) => ev.preventDefault();
      overlay.onmousedown = (ev) => ev.preventDefault();
    }

    function syncOverlayWidth() {
      if (state.mode !== "swipe" && state.mode !== "onion") return;
      const overlay = stage.querySelector(".image-diff-overlay");
      if (!overlay) return;
      const avail = Math.max(40, (stage.clientWidth || 320) - 16);
      const maxH = Math.max(120, window.innerHeight * 0.6 - 40);
      const width = overlayWidth(
        state.old.width, state.old.height,
        state.new.width, state.new.height,
        avail, maxH,
      );
      if (!width) return;
      overlay.style.width = `${width}px`;
      overlay.style.margin = "0 auto";
      overlay.style.minHeight = "0px";
      overlay.classList.remove("loading");
      const controls = stage.querySelector(".image-diff-controls");
      if (controls) {
        controls.style.width = `${width}px`;
        controls.classList.remove("loading");
      }
    }

    function onResize() {
      syncOverlayWidth();
      syncSideLayout();
    }

    function renderOverlay(mode) {
      const newClass = mode === "swipe" ? "swipe-new" : "onion-new";
      stage.innerHTML = `<div class="image-diff-overlay" style="--split:${state.split}%; --opacity:${state.opacity}">
        ${overlayImage("old")}
        ${overlayImage("new", newClass)}
        ${mode === "swipe" ? `<div class="image-diff-divider" style="left:${state.split}%"></div>` : ""}
      </div>${overlayControls(mode)}`;
      const overlay = stage.querySelector(".image-diff-overlay");
      if (overlay) overlay.classList.add("loading");
      const controls = stage.querySelector(".image-diff-controls");
      if (controls) controls.classList.add("loading");
      loadSide("old");
      loadSide("new");
      wireOverlay(mode);
      syncOverlayWidth();
      updateNote();
    }

    async function loadDiffSource(side) {
      const entry = state[side];
      if (entry.source) return entry.source;
      if (entry.sourcePromise) return entry.sourcePromise;
      const url = side === "old" ? group.old_url : group.new_url;
      entry.sourcePromise = (async () => {
        const res = await fetch(url);
        if (!res.ok) throw new Error("读取图片失败");
        const blob = await res.blob();
        const target = scaledSize(state.old.width, state.old.height, MAX_DIFF_PIXELS);
        let bitmap = null;
        try {
          bitmap = await createImageBitmap(blob, {
            resizeWidth: target.width, resizeHeight: target.height, resizeQuality: "high",
          });
        } catch (e) {
          try { bitmap = await createImageBitmap(blob); } catch (e2) { bitmap = null; }
        }
        if (bitmap) {
          return {
            source: bitmap, width: bitmap.width, height: bitmap.height,
            close: () => bitmap.close && bitmap.close(),
          };
        }
        const img = new Image();
        img.src = url;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = target.width;
        canvas.height = target.height;
        canvas.getContext("2d").drawImage(img, 0, 0, target.width, target.height);
        return { source: canvas, width: target.width, height: target.height, close: () => {} };
      })();
      try {
        const src = await entry.sourcePromise;
        if (state.destroyed) {
          try { src.close(); } catch (e) {}
          throw new Error("cancelled");
        }
        entry.source = src;
        return src;
      } finally {
        entry.sourcePromise = null;
      }
    }

    function diffCanvas() {
      return stage.querySelector(".image-diff-canvas");
    }

    function diffPctEl() {
      return stage.querySelector(".image-diff-diff-pct");
    }

    function showDiffError(message) {
      const pct = diffPctEl();
      if (pct) pct.textContent = message;
    }

    function drawDiff(out, count, scaled) {
      const canvas = diffCanvas();
      if (!canvas) return;
      canvas.width = out.width;
      canvas.height = out.height;
      canvas.getContext("2d").putImageData(out, 0, 0);
      const pct = diffPercent(count, out.width * out.height);
      const label = diffPctEl();
      if (label) {
        label.textContent = `差异 ${pct.toFixed(1)}%`;
        label.title = `${count} 个差异像素`;
      }
      const notes = [];
      if (isAnimatedPath(group.path)) notes.push("动画，按首帧比较");
      if (scaled) notes.push("按缩放后计算");
      noteEl.textContent = notes.join(" · ");
    }

    async function runPixelmatch() {
      if (!state.diffBase) return;
      const token = ++state.diffToken;
      const { a, b, w, h, scaled } = state.diffBase;
      try {
        const mod = await import("/web/vendor/pixelmatch.js");
        if (token !== state.diffToken || state.destroyed) return;
        const outCanvas = document.createElement("canvas");
        outCanvas.width = w;
        outCanvas.height = h;
        const out = outCanvas.getContext("2d").createImageData(w, h);
        const count = mod.default(a, b, out.data, w, h, {
          threshold: state.threshold,
          includeAA: false,
          diffMask: false,
          alpha: 0.15,
        });
        if (token !== state.diffToken || state.destroyed) return;
        drawDiff(out, count, scaled);
      } catch (e) {
        if (token === state.diffToken) showDiffError("无法计算差异");
      }
    }

    async function computeDiffBase() {
      const token = ++state.diffToken;
      showDiffError("计算差异…");
      try {
        const [aSrc, bSrc] = await Promise.all([loadDiffSource("old"), loadDiffSource("new")]);
        if (token !== state.diffToken || state.destroyed) return;
        const target = scaledSize(state.old.width, state.old.height, MAX_DIFF_PIXELS);
        if (!target.width || !target.height) {
          showDiffError("无法读取图片尺寸");
          return;
        }
        const c1 = document.createElement("canvas");
        const c2 = document.createElement("canvas");
        c1.width = c2.width = target.width;
        c1.height = c2.height = target.height;
        const x1 = c1.getContext("2d");
        const x2 = c2.getContext("2d");
        x1.drawImage(aSrc.source, 0, 0, target.width, target.height);
        x2.drawImage(bSrc.source, 0, 0, target.width, target.height);
        const a = x1.getImageData(0, 0, target.width, target.height);
        const b = x2.getImageData(0, 0, target.width, target.height);
        state.diffBase = {
          a: a.data, b: b.data, w: target.width, h: target.height,
          scaled: target.width !== state.old.width || target.height !== state.old.height,
        };
        await runPixelmatch();
      } catch (e) {
        if (token === state.diffToken) showDiffError("无法计算差异");
      }
    }

    function renderDiff() {
      if (!modeEnabled("diff", usable())) {
        state.mode = "side";
        render();
        return;
      }
      stage.innerHTML = `<div class="image-diff-diff">
        <div class="image-diff-diff-head">
          <span class="image-diff-diff-pct">计算差异…</span>
          <label class="image-diff-threshold">灵敏度
            <input type="range" min="0.05" max="0.3" step="0.01" value="${state.threshold}" aria-label="差异灵敏度">
          </label>
        </div>
        <canvas class="image-diff-canvas"></canvas>
      </div>`;
      const range = stage.querySelector(".image-diff-threshold input");
      if (range) {
        range.oninput = () => {
          state.threshold = Number(range.value);
          clearTimeout(state.diffTimer);
          state.diffTimer = setTimeout(() => {
            if (state.destroyed) return;
            if (state.diffBase) runPixelmatch();
            else computeDiffBase();
          }, 150);
        };
      }
      if (state.diffBase) runPixelmatch();
      else computeDiffBase();
    }

    function renderModes() {
      if (preview) {
        modesEl.innerHTML = "";
        modesEl.classList.add("hidden");
        return;
      }
      modesEl.classList.remove("hidden");
      const modes = [
        { id: "side", label: "并排" },
        { id: "swipe", label: "滑动" },
        { id: "onion", label: "叠加" },
        { id: "diff", label: "差异" },
      ];
      const stateObj = usable();
      modesEl.innerHTML = modes.map((m) => {
        const disabled = !modeEnabled(m.id, stateObj);
        return `<button type="button" class="image-diff-mode${state.mode === m.id ? " on" : ""}" data-mode="${m.id}"${disabled ? " disabled" : ""}>${m.label}</button>`;
      }).join("");
      modesEl.querySelectorAll("button").forEach((btn) => {
        btn.onclick = () => {
          const mode = btn.getAttribute("data-mode");
          if (!modeEnabled(mode, usable())) return;
          state.mode = mode;
          saveMode(mode);
          render();
        };
      });
    }

    function render() {
      if (!modeEnabled(state.mode, usable())) state.mode = "side";
      if (state.mode === "side") renderSide();
      else if (state.mode === "swipe") renderOverlay("swipe");
      else if (state.mode === "onion") renderOverlay("onion");
      else if (state.mode === "diff") renderDiff();
      updateMeta();
      renderModes();
      updateNote();
    }

    function destroy() {
      state.destroyed = true;
      state.diffToken++;
      clearTimeout(state.diffTimer);
      if (resizeObserver) resizeObserver.disconnect();
      window.removeEventListener("resize", onResize);
      for (const side of ["old", "new"]) {
        try { state[side].source?.close(); } catch (e) {}
        state[side].source = null;
      }
      host.innerHTML = "";
    }

    if (oversized) {
      stage.innerHTML = `<div class="image-diff-empty">图片超过 20 MB，未内嵌预览</div>`;
      noteEl.textContent = "只显示类型和大小";
      modesEl.innerHTML = "";
      updateMeta();
      // Use a local teardown: the main destroy below closes over bindings
      // initialized after this early return.
      return { destroy: () => { host.innerHTML = ""; } };
    }

    resizeObserver = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(onResize)
      : null;
    if (resizeObserver) resizeObserver.observe(stage);
    window.addEventListener("resize", onResize);
    render();
    return { destroy };
  }

  const api = {
    mount, formatSize, formatKind, sideState,
    scaledSize, diffPercent, modeEnabled, isAnimatedPath, overlayWidth, kindForPath,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.GitImageDiff = api;
})();
