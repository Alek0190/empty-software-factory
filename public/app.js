import { marked } from "/vendor/marked.js";

marked.setOptions({ gfm: true, breaks: false });

// ---------- state ----------
const S = {
  st: null, // settings, pages, crons, context, feed
  catalog: null,
  agent: null,
  live: { text: "", thinking: "" },
  editing: null, // page id being edited
  collapsed: new Set(load("collapsed", [])),
  awaitingReview: false,
  settingsTab: load("settingsTab", "model"),
  cronEdit: null, // cron id or "new"
  inspected: new Set(),
  dragId: null,
};

function load(key, fallback) {
  try {
    const v = localStorage.getItem(`esf:${key}`);
    return v === null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
}
function save(key, value) {
  try {
    localStorage.setItem(`esf:${key}`, JSON.stringify(value));
  } catch {}
}

const $ = (sel, root = document) => root.querySelector(sel);
const app = $("#app");

// ---------- utils ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "html") el.innerHTML = v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const ALLOWED_URL = /^(https?:|mailto:|\/|#|\.\/|data:image\/(png|jpe?g|gif|webp);)/i;
function sanitize(html) {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  doc.querySelectorAll("script,style,iframe,object,embed,link,meta,form,base,svg,math").forEach((n) => n.remove());
  for (const el of doc.body.querySelectorAll("*")) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || name === "style" || name === "srcdoc") el.removeAttribute(attr.name);
      else if ((name === "href" || name === "src") && !ALLOWED_URL.test(attr.value.trim())) el.removeAttribute(attr.name);
    }
    if (el.tagName === "A") {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    }
    if (el.tagName === "INPUT") el.setAttribute("disabled", "");
  }
  return doc.body.innerHTML;
}
const md = (text) => sanitize(marked.parse(text ?? ""));

