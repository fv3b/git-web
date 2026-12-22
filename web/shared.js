window.GitShared = (() => {
  const keys = new Set(("theme recent pinned mergeMoves showHidden showIgnored fileLayout fileMode autoRevealChange svgView editDiffView " +
    "fileHistorySide hunkWrap copyWithLines copyWithDeleted imageDiffMode commitModel splitCommit historyMetaOpen historyMetaFields " +
    "historyCols tagMode autoFetch autoFetchMinutes").split(" ").map(k => "git-web." + k));
  const cookies = {"git-web.copyWithLines":"gitweb_copy_lines", "git-web.copyWithDeleted":"gitweb_copy_deleted"};
  async function request(data) {
    const body = JSON.stringify(data);
    const res = await fetch("/api/state", {method:"POST", headers:{"Content-Type":"application/json"}, body,
      keepalive:new Blob([body]).size < 60000});
    const result = await res.json();
    if (!result.ok) throw Error(result.error || "共享状态不可用");
    return result;
  }
  function warn(e) {
    (window.GitWeb || parent.GitWeb)?.toast("跨浏览器同步失败：" + e.message, "err");
  }
  const columns = value => JSON.stringify({visible:JSON.parse(value).visible});
  const historyKey = "git-web.historyCols";
  // 各偏好独立更新，避免旧窗口调整一项时覆盖其他窗口的选择。
  const historyFields = {
    dateMode: "git-web.historyDateMode",
    authorMode: "git-web.historyAuthorMode",
    statMode: "git-web.historyStatMode",
    order: "git-web.historyColumnOrder",
  };
  function historyPrefs(cols) {
    const prefs = {};
    for (const [field, key] of Object.entries(historyFields)) {
      if (cols[field] != null) prefs[key] = field === "order" ? JSON.stringify(cols[field]) : cols[field];
    }
    return prefs;
  }
  async function load() {
    try {
      const seed = {};
      for (const k of keys) {
        let v = localStorage.getItem(k);
        if (cookies[k]) v = document.cookie.split("; ").find(c => c.startsWith(cookies[k]+"="))?.split("=")[1] ?? v;
        if (v != null) seed[k] = k === historyKey ? columns(v) : v;
      }
      const local = JSON.parse(localStorage.getItem(historyKey) || "{}");
      Object.assign(seed, historyPrefs(local));
      const {values} = await request({seed});
      const cols = JSON.parse(values[historyKey] || "{}");
      for (const [field, key] of Object.entries(historyFields)) {
        if (values[key] != null) cols[field] = field === "order" ? JSON.parse(values[key]) : values[key];
      }
      if (Object.keys(cols).length) values[historyKey] = JSON.stringify({...local, ...cols});
      for (const k of keys) {
        let v = values[k];
        if (v == null) continue;
        localStorage.setItem(k, v);
        if (cookies[k]) document.cookie = `${cookies[k]}=${v}; path=/; max-age=31536000; SameSite=Lax`;
      }
    } catch (e) { warn(e); }
  }
  const writes = new Map();
  function set(key, value) {
    const old = localStorage.getItem(key);
    localStorage.setItem(key, value);
    if (!keys.has(key)) return;
    const changes = {};
    if (key === historyKey) {
      const previous = historyPrefs(JSON.parse(old || "{}"));
      for (const [pref, next] of Object.entries(historyPrefs(JSON.parse(value)))) {
        if (previous[pref] !== next) changes[pref] = next;
      }
      value = columns(value);
      if (!old || columns(old) !== value) changes[key] = value;
      if (!Object.keys(changes).length) return;
    } else changes[key] = String(value);
    const send = () => request({changes}).catch(warn);
    writes.set(key, (writes.get(key) || Promise.resolve()).then(send));
  }
  function store(repo, name) {
    let revision, queue = Promise.resolve();
    return value => {
      const snapshot = structuredClone(value);
      const task = queue.then(async () => {
        const result = await request({repo, name, revision, value:snapshot});
        revision = result.revision;
        return result.value;
      });
      queue = task.catch(() => {});
      return task;
    };
  }
  return {load, set, store, warn};
})();
