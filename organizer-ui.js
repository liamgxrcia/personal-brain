"use strict";
(function () {
  let selectedMode = "auto";
  let lastDryRun = null;

  function bridge() {
    return window.BrainApp;
  }

  function formatGroupName(folder) {
    return String(folder || "")
      .split("-")
      .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : ""))
      .join(" ");
  }

  function statusLine(s) {
    if (s.running) return "Organizing batch now…";
    const modeLabel = !s.autoEnabled ? "Auto off" : s.paused ? "Paused" : "Auto-organizing";
    const q = s.pendingInboxCount === 1 ? "1 note waiting in inbox" : `${s.pendingInboxCount} notes waiting in inbox`;
    const last = s.lastRun && !s.lastRun.dryRun
      ? ` · Last run ${bridge().ago(s.lastRun.at)}`
      : "";
    return `${modeLabel} · ${q}${last}`;
  }

  function renderDryRunPreview(plan) {
    const B = bridge();
    if (!plan) return "";
    const meta = [
      `${B.plural(plan.processed, "note")} planned`,
      `engine: ${plan.engineUsed}`,
      plan.groupsCreated?.length ? `${B.plural(plan.groupsCreated.length, "new group")}: ${plan.groupsCreated.join(", ")}` : "reusing existing groups",
    ].join(" · ");
    const rows = plan.moves.length
      ? `<ul class="rows">${plan.moves.map((m) => `
          <li class="change">
            <div>
              <p><a href="${B.esc(B.noteHref(m.from))}">${B.esc(m.from)}</a> → <b>${B.esc(m.to)}</b></p>
              <p class="meta">Group: ${B.esc(m.group)}${m.tags?.length ? ` · tags: ${B.esc(m.tags.join(", "))}` : ""}${m.links?.length ? ` · links: ${B.esc(m.links.join(", "))}` : ""}</p>
            </div>
          </li>`).join("")}</ul>`
      : B.emptyState("Nothing to organize", "Inbox has no eligible notes right now (pinned inbox/index.md and inbox/meeting-action-items.md stay put).", "", true);
    return `
      <section class="aside" style="margin-top:0;margin-bottom:32px;padding:16px 18px;border-left:2px solid var(--edge);background:var(--lift);border-radius:0 14px 14px 0" aria-label="Dry run plan">
        <div style="display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:8px">
          <h2 class="label" style="margin:0;color:var(--edge)">Dry run preview</h2>
          <button class="btn bare" data-dismiss-dry style="padding:0 8px">Dismiss</button>
        </div>
        <p class="none" style="margin-bottom:12px">${B.esc(meta)}</p>
        ${rows}
      </section>`;
  }

  function renderPending(s) {
    const B = bridge();
    if (!s.pendingInbox.length) {
      return B.emptyState("Inbox is clear", "New notes added under inbox/ will queue here automatically.", "", true);
    }
    return `<ul class="rows">${s.pendingInbox.map((n) => `
      <li><a class="row" href="${B.esc(B.noteHref(n.path))}">
        <b>${B.esc(B.nice(n.title))}</b>
        <span>${B.esc(B.ago(n.mtime))}</span>
        <span>${B.esc(n.path)}</span>
      </a></li>`).join("")}</ul>`;
  }

  function renderGroups(s) {
    const B = bridge();
    if (!s.groups.length) {
      return B.emptyState("No organic groups yet", "Groups emerge from note content as batches are organized—nothing is preset.", "", true);
    }
    return `<ul class="rows">${s.groups.map((g) => `
      <li><a class="row" href="${B.esc(B.noteHref(g.path))}">
        <b>${B.esc(formatGroupName(g.folder))}</b>
        <span>${B.esc(B.plural(g.noteCount, "note"))}</span>
        <span>${B.esc(g.folder + "/")}${g.tags?.length ? ` · ${B.esc(g.tags.slice(0, 4).join(", "))}` : ""}</span>
      </a></li>`).join("")}</ul>`;
  }

  function renderHistory(s) {
    const B = bridge();
    if (!s.history.length) {
      return B.emptyState("No recent moves", "Every organized note creates an undoable Git commit listed here.", "", true);
    }
    return `<ul class="rows">${s.history.map((h) => {
      const details = [
        h.from ? `From ${h.from}` : "",
        h.tags?.length ? `tags: ${h.tags.join(", ")}` : "",
        h.links?.length ? `links: ${h.links.join(", ")}` : "",
      ].filter(Boolean).join(" · ");
      const meta = [
        B.esc(h.group || ""),
        h.at ? B.ago(h.at) : "",
        h.commitSha ? `<code>${B.esc(h.commitSha)}</code>` : "",
      ].filter(Boolean).join(" · ");
      return `<li class="change">
        <div>
          <p>${h.undone ? `<b>${B.esc(h.to)}</b>` : `<a href="${B.esc(B.noteHref(h.to))}">${B.esc(h.to)}</a>`}</p>
          ${details ? `<p class="meta">${B.esc(details)}</p>` : ""}
          <p class="meta">${meta}</p>
        </div>
        ${h.commitSha && !h.undone
          ? `<button class="btn bare" data-undo-move="${B.esc(h.commitSha)}" aria-label="Undo move ${B.esc(h.commitSha)}">Undo</button>`
          : `<span class="none" style="padding-right:4px">${h.undone ? "Undone" : ""}</span>`}
      </li>`;
    }).join("")}</ul>`;
  }

  async function renderView() {
    const B = bridge();
    const s = await B.api("organizer/status");
    const busy = s.running;
    const node = B.el(`
      <header class="head">
        <div>
          <h1>Organizer</h1>
          <p>${B.esc(statusLine(s))}</p>
        </div>
        <button class="btn primary" data-run ${busy || !s.pendingInboxCount ? "disabled" : ""}>${busy ? "Organizing…" : "Organize Batch Now"}</button>
      </header>
      <div class="tools" role="toolbar" aria-label="Organizer controls">
        <button class="btn" data-dry-run ${busy ? "disabled" : ""}>Dry Run</button>
        <button class="btn" data-toggle-pause>${s.paused ? "Resume" : "Pause"}</button>
        <div class="seg" role="group" aria-label="Classification mode">
          <button data-org-mode="auto" aria-pressed="${selectedMode === "auto"}">Auto</button>
          <button data-org-mode="cli" aria-pressed="${selectedMode === "cli"}">CLI</button>
          <button data-org-mode="heuristic" aria-pressed="${selectedMode === "heuristic"}">Fast</button>
        </div>
      </div>
      <div data-dry-host>${renderDryRunPreview(lastDryRun)}</div>
      <div class="cols">
        <div style="display:grid;gap:32px">
          <section aria-label="Recent moves">
            <h2 class="label">Recent moves</h2>
            ${renderHistory(s)}
          </section>
          <section aria-label="Inbox queue">
            <h2 class="label">Inbox queue (${s.pendingInboxCount})</h2>
            ${renderPending(s)}
          </section>
        </div>
        <aside class="aside" aria-label="Organic groups">
          <section>
            <h2 class="label">Organic groups (${s.groups.length})</h2>
            ${renderGroups(s)}
          </section>
        </aside>
      </div>
    `, "view wide");

    const setBusy = (on) => {
      node.querySelectorAll("[data-run], [data-dry-run], [data-toggle-pause]").forEach((b) => { b.disabled = on; });
    };

    node.addEventListener("click", async (e) => {
      const modeBtn = e.target.closest("[data-org-mode]");
      if (modeBtn) {
        selectedMode = modeBtn.dataset.orgMode;
        node.querySelectorAll("[data-org-mode]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.orgMode === selectedMode)));
        return;
      }
      if (e.target.closest("[data-dismiss-dry]")) {
        lastDryRun = null;
        node.querySelector("[data-dry-host]").innerHTML = "";
        return;
      }
      if (e.target.closest("[data-dry-run]")) {
        setBusy(true);
        try {
          lastDryRun = await B.api("organizer/run", "POST", { dryRun: true, mode: selectedMode, limit: 50 });
          node.querySelector("[data-dry-host]").innerHTML = renderDryRunPreview(lastDryRun);
          B.toast(lastDryRun.processed ? `Planned ${B.plural(lastDryRun.processed, "move")}` : "Inbox is clear");
        } catch (err) {
          B.fail(err);
        } finally {
          setBusy(false);
          const runBtn = node.querySelector("[data-run]");
          if (runBtn && !s.pendingInboxCount) runBtn.disabled = true;
        }
        return;
      }
      if (e.target.closest("[data-run]")) {
        setBusy(true);
        const runBtn = node.querySelector("[data-run]");
        if (runBtn) runBtn.textContent = "Organizing…";
        try {
          const res = await B.api("organizer/run", "POST", { dryRun: false, mode: selectedMode, limit: 15 });
          lastDryRun = null;
          await B.reloadNotes();
          if (res.skipped?.length) B.toast(`Organized ${B.plural(res.processed, "note")}. Left ${B.plural(res.skipped.length, "note")} in place: ${res.skipped[0].error}`, true);
          else B.toast(res.processed ? `Organized ${B.plural(res.processed, "note")}` : "Nothing in inbox to organize");
          if (node.isConnected) B.refresh();
        } catch (err) {
          B.fail(err);
          if (node.isConnected) B.refresh();
        }
        return;
      }
      if (e.target.closest("[data-toggle-pause]")) {
        setBusy(true);
        try {
          await B.api(s.paused ? "organizer/resume" : "organizer/pause", "POST", {});
          B.toast(s.paused ? "Auto-organizer resumed" : "Auto-organizer paused");
          if (node.isConnected) B.refresh();
        } catch (err) {
          B.fail(err);
          setBusy(false);
        }
        return;
      }
      const undoBtn = e.target.closest("[data-undo-move]");
      if (undoBtn) {
        const sha = undoBtn.dataset.undoMove;
        undoBtn.disabled = true;
        try {
          await B.api(`changes/${B.enc(sha)}/undo`, "POST", {});
          await B.reloadNotes();
          B.toast("Move undone");
          if (node.isConnected) B.refresh();
        } catch (err) {
          undoBtn.disabled = false;
          B.fail(err.status >= 400 && err.status < 500
            ? Object.assign(new Error("Couldn’t undo this move. A later edit touches the same file."), { status: 409 })
            : err);
        }
      }
    });

    return { node, title: "Organizer" };
  }

  window.BrainOrganizer = { renderView };
})();