function fmtTokens(n) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}K`;
  return String(n);
}
function ago(iso) {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 0) return `in ${until(iso)}`;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
function until(iso) {
  const s = Math.max(0, Math.round((Date.parse(iso) - Date.now()) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
function scheduleLabel(min) {
  if (min === 1) return "every minute";
  if (min < 60) return `every ${min} min`;
  if (min === 60) return "hourly";
  if (min === 1440) return "daily";
  if (min % 1440 === 0) return `every ${min / 1440} days`;
  if (min % 60 === 0) return `every ${min / 60} h`;
  return `every ${min} min`;
}

function toast(text, kind = "") {
  const el = h("div", { class: `toast ${kind}` }, text);
  $("#toasts").append(el);
  setTimeout(() => el.remove(), kind === "error" ? 6000 : 3000);
}

// ---------- api ----------
async function post(url, body) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}
/** Every UI control goes through the same action registry the agent uses. */
async function act(name, input = {}) {
  try {
    return (await post(`/api/actions/${name}`, { input })).result;
  } catch (err) {
    toast(err.message, "error");
    throw err;
  }
}

// ---------- icons ----------
const ICON = {
  page: '<svg class="ico" viewBox="0 0 20 20"><path d="M5 2.5h6.5L15 6v11.5H5z"/><path d="M11.5 2.5V6H15"/></svg>',
  folder: '<svg class="ico" viewBox="0 0 20 20"><path d="M2.5 5h5l1.5 2h8.5v9h-15z"/></svg>',
  caret: '<svg class="caret" viewBox="0 0 20 20"><path d="M6 8l4 4 4-4"/></svg>',
  edit: '<svg viewBox="0 0 20 20"><path d="M13.5 3.5l3 3L7 16H4v-3z"/></svg>',
  trash: '<svg viewBox="0 0 20 20"><path d="M4 6h12M8 6V4h4v2M6 6l1 10.5h6L14 6"/></svg>',
  plus: '<svg viewBox="0 0 20 20"><path d="M10 4v12M4 10h12"/></svg>',
  close: '<svg viewBox="0 0 20 20"><path d="M5 5l10 10M15 5L5 15"/></svg>',
  factory: '<svg viewBox="0 0 32 32"><path d="M5 26V13l7 4.5V13l7 4.5V13l8 5v8z"/><path d="M9 26v-4h4v4"/></svg>',
};
const iconEl = (svg) => {
  const t = document.createElement("template");
  t.innerHTML = svg;
  return t.content.firstElementChild;
};

// ---------- resizable side panels ----------
// Widths are a per-browser convenience (localStorage), applied as the CSS vars the grid reads.
const PANEL_LIMITS = { left: [180, 640, 260], right: [280, 960, 400] }; // [min, max, default]
const FOCUS_MIN = 320;
function applyPanelWidths() {
  for (const side of ["left", "right"]) app.style.setProperty(`--${side}-w`, `${load(`panelWidth-${side}`, PANEL_LIMITS[side][2])}px`);
}
function clampPanel(side, px) {
  const [min, max] = PANEL_LIMITS[side];
  const other = side === "left" ? "right" : "left";
  const otherOpen = side === "left" ? S.st?.settings.rightSidebarOpen : S.st?.settings.leftSidebarOpen;
  const otherW = otherOpen === false ? 0 : load(`panelWidth-${other}`, PANEL_LIMITS[other][2]);
  const room = window.innerWidth - otherW - FOCUS_MIN;
  return Math.round(Math.max(min, Math.min(max, room, px)));
}
function setPanelWidth(side, px) {
  const w = clampPanel(side, px);
  app.style.setProperty(`--${side}-w`, `${w}px`);
  save(`panelWidth-${side}`, w);
}
function addResizeHandle(panel, side) {
  const handle = h("div", { class: "resize-handle", role: "separator", "aria-orientation": "vertical", tabindex: "0", title: "Drag to resize · double-click to reset", "aria-label": side === "left" ? "Resize page tree" : "Resize agent panel" });
  // The panel grows when dragged away from its own screen edge.
  const growsRight = () => panel.getBoundingClientRect().left < window.innerWidth / 2;
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = panel.getBoundingClientRect().width;
    const dir = growsRight() ? 1 : -1;
    app.classList.add("resizing");
    handle.classList.add("active");
    const move = (ev) => setPanelWidth(side, startW + (ev.clientX - startX) * dir);
    const end = () => {
      app.classList.remove("resizing");
      handle.classList.remove("active");
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", end);
      handle.removeEventListener("pointercancel", end);
    };
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", end);
    handle.addEventListener("pointercancel", end);
  });
  handle.addEventListener("dblclick", () => setPanelWidth(side, PANEL_LIMITS[side][2]));
  handle.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    e.stopPropagation(); // keep global hotkeys out of it
    const step = (e.shiftKey ? 64 : 16) * (e.key === "ArrowRight" ? 1 : -1) * (growsRight() ? 1 : -1);
    setPanelWidth(side, panel.getBoundingClientRect().width + step);
  });
  panel.append(handle);
}
addResizeHandle($("#pages-panel"), "left");
addResizeHandle($("#agent-panel"), "right");
applyPanelWidths();

// ---------- layout ----------
function renderLayout() {
  const s = S.st.settings;
  document.documentElement.dataset.theme = s.theme;
  app.classList.toggle("left-closed", !s.leftSidebarOpen);
  app.classList.toggle("right-closed", !s.rightSidebarOpen);
  app.classList.toggle("swap", s.sidebarSide === "right");
  app.classList.toggle("ctx-footer", s.contextBarMode === "footer");
  app.classList.toggle("ctx-navbar", s.contextBarMode === "navbar");
  $("#brand-purpose").textContent = s.domainPurpose || "";
  $("#custom-toggle").checked = !!s.customPromptEnabled;
  $("#custom-toggle").disabled = !s.customPrompt.trim();
  renderQuickSelects();
  renderStatus();
  renderContextBar();
}

// Live model catalogs for OpenRouter / Venice, fetched once per page load through list_models.
const MODEL_CACHE = {};
function providerModels(provider) {
  if (provider === "anthropic") return S.catalog.models.map((x) => ({ id: x.id, label: x.label.replace("Claude ", "") }));
  const entry = MODEL_CACHE[provider];
  if (!entry) {
    MODEL_CACHE[provider] = { loading: true, models: [] };
    post("/api/actions/list_models", { input: { provider } })
      .then((r) => (MODEL_CACHE[provider] = { models: r.result.models }))
      .catch((err) => (MODEL_CACHE[provider] = { error: err.message, models: [] }))
      .finally(() => {
        renderQuickSelects();
        if ($("#settings-modal").open && S.settingsTab === "model") renderSettings(false);
      });
  }
  return MODEL_CACHE[provider].models;
}

function renderQuickSelects() {
  const s = S.st.settings;
  const m = $("#quick-model");
  const models = providerModels(s.provider);
  const list = models.some((x) => x.id === s.model) ? models : [{ id: s.model, label: s.model }, ...models];
  m.replaceChildren(...list.map((x) => h("option", { value: x.id, selected: x.id === s.model }, s.provider === "anthropic" ? x.label : x.id)));
  m.title = `Model (${S.catalog.providers.find((p) => p.id === s.provider)?.label ?? s.provider})`;
  const e = $("#quick-effort");
  e.replaceChildren(...S.catalog.efforts.map((x) => h("option", { value: x, selected: x === s.effort }, `${x} thinking`)));
}

const STATUS_TEXT = { idle: "Idle", thinking: "Thinking", executing: "Executing tools", compacting: "Compacting", error: "Error" };
function renderStatus() {
  const a = S.agent || { status: "idle", queued: 0 };
  const busy = a.status !== "idle" && a.status !== "error";
  let label = STATUS_TEXT[a.status] || a.status;
  if (a.status === "idle" && S.awaitingReview) label = "Awaiting review";
  let sub = "";
  if (busy && a.current?.source === "cron") sub = `cron: ${a.current.cronName}`;
  else if (busy && a.iteration) sub = `step ${a.iteration}`;
  if (a.queued) sub += `${sub ? " · " : ""}${a.queued} queued`;
  const el = h(
    "div",
    { class: `status${S.awaitingReview && a.status === "idle" ? " review" : ""}`, "data-status": a.status, title: a.lastError || "Agent status" },
    h("span", { class: "dot" }),
    h("span", { class: "label" }, label),
    sub ? h("span", { class: "sub" }, sub) : null,
  );
  document.querySelectorAll(".status-slot").forEach((slot) => slot.replaceChildren());
  $(`.status-slot[data-slot="${S.st.settings.statusPosition}"]`).append(el);
  $("#agent-panel").classList.toggle("busy", busy);
  $("#stop-agent").disabled = !busy && !a.queued;
  $("#queue-note").textContent = a.queued ? `${a.queued} message${a.queued > 1 ? "s" : ""} queued behind the current task` : "";
}

// The meter spans the full configurable range so the markers do not jump while dragged.
const CTX_SCALE_MAX = 900_000; // matches set_compaction's upper bound
const CTX_MIN = 50_000;
const CTX_SNAP = 10_000;

function renderContextBar() {
  if (S.ctxDrag) return; // a drag in progress owns the bar until it is released
  const s = S.st.settings;
  const c = S.st.context;
  document.querySelectorAll(".context-slot").forEach((slot) => slot.replaceChildren());
  if (s.contextBarMode === "hidden") return;
  const pos = (n) => `${Math.min(100, (n / CTX_SCALE_MAX) * 100)}%`;
  const cls = c.inputTokens >= s.forcedCompactionThreshold * 0.9 ? "danger" : s.autoCompaction && c.inputTokens >= s.autoCompactionThreshold * 0.85 ? "warn" : "";
  const marker = (kind, value, label) =>
    h(
      "div",
      { class: `tick ${kind}${kind === "auto" && !s.autoCompaction ? " off" : ""}`, "data-kind": kind, role: "slider", tabindex: "0", "aria-label": label, "aria-valuemin": CTX_MIN, "aria-valuemax": CTX_SCALE_MAX, "aria-valuenow": value, title: `${label}: ${fmtTokens(value)} — drag to change` },
      h("span", { class: "tick-label" }, fmtTokens(value)),
    );
  const nums = () =>
    `${fmtTokens(c.inputTokens)} / ${fmtTokens(s.autoCompactionThreshold)}${s.autoCompaction ? "" : " (off)"} · ${fmtTokens(s.forcedCompactionThreshold)} max${c.compactions ? ` · ${c.compactions} compacted` : ""}`;
  const build = () => {
    const bar = h(
      "div",
      { class: "context-bar", title: `Context: ${c.inputTokens.toLocaleString()} tokens. Drag the markers to set when the agent compacts: auto-compaction ${s.autoCompaction ? "on" : "off"} at ${fmtTokens(s.autoCompactionThreshold)}, forced at ${fmtTokens(s.forcedCompactionThreshold)}.` },
      h("span", {}, "ctx"),
      h(
        "div",
        { class: "meter" },
        h("div", { class: `fill ${cls}` }),
        marker("auto", s.autoCompactionThreshold, "Auto-compaction threshold"),
        marker("forced", s.forcedCompactionThreshold, "Forced compaction limit"),
      ),
      h("span", { class: "nums" }, nums()),
      h("button", { title: "Cycle context bar mode (C)", onclick: cycleContextBar, "aria-label": "Cycle context bar mode" }, "⇅"),
    );
    bar.querySelector(".fill").style.width = pos(c.inputTokens);
    bar.querySelector(".tick.auto").style.left = pos(s.autoCompactionThreshold);
    bar.querySelector(".tick.forced").style.left = pos(s.forcedCompactionThreshold);
    for (const t of bar.querySelectorAll(".tick")) wireCtxMarker(t, bar);
    return bar;
  };
  $(`.context-slot[data-slot="${s.contextBarMode}"]`)?.append(build());
  // On narrow screens the navbar center is hidden; mirror into the footer.
  if (s.contextBarMode === "navbar") $(`.context-slot[data-slot="footer"]`).append(build());
}

/** Drag (or arrow-key) a threshold marker; the value is saved through set_compaction on release. */
function wireCtxMarker(tick, bar) {
  const kind = tick.dataset.kind;
  const meter = bar.querySelector(".meter");
  const limits = () => {
    const s = S.st.settings;
    // auto may not pass forced, and forced may not drop below auto.
    return kind === "auto" ? [CTX_MIN, s.forcedCompactionThreshold] : [Math.max(CTX_MIN, s.autoCompactionThreshold), CTX_SCALE_MAX];
  };
  const clamp = (v) => {
    const [lo, hi] = limits();
    return Math.max(lo, Math.min(hi, Math.round(v / CTX_SNAP) * CTX_SNAP));
  };
  const show = (v) => {
    tick.style.left = `${(v / CTX_SCALE_MAX) * 100}%`;
    tick.querySelector(".tick-label").textContent = fmtTokens(v);
    tick.setAttribute("aria-valuenow", v);
  };
  const commit = (v) => {
    const s = S.st.settings;
    const key = kind === "auto" ? "autoCompactionThreshold" : "forcedCompactionThreshold";
    if (v === s[key]) return renderContextBar();
    // Turning the auto marker on again by dragging it is the expected intent.
    const patch = kind === "auto" ? { autoCompactionThreshold: v, autoCompaction: true } : { forcedCompactionThreshold: v };
    act("set_compaction", patch).then(
      () => toast(`${kind === "auto" ? "Auto-compaction" : "Forced compaction"} set to ${fmtTokens(v)} tokens`),
      () => renderContextBar(),
    );
  };
  tick.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    tick.setPointerCapture(e.pointerId);
    S.ctxDrag = true;
    tick.classList.add("dragging");
    let value = Number(tick.getAttribute("aria-valuenow"));
    const move = (ev) => {
      const r = meter.getBoundingClientRect();
      value = clamp(((ev.clientX - r.left) / r.width) * CTX_SCALE_MAX);
      show(value);
    };
    const end = (ev) => {
      tick.removeEventListener("pointermove", move);
      tick.removeEventListener("pointerup", end);
      tick.removeEventListener("pointercancel", end);
      tick.classList.remove("dragging");
      S.ctxDrag = false;
      if (ev.type === "pointercancel") return renderContextBar();
      commit(value);
    };
    tick.addEventListener("pointermove", move);
    tick.addEventListener("pointerup", end);
    tick.addEventListener("pointercancel", end);
  });
  tick.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -CTX_SNAP, ArrowDown: -CTX_SNAP, ArrowRight: CTX_SNAP, ArrowUp: CTX_SNAP }[e.key];
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const v = clamp(Number(tick.getAttribute("aria-valuenow")) + step * (e.shiftKey ? 5 : 1));
    show(v);
    clearTimeout(tick._commit);
    tick._commit = setTimeout(() => commit(v), 500); // save once the keys stop
  });
}

// ---------- page tree ----------
function children(parentId) {
  return S.st.pages.filter((p) => p.parentId === parentId).sort((a, b) => a.order - b.order);
}

function renderTree() {
  const tree = $("#tree");
  const rows = [];
  const walk = (parentId, depth) => {
    for (const p of children(parentId)) {
      rows.push(treeRow(p, depth));
      if (p.kind === "folder" && !S.collapsed.has(p.id)) walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  tree.replaceChildren(...(rows.length ? rows : [h("div", { class: "tree-empty" }, "No pages yet. Press N to create one, or ask the agent.")]));
}

function treeRow(p, depth) {
  const isFolder = p.kind === "folder";
  const recentAgent = p.updatedBy === "agent" && Date.now() - Date.parse(p.updatedAt) < 10 * 60_000;
  const row = h(
    "div",
    {
      class: `tree-item${S.st.settings.focusPageId === p.id ? " active" : ""}${isFolder && S.collapsed.has(p.id) ? " collapsed" : ""}`,
      style: `--depth:${depth}`,
      draggable: "true",
      role: "treeitem",
      tabindex: "0",
      "data-id": p.id,
      title: p.title,
    },
    isFolder ? iconEl(ICON.caret) : h("span", { class: "caret-space" }),
    iconEl(isFolder ? ICON.folder : ICON.page),
    h("span", { class: "name" }, p.title),
    recentAgent ? h("span", { class: "badge", title: "Recently updated by the agent" }) : null,
    h(
      "span",
      { class: "row-actions" },
      isFolder ? h("button", { title: "New page inside", "aria-label": "New page inside", onclick: (e) => (e.stopPropagation(), newPage(p.id)) }, iconEl(ICON.plus)) : null,
      h("button", { title: "Rename", "aria-label": "Rename", onclick: (e) => (e.stopPropagation(), renamePage(p)) }, iconEl(ICON.edit)),
      h("button", { title: "Delete", "aria-label": "Delete", onclick: (e) => (e.stopPropagation(), deletePage(p)) }, iconEl(ICON.trash)),
    ),
  );
  row.style.setProperty("--depth", depth);
  const open = () => {
    if (isFolder) {
      S.collapsed.has(p.id) ? S.collapsed.delete(p.id) : S.collapsed.add(p.id);
      save("collapsed", [...S.collapsed]);
      renderTree();
    }
    if (S.st.settings.focusPageId !== p.id) act("focus_page", { pageId: p.id });
  };
  row.addEventListener("click", open);
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter") open();
  });
  // drag & drop -> move_page
  row.addEventListener("dragstart", (e) => {
    S.dragId = p.id;
    e.dataTransfer.effectAllowed = "move";
    document.body.classList.add("dragging");
  });
  row.addEventListener("dragend", () => {
    S.dragId = null;
    document.body.classList.remove("dragging");
    document.querySelectorAll(".drop-into,.drop-before").forEach((n) => n.classList.remove("drop-into", "drop-before"));
  });
  row.addEventListener("dragover", (e) => {
    if (!S.dragId || S.dragId === p.id) return;
    e.preventDefault();
    const r = row.getBoundingClientRect();
    const into = isFolder && e.clientY > r.top + r.height * 0.35;
    row.classList.toggle("drop-into", into);
    row.classList.toggle("drop-before", !into);
  });
  row.addEventListener("dragleave", () => row.classList.remove("drop-into", "drop-before"));
  row.addEventListener("drop", (e) => {
    e.preventDefault();
    const into = row.classList.contains("drop-into");
    row.classList.remove("drop-into", "drop-before");
    const id = S.dragId;
    if (!id || id === p.id) return;
    if (into) act("move_page", { pageId: id, parentId: p.id });
    else {
      const idx = children(p.parentId).filter((x) => x.id !== id).findIndex((x) => x.id === p.id);
      act("move_page", { pageId: id, parentId: p.parentId, index: Math.max(0, idx) });
    }
  });
  return row;
}

const rootDrop = $("#tree-root-drop");
rootDrop.addEventListener("dragover", (e) => {
  if (!S.dragId) return;
  e.preventDefault();
  rootDrop.classList.add("over");
});
rootDrop.addEventListener("dragleave", () => rootDrop.classList.remove("over"));
rootDrop.addEventListener("drop", (e) => {
  e.preventDefault();
  rootDrop.classList.remove("over");
  if (S.dragId) act("move_page", { pageId: S.dragId, parentId: null });
});

async function newPage(parentId = null, kind = "page") {
  const focused = S.st.pages.find((p) => p.id === S.st.settings.focusPageId);
  if (parentId === null && focused) parentId = focused.kind === "folder" ? focused.id : null;
  const title = await promptDialog(kind === "folder" ? "New folder" : "New page", kind === "folder" ? "Folder name" : "Page title", "");
  if (!title) return;
  const res = await act("create_page", { title, kind, parentId, content: kind === "page" ? "" : undefined, focus: kind === "page" });
  if (parentId) S.collapsed.delete(parentId);
  if (kind === "page") S.editing = res.id;
}
async function renamePage(p) {
  const title = await promptDialog(`Rename ${p.kind}`, "Title", p.title);
  if (title && title !== p.title) act("update_page", { pageId: p.id, title });
}
async function deletePage(p) {
  const n = p.kind === "folder" ? S.st.pages.filter((x) => x.parentId === p.id).length : 0;
  const ok = await confirmDialog(`Delete “${p.title}”?`, p.kind === "folder" && n ? `This folder and everything inside it will be deleted.` : "This cannot be undone.");
  if (ok) act("delete_page", { pageId: p.id });
}

// ---------- focus panel ----------
function renderFocus() {
  const focus = $("#focus");
  const page = S.st.pages.find((p) => p.id === S.st.settings.focusPageId);
  if (!page) {
    S.editing = null;
    focus.replaceChildren(
      h(
        "div",
        { class: "empty-state" },
        h(
          "div",
          {},
          iconEl(ICON.factory),
          h("h2", {}, S.st.settings.domainPurpose ? "Nothing in focus" : "The factory is empty"),
          h("p", {}, "Pick a page from the tree, press N for a new page, or give the agent a task."),
          h("div", { class: "row", style: "justify-content:center;margin-top:14px" }, h("button", { class: "btn", onclick: () => newPage() }, "New page"), h("button", { class: "btn primary", onclick: () => $("#prompt").focus() }, "Brief the agent")),
        ),
      ),
    );
    return;
  }
  // Don't clobber an open editor when unrelated state changes arrive.
  if (S.editing === page.id && focus.querySelector(".editor")) return;
  if (S.editing && S.editing !== page.id) S.editing = null;

  const editing = S.editing === page.id;
  const meta = h(
    "div",
    { class: "doc-meta" },
    h("span", { class: page.updatedBy === "agent" ? "by-agent" : "" }, `Updated by ${page.updatedBy} ${ago(page.updatedAt)}`),
    h("span", {}, page.kind === "folder" ? `${children(page.id).length} items` : `${page.content.length.toLocaleString()} chars`),
  );
  const tools = h(
    "div",
    { class: "doc-tools" },
    page.kind === "page" && !editing ? h("button", { class: "btn sm", onclick: () => startEdit(page.id), title: "Edit (E)" }, "Edit") : null,
    editing ? h("button", { class: "btn sm ghost", onclick: cancelEdit }, "Cancel") : null,
    editing ? h("button", { class: "btn sm primary", onclick: saveEdit, title: "Save (Ctrl+S)" }, "Save") : null,
    h("button", { class: "icon-btn sm", title: "Close (unfocus)", "aria-label": "Close page", onclick: () => act("focus_page", { pageId: null }) }, iconEl(ICON.close)),
  );
  let body;
  if (page.kind === "folder") {
    const kids = children(page.id);
    body = h(
      "div",
      {},
      h("p", { class: "hint" }, kids.length ? "Contents" : "This folder is empty."),
      h("div", { class: "folder-list" }, ...kids.map((k) => h("button", { onclick: () => act("focus_page", { pageId: k.id }) }, iconEl(k.kind === "folder" ? ICON.folder : ICON.page), k.title))),
      h("div", { style: "margin-top:14px" }, h("button", { class: "btn sm", onclick: () => newPage(page.id) }, "New page here")),
    );
  } else if (editing) {
    body = h("textarea", { class: "editor mono", id: "editor", spellcheck: "false" });
    body.value = page.content;
    body.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "s") {
        e.preventDefault();
        saveEdit();
      }
      if (e.key === "Escape") cancelEdit();
    });
  } else {
    body = h("article", { class: "md", html: page.content.trim() ? md(page.content) : '<p style="color:var(--text-faint)">Empty page. Press E to write, or ask the agent to fill it.</p>' });
  }
  const title = h("h1", { class: "doc-title", contenteditable: editing ? "true" : null, id: "doc-title" }, page.title);
  focus.replaceChildren(h("div", { class: "doc" }, h("div", { class: "doc-head" }, title, tools), meta, body));
  if (editing) body.focus();
}

function startEdit(id) {
  S.editing = id;
  renderFocus();
}
function cancelEdit() {
  S.editing = null;
  renderFocus();
}
async function saveEdit() {
  const id = S.editing;
  const content = $("#editor")?.value ?? "";
  const title = $("#doc-title")?.textContent.trim();
  await act("update_page", { pageId: id, content, ...(title ? { title } : {}) });
  S.editing = null;
  renderFocus();
}

// ---------- feed ----------
function feedEl(entry) {
  switch (entry.kind) {
    case "user": {
      const src = entry.meta?.source === "cron" ? h("span", { class: "src" }, `⟳ cron · ${entry.meta.cronName}`) : null;
      return h("div", { class: "msg user" }, src, entry.text);
    }
    case "assistant":
      return h("div", { class: "msg assistant" }, h("div", { class: "md", html: md(entry.text) }));
    case "thinking":
      return h("details", { class: "msg thinking" }, h("summary", {}, "Thinking"), h("div", { class: "body" }, entry.text));
    case "tool_call": {
      const input = JSON.stringify(entry.meta?.input ?? {}, null, 2);
      const brief = toolBrief(entry.text, entry.meta?.input);
      return h(
        "details",
        { class: "msg tool_call", "data-tool-id": entry.meta?.id },
        h("summary", {}, h("span", { class: "tname" }, entry.text), h("span", { class: "brief" }, brief), h("span", { class: "tool-state" }, "running…")),
        h("div", { class: "body" }, h("div", {}, input), h("div", { class: "result" })),
      );
    }
    case "tool_result":
      return null; // merged into its tool_call
    case "compaction":
      return h("div", { class: "msg compaction" }, `◇ ${entry.text}`);
    case "error":
      return h("div", { class: "msg error" }, entry.text);
    default:
      return h("div", { class: "msg system" }, entry.text);
  }
}

function toolBrief(name, input = {}) {
  const v = input.command ?? input.path ?? input.title ?? input.name ?? input.pageId ?? input.effort ?? input.model ?? input.theme ?? "";
  const s = String(v).replace(/\s+/g, " ");
  return s ? ` ${s.length > 48 ? `${s.slice(0, 48)}…` : s}` : "";
}

function applyToolResult(entry) {
  const call = $(`#feed [data-tool-id="${CSS.escape(entry.meta?.id ?? "")}"]`);
  if (!call) return;
  const state = call.querySelector(".tool-state");
  state.textContent = entry.meta?.error ? "error" : "done";
  state.className = `tool-state ${entry.meta?.error ? "err" : "ok"}`;
  const result = call.querySelector(".result");
  result.className = `result${entry.meta?.error ? " result-err" : ""}`;
  result.textContent = `\n→ ${entry.text}`;
}

