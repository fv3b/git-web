/* Minimal fetch wrapper for git-web. */
(function () {
  "use strict";
  window.esc = function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[c]));
  };
  // badges.js 加载失败时仍显示 Git 状态码，避免阻断文件列表和提交审查。
  window.GitBadges ??= {
    html: () => "",
    statusLabel: code => String(code || ""),
    statusBadge: code => `<span class="st">${window.esc(code)}</span>`,
    pendingBadge: () => '<span class="st st-pending">待暂存</span>',
  };
  async function request(method, path, params, body, signal) {
    const url = new URL(path, window.location.origin);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
      }
    }
    const opts = { method, headers: {}, signal };
    if (body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    let data;
    try { data = await res.json(); } catch (e) { data = { ok: false, error: "响应不是 JSON" }; }
    if (!res.ok || !data.ok) {
      const err = new Error(data.error || `HTTP ${res.status}`);
      err.code = data.code;
      err.status = res.status;
      err.detail = data.detail || "";
      throw err;
    }
    return data;
  }
  window.GitApi = {
    get: (path, params, signal) => request("GET", path, params, undefined, signal),
    post: (path, body, params) => request("POST", path, params, body),
  };
})();
