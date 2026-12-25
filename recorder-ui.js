// Meetings: list, live recording and one meeting. Loaded on demand by index.html, which passes in its helpers.
const CSS = `
/* Warm marks the one thing here that is still open: other people's consent. */
.consent { padding: 14px 16px; border-radius: 14px; background: rgba(240, 182, 131, .1); color: var(--body); font-size: 14px; line-height: 1.45; margin-bottom: 24px; }
.consent b { display: block; color: var(--warm); font-size: 15px; font-weight: 620; }
.check { display: flex !important; grid-template-columns: none; align-items: center; gap: 12px !important; min-height: 44px; font-size: 15px !important; font-weight: 550 !important; color: var(--text) !important; cursor: pointer; }
.check input { appearance: none; width: 24px; height: 24px; margin: 0; flex: none; border-radius: 7px; background: rgba(0, 0, 0, .3); box-shadow: inset 0 0 0 1.5px rgba(200, 226, 219, .45); display: grid; place-items: center; }
.check input::after { content: ""; width: 6px; height: 11px; margin-top: -3px; border: solid var(--on-edge); border-width: 0 2.5px 2.5px 0; transform: rotate(45deg); opacity: 0; }
.check input:checked { background: var(--edge); box-shadow: none; } .check input:checked::after { opacity: 1; }
dialog .consent { margin: 0; }
dialog details summary { min-height: 44px; display: flex; align-items: center; color: var(--muted); cursor: pointer; font-size: 14px; }
dialog details > div { display: grid; gap: 16px; padding-top: 4px; }
input[type=file].field { padding: 9px 12px; color: var(--body); }
input[type=file]::file-selector-button { font: inherit; font-weight: 550; color: var(--text); background: rgba(190, 220, 212, .15); border: 0; border-radius: 9px; padding: 5px 12px; margin-right: 12px; }
.meets h2.label { margin-top: 32px; }
.meets .composer { position: relative; top: 0; margin-bottom: 8px; }
.event { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 16px; align-items: center; padding: 10px 0; }
.event b { font-weight: 560; font-size: 16px; } .event p { color: var(--muted); font-size: 13px; }
.event.now b::after { content: " now"; color: var(--edge); font-size: 13px; }
.livedot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; background: var(--bad); flex: none; animation: breathe 1.1s ease-in-out infinite alternate; }
.row .live { color: var(--bad); }
.recbar { flex-wrap: wrap; row-gap: 0; }
.recbar .clock { display: flex; align-items: center; gap: 9px; flex: 1; min-width: 0; font-weight: 600; font-size: 17px; font-variant-numeric: tabular-nums; }
.recbar .legal { flex-basis: 100%; padding: 4px 11px 8px; font-size: 13px; line-height: 1.4; color: var(--warm); }
.meter { display: grid; gap: 5px; width: 54px; margin-right: 8px; }
.meter i { display: block; height: 4px; border-radius: 2px; background: rgba(190, 220, 212, .16); overflow: hidden; }
.meter i::after { content: ""; display: block; height: 100%; border-radius: 2px; background: var(--edge); transform: scaleX(var(--v, 0)); transform-origin: left; transition: transform .2s linear; }
.pad { display: block; width: 100%; min-height: 56px; padding: 0; border: 0; background: none; resize: none; outline: none; color: var(--text); caret-color: var(--edge); font: inherit; font-size: 17px; line-height: 1.62; field-sizing: content; }
.pad::placeholder { color: #8b9a96; opacity: 1; }
.pad.tall { min-height: max(180px, 34dvh); }
.padwrap { padding-bottom: 20px; margin-bottom: 24px; border-bottom: 1px solid var(--line); }
.padwrap:focus-within { border-color: var(--edge); }
.padhead { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
.padhead span { font-size: 13px; color: var(--muted); }
.enhance { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 8px; }
.enhance .field { flex: 1 1 150px; width: auto; min-height: 44px; padding-block: 8px; }
.byline { color: var(--muted); font-size: 13px; margin-bottom: 20px; }
.enhanced h3 { margin-top: 28px; }
.enhanced > h3:first-child { margin-top: 0; }
.at { color: var(--edge); font-size: 13px; font-variant-numeric: tabular-nums; position: relative; margin-left: 4px; white-space: nowrap; }
.at::after { content: ""; position: absolute; inset: -12px -8px; }
.player { display: flex; align-items: center; gap: 12px; margin-bottom: 24px; }
.player .play { width: 44px; height: 44px; border-radius: 50%; background: var(--lift); display: grid; place-items: center; flex: none; }
.player .play svg { fill: currentColor; stroke: none; width: 18px; height: 18px; }
.player input { appearance: none; flex: 1; min-width: 0; height: 44px; margin: 0; background: linear-gradient(var(--edge), var(--edge)) left center / calc(var(--p, 0) * 100%) 4px no-repeat, linear-gradient(rgba(190, 220, 212, .2), rgba(190, 220, 212, .2)) center / 100% 4px no-repeat; cursor: pointer; }
.player input::-webkit-slider-thumb { appearance: none; width: 16px; height: 16px; border-radius: 50%; background: var(--edge); }
.player input::-moz-range-thumb { width: 16px; height: 16px; border: 0; border-radius: 50%; background: var(--edge); }
.player span { font-size: 13px; color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
.player .speed { min-width: 44px; min-height: 44px; font-size: 13px; font-weight: 600; color: var(--muted); }
.turns { display: grid; gap: 16px; }
.turn p { font-size: 16px; line-height: 1.55; color: var(--body); }
.turn .who { font-size: 13px; font-weight: 600; color: var(--muted); }
.turn.mine .who { color: var(--text); }
.turn .at { margin: 0 0 0 6px; font-weight: 400; }
.turn.playing p { color: var(--text); background: rgba(134, 220, 196, .1); box-shadow: 0 0 0 6px rgba(134, 220, 196, .1); border-radius: 4px; }
.speakers { display: flex; flex-wrap: wrap; gap: 0 20px; align-items: center; margin-bottom: 16px; color: var(--muted); font-size: 13px; }
.recipes { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 20px; }
.answer { padding: 20px 0; border-top: 1px solid var(--line); margin-top: 20px; }
.answer h2 { font-size: 17px; font-weight: 620; line-height: 1.35; margin-bottom: 8px; }
.answer .md { font-size: 16px; }
.answer .foot { display: flex; align-items: center; justify-content: space-between; color: var(--muted); font-size: 13px; }
.aside label.label { display: block; margin-bottom: 8px; }
.aside .field { min-height: 44px; font-size: 16px; }
.aside .hint { color: var(--muted); font-size: 13px; line-height: 1.45; margin-top: 8px; }
.waiting { color: var(--muted); animation: breathe 1.2s ease-in-out infinite alternate; }
[data-nav=meetings][data-live] svg { color: var(--bad); }
.recbar + .doc-head h1, .meethead h1 { font-size: 30px; line-height: 1.15; font-weight: 640; letter-spacing: -.022em; margin-bottom: 6px; }
.meethead .facts { margin-bottom: 16px; }
@media (min-width: 1180px) {
  .cols.live .aside { max-height: calc(100dvh - 60px); }
  .cols.live { grid-template-columns: minmax(0, 1fr) 380px; gap: 0 56px; }
}`;

