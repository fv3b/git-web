/* Shared in-page context menu. Suppresses the browser menu unless a control
   explicitly handles the event and calls GitCtx.menu(). */
(function () {
  "use strict";
  let active = null;
  let styleReady = false;

  function ensureStyle() {
    if (styleReady || document.getElementById("git-ctx-style")) { styleReady = true; return; }
    const s = document.createElement("style");
    s.id = "git-ctx-style";
    s.textContent = `
      .git-ctx { position: fixed; z-index: 500; min-width: 190px; max-width: 360px; max-height: calc(100vh - 8px); overflow: auto; background: var(--card, #fff);
        border: 1px solid var(--line, #d4d4d4); box-shadow: 0 6px 22px rgba(0,0,0,.18); padding: 3px; border-radius: 5px;
        font: 13px "Segoe UI", "Microsoft YaHei", sans-serif; color: var(--ink, #333); }
      .git-ctx button { display: block; width: 100%; text-align: left; border: 0; background: transparent;
        padding: 5px 10px; color: var(--ink, #333); border-radius: 3px; font: inherit; cursor: pointer; }
      .git-ctx button:hover { background: var(--hover, #e8f1fb); color: var(--accent, #2f6fb3); }
      .git-ctx button:disabled { opacity: .45; cursor: default; background: transparent; color: var(--muted, #666); }
      .git-ctx button.danger { color: var(--bad, #dc2626); }
      .git-ctx .git-ctx-hint-mark { float: right; margin-left: 16px; color: var(--faint, #999); font-size: 11px; line-height: 1.7; }
      .git-ctx .git-ctx-sep { height: 1px; background: var(--line, #e5e7eb); margin: 3px 1px; }
      html[data-theme="dark"] .git-ctx { box-shadow: 0 6px 22px rgba(0,0,0,.55); }
    `;
    document.head.appendChild(s);
    styleReady = true;
  }

  function close() {
    if (window.GitHint) window.GitHint.hide();
    if (active) { active.remove(); active = null; }
    document.querySelectorAll(".ctx-menu").forEach((el) => el.remove());
    document.removeEventListener("mousedown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
  }

  function onOutside(e) {
    if (active && !active.contains(e.target)) close();
  }
  function onKey(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  }

  function menu(e, items) {
    ensureStyle();
    close();
    const box = document.createElement("div");
    box.className = "git-ctx";
    for (const item of items || []) {
      if (!item) {
        const sep = document.createElement("div");
        sep.className = "git-ctx-sep";
        box.appendChild(sep);
        continue;
      }
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = item.label;
      if (item.hint) {
        const mark = document.createElement("span");
        mark.className = "git-ctx-hint-mark";
        mark.textContent = "?";
        mark.setAttribute("aria-hidden", "true");
        b.appendChild(mark);
        if (window.GitHint) window.GitHint.attach(b, item.hint);
      }
      if (item.danger) b.className = "danger";
      if (item.disabled) b.disabled = true;
      b.onclick = () => {
        close();
        if (!item.disabled && item.run) item.run();
      };
      box.appendChild(b);
    }
    const dialog = e.target?.closest?.("dialog[open]");
    (dialog || document.body).appendChild(box);
    const r = box.getBoundingClientRect();
    const x = Math.min(Math.max(4, e.clientX), Math.max(4, window.innerWidth - r.width - 8));
    const y = Math.min(Math.max(4, e.clientY), Math.max(4, window.innerHeight - r.height - 8));
    box.style.left = x + "px";
    box.style.top = y + "px";
    active = box;
    setTimeout(() => {
      document.addEventListener("mousedown", onOutside, true);
      document.addEventListener("keydown", onKey, true);
    }, 0);
    return box;
  }

  function manualCopy(value) {
    const dialog = document.createElement("dialog");
    dialog.innerHTML = `<p>已选中内容，按 Ctrl+C 或 ⌘C 复制</p><textarea readonly rows="4" cols="48"></textarea><form method="dialog"><button>关闭</button></form>`;
    const field = dialog.querySelector("textarea");
    field.value = value;
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
    field.select();
  }

  async function copy(text) {
    const value = String(text == null ? "" : text);
    if (!value) return false;
    // Use the original click while user activation is still available in embedded browsers.
    const previous = document.activeElement;
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.readOnly = true;
    ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    (document.querySelector("dialog:modal") || document.body).append(ta);
    ta.focus({preventScroll:true});
    ta.select();
    let wrote = false;
    ta.oncopy = e => {
      if (!e.clipboardData) return;
      e.clipboardData.setData("text/plain", value);
      e.preventDefault();
      wrote = true;
    };
    let ok = false;
    try { ok = document.execCommand("copy") && wrote; } catch {}
    ta.remove();
    previous?.focus?.({preventScroll:true});
    if (!ok) {
      try { await navigator.clipboard.writeText(value); }
      catch {
        manualCopy(value);
        return false;
      }
    }
    if (window.GitWeb?.toast) {
      const denied = await navigator.permissions?.query({name:"clipboard-write"}).then(p => p.state === "denied").catch(() => false);
      if (denied) GitWeb.toast("已请求复制，浏览器限制剪贴板访问", "", {label:"手动复制", run:() => manualCopy(value)});
      else GitWeb.toast("已复制");
    }
    return true;
  }

  function editMenu(e, target) {
    const start = target.selectionStart == null ? 0 : target.selectionStart;
    const end = target.selectionEnd == null ? 0 : target.selectionEnd;
    const selected = () => target.value.slice(target.selectionStart, target.selectionEnd);
    const replace = (text) => {
      const s = target.selectionStart, t = target.selectionEnd;
      target.setRangeText(text, s, t, "end");
      target.dispatchEvent(new Event("input", { bubbles: true }));
    };
    menu(e, [
      { label: "撤销", run: () => { try { document.execCommand("undo"); } catch (err) {} } },
      { label: "重做", run: () => { try { document.execCommand("redo"); } catch (err) {} } },
      null,
      { label: "剪切", disabled: start === end, run: async () => {
        const text = selected();
        if (await copy(text) && selected() === text) replace("");
      } },
      { label: "复制", disabled: start === end, run: () => copy(selected()) },
      { label: "粘贴", run: async () => {
        try {
          const text = await navigator.clipboard.readText();
          replace(text);
        } catch (err) {
          if (window.GitWeb && window.GitWeb.toast) window.GitWeb.toast("浏览器没有授予剪贴板读取权限", "err");
        }
      } },
      { label: "全选", run: () => target.select() },
    ]);
  }

  document.addEventListener("contextmenu", (e) => {
    if (e.defaultPrevented) return;
    close();
    const t = e.target;
    if (t && t.closest && t.closest("input, textarea")) {
      e.preventDefault();
      editMenu(e, t.closest("input, textarea"));
      return;
    }
    e.preventDefault();
  });

  window.GitCtx = { menu, editMenu, copy, close };
})();