function renderFeed() {
  const feed = $("#feed");
  const els = [];
  for (const e of S.st.feed) {
    const el = feedEl(e);
    if (el) els.push(el);
  }
  feed.replaceChildren(...(els.length ? els : [emptyFeed()]));
  for (const e of S.st.feed) if (e.kind === "tool_result") applyToolResult(e);
  renderLive();
  feed.scrollTop = feed.scrollHeight;
}
function emptyFeed() {
  return h("div", { class: "feed-empty" }, "The durable agent is standing by.", h("br"), "Give it a task, then step away: it keeps working in the background.");
}

function appendFeed(entry) {
  const feed = $("#feed");
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
  feed.querySelector(".feed-empty")?.remove();
  if (entry.kind === "tool_result") applyToolResult(entry);
  else {
    const el = feedEl(entry);
    if (el) feed.insertBefore(el, feed.querySelector(".live"));
  }
  if (nearBottom) feed.scrollTop = feed.scrollHeight;
}

function renderLive() {
  const feed = $("#feed");
  let live = feed.querySelector(".live");
  if (!S.live.text && !S.live.thinking) {
    live?.remove();
    return;
  }
  if (!live) {
    live = h("div", { class: "msg assistant live" }, h("div", { class: "live-thinking" }), h("div", { class: "md" }));
    feed.append(live);
  }
  live.querySelector(".live-thinking").textContent = S.live.thinking;
  live.querySelector(".md").innerHTML = S.live.text ? md(S.live.text) : "";
  const lt = live.querySelector(".live-thinking");
  lt.scrollTop = lt.scrollHeight;
  feed.scrollTop = feed.scrollHeight;
}
let liveFrame = 0;
function scheduleLive() {
  if (liveFrame) return;
  liveFrame = requestAnimationFrame(() => {
    liveFrame = 0;
    renderLive();
  });
}

