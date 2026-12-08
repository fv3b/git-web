/* Parent-side iframe wrappers for the archive editor/diff. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const getTheme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

  function mountEditor(host, { repo, path, readonly, view, autoReveal, onDirty, onState, onError }) {
    const frame = document.createElement("iframe");
    frame.className = "editor-frame";
    frame.src = "/web/editor-frame.html";
    host.replaceChildren(frame);
    let ready = false;
    let pendingDiff = null;
    const send = (type, payload = {}) => {
      if (frame.contentWindow) frame.contentWindow.postMessage({ source: "git-web-parent", type, ...payload }, "*");
    };
    const onTheme = () => send("setTheme", { theme: getTheme() });
    const onMsg = (ev) => {
      if (ev.source !== frame.contentWindow) return;
      const msg = ev.data || {};
      if (msg.source !== "git-web-editor") return;
      if (msg.type === "ready") {
        ready = true;
        const reveal = typeof autoReveal === "function" ? !!autoReveal() : !!autoReveal;
        send("init", {
          repo, path, readonly: !!readonly, view: pendingDiff || view || "all",
          theme: getTheme(), autoReveal: reveal,
        });
      } else if (msg.type === "dirty") {
        if (onDirty) onDirty(!!msg.dirty);
      } else if (msg.type === "saved" || msg.type === "changed" || msg.type === "binary") {
        if (onState) onState(msg);
      } else if (msg.type === "toast") {
        window.GitWeb.toast(msg.message, msg.kind);
      } else if (msg.type === "alert") {
        const body = document.createElement("p");
        body.className = "dialog-text";
        body.textContent = String(msg.message || "");
        window.GitWeb.showModal({
          title: "提示",
          body,
          actions: [{ label: "关闭", onClick: () => window.GitWeb.hideModal() }],
        });
      } else if (msg.type === "error") {
        if (onError) onError(msg.message);
      } else if (msg.type === "compare") {
        const body = document.createElement("div");
        body.className = "compare-body";
        const d = mountDiff(body, { oldText: msg.oldText, newText: msg.newText });
        window.GitWeb.showModal({
          title: "磁盘上的文件 ↔ 本页未保存的编辑",
          body,
          actions: [{ label: "关闭", onClick: () => { d.destroy(); window.GitWeb.hideModal(); } }],
        });
      }
    };
    window.addEventListener("message", onMsg);
    window.addEventListener("git-web:theme-changed", onTheme);
    return {
      frame,
      setDiffView: (v) => { pendingDiff = v; send("setDiffView", { view: v }); },
      setAutoReveal: (on, revealNow) => send("setAutoReveal", { autoReveal: !!on, revealNow: !!revealNow }),
      refresh: () => send("refresh"),
      save: () => send("save"),
      destroy: () => {
        send("destroy");
        window.removeEventListener("message", onMsg);
        window.removeEventListener("git-web:theme-changed", onTheme);
        frame.remove();
      },
    };
  }

  function mountDiff(host, { oldText, newText }) {
    const frame = document.createElement("iframe");
    frame.className = "diff-frame";
    frame.src = "/web/diff-frame.html";
    host.replaceChildren(frame);
    let ready = false;
    const send = (type, payload = {}) => {
      if (frame.contentWindow) frame.contentWindow.postMessage({ source: "git-web-parent", type, ...payload }, "*");
    };
    const onTheme = () => send("setTheme", { theme: getTheme() });
    const onMsg = (ev) => {
      if (ev.source !== frame.contentWindow) return;
      const msg = ev.data || {};
      if (msg.source === "git-web-diff" && msg.type === "ready" && !ready) {
        ready = true;
        send("init", { oldText, newText, theme: getTheme() });
      }
    };
    window.addEventListener("message", onMsg);
    window.addEventListener("git-web:theme-changed", onTheme);
    return {
      frame,
      destroy: () => {
        send("destroy");
        window.removeEventListener("message", onMsg);
        window.removeEventListener("git-web:theme-changed", onTheme);
        frame.remove();
      },
    };
  }

  window.GitEditor = { mountEditor, mountDiff };
})();
