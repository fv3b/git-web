/* Shared branch/status count badges. Used by the repo header and the Git sidebar. */
(function () {
  "use strict";
  const META = {
    dirty: { label: "未提交", title: (n) => `${n} 个未提交文件` },
    ahead: { label: "待推", title: (n) => `${n} 个提交待推送` },
    behind: { label: "待拉", title: (n) => `${n} 个提交待拉取` },
  };
  function one(kind, n) {
    n = Number(n) || 0;
    if (!n) return "";
    const m = META[kind];
    return `<span class="count-badge ${kind}" title="${m.title(n)}">${m.label} ${n}</span>`;
  }
  function html(counts) {
    const c = counts || {};
    return one("dirty", c.dirty) + one("ahead", c.ahead) + one("behind", c.behind);
  }
  window.GitBadges = { html, one };
})();