const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l11-6.8a.8.8 0 0 0 0-1.400l-11-6.800a.8.8 0 0 0-1.2.7z"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.500" y="5" width="4" height="14" rx="1"/><rect x="13.500" y="5" width="4" height="14" rx="1"/></svg>';
const LAW = "Florida is an all-party consent state (Fla.\u00a0Stat. §\u00a0934.03).";
const consentHtml = `<div class="consent" role="note"><b>Everyone must agree before you record</b>${LAW} Ask each person and wait for a yes.</div>`;

let K, leave = null, device = null;
addEventListener("hashchange", () => { leave?.(); leave = null; });
addEventListener("beforeunload", (e) => { if (device) e.preventDefault(); });

export async function viewMeetings(r, kit) {
  K = kit;
  if (!document.getElementById("recorder-css")) {
    const style = Object.assign(document.createElement("style"), { id: "recorder-css", textContent: CSS });
    document.head.append(style);
  }
  return r.id ? one(r.id) : home();
}

const at = (sec) => { const s = Math.max(0, Math.floor(sec)), p = (n) => String(n).padStart(2, "0"); return (s >= 3600 ? Math.floor(s / 3600) + ":" : "") + p(Math.floor(s / 60) % 60) + ":" + p(s % 60); };
const fromClock = (text) => text.split(":").reduce((sum, n) => sum * 60 + Number(n), 0);
const mins = (sec) => sec < 60 ? `${Math.round(sec)} sec` : sec < 3600 ? `${Math.round(sec / 60)} min` : `${Math.floor(sec / 3600)} h ${Math.round(sec % 3600 / 60)} min`;
const size = (bytes) => bytes > 1048576 ? (bytes / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";
const time = (iso) => new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
const path = (id, rest = "") => `meetings/${id}${rest}`;
const markLive = (on) => K.$$("[data-nav=meetings]").forEach((a) => a.toggleAttribute("data-live", on));
const seekable = (html) => html.replace(/\(((?:\d+:)?\d\d:\d\d)\)/g, '<button class="at" data-seek="$1" aria-label="Play from $1">$1</button>');

// The Clipboard API is missing on plain http, which is how the tailnet address is served.
async function copy(text) {
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(text);
    else {
      const box = Object.assign(document.createElement("textarea"), { value: text });
      box.style.cssText = "position:fixed;opacity:0"; document.body.append(box); box.select();
      const ok = document.execCommand("copy"); box.remove();
      if (!ok) throw new Error();
    }
    K.toast("Copied");
  } catch { K.toast("Couldn’t copy. Use Export instead.", true); }
}

function markdown(node, m, text, seek = true) {
  K.renderMd(node, { path: m?.notePath || "", links: [] }, text);
  if (seek && m?.hasAudio) node.querySelectorAll("li, p").forEach((n) => { if (!n.querySelector("li, p")) n.innerHTML = seekable(n.innerHTML); });
}

