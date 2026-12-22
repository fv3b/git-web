/* Home recent-list "置顶" helpers: pin order and toggling. */
(function () {
  "use strict";
  function clean(list) {
    const out = [];
    for (const raw of Array.isArray(list) ? list : []) {
      const value = String(raw == null ? "" : raw).trim();
      if (value && !out.includes(value)) out.push(value);
    }
    return out;
  }
  // Pinned first in pin order, then the remaining recents in recency order.
  function order(pinned, recentList) {
    const pins = clean(pinned);
    const rest = clean(recentList).filter((item) => !pins.includes(item));
    return pins.concat(rest);
  }
  function toggle(pinned, repo) {
    const pins = clean(pinned);
    const target = String(repo == null ? "" : repo).trim();
    if (!target) return pins;
    const index = pins.indexOf(target);
    if (index >= 0) pins.splice(index, 1);
    else pins.unshift(target);
    return pins;
  }
  const api = { clean, order, toggle };
  if (typeof window !== "undefined") window.GitHomePins = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