// ---------- composer ----------
const promptEl = $("#prompt");
$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = promptEl.value.trim();
  if (!text) return;
  promptEl.value = "";
  autoGrow();
  S.awaitingReview = false;
  try {
    await post("/api/agent/message", { text });
  } catch (err) {
    toast(err.message, "error");
    promptEl.value = text;
  }
});
promptEl.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $("#composer").requestSubmit();
  }
  if (e.key === "Escape") promptEl.blur();
});
function autoGrow() {
  promptEl.style.height = "auto";
  promptEl.style.height = `${Math.min(200, promptEl.scrollHeight + 2)}px`;
}
promptEl.addEventListener("input", autoGrow);
// Clicking anywhere in the input box (not on a control) focuses the textarea.
$(".composer-box").addEventListener("mousedown", (e) => {
  if (e.target.closest("button, label, input, textarea")) return;
  e.preventDefault();
  promptEl.focus();
});
$("#stop-agent").addEventListener("click", () => post("/api/agent/stop", {}).catch((err) => toast(err.message, "error")));
$("#custom-toggle").addEventListener("change", (e) => act("set_prompts", { customPromptEnabled: e.target.checked }));
$("#quick-model").addEventListener("change", (e) => act("set_model", { model: e.target.value }));
$("#quick-effort").addEventListener("change", (e) => act("set_thinking_level", { effort: e.target.value }));
$("#agent-panel").addEventListener("pointerdown", () => {
  if (S.awaitingReview) {
    S.awaitingReview = false;
    renderStatus();
  }
});

