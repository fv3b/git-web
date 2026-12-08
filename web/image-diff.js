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

  function sideState(group) {
    const g = group || {};
    return {
      old: g.old_size != null && !g.old_lfs,
      new: g.new_size != null && !g.new_lfs,
    };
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
    const sides = sideState(group);
    const oversized = (
      (group.old_size != null && group.old_size > MAX_INLINE_BYTES)
      || (group.new_size != null && group.new_size > MAX_INLINE_BYTES)
    );
    const state = {
      group,
      mode: "side",
      old: { width: 0, height: 0, failed: false },
      new: { width: 0, height: 0, failed: false },
      destroyed: false,
      split: 50,
      opacity: 0.5,
      threshold: 0.1,
      diff: null,
    };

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

    function dimensionsText() {
      const old = state.old;
      const now = state.new;
      if (sides.old && sides.new && old.width && now.width) {
        return `${old.width}×${old.height} → ${now.width}×${now.height}`;
      }
      if (sides.old && old.width) return `${old.width}×${old.height}`;
      if (sides.new && now.width) return `${now.width}×${now.height}`;
      return sides.old || sides.new ? "读取尺寸…" : "";
    }

    function sizesText() {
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

    function updateMeta() {
      const parts = [formatKind(group), dimensionsText(), sizesText()].filter(Boolean);
      metaEl.textContent = parts.join(" · ");
      const title = [];
      if (group.old_lfs) title.push("旧：LFS 指针");
      else if (group.old_size != null) title.push(`旧：${group.old_size} B`);
      if (group.new_lfs) title.push("新：LFS 指针");
      else if (group.new_size != null) title.push(`新：${group.new_size} B`);
      metaEl.title = title.join(" → ");
    }

    function paneHtml(side) {
      const isOld = side === "old";
      const label = isOld ? "旧" : "新";
      const lfs = isOld ? group.old_lfs : group.new_lfs;
      const added = group.status === "A" || group.status === "U" || group.status === "?";
      const badge = !isOld && added ? "新增" : isOld && group.status === "D" ? "删除" : "";
      if (lfs) {
        return `<figure class="image-diff-pane ${side} lfs">
          <figcaption><span class="image-diff-label">${label}</span>${badge ? `<span class="image-diff-badge">${badge}</span>` : ""}</figcaption>
          <div class="image-diff-empty">LFS 指针，无法预览</div>
        </figure>`;
      }
      const url = isOld ? group.old_url : group.new_url;
      return `<figure class="image-diff-pane ${side}">
        <figcaption><span class="image-diff-label">${label}</span>${badge ? `<span class="image-diff-badge">${badge}</span>` : ""}</figcaption>
        <a class="image-diff-link" href="${esc(url)}" target="_blank" rel="noopener">
          <span class="image-diff-loading">加载中…</span>
          <img data-side="${side}" alt="${esc(group.path)} ${label}" loading="lazy">
        </a>
      </figure>`;
    }

    function paneError(side, message) {
      const pane = stage.querySelector(`.image-diff-pane.${side}`);
      if (!pane) return;
      const link = pane.querySelector(".image-diff-link");
      if (link) link.remove();
      if (!pane.querySelector(".image-diff-empty")) {
        const div = document.createElement("div");
        div.className = "image-diff-empty";
        div.textContent = message;
        pane.appendChild(div);
      }
    }

    function loadSide(side) {
      if (state.destroyed || !sides[side]) return;
      const img = stage.querySelector(`img[data-side="${side}"]`);
      if (!img) return;
      const url = side === "old" ? group.old_url : group.new_url;
      img.onload = () => {
        if (state.destroyed) return;
        const loading = img.closest(".image-diff-link")?.querySelector(".image-diff-loading");
        if (loading) loading.remove();
        state[side].width = img.naturalWidth;
        state[side].height = img.naturalHeight;
        if (state[side].width * state[side].height > MAX_INLINE_PIXELS) {
          state[side].failed = true;
          paneError(side, "图片像素过大，未内嵌预览");
        }
        updateMeta();
      };
      img.onerror = () => {
        if (state.destroyed) return;
        state[side].failed = true;
        paneError(side, "浏览器无法预览这个格式");
        updateMeta();
      };
      enqueueLoad(() => new Promise((resolve) => {
        const done = () => resolve();
        img.addEventListener("load", done, { once: true });
        img.addEventListener("error", done, { once: true });
        if (state.destroyed) { resolve(); return; }
        img.src = url;
        if (img.complete) resolve();
      }));
    }

    function renderSide() {
      const panes = [];
      if (sides.old) panes.push(paneHtml("old"));
      if (sides.new) panes.push(paneHtml("new"));
      if (!panes.length) {
        stage.innerHTML = `<div class="image-diff-empty">没有可预览的图片</div>`;
        noteEl.textContent = "";
        return;
      }
      stage.innerHTML = `<div class="image-diff-side${panes.length === 1 ? " single" : ""}">${panes.join("")}</div>`;
      if (sides.old) loadSide("old");
      if (sides.new) loadSide("new");
      noteEl.textContent = sides.old && sides.new ? "" : "只显示存在的一侧";
    }

    function renderModes() {
      const modes = [{ id: "side", label: "并排" }];
      modesEl.innerHTML = modes.map((m) =>
        `<button type="button" class="image-diff-mode${state.mode === m.id ? " on" : ""}" data-mode="${m.id}">${m.label}</button>`
      ).join("");
      modesEl.querySelectorAll("button").forEach((btn) => {
        btn.onclick = () => {
          const mode = btn.getAttribute("data-mode");
          if (!modeEnabled(mode, {
            old: sides.old && !state.old.failed, new: sides.new && !state.new.failed,
            oldW: state.old.width, oldH: state.old.height,
            newW: state.new.width, newH: state.new.height,
          })) return;
          state.mode = mode;
          saveMode(mode);
          render();
        };
      });
    }

    function render() {
      if (state.mode === "side") renderSide();
      renderModes();
      updateMeta();
    }

    function destroy() {
      state.destroyed = true;
      host.innerHTML = "";
    }

    if (oversized) {
      stage.innerHTML = `<div class="image-diff-empty">图片超过 20 MB，未内嵌预览</div>`;
      noteEl.textContent = "只显示类型和大小";
      modesEl.innerHTML = "";
      updateMeta();
      return { destroy };
    }

    render();
    return { destroy };
  }

  const api = {
    mount, formatSize, formatKind, sideState,
    scaledSize, diffPercent, modeEnabled,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.GitImageDiff = api;
})();
