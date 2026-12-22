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
  async function load() {
    try {
      const seed = {};
      for (const k of keys) {
        let v = localStorage.getItem(k);
        if (cookies[k]) v = document.cookie.split("; ").find(c => c.startsWith(cookies[k]+"="))?.split("=")[1] ?? v;
        if (v != null) seed[k] = k === "git-web.historyCols" ? columns(v) : v;
      }
      const {values} = await request({seed});
      for (const k of keys) {
        let v = values[k];
        if (v == null) continue;
        if (k === "git-web.historyCols") {
          const local = JSON.parse(localStorage.getItem(k) || "{}");
          v = JSON.stringify({...local, ...JSON.parse(v)});
        }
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
    if (key === "git-web.historyCols") {
      value = columns(value);
      if (old && columns(old) === value) return;
    }
    const send = () => request({changes:{[key]:String(value)}}).catch(warn);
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