// ---------- navbar controls ----------
const toggleLeft = () => act("set_layout", { leftSidebarOpen: !S.st.settings.leftSidebarOpen });
const toggleRight = () => act("set_layout", { rightSidebarOpen: !S.st.settings.rightSidebarOpen });
function cycleTheme() {
  const t = S.catalog.themes;
  act("set_theme", { theme: t[(t.indexOf(S.st.settings.theme) + 1) % t.length] });
}
function cycleContextBar() {
  const modes = ["navbar", "footer", "hidden"];
  act("set_layout", { contextBarMode: modes[(modes.indexOf(S.st.settings.contextBarMode) + 1) % modes.length] });
}
$("#toggle-left").onclick = toggleLeft;
$("#toggle-right").onclick = toggleRight;
$("#cycle-theme").onclick = cycleTheme;
$("#open-settings").onclick = () => openSettings();
$("#open-cron").onclick = () => openCron();
$("#new-page").onclick = () => newPage();
$("#new-folder").onclick = () => newPage(null, "folder");

// ---------- dialogs ----------
function promptDialog(title, label, value) {
  const dlg = $("#prompt-modal");
  return new Promise((resolve) => {
    const input = h("input", { class: "input", value, "aria-label": label });
    const form = h(
      "form",
      { method: "dialog", style: "display:contents" },
      h("div", { class: "modal-head" }, h("h2", {}, title)),
      h("div", { class: "modal-body" }, h("div", { class: "field" }, h("label", {}, label), input)),
      h("div", { class: "modal-foot" }, h("button", { class: "btn ghost", value: "cancel", type: "button", onclick: () => dlg.close("") }, "Cancel"), h("button", { class: "btn primary", value: "ok" }, "OK")),
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      dlg.close(input.value.trim());
    });
    dlg.replaceChildren(form);
    dlg.onclose = () => resolve(dlg.returnValue);
    dlg.returnValue = "";
    dlg.showModal();
    input.select();
  });
}
function confirmDialog(title, text) {
  const dlg = $("#prompt-modal");
  return new Promise((resolve) => {
    dlg.replaceChildren(
      h("div", { class: "modal-head" }, h("h2", {}, title)),
      h("div", { class: "modal-body" }, h("p", { class: "hint" }, text)),
      h("div", { class: "modal-foot" }, h("button", { class: "btn ghost", onclick: () => dlg.close("") }, "Cancel"), h("button", { class: "btn danger", onclick: () => dlg.close("yes") }, "Delete")),
    );
    dlg.onclose = () => resolve(dlg.returnValue === "yes");
    dlg.returnValue = "";
    dlg.showModal();
  });
}

// ---------- Core 4 settings ----------
const TABS = [
  ["model", "1", "Model & Thinking"],
  ["prompts", "2", "Prompt Pipeline"],
  ["tools", "3", "Tool Registry"],
  ["context", "4", "Context & Compaction"],
  ["workspace", "", "Workspace"],
  ["specialize", "", "Specialize"],
];

function openSettings(tab) {
  if (tab) S.settingsTab = tab;
  renderSettings();
  const dlg = $("#settings-modal");
  if (!dlg.open) dlg.showModal();
}

function renderSettings(force = true) {
  const dlg = $("#settings-modal");
  if (!force && dlg.contains(document.activeElement) && /TEXTAREA|INPUT/.test(document.activeElement.tagName) && document.activeElement.type !== "checkbox") return;
  const s = S.st.settings;
  const tabs = h(
    "div",
    { class: "tabs", role: "tablist" },
    ...TABS.map(([id, n, label]) =>
      h("button", { class: `tab${S.settingsTab === id ? " active" : ""}`, role: "tab", onclick: () => ((S.settingsTab = id), save("settingsTab", id), renderSettings()) }, n ? h("span", { class: "n" }, n) : null, label),
    ),
  );
  const body = h("div", { class: "modal-body" }, settingsBody(S.settingsTab, s));
  const scroll = dlg.querySelector(".modal-body")?.scrollTop ?? 0;
  dlg.replaceChildren(
    h("div", { class: "modal-head" }, h("div", {}, h("h2", { id: "settings-title" }, "Core 4 Agent Controls"), h("p", {}, "Every control here is also a tool the agent can call.")), h("button", { class: "icon-btn", "aria-label": "Close", onclick: () => dlg.close() }, iconEl(ICON.close))),
    tabs,
    body,
  );
  if (!force) body.scrollTop = scroll;
}

function seg(options, current, onPick) {
  return h("div", { class: "seg" }, ...options.map(([v, label]) => h("button", { class: v === current ? "on" : "", onclick: () => onPick(v), type: "button" }, label)));
}
function sw(checked, onChange, disabled = false, label = "") {
  const input = h("input", { type: "checkbox", checked, disabled, "aria-label": label });
  input.addEventListener("change", () => onChange(input.checked));
  return h("label", { class: "switch" }, input, h("span"));
}

