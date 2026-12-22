/* Parent-side iframe wrappers for the archive editor/diff. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const getTheme = () => (document.documentElement.dataset.theme === "dark" ? "dark" : "light");

  function mountEditor(host, { repo, path, readonly, view, autoReveal, newFile, text, name, restoring, sessionId, onDirty, onState, onError, onSaveAs, onShortcut, onDraft }) {
    const frame = document.createElement("iframe");
    frame.className = "editor-frame";
    frame.src = "/web/editor-frame.html";
    host.replaceChildren(frame);
    let ready = false;
    let loaded = false;
    let pendingDiff = null;
    let pendingGoto = null;
    let activeState = true;
    let saveSeq = 0;
    const saveWaiters = new Map();
    const settleSaves = (ok) => {
      for (const resolve of saveWaiters.values()) resolve(ok);
      saveWaiters.clear();
    };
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
        loaded = false;
        const reveal = typeof autoReveal === "function" ? !!autoReveal() : !!autoReveal;
        send("init", {
          repo, path, name, restoring, sessionId, readonly: !!readonly, view: pendingDiff || view || "all",
          theme: getTheme(), autoReveal: reveal, newFile: !!newFile, text: text || "",
        });
        send("setActive", { active: activeState });
      } else if (msg.type === "loaded") {
        loaded = true;
        if (pendingGoto) {
          send("goto", pendingGoto);
          pendingGoto = null;
        }
      } else if (msg.type === "dirty") {
        if (onDirty) onDirty(!!msg.dirty);
      } else if (msg.type === "saveResult") {
        const resolve = saveWaiters.get(msg.id);
        if (resolve) {
          saveWaiters.delete(msg.id);
          resolve(!!msg.ok);
        }
      } else if (msg.type === "saved" || msg.type === "changed" || msg.type === "binary" || msg.type === "changes" || msg.type === "recovered") {
        if (onState) onState(msg);
      } else if (msg.type === "saveAs") {
        if (onSaveAs) onSaveAs(msg.text || "");
      } else if (msg.type === "draft") {
        if (onDraft) onDraft(msg.text || "");
      } else if (msg.type === "shortcut") {
        if (onShortcut) onShortcut(msg.name);
      } else if (msg.type === "toast") {
        window.GitWeb.toast(msg.message, msg.kind);
      } else if (msg.type === "confirm") {
        window.GitWeb.confirm(
          msg.title || "确认",
          msg.message || "",
          { okLabel: msg.okLabel || "确定" },
        ).then((ok) => send("confirmResult", { id: msg.id, ok: !!ok }));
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
      jumpChange: direction => send("jumpChange", { direction }),
      setAutoReveal: (on, revealNow) => send("setAutoReveal", { autoReveal: !!on, revealNow: !!revealNow }),
      refresh: () => send("refresh"),
      save: () => send("save"),
      saveAndWait: () => new Promise((resolve) => {
        const id = ++saveSeq;
        const timer = setTimeout(() => {
          if (saveWaiters.delete(id)) resolve(false);
        }, 60000);
        saveWaiters.set(id, (ok) => {
          clearTimeout(timer);
          resolve(ok);
        });
        send("saveNow", { id });
      }),
      setActive: (active) => { activeState = !!active; send("setActive", { active: activeState }); },
      adoptPath: (path, text, sha) => send("adoptPath", { path, text, sha }),
      gotoLine: (line, column) => {
        const payload = { line, column };
        if (loaded) send("goto", payload);
        else pendingGoto = payload;
      },
      destroy: () => {
        send("destroy");
        settleSaves(false);
        window.removeEventListener("message", onMsg);
        window.removeEventListener("git-web:theme-changed", onTheme);
        frame.remove();
      },
    };
  }

  function mountDiff(host, { oldText, newText, navigate = false, plain = false, line, onTrace }) {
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
        send("init", { oldText, newText, navigate, plain, line, theme: getTheme() });
      } else if (msg.source === "git-web-diff" && msg.type === "trace") {
        onTrace?.(msg.range);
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
