(function () {
  "use strict";
  const B = window.__Brain;
  if (!B) return;

  const {
    api, el, esc, icon, plural, baseName, folderOf, noteHref, noteTitle,
    loadNotes, findNote, nice, ago, utcDay, isDay, inline, plainText,
    emptyState, ask, formDialog, toast, fail, go, enc, encPath,
    registerView, setEditing,
  } = B;

  // --- Inject modular dark plate-glass styles for Outliner, Tasks, Queries ---
  if (!document.getElementById("outliner-styles")) {
    const style = document.createElement("style");
    style.id = "outliner-styles";
    style.textContent = `
      .ol-crumb { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 0 0 16px; font-size: 13px; color: var(--muted); }
      .ol-crumb button { min-height: 36px; padding: 0 8px; border-radius: 10px; color: var(--edge); }
      .ol-crumb button:hover { background: var(--lift); }

      .ol-props-wrap { margin-bottom: 20px; border-block: 1px solid var(--line); padding: 10px 0; }
      .ol-props-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
      .ol-props-head summary, .ol-props-toggle { display: inline-flex; align-items: center; gap: 8px; min-height: 40px; font-size: 13px; font-weight: 600; color: var(--muted); }
      .ol-props-wrap .props { margin: 10px 0 4px; border: 0; padding: 0; }

      .ol-md-sec { margin: 16px 0; color: var(--body); }
      .ol-md-sec .md > :last-child { margin-bottom: 0; }

      .ol-children { margin-left: 11px; padding-left: 15px; border-left: 1px solid var(--line); }
      @media (max-width: 480px) { .ol-children { margin-left: 7px; padding-left: 11px; } }

      .ol-node { position: relative; }
      .ol-row { display: flex; align-items: flex-start; gap: 2px; padding: 3px 0; border-radius: 10px; }
      .ol-row.active { background: rgba(190, 220, 212, .045); }

      .ol-toggle { position: relative; width: 24px; height: 30px; display: grid; place-items: center; color: var(--muted); flex: none; border-radius: 8px; }
      .ol-toggle::after { content: ""; position: absolute; inset: -7px -6px; }
      .ol-toggle svg { width: 13px; height: 13px; transition: transform .15s var(--ease); }
      .ol-toggle[aria-expanded=true] svg { transform: rotate(90deg); }
      .ol-toggle.leaf { visibility: hidden; pointer-events: none; }

      .ol-bullet { position: relative; width: 24px; height: 30px; display: grid; place-items: center; flex: none; border-radius: 8px; }
      .ol-bullet::after { content: ""; position: absolute; inset: -7px -4px; }
      .ol-bullet i { display: block; width: 6px; height: 6px; border-radius: 50%; background: var(--muted); transition: transform .15s var(--ease), background .15s; }
      .ol-bullet.has-kids.collapsed i { background: var(--edge); box-shadow: 0 0 0 4px rgba(134, 220, 196, .18); }
      .ol-bullet:hover i { background: var(--edge); transform: scale(1.25); }

      .ol-body { flex: 1; min-width: 0; padding: 3px 6px 3px 2px; }
      .ol-line { display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap; }
      .ol-text { flex: 1; min-width: 0; font-size: 16px; line-height: 1.52; color: var(--body); cursor: text; overflow-wrap: anywhere; }
      .ol-text.done { color: var(--muted); text-decoration: line-through; text-decoration-color: rgba(157, 171, 167, .45); }
      .ol-text .wiki, .ol-text a { color: var(--edge); text-decoration: underline; text-decoration-color: rgba(134, 220, 196, .32); text-underline-offset: 3px; }
      .ol-text .hash { color: var(--edge); font-size: .94em; }
      .ol-text code { font: .87em/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--lift); border-radius: 5px; padding: .1em .32em; }
      .ol-text.empty { color: var(--muted); font-style: italic; }

      .ol-input { width: 100%; min-height: 28px; padding: 1px 0; border: 0; background: none; resize: none; outline: none; color: var(--text); font: inherit; font-size: 16px; line-height: 1.52; caret-color: var(--edge); field-sizing: content; }

      .ol-meta { display: flex; flex-wrap: wrap; gap: 6px 12px; align-items: center; margin-top: 3px; font-size: 12px; color: var(--muted); }
      .ol-meta .due-bad { color: var(--bad); font-weight: 600; }
      .ol-meta .due-warm { color: var(--warm); font-weight: 560; }
      .ol-meta .id-tag { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; opacity: .75; }

      .ol-task-pill { position: relative; flex: none; margin-top: 2px; padding: 2px 8px; border-radius: 8px; font-size: 11px; font-weight: 640; letter-spacing: .03em; border: 1px solid var(--line); color: var(--muted); background: var(--lift); }
      .ol-task-pill::after { content: ""; position: absolute; inset: -10px -6px; }
      .ol-task-pill[data-status="DOING"] { color: var(--edge); border-color: rgba(134, 220, 196, .45); background: rgba(134, 220, 196, .11); }
      .ol-task-pill[data-status="DONE"] { color: var(--on-edge); background: var(--edge); border-color: var(--edge); }

      .ol-toolbar { position: relative; display: flex; align-items: center; gap: 4px; overflow-x: auto; scrollbar-width: none; margin: 6px 0 8px; padding: 4px 6px; border-radius: 14px; --glass: rgba(22, 32, 33, .88); }
      .ol-toolbar button { min-height: 38px; min-width: 40px; padding: 0 10px; border-radius: 10px; font-size: 13px; font-weight: 550; color: var(--body); white-space: nowrap; flex: none; }
      .ol-toolbar button:hover { background: var(--lift); color: var(--text); }
      .ol-toolbar button.danger { color: var(--bad); }
      @media (pointer: coarse) { .ol-toolbar button { min-height: 44px; } }

      .block-embed { margin: 10px 0; padding: 10px 14px; border-left: 2px solid var(--edge); background: var(--lift); border-radius: 0 14px 14px 0; }
      .block-embed-src { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 600; color: var(--edge); margin-bottom: 4px; }
      .block-embed-body { font-size: 15px; line-height: 1.5; color: var(--body); }
      .block-embed-kids { margin: 6px 0 0 12px; padding-left: 12px; border-left: 1px solid var(--line); display: grid; gap: 4px; font-size: 14px; }

      [data-prop-rows] { display: grid; gap: 14px; }
      .prop-row { display: grid; grid-template-columns: 1fr 1.4fr 44px; gap: 6px; align-items: center; }
      .prop-row.scoped { grid-template-columns: 1fr 1.4fr 96px 44px; }
      .prop-row .icon-btn { color: var(--bad); font-size: 22px; }
      @media (max-width: 480px) { .prop-row.scoped { grid-template-columns: 1fr 96px 44px; } .prop-row.scoped [data-f="value"] { grid-column: 1 / -1; grid-row: 2; } }
      .ol-extra { margin-top: 2px; font-size: 15px; line-height: 1.5; color: var(--body); white-space: pre-wrap; overflow-wrap: anywhere; cursor: text; }

      .ol-add-bottom { margin-top: 16px; }
      .ol-note-pick { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-bottom: 20px; }
      .ol-note-pick select { flex: 1 1 240px; }

      /* Tasks & Queries rows */
      .task-modes button { white-space: nowrap; }
      @media (max-width: 480px) { .task-modes { display: flex; width: 100%; } .task-modes button { flex: 1 1 auto; min-width: 0; padding: 0 6px; font-size: 14px; } }
      .task-row { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 12px; align-items: start; padding: 12px 0; }
      .task-cycle { min-width: 58px; min-height: 44px; display: inline-flex; align-items: center; justify-content: center; }
      .task-main { min-width: 0; }
      .task-title { font-size: 16px; line-height: 1.4; color: var(--text); font-weight: 520; overflow-wrap: anywhere; }
      .task-title.done { color: var(--muted); text-decoration: line-through; }
      .task-sub { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 4px; font-size: 13px; color: var(--muted); align-items: center; }
      .task-sub a { color: var(--edge); text-decoration: underline; text-decoration-color: rgba(134, 220, 196, .32); text-underline-offset: 3px; }
      .task-sub .bad { color: var(--bad); font-weight: 600; }
      .task-sub .warm { color: var(--warm); font-weight: 560; }

      .q-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
      .q-bar .field { flex: 1 1 260px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 14px; }
      .q-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 24px; }
      .q-chips button { padding: 8px 11px; border-radius: 11px; background: var(--lift); color: var(--muted); font-size: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; min-height: 44px; text-align: left; overflow-wrap: anywhere; }
      .q-chips button:hover { color: var(--text); }
      .q-saved-item { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 12px; align-items: center; padding: 12px 0; }
      .q-saved-item code { display: inline-block; margin-top: 3px; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--edge); background: var(--lift); padding: 2px 7px; border-radius: 6px; overflow-wrap: anywhere; }
      .q-actions { display: flex; gap: 4px; }
      .q-section { margin-top: 28px; }
      .sheet-nav { display: grid; gap: 8px; margin-top: 16px; }
      .sheet-nav a { display: flex; align-items: center; gap: 14px; min-height: 52px; padding: 0 14px; border-radius: 16px; background: var(--lift); color: var(--text); font-weight: 560; }
      .sheet-nav a svg { color: var(--edge); }
      .sheet-nav a small { margin-left: auto; color: var(--muted); font-weight: 400; font-size: 13px; }
    `;
    document.head.appendChild(style);
  }

  // --- Shared clipboard & inline embed helpers ---
  async function copyText(text) {
    if (navigator.clipboard?.writeText) {
      try { await navigator.clipboard.writeText(text); return true; } catch {}
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch { return false; }
  }

  const embedCache = new Map();
  function fetchEmbed(id) {
    if (!embedCache.has(id)) {
      embedCache.set(id, api("outliner/embed/" + enc(id)).finally(() => setTimeout(() => embedCache.delete(id), 4000)));
    }
    return embedCache.get(id);
  }
  const pill = (task) => task ? `<span class="ol-task-pill" data-status="${esc(task.status)}">${esc(task.status)}</span> ` : "";
  const blockText = (b) => b.task ? b.task.title : b.text || "";

  function renderEmbedChildren(children, ctx) {
    if (!children?.length) return "";
    return `<div class="block-embed-kids">${children.map((c) => `
      <div>
        <div>${pill(c.task)}${inline(blockText(c), ctx)}</div>
        ${renderEmbedChildren(c.children, ctx)}
      </div>`).join("")}</div>`;
  }

  // Fill in ((refs)) and {{embeds}}, including those inside an embedded block. `seen` holds
  // the blocks already open around this one, so a block that embeds itself stops there.
  async function hydrate(root, seen = [], refsToo = true) {
    await Promise.all([...root.querySelectorAll("[data-embed]")].map(async (slot) => {
      const id = slot.dataset.embed;
      delete slot.dataset.embed;
      if (seen.includes(id.toLowerCase()) || seen.length > 3) {
        slot.innerHTML = `<span class="missing dead">${esc(slot.textContent)} (already shown above)</span>`;
        return;
      }
      try {
        const b = await fetchEmbed(id);
        const ctx = { path: b.path, resolve: findNote };
        slot.innerHTML = `
          <a class="block-embed-src" href="${esc(noteHref(b.path, "^" + b.id))}">${esc(nice(b.title))}</a>
          <div class="block-embed-body">${pill(b.task)}${inline(blockText(b), ctx)}</div>
          ${renderEmbedChildren(b.children, ctx)}`;
        await hydrate(slot, [...seen, id.toLowerCase()]);
      } catch (err) {
        slot.innerHTML = `<span class="missing dead">${esc(slot.textContent)} (${err.status === 404 ? "not found" : "couldn’t load"})</span>`;
      }
    }));
    if (!refsToo) return;
    await Promise.all([...root.querySelectorAll("[data-ref]")].map(async (span) => {
      const id = span.dataset.ref;
      delete span.dataset.ref;
      try {
        const b = await fetchEmbed(id);
        const text = plainText(blockText(b));
        const label = text.length > 220 ? text.slice(0, 220) + "…" : text || id;
        span.innerHTML = `<a class="blockref" href="${esc(noteHref(b.path, "^" + b.id))}" title="From ${esc(nice(b.title))}">${esc(label)}</a>`;
      } catch {
        span.innerHTML = `<span class="missing dead">${esc(span.textContent)}</span>`;
      }
    }));
  }

  window.__BrainHooks = {
    // renderMd fills in the note's own ((refs)).
    onRenderMd(node) { hydrate(node, [], false); },
  };

  // --- Phone Overflow Sheet ---
  const dockMore = document.getElementById("dockMore");
  if (dockMore) {
    dockMore.addEventListener("click", () => {
      const dialog = document.querySelector("dialog");
      if (!dialog) return;
      dialog.innerHTML = `
        <h2 id="dlgTitle">Workspace tools</h2>
        <div class="sheet-nav">
          <a href="#/outliner">${icon("outliner")}<span>Outliner</span><small>Blocks &amp; embeds</small></a>
          <a href="#/tasks">${icon("tasks")}<span>Tasks</span><small>TODO / DOING / DONE</small></a>
          <a href="#/queries">${icon("queries")}<span>Saved Queries</span><small>Filter notes &amp; tasks</small></a>
        </div>
        <div class="actions"><button type="button" class="btn bare" data-close-sheet>Close</button></div>`;
      dialog.onclick = (e) => {
        if (e.target.closest("a") || e.target.closest("[data-close-sheet]")) dialog.close();
      };
      dialog.showModal();
    });
  }

  // --- Property dialogs ---
  // `rows` hold what was typed, so adding or removing one never loses the others.
  function propertyRows(form, rows, scoped) {
    const box = form.querySelector("[data-prop-rows]");
    const draw = () => {
      box.innerHTML = rows.map((r, i) => `
        <div class="prop-row${scoped ? " scoped" : ""}" data-row="${i}">
          <input class="field" data-f="key" aria-label="Property name" placeholder="key" value="${esc(r.key)}" autocapitalize="off">
          <input class="field" data-f="value" aria-label="Property value" placeholder="value" value="${esc(r.value)}">
          ${scoped ? `<select class="field" data-f="scope" aria-label="Storage format">
            <option value="pageProperties"${r.scope === "pageProperties" ? " selected" : ""}>key::</option>
            <option value="frontmatter"${r.scope === "frontmatter" ? " selected" : ""}>YAML</option>
          </select>` : ""}
          <button type="button" class="icon-btn" data-del-row="${i}" aria-label="Remove property">×</button>
        </div>`).join("");
    };
    const keep = (e) => {
      const field = e.target.dataset.f;
      if (field) rows[e.target.closest("[data-row]").dataset.row][field] = e.target.value;
    };
    box.addEventListener("input", keep);
    box.addEventListener("change", keep);
    // Handle these here: the dialog closes itself on any other plain button.
    form.addEventListener("click", (e) => {
      const del = e.target.closest("[data-del-row]");
      const add = e.target.closest("[data-add-row]");
      if (!del && !add) return;
      e.stopPropagation();
      if (del) rows.splice(Number(del.dataset.delRow), 1);
      else rows.push({ scope: "pageProperties", key: "", value: "" });
      draw();
      if (add) box.lastElementChild.querySelector("input").focus();
    });
    draw();
  }
  const PROP_FIELDS = `<div data-prop-rows></div>
    <button type="button" class="btn bare" data-add-row style="justify-self:start">${icon("plus")}Add property</button>`;
  function checkedRows(rows) {
    const used = rows.map((r) => ({ ...r, key: r.key.trim(), value: r.value.trim() })).filter((r) => r.key);
    const seen = new Set();
    for (const r of used) {
      if (!/^[A-Za-z0-9_.-]+$/.test(r.key)) throw Error(`“${r.key}” can’t be a property name. Use letters, numbers, - and _.`);
      const k = `${r.scope} ${r.key}`;
      if (seen.has(k)) throw Error(`“${r.key}” is listed twice.`);
      seen.add(k);
    }
    return used;
  }

  // Nested YAML reads as "key: value" pairs, the same way the Read view shows it.
  function propText(v) {
    if (Array.isArray(v)) return v.map(propText).join(", ");
    if (v && typeof v === "object") return Object.entries(v).map(([k, x]) => `${k}: ${propText(x)}`).join(", ");
    return String(v ?? "");
  }

  function openPropertiesDialog(notePath, data, onUpdated) {
    const before = { frontmatter: data.frontmatter || {}, pageProperties: data.pageProperties || {} };
    // Nested YAML has no sensible one-line form. Leave it alone and say so.
    const nested = (v) => Array.isArray(v) ? v.some((x) => x && typeof x === "object") : Boolean(v) && typeof v === "object";
    const show = (v) => Array.isArray(v) ? v.join(", ") : String(v ?? "");
    const rows = [], skipped = [];
    for (const [scope, props] of Object.entries(before)) {
      for (const [key, v] of Object.entries(props)) nested(v) ? skipped.push(key) : rows.push({ scope, key, value: show(v) });
    }
    if (!rows.length) rows.push({ scope: "pageProperties", key: "", value: "" });

    const form = formDialog("Page properties", `${PROP_FIELDS}
      ${skipped.length ? `<p class="hint">Edit nested YAML in the note source: ${esc(skipped.join(", "))}</p>` : ""}`, "Save properties", async () => {
      // Send only what changed, so untouched values keep their exact type and formatting.
      const patch = { frontmatter: {}, pageProperties: {} };
      const used = checkedRows(rows);
      for (const [scope, props] of Object.entries(before)) {
        for (const key of Object.keys(props)) {
          if (!skipped.includes(key) && !used.some((r) => r.scope === scope && r.key === key)) patch[scope][key] = null;
        }
      }
      for (const { scope, key, value } of used) {
        const old = Object.hasOwn(before[scope], key) ? before[scope][key] : undefined;
        if (old !== undefined && show(old).trim() === value) continue;
        const list = scope === "frontmatter" && (Array.isArray(old) || (["tags", "aliases"].includes(key) && value.includes(",")));
        patch[scope][key] = list ? value.split(",").map((s) => s.trim()).filter(Boolean)
          : scope === "frontmatter" && /^(true|false)$/.test(value) ? value === "true" : value;
      }
      if (Object.keys(patch.frontmatter).length || Object.keys(patch.pageProperties).length) {
        await api("properties/" + enc(notePath), "PUT", patch);
        toast("Properties saved");
      }
      document.querySelector("dialog").close();
      onUpdated();
    });
    propertyRows(form, rows, true);
  }

  function openBlockPropsDialog(block, onSave) {
    const rows = Object.entries(block.properties || {}).map(([key, v]) => ({ scope: "", key, value: String(v) }));
    if (!rows.length) rows.push({ scope: "", key: "", value: "" });
    const form = formDialog("Block properties", PROP_FIELDS, "Apply", async () => {
      const used = checkedRows(rows.map((r) => ({ ...r, scope: "" })));
      if (used.some((r) => r.key === "id")) throw Error("Use Copy ((id)) to give this block an ID.");
      document.querySelector("dialog").close();
      onSave(Object.fromEntries(used.map((r) => [r.key, r.value])));
    });
    propertyRows(form, rows, false);
  }

  // --- View 1: Outliner ---
  const collapsedByNote = new Map();

  async function viewOutliner(r) {
    const allNotes = (await (B.getNotes() || loadNotes())).filter((n) => n.path === r.path || n.path !== "changes.md" && n.path !== "saved-queries.md");
    let targetPath = r.path;
    if (!targetPath) {
      const last = localStorage.getItem("lastOutlinerPath");
      if (last && allNotes.some((n) => n.path === last)) targetPath = last;
      else if (allNotes.length) targetPath = [...allNotes].sort((a, b) => b.mtime.localeCompare(a.mtime))[0].path;
    }

    if (!targetPath) {
      const node = el(`
        <header class="head"><div><h1>Outliner</h1><p>Structured blocks, UUID refs, and properties</p></div></header>
        ${emptyState("No notes yet", "Create a note first, then open it in the Outliner to structure blocks.", '<a class="btn primary" href="#/notes">Go to Notes</a>')}`);
      return { node, title: "Outliner" };
    }

    const data = await api("outliner/note/" + enc(targetPath));
    localStorage.setItem("lastOutlinerPath", targetPath);
    let revision = data.revision;
    if (!collapsedByNote.has(targetPath)) collapsedByNote.set(targetPath, new Set());
    const collapseStore = collapsedByNote.get(targetPath);
    const sections = structuredClone(data.sections || []);
    if (!sections.some((s) => s.type === "blocks")) {
      sections.push({ type: "blocks", blocks: [] });
    }

    let snapshot = JSON.stringify(sections);
    let activeUid = null;
    let editingUid = null;
    let zoomUid = null;
    const todayIso = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());

    const node = el(`
      <div class="bar glass">
        <a class="icon-btn" href="#/notes" aria-label="Back to notes">${icon("back")}</a>
        <span class="crumb">${esc(folderOf(targetPath).split("/").join(" / ") || "Top level")}</span>
        <button class="btn primary" data-save hidden>Save</button>
        <div class="seg" role="group" aria-label="Mode">
          <a class="btn bare" style="min-height:38px;padding:0 12px;border-radius:11px;font-size:14px" href="${esc(noteHref(targetPath))}">Read</a>
          <button type="button" aria-pressed="true">Outliner</button>
          <a class="btn bare" style="min-height:38px;padding:0 12px;border-radius:11px;font-size:14px" href="${esc(noteHref(targetPath, "", true))}">Edit</a>
        </div>
      </div>
      <div class="ol-note-pick">
        <select class="field" aria-label="Choose note" data-note-select>
          ${allNotes.map((n) => `<option value="${esc(n.path)}"${n.path === targetPath ? " selected" : ""}>${esc(nice(n.title))} (${esc(n.path)})</option>`).join("")}
        </select>
      </div>
      <article class="doc">
        <h1 class="title" style="margin-bottom:12px">${esc(isDay(data.title) ? utcDay(data.title, { weekday: "long", month: "long", day: "numeric" }) : data.title)}</h1>
        <div class="ol-props-wrap">
          <div class="ol-props-head">
            <span class="ol-props-toggle">Properties · ${Object.keys(data.properties || {}).length}</span>
            <button type="button" class="btn bare" data-edit-props>Edit properties</button>
          </div>
          ${Object.keys(data.properties || {}).length ? `<dl class="props">${Object.entries(data.properties).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(propText(v))}</dd>`).join("")}</dl>` : '<p class="none" style="margin-top:4px">No page properties yet.</p>'}
        </div>
        <div data-zoom-bar></div>
        <div data-tree-root></div>
        <div class="ol-add-bottom"><button type="button" class="btn" data-add-root>${icon("plus")}Add block</button></div>
      </article>`, "view");

    const saveBtn = node.querySelector("[data-save]");
    const treeRoot = node.querySelector("[data-tree-root]");
    const zoomBar = node.querySelector("[data-zoom-bar]");
    const noteSelect = node.querySelector("[data-note-select]");

    const dirty = () => JSON.stringify(sections) !== snapshot;
    const updateSave = () => { saveBtn.hidden = !dirty(); };

    let uidCounter = 1;
    const newUid = () => "nb-" + Date.now().toString(36) + "-" + (uidCounter++);

    function findBlockLoc(uid, list = null, parent = null) {
      if (!list) {
        for (const sec of sections) {
          if (sec.type !== "blocks") continue;
          const hit = findBlockLoc(uid, sec.blocks, null);
          if (hit) return { ...hit, section: sec };
        }
        return null;
      }
      for (let i = 0; i < list.length; i++) {
        if (list[i].uid === uid) return { block: list[i], list, index: i, parent };
        const childHit = findBlockLoc(uid, list[i].children || [], list[i]);
        if (childHit) return childHit;
      }
      return null;
    }

    function findTrail(uid, list = null, trail = []) {
      if (!list) {
        for (const sec of sections) {
          if (sec.type !== "blocks") continue;
          const hit = findTrail(uid, sec.blocks, []);
          if (hit) return hit;
        }
        return null;
      }
      for (const b of list) {
        const next = [...trail, b];
        if (b.uid === uid) return next;
        const sub = findTrail(uid, b.children || [], next);
        if (sub) return sub;
      }
      return null;
    }

    function visibleOrder() {
      const out = [];
      const walk = (list) => {
        for (const b of list) {
          out.push(b.uid);
          if (!collapseStore.has(b.uid) && b.children?.length) walk(b.children);
        }
      };
      if (zoomUid) {
        const hit = findBlockLoc(zoomUid);
        if (hit) walk([hit.block]);
      } else {
        for (const sec of sections) {
          if (sec.type === "blocks") walk(sec.blocks);
        }
      }
      return out;
    }

    // A block's text can run over several lines: the first is `text`, the rest `extraLines`.
    // Trailing blank lines only space out the file, so keep them but don't show them.
    const splitExtra = (block) => {
      const lines = block.extraLines || [];
      const end = lines.findLastIndex((l) => l.trim()) + 1;
      return [lines.slice(0, end), lines.slice(end)];
    };
    const fullText = (block) => [block.text || "", ...splitExtra(block)[0]].join("\n");

    const DATES = /\b(SCHEDULED|DEADLINE):\s*(?:<(\d{4}-\d{2}-\d{2})[^<>\n]*>|(\d{4}-\d{2}-\d{2})(?!\d))/g;
    function syncBlockText(block, value) {
      const [text, ...extra] = value.split("\n");
      block.text = text;
      block.extraLines = [...extra, ...splitExtra(block)[1]];
      const m = text.match(/^(?:\[([ xX/])\]\s+)?(TODO|DOING|DONE)\s+(.*)$/);
      if (!m) { block.task = null; return; }
      const dates = {};
      const read = (s) => { for (const [, kind, a, b] of s.matchAll(DATES)) dates[kind] ??= a || b; };
      read(m[3]);
      const datesInline = Boolean(dates.SCHEDULED || dates.DEADLINE);
      (block.dateLines || []).forEach(read);
      block.task = {
        status: m[2], checkbox: Boolean(m[1]), title: m[3].replace(DATES, "").replace(/\s+/g, " ").trim(),
        scheduled: dates.SCHEDULED || null, deadline: dates.DEADLINE || null, datesInline,
      };
    }
    function cycleTask(block) {
      const next = { TODO: "DOING", DOING: "DONE", DONE: "TODO" }[block.task.status];
      syncBlockText(block, fullText(block).replace(/^(\[[ xX/]\]\s+)?(TODO|DOING|DONE)/, (_, box) => `${box ? `[${next === "DONE" ? "x" : " "}] ` : ""}${next}`));
    }

    function renderBlockHtml(b) {
      const kids = b.children || [];
      const hasKids = kids.length > 0;
      const isCollapsed = collapseStore.has(b.uid);
      const isActive = activeUid === b.uid;
      const isEdit = editingUid === b.uid;
      const ctx = { path: targetPath, resolve: findNote };

      const displayText = b.task ? b.task.title : b.text || "";
      const extra = splitExtra(b)[0].join("\n");

      const propEntries = Object.entries(b.properties || {});
      const dates = [];
      if (b.task?.scheduled) dates.push({ label: "SCHEDULED", val: b.task.scheduled, cls: b.task.scheduled < todayIso && b.task.status !== "DONE" ? "due-warm" : "" });
      if (b.task?.deadline) {
        const bad = b.task.status !== "DONE" && b.task.deadline < todayIso;
        const warm = b.task.status !== "DONE" && b.task.deadline === todayIso;
        dates.push({ label: "DEADLINE", val: b.task.deadline, cls: bad ? "due-bad" : warm ? "due-warm" : "" });
      }

      return `
        <div class="ol-node" data-uid="${esc(b.uid)}">
          <div class="ol-row${isActive ? " active" : ""}">
            <button type="button" class="ol-toggle${hasKids ? "" : " leaf"}" data-toggle="${esc(b.uid)}" aria-expanded="${!isCollapsed}" aria-label="${isCollapsed ? "Expand" : "Collapse"} children">${icon("chev")}</button>
            <button type="button" class="ol-bullet${hasKids ? " has-kids" : ""}${isCollapsed ? " collapsed" : ""}" data-zoom="${esc(b.uid)}" title="Zoom into block" aria-label="Zoom into block"><i></i></button>
            <div class="ol-body">
              <div class="ol-line">
                ${b.task && !isEdit ? `<button type="button" class="ol-task-pill" data-cycle-task="${esc(b.uid)}" data-status="${esc(b.task.status)}">${esc(b.task.status)}</button>` : ""}
                ${isEdit
                  ? `<textarea class="ol-input" data-edit="${esc(b.uid)}" rows="1" aria-label="Edit block">${esc(fullText(b))}</textarea>`
                  : `<div class="ol-text${b.task?.status === "DONE" ? " done" : ""}${!b.text ? " empty" : ""}" data-focus="${esc(b.uid)}" tabindex="0">${b.text ? inline(displayText, ctx) : "Empty block. Tap to type."}</div>`}
              </div>
              ${extra && !isEdit ? `<div class="ol-extra" data-focus="${esc(b.uid)}">${/^\s*(`{3}|~{3})/m.test(extra) || /^(`{3}|~{3})/.test(b.text) ? `<code>${esc(extra)}</code>` : inline(extra, ctx)}</div>` : ""}
              ${(dates.length || propEntries.length || b.id || b.backlinks?.length) ? `
                <div class="ol-meta">
                  ${dates.map((d) => `<span class="${d.cls}">${d.label}: ${esc(d.val)}</span>`).join("")}
                  ${propEntries.map(([k, v]) => `<span>${esc(k)}:: ${esc(v)}</span>`).join("")}
                  ${b.id ? `<span class="id-tag">((${esc(b.id.slice(0, 8))}))</span>` : ""}
                  ${b.backlinks?.length ? `<span>${plural(b.backlinks.length, "ref")}</span>` : ""}
                </div>` : ""}
              ${isActive ? `
                <div class="ol-toolbar glass" role="toolbar" aria-label="Block actions">
                  <button type="button" data-act="outdent">Outdent</button>
                  <button type="button" data-act="indent">Indent</button>
                  <button type="button" data-act="child">+ Child</button>
                  <button type="button" data-act="sibling">+ Sibling</button>
                  <button type="button" data-act="todo">${b.task ? "Cycle task" : "Make TODO"}</button>
                  <button type="button" data-act="copyref">Copy ((id))</button>
                  <button type="button" data-act="props">Props</button>
                  <button type="button" class="danger" data-act="remove">Remove</button>
                </div>` : ""}
            </div>
          </div>
          ${hasKids && !isCollapsed ? `<div class="ol-children">${kids.map(renderBlockHtml).join("")}</div>` : ""}
        </div>`;
    }

    const grow = (ta) => { if (!CSS.supports("field-sizing", "content")) { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + "px"; } };

    function drawTree(focusUid = null) {
      updateSave();
      const trail = zoomUid ? findTrail(zoomUid) : null;
      if (zoomUid && !trail) zoomUid = null;
      zoomBar.innerHTML = trail
        ? `<div class="ol-crumb"><button type="button" data-zoom-to="">Full note</button>${trail.map((b, i) => `<span>›</span>${i === trail.length - 1 ? `<span>${esc(plainText(b.text || "Block").slice(0, 32))}</span>` : `<button type="button" data-zoom-to="${esc(b.uid)}">${esc(plainText(b.text || "Block").slice(0, 28))}</button>`}`).join("")}</div>`
        : "";

      if (zoomUid && trail) {
        treeRoot.innerHTML = renderBlockHtml(trail[trail.length - 1]);
      } else {
        const markdownOf = (sec) => sec.lines.join("\n").replace(/^\s*# +(.+)\n?/, (all, h) => h.trim() === data.title ? "" : all);
        treeRoot.innerHTML = sections.map((sec, i) => {
          if (sec.type === "markdown") {
            if (!markdownOf(sec).trim()) return "";
            return `<div class="ol-md-sec md" data-md="${i}"></div>`;
          }
          if (!sec.blocks?.length) return "";
          return sec.blocks.map(renderBlockHtml).join("");
        }).join("") || emptyState("No outline blocks yet", "Tap Add block below to start outlining.", "", true);
        treeRoot.querySelectorAll("[data-md]").forEach((box) => B.renderMd(box, { path: targetPath, links: data.links || [] }, markdownOf(sections[box.dataset.md])));
      }

      treeRoot.querySelectorAll(":scope > .ol-node").forEach((block) => hydrate(block));

      if (focusUid) {
        const ta = treeRoot.querySelector(`textarea[data-edit="${CSS.escape(focusUid)}"]`);
        if (ta) {
          ta.focus({ preventScroll: true });
          ta.setSelectionRange(ta.value.length, ta.value.length);
          grow(ta);
        }
      }
    }

    function addSibling(uid) {
      const hit = findBlockLoc(uid);
      if (!hit) return;
      const b = { uid: newUid(), id: null, idStyle: null, text: "", marker: "-", depth: hit.block.depth, properties: {}, task: null, extraLines: [], children: [] };
      hit.list.splice(hit.index + 1, 0, b);
      activeUid = editingUid = b.uid;
      drawTree(b.uid);
    }

    function addChild(uid) {
      const hit = findBlockLoc(uid);
      if (!hit) return;
      collapseStore.delete(uid);
      const b = { uid: newUid(), id: null, idStyle: null, text: "", marker: "-", depth: hit.block.depth + 1, properties: {}, task: null, extraLines: [], children: [] };
      hit.block.children = hit.block.children || [];
      hit.block.children.unshift(b);
      activeUid = editingUid = b.uid;
      drawTree(b.uid);
    }

    function indentBlock(uid) {
      const hit = findBlockLoc(uid);
      if (!hit || hit.index === 0) return toast("Can’t indent the first block at this level");
      const prev = hit.list[hit.index - 1];
      hit.list.splice(hit.index, 1);
      hit.block.depth = (prev.depth || 0) + 1;
      prev.children = prev.children || [];
      prev.children.push(hit.block);
      collapseStore.delete(prev.uid);
      drawTree(uid);
    }

    function outdentBlock(uid) {
      const hit = findBlockLoc(uid);
      if (!hit || !hit.parent) return toast("Already at top level");
      const grand = findBlockLoc(hit.parent.uid);
      if (!grand) return;
      hit.list.splice(hit.index, 1);
      hit.block.depth = Math.max(0, (grand.block.depth || 0));
      grand.list.splice(grand.index + 1, 0, hit.block);
      drawTree(uid);
    }

    function removeBlock(uid) {
      const hit = findBlockLoc(uid);
      if (!hit) return;
      const order = visibleOrder();
      const pos = order.indexOf(uid);
      const prevUid = pos > 0 ? order[pos - 1] : null;
      hit.list.splice(hit.index, 1);
      if (zoomUid === uid) zoomUid = null;
      activeUid = prevUid;
      editingUid = prevUid;
      drawTree(prevUid);
    }

    const flatten = (list) => list.flatMap((b) => [b, ...flatten(b.children || [])]);
    const allBlocks = () => sections.flatMap((s) => s.type === "blocks" ? flatten(s.blocks) : []);

    // Take the saved outline from the server. It renumbers blocks, so carry the open, zoomed
    // and collapsed ones over by position.
    function adopt(note) {
      const old = allBlocks().map((b) => b.uid);
      sections.splice(0, sections.length, ...note.sections);
      const fresh = allBlocks().map((b) => b.uid);
      const moved = new Map(old.length === fresh.length ? old.map((uid, i) => [uid, fresh[i]]) : []);
      const collapsed = [...collapseStore].map((uid) => moved.get(uid)).filter(Boolean);
      collapseStore.clear();
      collapsed.forEach((uid) => collapseStore.add(uid));
      activeUid = moved.get(activeUid) || null;
      editingUid = moved.get(editingUid) || null;
      zoomUid = moved.get(zoomUid) || null;
      if (!sections.some((s) => s.type === "blocks")) sections.push({ type: "blocks", blocks: [] });
      snapshot = JSON.stringify(sections);
    }

    async function doSave() {
      if (!dirty()) return true;
      if (saveBtn.disabled) return false;
      saveBtn.disabled = true;
      try {
        const sent = JSON.stringify(sections);
        const put = (rev) => api("outliner/note/" + enc(targetPath), "PUT", { sections: JSON.parse(sent), revision: rev });
        let res;
        try { res = await put(revision); }
        catch (err) {
          if (err.status !== 409) throw err;
          const pick = await ask("This note changed while you were editing", "Someone else, probably an agent, saved a newer version. Replacing it keeps yours; theirs stays in Changes.", [["stay", "Keep editing", "bare"], ["mine", "Replace with mine", "danger"]]);
          if (pick !== "mine") return false;
          res = await put();
        }
        revision = res.note.revision;
        toast("Outline saved");
        loadNotes().catch(() => {});
        // Anything typed while the request was on its way is still unsaved.
        if (JSON.stringify(sections) === sent) { adopt(res.note); drawTree(editingUid); }
        else { snapshot = sent; updateSave(); }
        return !dirty();
      } catch (err) {
        fail(err);
        return false;
      } finally {
        saveBtn.disabled = false;
      }
    }

    noteSelect.onchange = async () => {
      const next = `#/outliner/${encPath(noteSelect.value)}`;
      if (dirty()) {
        const ok = await doSave();
        if (!ok) { noteSelect.value = targetPath; return; }
      }
      go(next);
    };

    saveBtn.onclick = () => doSave();

    node.addEventListener("click", async (e) => {
      const toggleBtn = e.target.closest("[data-toggle]");
      if (toggleBtn) {
        const uid = toggleBtn.dataset.toggle;
        collapseStore.has(uid) ? collapseStore.delete(uid) : collapseStore.add(uid);
        drawTree();
        return;
      }
      const zoomBtn = e.target.closest("[data-zoom]");
      if (zoomBtn) {
        zoomUid = zoomBtn.dataset.zoom;
        activeUid = zoomUid;
        drawTree();
        return;
      }
      const zoomTo = e.target.closest("[data-zoom-to]");
      if (zoomTo) {
        zoomUid = zoomTo.dataset.zoomTo || null;
        drawTree();
        return;
      }
      const cycleBtn = e.target.closest("[data-cycle-task]");
      if (cycleBtn) {
        const hit = findBlockLoc(cycleBtn.dataset.cycleTask);
        if (!hit?.block.task) return;
        cycleTask(hit.block);
        drawTree();
        return;
      }
      const focusEl = e.target.closest("[data-focus]");
      if (focusEl && !e.target.closest("a, button")) {
        activeUid = editingUid = focusEl.dataset.focus;
        drawTree(editingUid);
        return;
      }
      const actBtn = e.target.closest("[data-act]");
      if (actBtn && activeUid) {
        const act = actBtn.dataset.act;
        if (act === "indent") indentBlock(activeUid);
        else if (act === "outdent") outdentBlock(activeUid);
        else if (act === "child") addChild(activeUid);
        else if (act === "sibling") addSibling(activeUid);
        else if (act === "remove") removeBlock(activeUid);
        else if (act === "todo") {
          const hit = findBlockLoc(activeUid);
          if (!hit) return;
          if (hit.block.task) cycleTask(hit.block);
          else syncBlockText(hit.block, "TODO " + fullText(hit.block));
          drawTree(editingUid);
        } else if (act === "props") {
          const hit = findBlockLoc(activeUid);
          if (!hit) return;
          openBlockPropsDialog(hit.block, (nextProps) => {
            hit.block.properties = nextProps;
            drawTree(editingUid);
          });
        } else if (act === "copyref") {
          if (dirty() && !(await doSave())) return;
          const hit = findBlockLoc(activeUid);
          if (!hit) return toast("Tap the block again, then copy its ID", true);
          try {
            const res = await api("outliner/ensure-id", "POST", { path: targetPath, uid: hit.block.uid, line: hit.block.line, style: "logseq" });
            if (res.created) {
              // The new ID line shifts everything below it, so load the outline again.
              const wasDirty = dirty();
              hit.block.id = res.id;
              hit.block.idStyle = res.style;
              if (!wasDirty) {
                const fresh = await api("outliner/note/" + enc(targetPath));
                revision = fresh.revision;
                adopt(fresh);
              } else revision = res.revision;
            }
            drawTree(editingUid);
            const refStr = `((${res.id}))`;
            toast(await copyText(refStr) ? `Copied ${refStr}` : `Block ref: ${refStr}`);
          } catch (err) { fail(err); }
        }
        return;
      }
      if (e.target.closest("[data-add-root]")) {
        let blockSec = sections.findLast((s) => s.type === "blocks");
        if (!blockSec) { blockSec = { type: "blocks", blocks: [] }; sections.push(blockSec); }
        const b = { uid: newUid(), id: null, idStyle: null, text: "", marker: "-", depth: 0, properties: {}, task: null, extraLines: [], children: [] };
        blockSec.blocks.push(b);
        activeUid = editingUid = b.uid;
        drawTree(b.uid);
        return;
      }
      if (e.target.closest("[data-edit-props]")) {
        if (dirty() && !(await doSave())) return;
        openPropertiesDialog(targetPath, data, () => go(`#/outliner/${encPath(targetPath)}`));
      }
    });

    treeRoot.addEventListener("input", (e) => {
      const ta = e.target.closest("textarea[data-edit]");
      if (!ta) return;
      const hit = findBlockLoc(ta.dataset.edit);
      if (hit) {
        syncBlockText(hit.block, ta.value);
        grow(ta);
        updateSave();
      }
    });

    treeRoot.addEventListener("keydown", (e) => {
      const text = e.target.closest(".ol-text[data-focus]");
      if (text && e.target === text && e.key === "Enter") {
        e.preventDefault();
        activeUid = editingUid = text.dataset.focus;
        return drawTree(editingUid);
      }
      const ta = e.target.closest("textarea[data-edit]");
      if (!ta) return;
      const uid = ta.dataset.edit;
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        addSibling(uid);
      } else if (e.key === "Tab") {
        e.preventDefault();
        if (e.shiftKey) outdentBlock(uid);
        else indentBlock(uid);
      } else if (e.key === "Backspace" && ta.value === "") {
        const hit = findBlockLoc(uid);
        if (hit && (!hit.block.children || hit.block.children.length === 0)) {
          e.preventDefault();
          removeBlock(uid);
        }
      } else if (e.key === "ArrowUp" && ta.selectionStart === 0 && ta.selectionEnd === 0) {
        const order = visibleOrder();
        const idx = order.indexOf(uid);
        if (idx > 0) {
          e.preventDefault();
          activeUid = editingUid = order[idx - 1];
          drawTree(editingUid);
        }
      } else if (e.key === "ArrowDown" && ta.selectionStart === ta.value.length) {
        const order = visibleOrder();
        const idx = order.indexOf(uid);
        if (idx >= 0 && idx < order.length - 1) {
          e.preventDefault();
          activeUid = editingUid = order[idx + 1];
          drawTree(editingUid);
        }
      } else if (e.key === "Escape") {
        editingUid = null;
        drawTree();
      }
    });

    drawTree();
    return {
      node,
      title: `Outliner · ${nice(data.title)}`,
      ready() {
        setEditing({
          path: targetPath,
          dirty,
          save: () => doSave(),
          open: () => Boolean(editingUid),
          toggle: () => { editingUid = null; drawTree(); },
          discard() {
            const orig = JSON.parse(snapshot);
            sections.splice(0, sections.length, ...orig);
            updateSave();
          },
        });
      },
    };
  }

  // --- View 2: Tasks ---
  // Send the line as it was shown, so a task that has since moved is never toggled by mistake.
  function taskAt(list, path, line) {
    const task = list.find((t) => t.path === path && t.line === Number(line));
    return { path, line: Number(line), rawLine: task?.rawLine };
  }
  const taskFilter = { mode: "open", folder: "", q: "" };

  async function viewTasks() {
    const [data, allNotes] = await Promise.all([api("tasks"), B.getNotes() || loadNotes()]);
    const folders = [...new Set(data.tasks.map((t) => t.folder || "root"))].sort();
    const today = data.today;

    const node = el(`
      <header class="head">
        <div>
          <h1>Tasks</h1>
          <p data-summary>${plural((data.counts.TODO || 0) + (data.counts.DOING || 0), "open task")} · ${plural(data.counts.overdue || 0, "overdue")}</p>
        </div>
        <button type="button" class="btn primary" data-new-task>${icon("plus")}New task</button>
      </header>
      <div class="tools">
        <div class="seg task-modes" role="group" aria-label="Task status filter">
          <button data-tmode="open" aria-pressed="${taskFilter.mode === "open"}">Open</button>
          <button data-tmode="TODO" aria-pressed="${taskFilter.mode === "TODO"}">TODO</button>
          <button data-tmode="DOING" aria-pressed="${taskFilter.mode === "DOING"}">DOING</button>
          <button data-tmode="DONE" aria-pressed="${taskFilter.mode === "DONE"}">DONE</button>
          <button data-tmode="overdue" aria-pressed="${taskFilter.mode === "overdue"}">Overdue</button>
        </div>
      </div>
      <div class="tools">
        <input class="field" type="search" data-task-q aria-label="Filter tasks" placeholder="Filter by title, #tag, or note" value="${esc(taskFilter.q)}">
        <select class="field" data-task-folder aria-label="Filter by folder" style="flex:0 1 180px">
          <option value="">All folders</option>
          ${folders.map((f) => `<option value="${esc(f)}"${taskFilter.folder === f ? " selected" : ""}>${esc(f === "root" ? "Top level" : f)}</option>`).join("")}
        </select>
      </div>
      <div data-task-list></div>`);

    const listEl = node.querySelector("[data-task-list]");
    const summaryEl = node.querySelector("[data-summary]");
    let currentData = data;

    function groupName(t) {
      if (t.status === "DONE") return "Completed";
      if (t.overdue) return "Overdue";
      if (t.deadline === today || t.scheduled === today) return "Today";
      if (t.deadline || t.scheduled) return "Scheduled";
      return "Backlog";
    }

    function drawTasks() {
      const counts = currentData.counts;
      summaryEl.textContent = `${plural((counts.TODO || 0) + (counts.DOING || 0), "open task")} · ${plural(counts.overdue || 0, "overdue")}`;

      const q = taskFilter.q.trim().toLowerCase();
      const hits = currentData.tasks.filter((t) => {
        if (taskFilter.mode === "open" && t.status === "DONE") return false;
        if (taskFilter.mode === "overdue" && !t.overdue) return false;
        if (["TODO", "DOING", "DONE"].includes(taskFilter.mode) && t.status !== taskFilter.mode) return false;
        if (taskFilter.folder) {
          const tf = t.folder || "root";
          if (tf !== taskFilter.folder) return false;
        }
        if (q) {
          const hay = `${t.title} ${t.noteTitle} ${t.path} ${t.tags.map((x) => "#" + x).join(" ")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (!hits.length) {
        listEl.innerHTML = emptyState(
          currentData.tasks.length ? "No matching tasks" : "No tasks yet",
          currentData.tasks.length ? "Try another status filter or clear your search." : "Add a line starting with TODO, DOING, or DONE in any note, or create one now.",
          taskFilter.mode !== "open" || taskFilter.q || taskFilter.folder ? '<button type="button" class="btn" data-reset-tasks>Show open tasks</button>' : ""
        );
        return;
      }

      const groups = new Map();
      for (const t of hits) {
        const g = groupName(t);
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(t);
      }

      listEl.innerHTML = [...groups].map(([name, rows]) => `
        <h2 class="letter">${esc(name)} · ${rows.length}</h2>
        <ul class="rows">
          ${rows.map((t) => `
            <li class="task-row">
              <button type="button" class="task-cycle" data-toggle-path="${esc(t.path)}" data-toggle-line="${t.line}" aria-label="Cycle status from ${esc(t.status)}">
                <span class="ol-task-pill" data-status="${esc(t.status)}">${esc(t.status)}</span>
              </button>
              <div class="task-main">
                <div class="task-title${t.status === "DONE" ? " done" : ""}">${inline(t.title || t.rawLine, { path: t.path, resolve: findNote })}</div>
                <div class="task-sub">
                  <a href="${esc(noteHref(t.path))}">${esc(nice(t.noteTitle))}</a>
                  ${t.scheduled ? `<span class="${t.scheduledPast && t.status !== "DONE" ? "warm" : ""}">Scheduled ${esc(t.scheduled)}</span>` : ""}
                  ${t.deadline ? `<span class="${t.deadlineOverdue ? "bad" : t.deadline === today && t.status !== "DONE" ? "warm" : ""}">${t.deadlineOverdue ? "Overdue · " : "Due "}${esc(t.deadline)}</span>` : ""}
                  ${t.lineTags.map((tg) => `<button type="button" class="hash" data-tag="${esc(tg)}">#${esc(tg)}</button>`).join("")}
                </div>
              </div>
            </li>`).join("")}
        </ul>`).join("");
    }

    node.addEventListener("click", async (e) => {
      const m = e.target.closest("[data-tmode]");
      if (m) {
        taskFilter.mode = m.dataset.tmode;
        node.querySelectorAll("[data-tmode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tmode === taskFilter.mode)));
        drawTasks();
        return;
      }
      if (e.target.closest("[data-reset-tasks]")) {
        taskFilter.mode = "open"; taskFilter.q = ""; taskFilter.folder = "";
        node.querySelector("[data-task-q]").value = "";
        node.querySelector("[data-task-folder]").value = "";
        node.querySelectorAll("[data-tmode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tmode === "open")));
        drawTasks();
        return;
      }
      const toggleBtn = e.target.closest("[data-toggle-path]");
      if (toggleBtn) {
        toggleBtn.disabled = true;
        try {
          const res = await api("tasks/toggle", "POST", taskAt(currentData.tasks, toggleBtn.dataset.togglePath, toggleBtn.dataset.toggleLine));
          currentData = await api("tasks");
          drawTasks();
          toast(`${res.previousStatus} → ${res.status}`);
        } catch (err) {
          fail(err);
          if (err.status === 409) { currentData = await api("tasks"); drawTasks(); }
        } finally {
          toggleBtn.disabled = false;
        }
        return;
      }
      if (e.target.closest("[data-new-task]")) {
        const usableNotes = allNotes.filter((n) => n.path !== "changes.md" && n.path !== "saved-queries.md");
        const todayPath = `journal/${today}.md`;
        const form = formDialog("New task", `
          <label>Task<input class="field" name="title" required placeholder="What needs doing?"></label>
          <label>Destination<select class="field" name="dest">
            <option value="${esc(todayPath)}">Today’s journal (${esc(todayPath)})</option>
            ${usableNotes.map((n) => `<option value="${esc(n.path)}">${esc(nice(n.title))} (${esc(n.path)})</option>`).join("")}
          </select></label>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <label>Scheduled<input class="field" type="date" name="scheduled"></label>
            <label>Deadline<input class="field" type="date" name="deadline"></label>
          </div>
        `, "Add task", async (f) => {
          const title = f.elements.title.value.trim();
          const dest = f.elements.dest.value;
          const sched = f.elements.scheduled.value;
          const dead = f.elements.deadline.value;
          if (!title) throw Error("Enter a task description.");
          let line = `- TODO ${title}`;
          if (sched) line += ` SCHEDULED: ${sched}`;
          if (dead) line += ` DEADLINE: ${dead}`;
          if (dest === todayPath) await api("journal/append", "POST", { text: line, date: today });
          else await api(`notes/${enc(dest)}/append`, "POST", { text: line });
          document.querySelector("dialog").close();
          currentData = await api("tasks");
          drawTasks();
          toast("Task added");
        });
        form.elements.title.focus();
      }
    });

    node.querySelector("[data-task-q]").oninput = (e) => { taskFilter.q = e.target.value; drawTasks(); };
    node.querySelector("[data-task-folder]").onchange = (e) => { taskFilter.folder = e.target.value; drawTasks(); };

    drawTasks();
    return { node, title: "Tasks" };
  }

  // --- View 3: Saved Queries ---
  const EXAMPLES = [
    "status:TODO",
    "deadline:overdue",
    "#career status:TODO",
    "folder:projects prop:priority=high",
    "(and (task TODO DOING) (not (folder templates)))",
  ];

  async function viewQueries(r) {
    const saved = await api("queries");
    let activeQuery = r.q || saved[0]?.query || "status:TODO";
    let lastResult = null;

    const node = el(`
      <header class="head">
        <div>
          <h1>Saved Queries</h1>
          <p>Filter notes, blocks, tasks, properties, and dates</p>
        </div>
        <button type="button" class="btn primary" data-save-dialog>${icon("plus")}Save query</button>
      </header>
      <form class="q-bar" data-qform>
        <input class="field" name="query" aria-label="Query expression" placeholder="e.g. #career status:TODO deadline:<=2026-12-31 or (and #career (task TODO))" value="${esc(activeQuery)}">
        <button type="submit" class="btn primary">Run</button>
      </form>
      <div class="q-chips" aria-label="Query examples">
        ${EXAMPLES.map((ex) => `<button type="button" data-example="${esc(ex)}">${esc(ex)}</button>`).join("")}
      </div>
      <section>
        <h2 class="label">Saved in vault (saved-queries.md)</h2>
        <div data-saved-list></div>
      </section>
      <div class="q-section" data-qresults></div>`);

    const savedListEl = node.querySelector("[data-saved-list]");
    const resultsEl = node.querySelector("[data-qresults]");
    const input = node.querySelector("input[name=query]");
    let savedList = saved;

    function drawSaved() {
      if (!savedList.length) {
        savedListEl.innerHTML = emptyState("No saved queries yet", "Run any query above and save it to keep a reusable view in saved-queries.md.", "", true);
        return;
      }
      savedListEl.innerHTML = `<ul class="rows">${savedList.map((q) => `
        <li class="q-saved-item">
          <div>
            <b>${esc(q.name)}</b>
            ${q.description ? `<p style="font-size:13px;color:var(--muted);margin-top:2px">${esc(q.description)}</p>` : ""}
            <div><code>${esc(q.query)}</code></div>
          </div>
          <div class="q-actions">
            <button type="button" class="btn" data-run-saved="${esc(q.id)}">Run</button>
            <button type="button" class="btn bare danger" data-del-saved="${esc(q.id)}" aria-label="Delete ${esc(q.name)}">Delete</button>
          </div>
        </li>`).join("")}</ul>`;
    }

    function drawResults() {
      if (!lastResult) {
        resultsEl.innerHTML = "";
        return;
      }
      if (lastResult.error) {
        resultsEl.innerHTML = `<div role="alert">${emptyState("Query syntax error", esc(lastResult.error), "", true)}</div>`;
        return;
      }
      const { blocks, notes, today } = lastResult;
      if (!blocks.length && !notes.length) {
        resultsEl.innerHTML = emptyState("No matches", `Nothing matched <code>${esc(lastResult.query)}</code>.`, "", true);
        return;
      }
      resultsEl.innerHTML = `
        ${blocks.length ? `
          <h2 class="label">Matching blocks &amp; tasks · ${blocks.length}</h2>
          <ul class="rows">
            ${blocks.map((b) => `
              <li class="task-row">
                ${b.isTask
                  ? `<button type="button" class="task-cycle" data-qt-path="${esc(b.path)}" data-qt-line="${b.line}"><span class="ol-task-pill" data-status="${esc(b.status)}">${esc(b.status)}</span></button>`
                  : `<span class="task-cycle" style="color:var(--muted);font-size:12px">L${b.line}</span>`}
                <div class="task-main">
                  <div class="task-title${b.status === "DONE" ? " done" : ""}">${inline(b.text || b.rawLine, { path: b.path, resolve: findNote })}</div>
                  <div class="task-sub">
                    <a href="${esc(noteHref(b.path))}">${esc(nice(b.noteTitle))}</a>
                    ${b.scheduled ? `<span>Scheduled ${esc(b.scheduled)}</span>` : ""}
                    ${b.deadline ? `<span class="${b.overdue ? "bad" : b.deadline === today ? "warm" : ""}">Due ${esc(b.deadline)}</span>` : ""}
                  </div>
                </div>
              </li>`).join("")}
          </ul>` : ""}
        ${notes.length ? `
          <h2 class="label" style="margin-top:24px">Matching notes · ${notes.length}</h2>
          <ul class="rows">
            ${notes.map((n) => `
              <li><a class="row" href="${esc(noteHref(n.path))}">
                <b>${esc(nice(n.title))}</b>
                <span>${esc(folderOf(n.path) || "Top level")}</span>
                ${n.snippet ? `<span class="snip">${esc(n.snippet)}</span>` : ""}
              </a></li>`).join("")}
          </ul>` : ""}`;
    }

    async function executeQuery(qStr) {
      const q = qStr.trim();
      if (!q) return;
      activeQuery = q;
      resultsEl.innerHTML = `<p class="none">Running query…</p>`;
      try {
        lastResult = await api("queries/run", "POST", { query: q });
      } catch (err) {
        lastResult = { error: err.message || "Failed to run query" };
      }
      drawResults();
    }

    node.querySelector("[data-qform]").onsubmit = (e) => {
      e.preventDefault();
      executeQuery(input.value);
    };

    node.addEventListener("click", async (e) => {
      const ex = e.target.closest("[data-example]");
      if (ex) {
        input.value = ex.dataset.example;
        executeQuery(input.value);
        return;
      }
      const runBtn = e.target.closest("[data-run-saved]");
      if (runBtn) {
        const item = savedList.find((q) => q.id === runBtn.dataset.runSaved);
        if (item) {
          input.value = item.query;
          executeQuery(item.query);
        }
        return;
      }
      const delBtn = e.target.closest("[data-del-saved]");
      if (delBtn) {
        const id = delBtn.dataset.delSaved;
        const item = savedList.find((q) => q.id === id);
        if (await ask("Delete saved query?", `Remove “${esc(item?.name || id)}” from saved-queries.md?`, [["", "Cancel", "bare"], ["yes", "Delete", "danger"]]) !== "yes") return;
        try {
          const res = await api("queries/" + enc(id), "DELETE");
          savedList = res.queries || [];
          drawSaved();
          toast("Saved query deleted");
        } catch (err) { fail(err); }
        return;
      }
      const qtBtn = e.target.closest("[data-qt-path]");
      if (qtBtn) {
        qtBtn.disabled = true;
        try {
          await api("tasks/toggle", "POST", taskAt(lastResult.blocks, qtBtn.dataset.qtPath, qtBtn.dataset.qtLine));
          await executeQuery(activeQuery);
        } catch (err) { fail(err); }
        finally { qtBtn.disabled = false; }
        return;
      }
      if (e.target.closest("[data-save-dialog]")) {
        const form = formDialog("Save query", `
          <label>Name<input class="field" name="name" required placeholder="e.g. Open career tasks"></label>
          <label>Query<input class="field" name="query" required value="${esc(input.value.trim())}" style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:14px"></label>
          <label>Description<input class="field" name="description" placeholder="Optional note"></label>
        `, "Save", async (f) => {
          const res = await api("queries", "POST", {
            name: f.elements.name.value.trim(),
            query: f.elements.query.value.trim(),
            description: f.elements.description.value.trim(),
          });
          savedList = res.queries || [];
          document.querySelector("dialog").close();
          drawSaved();
          toast("Query saved to saved-queries.md");
        });
        form.elements.name.focus();
      }
    });

    drawSaved();
    if (activeQuery) executeQuery(activeQuery);
    return { node, title: "Saved Queries" };
  }

  registerView("outliner", viewOutliner);
  registerView("tasks", viewTasks);
  registerView("queries", viewQueries);
})();