function settingsBody(tab, s) {
  const c = S.catalog;
  if (tab === "model") {
    const prov = c.providers.find((p) => p.id === s.provider) ?? c.providers[0];
    const keyNote = prov.keyless
      ? h("p", { class: "hint" }, `Runs on this machine at ${prov.baseUrl}; no API key needed. Start it with \`ollama serve\` and install a tool-capable model with \`ollama pull <model>\` (browse: ${prov.keyUrl}).`)
      : prov.keyConfigured
      ? h("p", { class: "hint" }, `${prov.envKey} is set.`)
      : h("p", { class: "hint", style: "color:var(--danger)" }, `${prov.envKey} is not set. Add it to the .env file in the project root (key: ${prov.keyUrl}) and restart the factory.`);
    let modelPicker;
    if (s.provider === "anthropic") {
      modelPicker = h("div", { class: "model-grid" }, ...c.models.map((m) => h("button", { class: `model-opt${m.id === s.model ? " on" : ""}`, onclick: () => act("set_model", { model: m.id }) }, h("div", { class: "tier" }, m.tier), h("div", { class: "nm" }, m.label), h("div", { class: "hint mono" }, m.id))));
    } else {
      const models = providerModels(s.provider);
      const cache = MODEL_CACHE[s.provider] ?? {};
      const listId = `models-${s.provider}`;
      const input = h("input", { class: "input mono", value: s.model, list: listId, "aria-label": "Model id", placeholder: prov.defaultModel, spellcheck: "false" });
      const apply = () => {
        const v = input.value.trim();
        if (v && v !== s.model) act("set_model", { model: v });
      };
      input.addEventListener("keydown", (e) => e.key === "Enter" && apply());
      const current = models.find((m) => m.id === s.model);
      modelPicker = h(
        "div",
        {},
        h("datalist", { id: listId }, ...models.map((m) => h("option", { value: m.id }, m.label))),
        h("div", { class: "row", style: "gap:8px" }, input, h("button", { class: "btn", type: "button", onclick: apply }, "Use model")),
        h(
          "p",
          { class: "hint" },
          cache.loading
            ? "Loading the model catalog…"
            : cache.error
              ? `Could not load the model catalog: ${cache.error}`
              : s.provider === "ollama" && !models.length
                ? "No installed Ollama models with tool support. Install one with `ollama pull qwen3:8b`, then reopen this tab."
              : `${models.length} tool-capable models. Start typing to search.${current ? ` Current: ${current.contextLength ? `${Math.round(current.contextLength / 1000)}K context` : "context unknown"}${current.efforts.length ? `, effort ${current.efforts.join("/")}` : ", no effort control"}.` : ""}`,
        ),
      );
    }
    return h(
      "div",
      {},
      h(
        "div",
        { class: "field" },
        h("span", { class: "field-label" }, "Provider"),
        seg(c.providers.map((p) => [p.id, p.label]), s.provider, (v) => v !== s.provider && act("set_model", { provider: v })),
        keyNote,
      ),
      h(
        "div",
        { class: "field" },
        h("span", { class: "field-label" }, "Model"),
        modelPicker,
      ),
      h(
        "div",
        { class: "field" },
        h("span", { class: "field-label" }, "Thinking level"),
        seg(c.efforts.map((e) => [e, e === "max" ? "Max" : e[0].toUpperCase() + e.slice(1)]), s.effort, (v) => act("set_thinking_level", { effort: v })),
        h("p", { class: "hint" }, s.provider !== "anthropic" ? "Sent as the model's nearest supported reasoning effort; models without effort control ignore it. Compaction runs client-side by summarizing the history with the same model." : "Adaptive thinking is always on; this sets reasoning depth. Low is fast and cheap; Max is for hard algorithmic or architectural blockers. The agent can escalate itself."),
      ),
      h("div", { class: "row between card", style: "padding:12px 14px" }, h("div", {}, h("div", { class: "field-label" }, "Show thinking summaries"), h("p", { class: "hint" }, "Stream readable reasoning summaries into the agent panel.")), sw(s.showThinking, (v) => act("set_thinking_level", { effort: s.effort, showThinking: v }), false, "Show thinking")),
    );
  }
  if (tab === "prompts") {
    const sys = h("textarea", { class: "textarea mono", rows: 10 }, s.systemPrompt);
    const ext = h("textarea", { class: "textarea mono", rows: 4, placeholder: "Feature additions appended to the system prompt…" }, s.extensionPrompt);
    const cus = h("textarea", { class: "textarea mono", rows: 3, placeholder: "e.g. Keep answers under 200 words and update the Status page when done." }, s.customPrompt);
    return h(
      "div",
      {},
      h("div", { class: "field" }, h("div", { class: "row between" }, h("label", {}, "System prompt"), h("button", { class: "btn sm ghost", onclick: () => act("set_prompts", { systemPrompt: "default" }).then(() => renderSettings()) }, "Restore default")), sys, h("p", { class: "hint" }, "Persona, operating constraints and task rules. Harness slice instructions are appended automatically.")),
      h("div", { class: "field" }, h("label", {}, "Extension prompt"), ext),
      h(
        "div",
        { class: "field" },
        h("div", { class: "row between" }, h("label", {}, "Custom user prompt"), h("label", { class: "toggle-inline" }, sw(s.customPromptEnabled, (v) => act("set_prompts", { customPromptEnabled: v }), false, "Append custom prompt"), "append to my messages")),
        cus,
      ),
      h("div", { class: "row", style: "justify-content:flex-end" }, h("button", { class: "btn primary", onclick: () => act("set_prompts", { systemPrompt: sys.value, extensionPrompt: ext.value, customPrompt: cus.value }).then(() => toast("Prompt pipeline saved")) }, "Save prompts")),
    );
  }
  if (tab === "tools") {
    return h(
      "div",
      {},
      h("p", { class: "hint", style: "margin-bottom:14px" }, `Harness slices stack into the agent's tool list. Shell: ${c.shell}. Sandbox: ${c.sandbox}`),
      ...c.harnesses.map((hd) => {
        const on = hd.locked || s.harnesses[hd.id];
        const tools = c.tools.filter((t) => t.harness === hd.id);
        return h(
          "div",
          { class: "card harness" },
          h("div", { class: "row between" }, h("div", {}, h("h4", {}, hd.label, hd.locked ? h("span", { class: "hint" }, "  · always on") : null), h("p", { class: "hint" }, hd.summary)), sw(on, (v) => act("set_harness_enabled", { harness: hd.id, enabled: v }), hd.locked, hd.label)),
          h(
            "div",
            { class: "tool-list" },
            ...tools.flatMap((t) => {
              const toolOn = on && (hd.locked || !s.disabledTools.includes(t.name));
              const row = h(
                "div",
                { class: `tool-row${toolOn ? "" : " off"}` },
                sw(toolOn, (v) => act("set_tool_enabled", { tool: t.name, enabled: v }), hd.locked || !on, t.name),
                h("span", { class: "tname" }, t.name),
                h("span", { class: "tdesc", title: t.description }, t.description),
                h("button", { class: "inspect", onclick: () => (S.inspected.has(t.name) ? S.inspected.delete(t.name) : S.inspected.add(t.name), renderSettings(false)) }, S.inspected.has(t.name) ? "hide" : "params"),
              );
              return S.inspected.has(t.name) ? [row, h("pre", { class: "schema mono" }, `${t.description}\n\n${JSON.stringify(t.schema, null, 2)}`)] : [row];
            }),
          ),
        );
      }),
    );
  }
  if (tab === "context") {
    const ctx = S.st.context;
    const auto = h("input", { class: "input", type: "number", min: 50000, max: 900000, step: 10000, value: s.autoCompactionThreshold });
    const forced = h("input", { class: "input", type: "number", min: 50000, max: 900000, step: 10000, value: s.forcedCompactionThreshold });
    const bashT = h("input", { class: "input", type: "number", min: 5, max: 1800, value: s.bashTimeoutSeconds });
    const iters = h("input", { class: "input", type: "number", min: 1, max: 500, value: s.maxTurnIterations });
    return h(
      "div",
      {},
      h(
        "div",
        { class: "stat-grid" },
        h("div", { class: "card stat" }, h("div", { class: "v" }, fmtTokens(ctx.inputTokens)), h("div", { class: "k" }, "tokens in context")),
        h("div", { class: "card stat" }, h("div", { class: "v" }, ctx.compactions), h("div", { class: "k" }, `compactions · last ${ago(ctx.lastCompactionAt)}`)),
        h("div", { class: "card stat" }, h("div", { class: "v" }, fmtTokens(ctx.totalOutputTokens)), h("div", { class: "k" }, "output tokens, all time")),
      ),
      h("div", { class: "row between card", style: "padding:12px 14px;margin-bottom:16px" }, h("div", {}, h("div", { class: "field-label" }, "Background auto-compaction"), h("p", { class: "hint" }, "Summarize earlier turns server-side when context reaches the auto threshold, without interrupting the run.")), sw(s.autoCompaction, (v) => act("set_compaction", { autoCompaction: v }), false, "Auto compaction")),
      h(
        "div",
        { class: "grid-2" },
        h("div", { class: "field" }, h("label", {}, "Auto-compaction threshold (tokens)"), auto, h("p", { class: "hint" }, "Default 200,000.")),
        h("div", { class: "field" }, h("label", {}, "Forced compaction limit (tokens)"), forced, h("p", { class: "hint" }, "Default 500,000. Always enforced, even with auto off.")),
        h("div", { class: "field" }, h("label", {}, "Shell timeout (seconds)"), bashT),
        h("div", { class: "field" }, h("label", {}, "Max model round-trips per task"), iters),
      ),
      h(
        "div",
        { class: "row between" },
        h("button", { class: "btn danger", onclick: async () => (await confirmDialog("Reset the conversation?", "The agent forgets the chat history. Pages, settings and cron prompts are kept.")) && act("reset_conversation") }, "Reset conversation"),
        h(
          "button",
          {
            class: "btn primary",
            onclick: async () => {
              await act("set_compaction", { autoCompactionThreshold: Number(auto.value), forcedCompactionThreshold: Number(forced.value) });
              await act("set_execution_limits", { bashTimeoutSeconds: Number(bashT.value), maxTurnIterations: Number(iters.value) });
              toast("Limits saved");
            },
          },
          "Save limits",
        ),
      ),
    );
  }
  if (tab === "workspace") {
    return h(
      "div",
      {},
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Theme"), seg([["tsf-dark", "Default TSF Dark"], ["midnight", "Midnight Dark"], ["high-contrast", "High Contrast"], ["light", "Light"]], s.theme, (v) => act("set_theme", { theme: v }))),
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Context bar"), seg([["navbar", "In navbar"], ["footer", "Full-width footer"], ["hidden", "Hidden"]], s.contextBarMode, (v) => act("set_layout", { contextBarMode: v }))),
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Status indicator position"), seg([["left", "Left"], ["center", "Center"], ["right", "Right"]], s.statusPosition, (v) => act("set_layout", { statusPosition: v }))),
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Page tree side"), seg([["left", "Left (agent right)"], ["right", "Right (agent left)"]], s.sidebarSide, (v) => act("set_layout", { sidebarSide: v }))),
      h("div", { class: "row", style: "gap:24px" }, h("label", { class: "toggle-inline" }, sw(s.leftSidebarOpen, (v) => act("set_layout", { leftSidebarOpen: v }), false, "Page tree"), "Page tree visible"), h("label", { class: "toggle-inline" }, sw(s.rightSidebarOpen, (v) => act("set_layout", { rightSidebarOpen: v }), false, "Agent panel"), "Agent panel visible")),
    );
  }
  // specialize
  const purpose = h("textarea", { class: "textarea", rows: 3, placeholder: "e.g. Automated documentation generator for the codebase in sandbox/app" }, s.domainPurpose);
  return h(
    "div",
    {},
    h("ol", { class: "hint", style: "padding-left:18px;line-height:1.8;margin-top:0" }, h("li", {}, h("b", {}, "Initialize"), ` — mount your codebase into the sandbox (${c.sandbox}).`), h("li", {}, h("b", {}, "Configure"), " — set the Core 4 tabs and add cron prompts (R)."), h("li", {}, h("b", {}, "Specialize"), " — give the factory its single domain purpose below.")),
    h("div", { class: "field" }, h("label", {}, "Domain purpose"), purpose, h("p", { class: "hint" }, "Added to the system prompt and shown in the navbar.")),
    h(
      "div",
      { class: "row", style: "justify-content:flex-end" },
      h(
        "button",
        {
          class: "btn primary",
          onclick: async () => {
            await act("set_prompts", { domainPurpose: purpose.value.trim() });
            toast(purpose.value.trim() ? "Factory specialized" : "Specialization cleared");
          },
        },
        "Save purpose",
      ),
      h(
        "button",
        {
          class: "btn",
          onclick: async () => {
            const p = purpose.value.trim();
            if (!p) return toast("Write a domain purpose first", "error");
            await act("set_prompts", { domainPurpose: p });
            $("#settings-modal").close();
            await post("/api/agent/message", { text: `You have just been specialized. Your single domain purpose: ${p}\n\nSet yourself up for it: inspect the sandbox, disable harness slices you won't need, create a page folder structure for your work, propose any cron prompts that would help (create them if clearly useful), and write a short "Operating plan" page. Then report back briefly.` });
          },
        },
        "Save & brief the agent",
      ),
    ),
  );
}

