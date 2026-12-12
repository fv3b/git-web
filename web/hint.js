/* Shared hover explanation card. Shows a small floating card next to a row or
   menu item; the card never takes pointer events, so it cannot block clicks. */
(function () {
  "use strict";
  let box = null;
  let anchor = null;

  function ensureBox() {
    if (box) return box;
    box = document.createElement("div");
    box.className = "git-hint";
    box.hidden = true;
    document.body.appendChild(box);
    return box;
  }

  function render(content) {
    const el = ensureBox();
    el.replaceChildren();
    const data = typeof content === "string" ? { body: content } : (content || {});
    if (data.title) {
      const title = document.createElement("div");
      title.className = "git-hint-title";
      title.textContent = data.title;
      el.appendChild(title);
    }
    if (data.body) {
      const body = document.createElement("div");
      body.className = "git-hint-body";
      body.textContent = data.body;
      el.appendChild(body);
    }
    if (data.meta) {
      const meta = document.createElement("div");
      meta.className = "git-hint-meta";
      meta.textContent = data.meta;
      el.appendChild(meta);
    }
  }

  function place() {
    if (!box || !anchor) return;
    const row = anchor.getBoundingClientRect();
    const card = box.getBoundingClientRect();
    let left = row.right + 10;
    if (left + card.width > window.innerWidth - 8) {
      left = Math.max(8, row.left - card.width - 10);
    }
    let top = Math.min(Math.max(8, row.top), Math.max(8, window.innerHeight - card.height - 8));
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
  }

  function show(target, content) {
    if (!target || !content) return;
    const el = ensureBox();
    anchor = target;
    render(content);
    el.hidden = false;
    el.style.visibility = "hidden";
    place();
    el.style.visibility = "";
  }

  function hide() {
    if (box) box.hidden = true;
    anchor = null;
  }

  function update(target, content) {
    if (anchor !== target || !box || box.hidden) return;
    render(content);
    place();
  }

  function isOpenFor(target) {
    return !!box && !box.hidden && anchor === target;
  }

  function attach(target, content) {
    if (!target || !content) return;
    target.addEventListener("mouseenter", () => show(target, content));
    target.addEventListener("mouseleave", hide);
    target.addEventListener("click", hide);
    target.addEventListener("blur", hide);
  }

  document.addEventListener("scroll", hide, true);
  window.addEventListener("resize", hide);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hide();
  });

  window.GitHint = { show, hide, update, isOpenFor, attach };
})();