/* ---------- Starting ---------- */
async function startDialog(preset = {}) {
  const [sources, templates] = await Promise.all([K.api("meetings/sources").catch(() => ({ available: false, sources: [] })), K.api("meetings/templates")]);
  const { esc } = K, pick = (kind) => sources.sources.filter((s) => s.kind === kind);
  const canMic = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  const options = (kind, none) => `<option value="default">Default${pick(kind).find((s) => s.isDefault) ? `, ${esc(pick(kind).find((s) => s.isDefault).label)}` : ""}</option>${pick(kind).map((s) => `<option value="${esc(s.id)}">${esc(s.label)}</option>`).join("")}<option value="none">${none}</option>`;
  const ways = [["pc", "The PC: microphone and call audio", sources.available], ["here", "This device’s microphone", canMic], ["file", "A recording I already have", true]].filter((w) => w[2]);
  const form = K.formDialog("New meeting", `
    <label>Title<input class="field" name="title" required value="${esc(preset.title || "")}" placeholder="What is it about?" autocapitalize="sentences"></label>
    <label>With<input class="field" name="people" value="${esc((preset.attendees || []).join(", "))}" placeholder="Names or emails, separated by commas"></label>
    <label>Notes template<select class="field" name="template">${templates.map((t) => `<option value="${esc(t.id)}">${esc(t.label)}</option>`).join("")}</select></label>
    <label>Record<select class="field" name="way">${ways.map(([v, label]) => `<option value="${v}">${label}</option>`).join("")}</select></label>
    <details data-pc><summary>Choose audio devices</summary><div><label>Your side<select class="field" name="mic">${options("mic", "Don’t record")}</select></label><label>Their side<select class="field" name="monitor">${options("monitor", "Don’t record")}</select></label></div></details>
    <label data-file>File<input class="field" type="file" name="file" accept="audio/*,.webm,.m4a,.mp3,.wav,.ogg,.flac"></label>
    ${consentHtml}
    <label class="check"><input type="checkbox" name="consent" required>Everyone has agreed to be recorded</label>`, "Start recording", async (f) => {
    const v = f.elements, way = v.way.value;
    if (!v.consent.checked) throw Error("Confirm that everyone agreed first.");
    if (way === "file" && !v.file.files[0]) throw Error("Choose a recording.");
    const media = way === "here" ? await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => { throw Error("The browser didn’t allow the microphone."); }) : null;
    const m = await K.api("meetings", "POST", { title: v.title.value, attendees: v.people.value, template: v.template.value });
    try {
      if (way === "pc") await K.api(path(m.id, "/start"), "POST", { consent: true, mic: v.mic.value, monitor: v.monitor.value });
      else if (way === "here") recordHere(m, media);
      else { send.textContent = "Uploading"; await upload(m.id, v.file.files[0]); }
    } catch (err) {
      media?.getTracks().forEach((t) => t.stop());
      send.textContent = "Try again";
      await K.api(path(m.id), "DELETE").catch(() => {});
      throw err;
    }
    K.dialog.close();
    K.go("#/meetings/" + m.id);
  });
  const send = form.querySelector(".primary"), show = () => {
    const way = form.elements.way.value;
    form.querySelector("[data-pc]").hidden = way !== "pc";
    form.querySelector("[data-file]").hidden = way !== "file";
    send.textContent = way === "file" ? "Transcribe" : "Start recording";
  };
  form.elements.way.onchange = show; show();
  if (!preset.title) form.elements.title.focus();
}

async function upload(id, blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  const audioBase64 = btoa(bin);
  let res;
  try { res = await fetch(`/api/v1/meetings/${id}/audio?async=1`, { method: "POST", headers: { "Content-Type": "application/json", "X-Brain-Client": "ui" }, body: JSON.stringify({ audioBase64 }) }); }
  catch { throw new K.ApiError("offline", 0); }
  if (!res.ok) throw new K.ApiError((await res.json().catch(() => ({}))).error || "", res.status);
}

// Records in this browser and uploads at the end, for meetings away from the PC.
function recordHere(m, stream) {
  const type = ["audio/webm;codecs=opus", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported(t));
  const recorder = new MediaRecorder(stream, type ? { mimeType: type } : {}), chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  recorder.start(2000);
  const mine = device = { id: m.id, t0: Date.now(), blob: null, async stop() {
    if (!mine.blob) {
      const ended = new Promise((done) => { recorder.onstop = done; });
      if (recorder.state !== "inactive") { recorder.stop(); await ended; }
      stream.getTracks().forEach((t) => t.stop());
      mine.blob = new Blob(chunks, { type: recorder.mimeType });
    }
    await upload(m.id, mine.blob);
    device = null;
  } };
}