// ---------- Cron manager ----------
function openCron() {
  renderCron();
  const dlg = $("#cron-modal");
  if (!dlg.open) dlg.showModal();
}
const PRESETS = [
  [1, "1 min"],
  [5, "5 min"],
  [15, "15 min"],
  [60, "Hourly"],
  [1440, "Daily"],
];

function renderCron(force = true) {
  const dlg = $("#cron-modal");
  if (!force && dlg.contains(document.activeElement) && /TEXTAREA|INPUT/.test(document.activeElement.tagName)) return;
  const crons = S.st.crons;
  const list = h(
    "div",
    { class: "cron-list" },
    ...(crons.length
      ? crons.map((c) =>
          h(
            "div",
            { class: `card cron${c.enabled ? "" : " disabled"}` },
            h(
              "div",
              { class: "top" },
              sw(c.enabled, (v) => act("update_cron", { cronId: c.id, enabled: v }), false, `Enable ${c.name}`),
              h("span", { class: "nm" }, c.name),
              h("span", { class: "sched" }, scheduleLabel(c.everyMinutes)),
              h("div", { class: "acts" }, h("button", { class: "btn sm ghost", onclick: () => act("run_cron_now", { cronId: c.id }).then(() => toast(`Queued ${c.name}`)) }, "Run now"), h("button", { class: "btn sm ghost", onclick: () => ((S.cronEdit = c.id), renderCron()) }, "Edit"), h("button", { class: "btn sm danger", onclick: async () => (await confirmDialog(`Delete cron “${c.name}”?`, "It stops running immediately.")) && act("delete_cron", { cronId: c.id }) }, "Delete")),
            ),
            h("div", { class: "prompt" }, c.prompt),
            h("div", { class: "meta" }, h("span", {}, `last run ${ago(c.lastRunAt)}`), c.enabled && c.nextRunAt ? h("span", { "data-next": c.nextRunAt }, `next in ${until(c.nextRunAt)}`) : h("span", {}, "paused"), h("span", {}, `${c.runCount} runs`)),
          ),
        )
      : [h("p", { class: "hint" }, "No cron prompts yet. They run inside the server, so they keep firing after you close this tab.")]),
  );

  const editing = S.cronEdit && S.cronEdit !== "new" ? crons.find((c) => c.id === S.cronEdit) : null;
  let form = null;
  if (S.cronEdit) {
    const name = h("input", { class: "input", placeholder: "e.g. Nightly dependency audit", value: editing?.name ?? "" });
    let minutes = editing?.everyMinutes ?? 15;
    const custom = h("input", { class: "input", type: "number", min: 1, max: 10080, value: minutes, style: "width:110px", "aria-label": "Minutes" });
    const presetSeg = () => seg(PRESETS.map(([v, l]) => [v, l]), minutes, (v) => {
      minutes = v;
      custom.value = v;
      segHolder.replaceChildren(presetSeg());
    });
    const segHolder = h("div", {}, presetSeg());
    custom.addEventListener("input", () => {
      minutes = Math.max(1, Number(custom.value) || 1);
      segHolder.replaceChildren(presetSeg());
    });
    const prompt = h("textarea", { class: "textarea", rows: 5, placeholder: "The exact directive the agent runs on each trigger…" }, editing?.prompt ?? "");
    form = h(
      "div",
      { class: "card form-card" },
      h("div", { class: "field" }, h("label", {}, "Name"), name),
      h("div", { class: "field" }, h("span", { class: "field-label" }, "Schedule"), h("div", { class: "row", style: "flex-wrap:wrap" }, segHolder, h("span", { class: "hint" }, "or every"), custom, h("span", { class: "hint" }, "minutes"))),
      h("div", { class: "field" }, h("label", {}, "Prompt"), prompt),
      h(
        "div",
        { class: "row", style: "justify-content:flex-end" },
        h("button", { class: "btn ghost", onclick: () => ((S.cronEdit = null), renderCron()) }, "Cancel"),
        h(
          "button",
          {
            class: "btn primary",
            onclick: async () => {
              const payload = { name: name.value.trim(), everyMinutes: minutes, prompt: prompt.value.trim() };
              if (!payload.name || !payload.prompt) return toast("Name and prompt are required", "error");
              if (editing) await act("update_cron", { cronId: editing.id, ...payload });
              else await act("create_cron", payload);
              S.cronEdit = null;
              renderCron();
            },
          },
          editing ? "Save changes" : "Create cron prompt",
        ),
      ),
    );
    setTimeout(() => name.focus(), 0);
  }

  dlg.replaceChildren(
    h("div", { class: "modal-head" }, h("div", {}, h("h2", { id: "cron-title" }, "Cron Prompts"), h("p", {}, "Background jobs the durable agent runs on a schedule, around the clock.")), h("button", { class: "icon-btn", "aria-label": "Close", onclick: () => dlg.close() }, iconEl(ICON.close))),
    h("div", { class: "modal-body" }, list, form ?? h("button", { class: "btn primary", onclick: () => ((S.cronEdit = "new"), renderCron()) }, "+ New cron prompt")),
  );
}
$("#cron-modal").addEventListener("close", () => (S.cronEdit = null));
setInterval(() => {
  document.querySelectorAll("[data-next]").forEach((el) => (el.textContent = `next in ${until(el.dataset.next)}`));
}, 1000);

