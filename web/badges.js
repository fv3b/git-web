/* Shared branch/status count badges and file status labels. */
(function () {
  "use strict";
  const META = {
    dirty: { label: "未提交", title: (n) => `${n} 个未提交文件` },
    ahead: { label: "待推", title: (n) => `${n} 个提交待推送` },
    behind: { label: "待拉", title: (n) => `${n} 个提交待拉取` },
  };
  const STATUS = {
    A: { label: "新增", title: "新增到 Git 的文件" },
    M: { label: "修改", title: "已修改的文件" },
    D: { label: "删除", title: "已删除的文件" },
    R: { label: "移动", title: "文件改名或移动到其他目录" },
    C: { label: "冲突", title: "合并冲突，需要处理" },
    U: { label: "未跟踪", title: "还没加入 Git 的文件（新建或外部拷入）" },
    I: { label: "忽略", title: "被 .gitignore 忽略的文件" },
    T: { label: "类型变更", title: "文件类型发生变化" },
  };
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (ch) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
    }[ch]));
  }
  function one(kind, n) {
    n = Number(n) || 0;
    if (!n) return "";
    const m = META[kind];
    return `<span class="count-badge ${kind}" title="${m.title(n)}">${m.label} ${n}</span>`;
  }
  function unlinked() {
    return `<span class="count-badge unlinked" title="当前分支没有跟踪远程分支；推送时会自动建立跟踪">未关联</span>`;
  }
  function html(counts) {
    const c = counts || {};
    return one("dirty", c.dirty) + one("ahead", c.ahead) + one("behind", c.behind)
      + (c.unlinked ? unlinked() : "");
  }
  function statusBadge(code) {
    const raw = String(code || "").toUpperCase();
    if (!raw) return "";
    const key = raw === "?" ? "U" : raw;
    const meta = STATUS[key] || { label: "其他", title: `Git 状态 ${raw}` };
    return `<span class="st st-${esc(key.toLowerCase())}" title="${esc(meta.title)}">${esc(meta.label)}</span>`;
  }
  function pendingBadge() {
    return `<span class="st st-pending" title="已标记冲突已解决">待暂存</span>`;
  }
  function statusLabel(code) {
    const raw = String(code || "").toUpperCase();
    if (!raw) return "";
    return (STATUS[raw === "?" ? "U" : raw] || { label: "其他" }).label;
  }
  const api = { html, one, statusBadge, statusLabel, pendingBadge };
  if (typeof window !== "undefined") window.GitBadges = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
