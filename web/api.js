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
    async confirmPaths(endpoint, body, title, message, okLabel) {
      const action = endpoint === "discard" ? "discard" : "delete";
      const {snapshot} = await window.GitApi.post(`/api/${action}-snapshot`, body);
      const info = window.GitWeb.state?.info;
      const branch = snapshot.branch.replace(/^refs\/heads\//, "");
      if (info && (info.head !== snapshot.head || (info.detached ? "" : info.branch) !== branch)) {
        throw Error("分支或提交已变化，请刷新后重新确认");
      }
      if (typeof message === "function") message = message(snapshot);
      if (!await window.GitWeb.confirm(title, message, {okLabel, danger:true})) return null;
      return window.GitApi.post(`/api/${endpoint}`, {...body, confirm:true, expected:snapshot});
    },
    discard(repo, paths, mergeMoves, title, message, okLabel) {
      return window.GitApi.confirmPaths("discard", {repo, paths, merge_moves:!!mergeMoves}, title, message, okLabel);
    },
  };
})();