// ---------- hotkeys ----------
const HOTKEYS = [
  ["R", "Cron Prompts manager"],
  [",", "Core 4 settings"],
  ["1 – 4", "Core 4 tab (while settings open)"],
  ["[", "Toggle page tree"],
  ["]", "Toggle agent panel"],
  ["T", "Cycle theme"],
  ["C", "Cycle context bar (navbar / footer / hidden)"],
  ["/", "Focus the agent prompt"],
  ["N", "New page"],
  ["E", "Edit the focused page"],
  ["Esc", "Close dialog / leave the prompt"],
  ["?", "This help"],
];
function openHelp() {
  const dlg = $("#help-modal");
  dlg.replaceChildren(
    h("div", { class: "modal-head" }, h("h2", { id: "help-title" }, "Hotkeys"), h("button", { class: "icon-btn", "aria-label": "Close", onclick: () => dlg.close() }, iconEl(ICON.close))),
    h("div", { class: "modal-body" }, h("div", { class: "help-list" }, ...HOTKEYS.flatMap(([k, d]) => [h("span", { class: "kbd" }, k), h("span", {}, d)]))),
  );
  dlg.showModal();
}

document.addEventListener("keydown", (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const t = e.target;
  const typing = t.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(t.tagName);
  const settingsOpen = $("#settings-modal").open;
  if (settingsOpen && !typing && /^[1-4]$/.test(e.key)) {
    S.settingsTab = TABS[Number(e.key) - 1][0];
    renderSettings();
    return;
  }
  if (typing || document.querySelector("dialog[open]")) return;
  const k = e.key;
  const map = {
    r: openCron,
    R: openCron,
    ",": () => openSettings(),
    "[": toggleLeft,
    "]": toggleRight,
    t: cycleTheme,
    T: cycleTheme,
    c: cycleContextBar,
    C: cycleContextBar,
    "/": () => {
      if (!S.st.settings.rightSidebarOpen) toggleRight();
      promptEl.focus();
    },
    n: () => newPage(),
    N: () => newPage(),
    e: () => {
      const p = S.st.pages.find((x) => x.id === S.st.settings.focusPageId);
      if (p?.kind === "page") startEdit(p.id);
    },
    "?": openHelp,
  };
  const fn = map[k];
  if (fn) {
    e.preventDefault();
    fn();
  }
});

// ---------- live updates ----------
function connect() {
  const es = new EventSource("/api/events");
  const on = (name, fn) => es.addEventListener(name, (ev) => fn(JSON.parse(ev.data)));
  on("settings", (settings) => {
    const prev = S.st.settings;
    S.st.settings = settings;
    renderLayout();
    if (prev.focusPageId !== settings.focusPageId) {
      renderFocus();
      renderTree();
    }
    if ($("#settings-modal").open) renderSettings(false);
  });
  on("pages", (pages) => {
    const cur = S.st.pages.find((p) => p.id === S.st.settings.focusPageId);
    S.st.pages = pages;
    renderTree();
    const next = pages.find((p) => p.id === S.st.settings.focusPageId);
    if (S.editing && next && cur && next.updatedAt !== cur.updatedAt && next.updatedBy === "agent") toast("The agent just updated the page you're editing. Saving will overwrite its change.");
    renderFocus();
  });
  on("crons", (crons) => {
    S.st.crons = crons;
    if ($("#cron-modal").open) renderCron(false);
  });
  on("context", (ctx) => {
    S.st.context = ctx;
    renderContextBar();
    if ($("#settings-modal").open && S.settingsTab === "context") renderSettings(false);
  });
  on("feed", (entry) => {
    S.st.feed.push(entry);
    appendFeed(entry);
  });
  on("feed:reset", () => {
    S.st.feed = [];
    renderFeed();
  });
  on("stream", ({ kind, delta }) => {
    S.live[kind === "thinking" ? "thinking" : "text"] += delta;
    scheduleLive();
  });
  on("stream:end", () => {
    S.live = { text: "", thinking: "" };
    renderLive();
  });
  on("agent", (a) => {
    const wasBusy = S.agent && S.agent.status !== "idle" && S.agent.status !== "error";
    S.agent = a;
    // Finished background work flips the indicator to "Awaiting review" until the human looks at the agent panel.
    if (wasBusy && a.status === "idle" && !a.queued) S.awaitingReview = true;
    renderStatus();
  });
  es.onerror = () => {
    es.close();
    setTimeout(async () => {
      try {
        await boot();
      } catch {
        connect();
      }
    }, 2000);
  };
}

async function boot() {
  const res = await fetch("/api/state");
  if (!res.ok) throw new Error("state fetch failed");
  const data = await res.json();
  S.catalog = data.catalog;
  S.agent = data.agent;
  S.st = { settings: data.settings, pages: data.pages, crons: data.crons, context: data.context, feed: data.feed };
  renderLayout();
  renderTree();
  renderFocus();
  renderFeed();
  connect();
}

boot().catch((err) => {
  document.body.innerHTML = `<div style="padding:40px;font-family:system-ui">Could not reach the factory server: ${err.message}</div>`;
});
