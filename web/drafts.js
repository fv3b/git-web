// Serialize writes per editor. The server forks a stale writer rather than overwriting a newer draft.
window.editorDrafts = function ({repo, path, name, post, warn, saved}) {
  const request = data => post("/api/drafts", {repo, path, ...data});
  const blank = () => ({id: crypto.randomUUID(), revision: ""});
  let ref = blank(), queue = Promise.resolve(), previous, closed = false;
  let merged = [];
  const handle = ({id, revision}) => ({id, revision});
  const remove = async item => {
    if (item?.revision) await request({action:"remove", ...handle(item)});
  };
  function enqueue(action) {
    queue = queue.then(action).catch(e => {
      previous = undefined;
      warn("跨浏览器草稿未同步：" + e.message);
    });
    return queue;
  }
  function write(snapshot) {
    if (closed || snapshot === undefined || snapshot?.text === previous?.text && snapshot?.sha === previous?.sha && previous !== undefined) return queue;
    previous = snapshot;
    return enqueue(async () => {
      if (!snapshot) {
        await remove(ref);
        ref = blank();
      } else {
        ref = handle(await request({action:"put", ...ref, name, text:snapshot.text,
          base:snapshot.base ?? "", sha:snapshot.sha ?? null, eol:snapshot.eol || "\n", merged}));
      }
      saved();
    });
  }
  return {
    write,
    snapshot: () => ({ref, merged}),
    resume(draft) {
      ref = draft.ref || handle(draft);
      if (!ref.id) ref = blank();
      merged = draft.merged || [];
      previous = draft;
    },
    async list() {
      const rows = (await request({action:"list"})).drafts;
      const used = new Set(rows.flatMap(d => d.merged.map(m => m.revision)));
      return rows.filter(d => !used.has(d.revision));
    },
    consume(draft) {
      merged.push(handle(draft), ...(draft.merged || []));
      previous = undefined;
    },
    async discard(draft) {
      const response = await request({action:"remove", ...handle(draft)});
      if (!response.removed) throw Error("另一窗口已更新该草稿，请重新打开后检查");
    },
    clear(close = false) {
      closed = close;
      previous = null;
      return enqueue(async () => {
        await remove(ref);
        ref = blank();
        if (!close) for (const item of merged) await remove(item);
        merged = [];
      });
    },
  };
};