/* ---------- Home ---------- */
async function home() {
  const { $, esc, el, icon, plural, emptyState } = K;
  const [list, settings, calendar] = await Promise.all([K.api("meetings"), K.api("meetings/settings"), K.api("meetings/calendar?days=2").catch((err) => ({ error: err }))]);
  K.loadNotes().catch(() => {});
  const live = list.find((m) => m.status === "recording") || list.find((m) => m.id === device?.id);
  markLive(Boolean(live));
  const status = { recording: "Recording now", processing: "Transcribing", interrupted: "Interrupted, not transcribed", failed: "Couldn’t be transcribed", draft: "Not recorded" };
  const row = (m) => `<li><a class="row" href="#/meetings/${m.id}"><b>${esc(m.title)}</b><span>${m === live ? '<span class="live">Recording</span>' : esc(K.nice(m.date))}</span><span>${esc([m === live ? status.recording : status[m.status], m.attendees.slice(0, 3).join(", ") + (m.attendees.length > 3 ? ` and ${m.attendees.length - 3} more` : ""), m.durationSec ? mins(m.durationSec) : ""].filter(Boolean).join(" · "))}</span></a></li>`;
  const events = Array.isArray(calendar) ? calendar.slice(0, 4) : [];
  const node = el(`<header class="head"><div><h1>Meetings</h1><p>${list.length ? plural(list.length, "meeting") + ", transcribed on your PC" : "Transcribed on your PC"}</p></div><button class="btn primary" data-new>${icon("meetings")}Record</button></header>
    ${consentHtml}
    <div class="cols"><section>
      ${events.length ? `<h2 class="label" style="margin-top:0">Coming up</h2><ul class="rows">${events.map((e, i) => `<li class="event${e.active ? " now" : ""}"><div><b>${esc(e.title)}</b><p>${K.etDate(new Date(e.start)) !== K.etDate(new Date()) ? esc(K.nice(K.etDate(new Date(e.start)))) + ", " : ""}${time(e.start)} to ${time(e.end)}${e.attendees.length ? " · " + esc(e.attendees.map((a) => a.replace(/\s*<.*>/, "")).slice(0, 3).join(", ")) : ""}</p></div><button class="btn" data-event="${i}">Record</button></li>`).join("")}</ul>` : ""}
      ${calendar.error ? `<p class="none" role="alert">Your calendar couldn’t be read. ${esc(K.explain(calendar.error)[1])}</p>` : ""}
      ${list.length ? `<h2 class="label"${events.length ? "" : ' style="margin-top:0"'}>Ask your meetings</h2><form class="composer glass"><textarea rows="1" aria-label="Ask across all meetings" placeholder="What did we decide about…" enterkeyhint="send"></textarea><button class="btn primary" disabled>Ask</button></form><div data-answers aria-live="polite"></div>
      <h2 class="label">Recorded</h2><ul class="rows">${list.map(row).join("")}</ul>`
        : emptyState("No meetings yet", "Record a call on the PC or upload a file. You get a transcript, notes built around what you typed, and tasks in your inbox.")}
    </section>
    <aside class="aside"><section><label class="label" for="keep">Keep recordings</label><select class="field" id="keep">${[[7, "7 days"], [30, "30 days"], [90, "90 days"], [0, "Forever"]].map(([v, t]) => `<option value="${v}"${v === settings.retentionDays ? " selected" : ""}>${t}</option>`).join("")}</select><p class="hint">Notes and transcripts always stay. Only the audio is removed.</p></section>
      <section><label class="label" for="engine">Write notes with</label><select class="field" id="engine"><option value="auto">Claude</option><option value="local"${settings.engine === "local" ? " selected" : ""}>This PC only</option></select><p class="hint" data-engine></p></section>
      ${settings.calendarConfigured ? "" : '<section><h2 class="label">Calendar</h2><p class="hint" style="margin-top:0">Save a calendar file as <code>~/.config/personal-brain/calendar.ics</code> on the PC and upcoming meetings appear here, ready to record.</p></section>'}</aside></div>`, "view wide meets");

  node.addEventListener("click", (e) => {
    const event = e.target.closest("[data-event]");
    if (event) startDialog(events[event.dataset.event]).catch(K.fail);
    if (e.target.closest("[data-new]")) startDialog().catch(K.fail);
  });
  const engine = $("#engine", node), keep = $("#keep", node);
  const explainEngine = () => { $("[data-engine]", node).textContent = engine.value === "local" ? "Nothing leaves the PC. Notes are picked from the transcript instead of written." : "Audio never leaves the PC. When you enhance or ask, your notes and the transcript are sent to Claude, or to Codex if Claude doesn’t answer."; };
  explainEngine();
  engine.onchange = async () => { explainEngine(); try { await K.api("meetings/settings", "PUT", { engine: engine.value }); K.toast("Saved"); } catch (err) { K.fail(err); } };
  keep.onchange = async () => {
    try {
      await K.api("meetings/settings", "PUT", { retentionDays: Number(keep.value) });
      const { removed } = await K.api("meetings/cleanup", "POST", { dryRun: true });
      if (!removed.length) return K.toast("Saved");
      if (await K.ask("Remove older recordings now?", `${plural(removed.length, "recording")} ${removed.length === 1 ? "is" : "are"} past that limit. Otherwise they go within the hour. Notes and transcripts stay.`, [["", "Later", "bare"], ["yes", "Remove now", "danger"]]) !== "yes") return;
      await K.api("meetings/cleanup", "POST", {}); K.toast("Removed");
    } catch (err) { K.fail(err); }
  };
  if (list.length) composer(node.querySelector("form"), node.querySelector("[data-answers]"), (question, history) => K.api("meetings/chat", "POST", { question, history }), null);
  return { node, title: "Meetings" };
}

// A question box with its thread. Newest answer first, next to the box.
function composer(form, out, ask, m) {
  const box = form.querySelector("textarea"), button = form.querySelector("button"), history = [];
  const fit = () => { button.disabled = !box.value.trim() || Boolean(out.querySelector(".waiting")); };
  box.oninput = fit;
  box.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); } };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const question = box.value.trim();
    if (!question || button.disabled) return;
    box.value = "";
    const done = answer(out, question, () => ask(question, history), m);
    fit();
    const res = await done;
    if (res) history.push({ role: "user", text: question }, { role: "assistant", text: res.answer });
    fit();
  };
}
async function answer(out, heading, run, m) {
  const box = K.el(`<h2>${K.esc(heading)}</h2><p class="waiting">Reading ${m ? "the transcript" : "your meetings"}</p>`, "answer");
  out.prepend(box);
  try {
    const res = await run(), text = res.answer ?? res.markdown;
    box.lastElementChild.outerHTML = `<div class="md"></div><div class="foot"><span>${res.engine === "local" ? "Found on this PC" : "Written by " + (res.engine === "codex" ? "Codex" : "Claude")}</span><button class="btn bare" data-copy>Copy</button></div>`;
    markdown(box.querySelector(".md"), m, text);
    box.querySelector("[data-copy]").onclick = () => copy(text);
    return res;
  } catch (err) {
    const [title, text] = K.explain(err);
    box.lastElementChild.outerHTML = `<p role="alert">${K.esc(title)}. ${K.esc(text)}</p>`;
  }
}

