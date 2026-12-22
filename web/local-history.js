(() => {
  const labels = {save:"保存", delete:"删除", discard:"丢弃", restore:"恢复",
    checkout:"切换分支", branch:"新建分支", merge:"合并", "merge-abort":"中止合并",
    "stash-apply":"应用贮藏", stash:"贮藏", reset:"重置", pull:"拉取",
    "git-edit":"逐行丢弃", "git-block":"丢弃改动块"};
  document.getElementById("local-history").onclick = () => {
    const repo = GitWeb.state.repo;
    const post = (action, args={}) => GitApi.post("/api/local-history", {repo, action, ...args});
    const body = document.createElement("div");
    body.className = "local-versions";
    const add = (tag, text, click) => {
      const el = document.createElement(tag);
      el.textContent = text;
      if (click) el.onclick = async () => {
        el.disabled = true;
        try { await click(); } catch (e) { GitWeb.toast(e.message, "err"); }
        finally { el.disabled = false; }
      };
      body.append(el);
      return el;
    };
    async function list(before) {
      const {items, more} = await post("list", {before});
      body.replaceChildren();
      add("p", "操作前的文件版本 · 仅本机 · 最长 30 天，容量不足时提前清理");
      if (before) add("button", "返回最新记录", () => list());
      if (!items.length) add("p", "当前仓库暂无可恢复的版本。");
      for (const item of items) {
        const when = new Date(item.ts*1000).toLocaleString();
        const label = `${when} · ${labels[item.action] || item.action}前 · ${item.source} · ${item.size} 字节`;
        add("button", `${item.path}\n${label}`, async () => {
          const {text, truncated, expected} = await post("preview", {id:item.id});
          body.replaceChildren();
          add("button", "‹ 返回列表", () => list(before));
          add("h4", item.path);
          add("p", label);
          add("pre", text == null ? "无法预览，恢复时保留原始字节。" :
            (text || "（空文件）") + (truncated ? "\n… 仅显示开头" : ""));
          add("p", expected.sha ? "将覆盖当前工作区文件，覆盖前会留存当前版本。暂存区保持不变。" :
            "将在当前工作区重建文件。暂存区保持不变。");
          add("button", "恢复到工作区", async () => {
            if (repo !== GitWeb.state.repo) throw Error("仓库已切换，请重新打开本地历史");
            await post("restore", {id:item.id, expected, confirm:true});
            if (body.isConnected) GitWeb.hideModal();
            GitWeb.toast(`已恢复：${item.path}`);
            await Promise.allSettled([GitWeb.refreshRepo(), GitWeb.refreshWorktree()]);
          }).className = "primary";
        });
      }
      if (more) add("button", "更早的版本 ›", () => list(items.at(-1).id));
    }
    GitWeb.showModal({title:"本地历史", body, actions:[{label:"关闭", onClick:() => GitWeb.hideModal()}]});
    add("p", "正在读取…");
    list().catch(e => { body.textContent = e.message; });
  };
})();