/* ---------- One meeting ---------- */
async function one(id) {
  const { $, $$, esc, icon, el, emptyState } = K;
  let m, templates, settings, tab = "notes", closed = false, source = null, exported = "";
  try { [m, templates, settings] = await Promise.all([K.api(path(id)), K.api("meetings/templates"), K.api("meetings/settings"), K.loadNotes().catch(() => {})]); }
  catch (err) {
    if (err.status !== 404) throw err;
    return { node: el(emptyState("That meeting isn’t here", "It may have been discarded before it was saved.", '<a class="btn primary" href="#/meetings">All meetings</a>')), title: "Meeting" };
  }
  const node = el("", "view wide"), here = () => device?.id === id && !device.blob;
  let audio = null, elapsed = 0, silence = {}, ticker = 0;

  /* Notes save themselves: quickly while recording, calmly once every save is a commit. */
  let pending = null, timer = 0, saves = Promise.resolve();
  const draftKey = "meeting:" + id, draft = K.store.get(draftKey);
  if (typeof draft === "string" && draft !== m.notes) { m.notes = draft; pending = draft; }
  const savedLabel = (text) => { const s = $("[data-saved]", node); if (s) s.textContent = text; };
  const flush = () => {
    clearTimeout(timer);
    if (pending === null) return saves;
    const text = pending; pending = null;
    return saves = saves.then(async () => {
      try {
        const res = await K.api(path(id, "/notes"), "PUT", { notes: text });
        if (pending === null) { K.store.set(draftKey, null); savedLabel("Saved"); }
        if (res.kept?.includes("My notes")) K.toast("These notes were edited in the vault, so that version was kept there", true);
      } catch (err) { if (pending === null) pending = text; savedLabel("Not saved yet, trying again"); timer = setTimeout(flush, 5000); }
    });
  };
  const wirePad = () => {
    const pad = $(".pad", node);
    if (!pad) return;
    const grow = () => { if (!CSS_SIZING) { pad.style.height = "auto"; pad.style.height = pad.scrollHeight + "px"; } };
    pad.value = m.notes; grow();
    pad.oninput = () => { grow(); m.notes = pending = pad.value; K.store.set(draftKey, pending); savedLabel(""); clearTimeout(timer); timer = setTimeout(flush, m.notePath ? 2500 : 700); };
    pad.onblur = () => { flush(); };
  };
  const padHtml = (tall) => `<div class="padwrap"><div class="padhead"><label class="label" for="pad">My notes</label><span data-saved role="status"></span></div><textarea class="pad${tall ? " tall" : ""}" id="pad" rows="1" placeholder="${tall ? "Jot what matters to you. The notes are built around it." : "Add notes"}"></textarea></div>`;

  const turns = (segments) => {
    const out = [];
    for (const s of segments) {
      const last = out.at(-1);
      if (last && last.speaker === s.speaker && s.start - last.end < 1.5 && last.text.length < 500) { last.text += " " + s.text; last.end = s.end; }
      else out.push({ ...s });
    }
    return out;
  };
  const turnHtml = (t) => `<div class="turn${t.speakerKey === "Owner" ? " mine" : ""}" data-start="${t.start}" data-end="${t.end}"><span class="who">${esc(t.speaker)}</span>${m.hasAudio ? `<button class="at" data-seek="${at(t.start)}" aria-label="Play from ${at(t.start)}">${at(t.start)}</button>` : `<span class="at">${at(t.start)}</span>`}<p>${esc(t.text)}</p></div>`;
  const facts = () => [K.nice(m.date), m.startedAt && time(m.startedAt), m.durationSec && mins(m.durationSec)].filter(Boolean).map((t) => `<span>${esc(t)}</span>`).join("");

  /* Recording */
  function drawLive() {
    markLive(true);
    const remote = here();
    node.innerHTML = `<div class="bar glass recbar"><a class="icon-btn" href="#/meetings" aria-label="All meetings">${icon("back")}</a><span class="clock"><i class="livedot"></i><span class="sr">Recording </span><time>${at(elapsed)}</time></span>
        ${remote ? "" : '<span class="meter" aria-hidden="true"><i data-level="mic"></i><i data-level="monitor"></i></span>'}<button class="btn primary" data-stop>Stop</button><p class="legal">${LAW} Everyone here must have agreed.</p></div>
      <div class="cols live"><section class="meethead"><h1>${esc(m.title)}</h1><div class="facts">${m.attendees.length ? `<span>With ${esc(m.attendees.join(", "))}</span>` : ""}</div>${padHtml(true)}</section>
      <aside class="aside"><h2 class="label">Live transcript</h2><p class="none" data-notice role="status">${esc(m.warning || "")}</p><div class="turns" data-turns></div></aside></div>`;
    drawTurns();
    if (remote) { clearInterval(ticker); ticker = setInterval(() => { if (!device) return clearInterval(ticker); elapsed = (Date.now() - device.t0) / 1000; tickClock(); }, 500); }
  }
  const tickClock = () => { const t = $("time", node); if (t && t.textContent !== at(elapsed)) t.textContent = at(elapsed); };
  function drawTurns() {
    const out = $("[data-turns]", node), side = out?.closest(".aside");
    if (!out) return;
    const follow = side.scrollHeight - side.scrollTop - side.clientHeight < 80, list = turns(m.segments);
    out.innerHTML = list.length ? list.map(turnHtml).join("") : `<p class="none">${here() ? "The transcript is written on the PC when you stop." : "Words appear here a few seconds after they are said."}</p>`;
    if (follow) side.scrollTop = side.scrollHeight;
  }

  /* Waiting, failed, never recorded */
  function drawPending() {
    markLive(false);
    const states = {
      processing: ["Transcribing on your PC", "Usually well under a minute for each hour of audio. You can keep writing or leave this page.", ""],
      interrupted: ["The recording was cut off", "What was captured is still on the PC and can be transcribed.", '<button class="btn primary" data-process>Transcribe it</button><button class="btn danger" data-discard>Discard</button>'],
      failed: ["This couldn’t be transcribed", `${esc(m.error || "")}. The audio is still on the PC.`, '<button class="btn primary" data-process>Try again</button><button class="btn danger" data-discard>Discard</button>'],
      draft: device?.id === id ? ["Your recording isn’t on the PC yet", "It is still held in this tab, so keep the tab open.", '<button class="btn primary" data-stop>Upload it</button>']
        : ["Nothing recorded yet", "This meeting only has notes. Start a new one to record.", '<button class="btn danger" data-discard>Discard</button>'],
    };
    const [title, text, actions] = states[m.status] || states.failed;
    node.innerHTML = `<div class="bar glass"><a class="icon-btn" href="#/meetings" aria-label="All meetings">${icon("back")}</a><span class="crumb">Meetings</span></div>
      <section class="meethead"><h1>${esc(m.title)}</h1><div class="facts">${facts()}</div>${padHtml(false)}<div aria-live="polite">${emptyState(m.status === "processing" ? `<span class="waiting" style="color:inherit">${title}</span>` : title, text, actions, true)}</div></section>`;
  }

  /* Finished */
  function drawReady() {
    markLive(false);
    fetch(`/api/v1/meetings/${id}/export`).then((r) => r.ok ? r.text() : "").then((t) => { exported = t; }, () => {});
    node.innerHTML = `<div class="bar glass"><a class="icon-btn" href="#/meetings" aria-label="All meetings">${icon("back")}</a><span class="crumb"></span>
        <div class="seg" role="group" aria-label="Show">${[["notes", "Notes"], ["transcript", "Transcript"], ["ask", "Ask"]].map(([v, t]) => `<button data-tab="${v}">${t}</button>`).join("")}</div></div>
      <div class="cols"><section class="meethead"><h1>${esc(m.title)}</h1>
        <div class="facts">${facts()}${m.notePath ? `<a class="textlink" href="${esc(K.noteHref(m.notePath))}">Open note${icon("chev")}</a>` : ""}<button class="textlink" data-copymd>Copy Markdown</button><a class="textlink" href="/api/v1/meetings/${id}/export" download>Export</a><button class="textlink" data-edit>Edit</button></div>
        ${m.hasAudio ? `<div class="player" role="group" aria-label="Recording"><button class="play" aria-label="Play">${PLAY}</button><input type="range" min="0" max="${m.durationSec || 1}" step="1" value="0" aria-label="Position"><span>${at(0)} / ${at(m.durationSec)}</span><button class="speed" aria-label="Playback speed">1×</button></div>` : ""}
        <div data-pane></div></section>
      <aside class="aside">
        <section><h2 class="label">People</h2><div class="linklist">${m.attendees.map((a) => link(a)).join("") || '<p class="none">Nobody listed.</p>'}</div></section>
        ${m.companies.length ? `<section><h2 class="label">Companies</h2><div class="linklist">${m.companies.map((c) => link(c)).join("")}</div></section>` : ""}
        <section><h2 class="label">Recording</h2>${m.hasAudio ? `<p class="none">${size(m.audio.bytes)}, ${settings.retentionDays ? `kept ${settings.retentionDays} days` : "kept forever"}</p><button class="textlink" style="color:var(--bad)" data-drop>Delete recording</button>` : `<p class="none">${m.audio?.removedAt ? "Removed. The transcript stays." : "None."}</p>`}</section></aside></div>`;
    if (m.hasAudio) player();
    pane();
  }
  const link = (name) => { const hit = K.findNote(name) || K.findNote(name.replace(/\s+/g, "-")); return hit ? `<a href="${esc(K.noteHref(hit))}">${esc(name)}</a>` : `<button class="missing" data-create="${esc(name)}">${esc(name)}</button>`; };

  function pane() {
    const out = $("[data-pane]", node);
    $$("[data-tab]", node).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.tab === tab)));
    if (tab === "notes") {
      const label = templates.find((t) => t.id === m.enhanced?.template)?.label || m.enhanced?.template, local = settings.engine === "local", fresh = !m.enhanced || m.enhanced.engine === "local";
      out.innerHTML = `${padHtml(false)}
        <div class="enhance"><select class="field" data-template aria-label="Notes template">${templates.map((t) => `<option value="${esc(t.id)}"${t.id === m.template ? " selected" : ""}>${esc(t.label)}</option>`).join("")}</select><button class="btn${fresh ? " primary" : ""}" data-enhance>${local ? "Rebuild notes" : fresh ? "Enhance with Claude" : "Enhance again"}</button></div>
        <p class="byline" role="status">${m.enhanced ? (m.enhanced.engine === "local" ? "First draft picked out of the transcript on this PC" : `Written by ${m.enhanced.engine === "codex" ? "Codex" : "Claude"} around your notes`) + `, ${esc(label)} template` : ""}</p>
        <div class="md enhanced"></div>
        ${m.actionItems.length ? `<h2 class="label" style="margin-top:32px">Action items</h2><div class="md" data-actions></div><a class="textlink" href="${esc(K.noteHref("inbox/meeting-action-items.md"))}">Open all meeting tasks${icon("chev")}</a>` : ""}`;
      if (m.enhanced) markdown($(".enhanced", out), m, m.enhanced.markdown);
      else $(".enhanced", out).innerHTML = emptyState("No speech was found", "Check that the right microphone was selected. You can still write notes above.", "", true);
      if (m.actionItems.length) markdown($("[data-actions]", out), m, m.actionItems.map((a) => `- ${a.text}${a.owner ? ` (${a.owner})` : ""}${a.at !== null && a.at !== undefined ? ` (${at(a.at)})` : ""}`).join("\n"));
      wirePad();
    } else if (tab === "transcript") {
      out.innerHTML = m.segments.length ? `<div class="speakers"><span>Speakers</span>${m.speakers.map((s) => `<button class="textlink" data-speaker="${esc(s.key)}" aria-label="Rename ${esc(s.name)}">${esc(s.name)}</button>`).join("")}</div><div class="turns">${turns(m.segments).map(turnHtml).join("")}</div>` : emptyState("No speech was found", "The recording is silent, or the wrong microphone was selected.", "", true);
    } else {
      out.innerHTML = `<div class="recipes" role="group" aria-label="Write something from this meeting"></div><form class="composer glass"><textarea rows="1" aria-label="Ask about this meeting" placeholder="Ask about this meeting" enterkeyhint="send"></textarea><button class="btn primary" disabled>Ask</button></form><div data-answers aria-live="polite"></div>`;
      const answers = $("[data-answers]", out);
      composer($("form", out), answers, (question, history) => K.api(path(id, "/chat"), "POST", { question, history }), m);
      K.api("meetings/recipes").then((list) => {
        const box = $(".recipes", out);
        if (!box) return;
        box.innerHTML = list.map((r) => `<button class="btn" data-recipe="${esc(r.id)}">${esc(r.label)}</button>`).join("");
        box.onclick = async (e) => {
          const b = e.target.closest("[data-recipe]");
          if (!b) return;
          b.disabled = true;
          await answer(answers, b.textContent, () => K.api(path(id, "/recipe"), "POST", { recipe: b.dataset.recipe }), m);
          b.disabled = false;
        };
      }, K.fail);
    }
  }

  function player() {
    const box = $(".player", node), play = $(".play", box), range = $("input", box), label = $("span", box), speed = $(".speed", box);
    const old = audio;
    audio = new Audio(`/api/v1/meetings/${id}/audio`);
    audio.preload = "none";
    if (old) { old.pause(); audio.currentTime = old.currentTime; }
    const total = () => Number.isFinite(audio.duration) ? audio.duration : m.durationSec;
    let dragging = false, lit = null;
    const draw = () => {
      if (!dragging) range.value = audio.currentTime;
      label.textContent = `${at(dragging ? range.value : audio.currentTime)} / ${at(total())}`;
      range.setAttribute("aria-valuetext", at(range.value));
      range.style.setProperty("--p", range.value / (range.max || 1));
      if (tab !== "transcript") return;
      const now = $$(".turn", node).findLast((t) => Number(t.dataset.start) <= audio.currentTime + .2);
      if (now !== lit) { lit?.classList.remove("playing"); lit = now; if (!audio.paused) now?.classList.add("playing"); }
    };
    audio.ontimeupdate = draw;
    audio.onplay = audio.onpause = () => { play.innerHTML = audio.paused ? PLAY : PAUSE; play.setAttribute("aria-label", audio.paused ? "Play" : "Pause"); if (audio.paused) { lit?.classList.remove("playing"); lit = null; } };
    audio.onerror = () => K.toast("The recording couldn’t be played", true);
    play.onclick = () => audio.paused ? audio.play().catch(() => {}) : audio.pause();
    range.oninput = () => { dragging = true; draw(); };
    range.onchange = () => { audio.currentTime = Number(range.value); dragging = false; };
    speed.onclick = () => { const next = { 1: 1.5, 1.5: 2, 2: 1 }[audio.playbackRate] || 1; audio.playbackRate = next; speed.textContent = next + "×"; };
  }

  function draw() {
    const pad = $(".pad", node), typing = pad && document.activeElement === pad ? [pad.selectionStart, pad.selectionEnd] : null;
    clearInterval(ticker);
    if (m.status === "recording" || here()) drawLive();
    else if (m.status === "ready") drawReady();
    else drawPending();
    wirePad();
    const next = $(".pad", node);
    if (typing && next) { next.focus({ preventScroll: true }); next.setSelectionRange(...typing); }
  }
  const reload = async () => { await flush(); const text = pending; m = await K.api(path(id)); if (text !== null) m.notes = text; if (m.notePath) await K.loadNotes().catch(() => {}); if (!closed) draw(); };
  const keptMessage = (res) => { if (res.kept?.length) K.toast(`Kept your own edits in the note: ${res.kept.join(", ")}`); };

  function listen() {
    source?.close();
    if (!["recording", "processing"].includes(m.status)) return;
    source = new EventSource(`/api/v1/meetings/${id}/stream`);
    const on = (name, run) => source.addEventListener(name, (e) => { if (!closed) run(JSON.parse(e.data)); });
    on("snapshot", (d) => { elapsed = d.elapsed; if (d.status !== m.status) return moved(d); m.segments = d.segments; drawTurns(); tickClock(); });
    on("state", moved);
    on("transcript", (d) => { m.segments = d.segments; drawTurns(); });
    on("notice", (d) => { const n = $("[data-notice]", node); if (n) n.textContent = d.message; });
    on("level", (d) => {
      elapsed = d.elapsed; tickClock();
      for (const key of ["mic", "monitor"]) {
        $(`[data-level=${key}]`, node)?.style.setProperty("--v", d[key] ?? 0);
        silence[key] ||= d[key] > 0.02;
      }
      const n = $("[data-notice]", node);
      if (n && elapsed > 15 && !m.warning) n.textContent = d.mic !== undefined && !silence.mic ? "Nothing heard from the microphone yet. Is it muted?" : "";
    });
  }
  function moved(d) {
    if (d.status === m.status) return;
    m.status = d.status; m.error = d.error;
    reload().then(listen).catch(K.fail);
  }

  node.addEventListener("click", async (e) => {
    const hit = (name) => e.target.closest(`[data-${name}]`), button = e.target.closest("button");
    const busy = async (run) => { button.disabled = true; try { await run(); } catch (err) { K.fail(err); } if (button.isConnected) button.disabled = false; };
    if (hit("tab")) { await flush(); tab = hit("tab").dataset.tab; pane(); }
    else if (hit("seek") && audio) { audio.currentTime = fromClock(hit("seek").dataset.seek); audio.play().catch(() => {}); }
    else if (hit("copymd")) exported ? copy(exported) : K.toast("Still loading. Try again in a second.");
    else if (hit("stop")) busy(async () => {
      await flush();
      if (device?.id === id) { button.textContent = "Uploading"; try { await device.stop(); } catch (err) { draw(); throw err; } }
      else await K.api(path(id, "/stop?async=1"), "POST", {});
      await reload(); listen();
    });
    else if (hit("process")) busy(async () => { await K.api(path(id, "/process?async=1"), "POST", {}); await reload(); listen(); });
    else if (hit("enhance")) busy(async () => {
      const line = $(".byline", node), template = $("[data-template]", node).value;
      button.textContent = "Writing"; line.innerHTML = `<span class="waiting">${settings.engine === "local" ? "Reading the transcript" : "Claude is reading the transcript. This takes up to 25 seconds."}</span>`;
      await flush();
      try { const res = await K.api(path(id, "/enhance"), "POST", { template }); m = res; draw(); keptMessage(res); if (settings.engine !== "local" && res.engine === "local") K.toast("Claude didn’t answer in time, so this was made on the PC", true); }
      catch (err) { pane(); throw err; }
    });
    else if (hit("drop")) { if (await K.ask("Delete this recording?", "The audio can’t be brought back. Your notes and the transcript stay.", [["", "Cancel", "bare"], ["yes", "Delete recording", "danger"]]) === "yes") busy(async () => { audio?.pause(); await K.api(path(id, "/audio"), "DELETE"); await reload(); }); }
    else if (hit("discard")) { if (await K.ask("Discard this meeting?", "Its notes and any captured audio are deleted for good.", [["", "Cancel", "bare"], ["yes", "Discard", "danger"]]) === "yes") busy(async () => { clearTimeout(timer); pending = null; K.store.set(draftKey, null); await K.api(path(id), "DELETE"); K.go("#/meetings"); }); }
    else if (hit("edit")) {
      const form = K.formDialog("Edit details", `<label>Title<input class="field" name="title" required value="${esc(m.title)}"></label><label>With<input class="field" name="people" value="${esc(m.attendees.join(", "))}" placeholder="Names, separated by commas"></label>`, "Save", async (f) => {
        const res = await K.api(path(id), "PUT", { title: f.elements.title.value, attendees: f.elements.people.value });
        K.dialog.close(); await reload(); keptMessage(res);
      });
      form.elements.title.focus();
    } else if (hit("speaker")) {
      const key = hit("speaker").dataset.speaker, now = m.speakers.find((s) => s.key === key).name;
      const form = K.formDialog("Who is this?", `<label>Name<input class="field" name="name" required value="${esc(now)}" list="attendees" autocapitalize="words"></label><datalist id="attendees">${m.attendees.map((a) => `<option value="${esc(a)}">`).join("")}</datalist><p class="hint">Changes every line by ${esc(now)}, here and in the note.</p>`, "Rename", async (f) => {
        const res = await K.api(path(id, "/speakers"), "PUT", { speakers: { [key]: f.elements.name.value } });
        K.dialog.close(); await reload(); keptMessage(res);
      });
      form.elements.name.select();
    }
  });
  leave = () => {
    closed = true;
    source?.close(); clearInterval(ticker); audio?.pause();
    flush();
  };
  draw();
  if (pending !== null) timer = setTimeout(flush, 500);
  return { node, title: m.title, ready: () => { listen(); if (m.status === "recording" || here()) $(".pad", node)?.focus({ preventScroll: true }); } };
}
const CSS_SIZING = window.CSS.supports("field-sizing", "content");
