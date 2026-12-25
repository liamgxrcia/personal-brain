// Meeting recorder checks, run by backtest.mjs against its scratch server and vault.
// Speech is synthesised with ffmpeg and played into virtual PipeWire devices, so no real microphone is opened.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const LEFT = "We decided to start the pilot in March. I will send the security questionnaire tomorrow.";
const RIGHT = "Great. The budget is forty thousand dollars. Alex will review the contract on Friday.";
const TASKS = "inbox/meeting-action-items.md";
const speaking = process.env.BRAIN_WHISPER_PYTHON || path.join(os.homedir(), ".local/share/personal-brain/whisper-venv/bin/python");

// Stand-ins for the two model CLIs: Claude always fails, so Codex has to answer.
export function stubModels(home) {
  const bin = path.join(home, ".local/bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "claude"), "#!/bin/sh\necho 'not logged in' >&2\nexit 1\n", { mode: 0o755 });
  const reply = { sections: [{ heading: "Summary", points: [{ text: "The pilot starts in March.", at: "00:00" }] }],
    action_items: [{ task: "Send the security questionnaire", owner: "Owner", due: "tomorrow", at: "00:03" }], people: ["Alex", "Nobody Real"], companies: [] };
  fs.writeFileSync(path.join(bin, "codex"), `#!/bin/sh\nif grep -q 'Return only JSON'; then echo '${JSON.stringify(reply)}'; else echo 'It starts in March [[inbox/invented]].'; fi\n`, { mode: 0o755 });
}

function speech(dir) {
  const ff = (...args) => execFileSync("ffmpeg", ["-v", "error", "-y", ...args]);
  const say = (text, voice) => ["-f", "lavfi", "-i", `flite=text='${text}':voice=${voice}`];
  const file = (name) => path.join(dir, name);
  ff(...say(LEFT, "rms"), "-ar", "16000", "-ac", "1", file("left.wav"));
  ff(...say(RIGHT, "slt"), "-ar", "16000", "-ac", "1", "-af", "adelay=8000", file("right.wav"));
  ff("-i", file("left.wav"), "-i", file("right.wav"), "-filter_complex", "[0]apad[a];[a][1]join=inputs=2:channel_layout=stereo", "-t", "15", file("call.wav"));
  ff("-i", file("left.wav"), "-c:a", "libopus", file("left.webm"));
  ff("-i", file("left.wav"), file("left.mp3"));
  return file;
}

export async function meetingChecks({ test, api, post, put, request, rpc, base, vault, scratch, git, restart }) {
  const file = speech(scratch), at = (id, rest = "") => `/meetings/${id}${rest}`;
  const upload = (id, name, query = "") => api(at(id, "/audio" + query), { method: "POST", body: { audioBase64: fs.readFileSync(file(name)).toString("base64") }, timeout: 60000 });
  const read = (p) => fs.readFileSync(path.join(vault, p), "utf8");
  const create = (title, extra) => post("/meetings", { title, ...extra });
  const refuse = (route, method, body, status) => request("/api/v1" + route, { method, body, status });
  const commits = () => Number(git("rev-list", "--count", "HEAD"));
  let main;

  await test("Meeting worker", async () => {
    const run = (...args) => new Promise((done) => {
      const proc = execFile(speaking, ["whisper_worker.py", ...args], { cwd: path.dirname(import.meta.dirname), timeout: 60000 }, (_, stdout) => done({ stdout, status: proc.exitCode }));
    });
    const [good, bad] = await Promise.all([run(file("left.wav"), "--device", "cpu"), run(file("missing.wav"))]);
    const out = JSON.parse(good.stdout);
    assert.equal(out.device, "cpu");
    assert.match(out.segments.map((s) => s.text).join(" "), /pilot in March/i);
    assert(bad.status > 0 && JSON.parse(bad.stdout).ok === false);
    return `CPU transcript in ${out.segments.length} segments, missing file reported`;
  });

  await test("Meeting settings, templates and devices", async () => {
    const first = await api("/meetings/settings");
    assert.equal(first.calendarConfigured, false);
    assert.match(first.consentNotice, /934\.03/);
    assert.deepEqual(await api("/meetings/calendar"), []);
    assert.equal((await put("/meetings/settings", { retentionDays: 90, engine: "local" })).retentionDays, 90);
    await refuse("/meetings/settings", "PUT", { retentionDays: 12 }, 400);
    assert.deepEqual((await api("/meetings/templates")).map((t) => t.id).sort(), ["1on1", "general", "interview", "investor", "sales", "standup"]);
    for (const id of ["general", "1on1", "sales", "investor", "standup", "interview"]) assert(fs.existsSync(path.join(vault, `templates/meeting-${id}.md`)), id);
    assert.deepEqual((await api("/meetings/recipes")).map((r) => r.id).sort(), ["action-items", "executive-brief", "follow-up-email", "key-decisions"]);
    assert(Array.isArray((await api("/meetings/sources")).sources));
    return "retention, six editable templates, four recipes, empty calendar";
  });

  await test("Two-channel upload becomes a linked note", async () => {
    main = (await create("Acme pilot", { attendees: ["Alex Chen <alex@acme.example>"], template: "sales" })).id;
    const notes = "**budget?**\n\n## Transcript\nmy own heading\n- [ ] book the venue";
    await put(at(main, "/notes"), { notes });
    const m = await upload(main, "call.wav", "?layout=dual");
    assert.equal(m.status, "ready", m.error);
    assert.deepEqual(m.speakers.map((s) => s.name).sort(), ["Owner", "Remote"]);
    for (const s of m.segments) assert.equal(s.speaker, s.start < 7.5 ? "Owner" : "Remote");
    assert.match(m.notePath, /^inbox\/meeting-\d{4}-\d\d-\d\d-acme-pilot\.md$/);
    const raw = read(m.notePath);
    assert(raw.includes(notes), "typed notes changed");
    for (const key of ["type: meeting", "date:", "attendees:", "companies:", "template: sales", "audio_file: attachments/meetings/", "tags:\n  - meeting"]) assert(raw.includes(key), "missing " + key);
    assert.match(raw, /^duration_sec: 1\d$/m);
    assert(raw.includes("[[Alex Chen]]") && raw.includes("[[inbox/meeting-action-items]]"));
    const tasks = read(TASKS);
    assert.match(tasks, /^- TODO Send the security questionnaire.* from \[\[inbox\/meeting-.*acme-pilot\|Acme pilot\]\]$/m);
    assert.match(tasks, /^- TODO Book the venue/m);
    assert(!fs.readdirSync(path.join(vault, "journal")).some((f) => fs.readFileSync(path.join(vault, "journal", f), "utf8").includes("questionnaire")), "written to the journal");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("ls-files", "attachments/meetings").split("\n").filter((f) => f && !f.endsWith(".gitignore")).length, 0, "audio in Git");
    return `${m.segments.length} segments, tasks outside the journal, recording outside Git`;
  });

  await test("Other audio formats", async () => {
    for (const name of ["left.webm", "left.mp3"]) {
      const m = await upload((await create("Format " + name)).id, name, "?speaker=Dana");
      assert.equal(m.status, "ready", m.error);
      assert.equal(m.segments[0].speaker, "Dana");
      assert.match(m.segments.map((s) => s.text).join(" "), /pilot/i);
    }
    const { id } = await create("Base64");
    const m = await api(at(id, "/audio"), { method: "POST", body: { audioBase64: fs.readFileSync(file("left.wav")).toString("base64") }, timeout: 60000 });
    assert.equal(m.status, "ready", m.error);
    const junk = (await create("Junk")).id;
    await request("/api/v1" + at(junk, "/audio"), { method: "POST", body: { audioBase64: Buffer.from("#EXTM3U\n/etc/passwd\n").toString("base64") }, status: 415 });
    await api(at(junk), { method: "DELETE", body: {} });
    await request("/api/v1" + at(junk), { status: 404 });
    return "WebM, MP3 and base64 transcribed, playlist refused, draft discarded";
  });

  await test("Playback, export and list", async () => {
    const part = await request("/api/v1" + at(main, "/audio"));
    const size = (await part.arrayBuffer()).byteLength;
    const get = (range) => fetch(`${base}/api/v1${at(main, "/audio")}`, { headers: { Range: range } });
    const mid = await get("bytes=100-199");
    assert.equal(mid.status, 206);
    assert.equal(mid.headers.get("content-range"), `bytes 100-199/${size}`);
    assert.equal((await mid.arrayBuffer()).byteLength, 100);
    assert.equal((await get(`bytes=${size}-`)).status, 416);
    const out = await request("/api/v1" + at(main, "/export"));
    assert.match(out.headers.get("content-disposition"), /attachment; filename="meeting-.*acme-pilot\.md"/);
    assert.equal(await out.text(), read((await api(at(main))).notePath));
    assert((await api("/meetings")).some((m) => m.id === main));
    assert.equal((await request("/assets/recorder-ui.js")).headers.get("content-type"), "text/javascript; charset=utf-8");
    return "byte ranges, Markdown export and browser module";
  });

  await test("Edits survive speaker names, details and enhancing", async () => {
    let m = await put(at(main, "/speakers"), { speakers: { Remote: "Dana Cole" } });
    assert(read(m.notePath).includes("Dana Cole") && !/\bRemote\b/.test(read(m.notePath)));
    m = await put(at(main), { title: "Acme pilot kickoff", attendees: ["Alex Chen", "Dana Cole"] });
    assert.equal(m.title, "Acme pilot kickoff");
    const n = await api("/notes/" + encodeURIComponent(m.notePath));
    const edited = n.raw.replace(/(\n## Enhanced notes\n[\s\S]*?\n)(?=## Action items)/, "$1My handwritten addition.\n\n");
    assert.notEqual(edited, n.raw);
    await put("/notes/" + encodeURIComponent(m.notePath), { content: edited });
    m = await post(at(main, "/enhance"), { template: "general", mode: "local" });
    assert.equal(m.engine, "local");
    assert.deepEqual(m.kept, ["Enhanced notes"]);
    assert(read(m.notePath).includes("My handwritten addition."));
    await refuse(at(main, "/enhance"), "POST", { template: "../daily", mode: "local" }, 400);
    await refuse(at(main), "DELETE", {}, 409);
    return "hand edits kept, renamed everywhere, saved notes can't be discarded";
  });

  await test("Model reply with fallback", async () => {
    await put("/meetings/settings", { engine: "auto" });
    const { id } = await create("Model check", { notes: "TODO call the insurer" });
    await upload(id, "left.wav", "?speaker=Owner");
    const m = await post(at(id, "/enhance"), {});
    assert.equal(m.engine, "codex");
    assert.match(m.markdown, /The pilot starts in March\. \(00:00\)/);
    assert(!read(m.notePath).includes("Nobody Real"), "invented person linked");
    const tasks = m.actionItems.map((a) => a.text);
    assert(tasks.includes("Send the security questionnaire (due tomorrow)") && tasks.includes("Call the insurer"), tasks.join("; "));
    const { answer, citations } = await post(at(id, "/chat"), { question: "When does it start?" });
    assert(!answer.includes("[[inbox/invented") && answer.includes("model-check"), answer);
    assert.equal(citations[0].id, id);
    await put("/meetings/settings", { engine: "local" });
    return "Claude failure falls through, invented names and links dropped, typed to-dos kept";
  });

  await test("Ask, search and recipes", async () => {
    const one = await post(at(main, "/chat"), { question: "What is the budget?" });
    assert.equal(one.engine, "local");
    assert.match(one.answer, /forty thousand|40,?000/i);
    const all = await post("/meetings/chat", { question: "Who reviews the contract?" });
    assert(all.citations.some((c) => c.id === main) && /\[\[inbox\/meeting-.*\|Acme pilot kickoff\]\]/.test(all.answer));
    assert.equal((await api("/meetings/search?q=contract"))[0].id, main);
    assert.deepEqual(await api("/meetings/search?q=zebra"), []);
    for (const recipe of ["follow-up-email", "action-items", "executive-brief", "key-decisions"]) assert((await post(at(main, "/recipe"), { recipe })).markdown.length > 20, recipe);
    assert.match((await post(at(main, "/recipe"), { prompt: "contract" })).markdown, /contract/i);
    await refuse(at(main, "/recipe"), "POST", { recipe: "nope" }, 400);
    return "cited answers, search, four recipes and a custom prompt";
  });

  await test("MCP meeting tools", async () => {
    const call = async (name, args) => {
      const result = await rpc("tools/call", { name, arguments: args });
      assert(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    assert((await call("list_meetings", {})).some((m) => m.id === main));
    assert.equal((await call("search_meetings", { query: "contract" }))[0].id, main);
    assert((await call("get_meeting", { id: main })).segments.length);
    assert.match((await call("chat_meetings", { question: "What about the contract?", mode: "local" })).answer, /\[\[inbox\//);
    return "list, search, get and chat";
  });

  await test("Calendar", async () => {
    const stamp = (min) => new Date(Date.now() + min * 6e4).toISOString().replace(/[-:]|\.\d+/g, "");
    const dir = path.join(scratch, ".config/personal-brain");
    fs.mkdirSync(dir, { recursive: true });
    const event = (...lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"];
    fs.writeFileSync(path.join(dir, "calendar.ics"), ["BEGIN:VCALENDAR",
      ...event("UID:1", "SUMMARY:Pilot\\, week 2", `DTSTART:${stamp(-10)}`, `DTEND:${stamp(20)}`, 'ATTENDEE;CN="Chen, Alex":mailto:alex@acme.exa', " mple", "BEGIN:VALARM", "DESCRIPTION:no", "END:VALARM"),
      ...event("UID:2", "SUMMARY:Daily", `DTSTART:${stamp(-1440 * 3 + 60)}`, "DURATION:PT15M", "RRULE:FREQ=DAILY"),
      ...event("UID:3", "SUMMARY:Off", "STATUS:CANCELLED", `DTSTART:${stamp(30)}`), ...event("UID:4", "SUMMARY:Past", `DTSTART:${stamp(-900)}`, `DTEND:${stamp(-800)}`), "END:VCALENDAR"].join("\r\n"));
    const list = await api("/meetings/calendar?days=2");
    assert.deepEqual(list.map((e) => e.title), ["Pilot, week 2", "Daily", "Daily"]);
    assert.equal(list[0].active, true);
    assert.deepEqual(list[0].attendees, ["Chen, Alex <alex@acme.example>"]);
    return "active, folded, repeating, cancelled and past events";
  });

  await test("Consent and live PipeWire capture", async () => {
    const { id } = await create("Live call", { attendees: ["Dana Cole"] }), start = at(id, "/start");
    const node = (role, name) => spawn("pw-loopback", [`--capture-props=media.class=Audio/Sink node.name=${name}${role === "mic" ? "-in" : ""} priority.session=1`,
      `--playback-props=${role === "mic" ? "media.class=Audio/Source " : ""}node.name=${name}${role === "mic" ? "" : "-out"} node.autoconnect=false priority.session=1`], { stdio: "ignore" });
    const nodes = [node("mic", "brain-backtest-mic"), node("call", "brain-backtest-call")], abort = new AbortController();
    try {
      await delay(1000);
      const before = commits();
      await refuse(start, "POST", {}, 428);
      await refuse(start, "POST", { consent: "yes" }, 428);
      await refuse(start, "POST", { consent: true, mic: "--help" }, 400);
      assert.equal((await fetch(`${base}/api/v1${start}`, { method: "POST", headers: { Origin: "http://evil.example" }, body: '{"consent":true}' })).status, 403);
      const res = await request("/api/v1" + at(id, "/stream"), { timeout: 60000 });
      let events = "";
      const reading = (async () => { for await (const chunk of res.body) events += Buffer.from(chunk); })().catch(() => {});
      const m = await post(start, { consent: true, mic: "brain-backtest-mic", monitor: "brain-backtest-call" });
      assert.equal(m.status, "recording");
      assert(m.consentAt);
      const other = (await create("Second")).id;
      await refuse(at(other, "/start"), "POST", { consent: true }, 409);
      await api(at(other), { method: "DELETE", body: {} });
      const play = (target, name) => new Promise((done) => spawn("pw-play", ["--target", target, file(name)], { stdio: "ignore" }).on("close", done));
      await Promise.all([play("brain-backtest-mic-in", "left.wav"), play("brain-backtest-call", "right.wav")]);
      await delay(1500);
      const out = await api(at(id, "/stop"), { method: "POST", body: {}, timeout: 60000 });
      assert.equal(out.status, "ready", out.error);
      const said = (who) => out.segments.filter((s) => s.speaker === who).map((s) => s.text).join(" ");
      assert.match(said("Owner"), /pilot/i);
      assert.match(said("Remote"), /budget|contract/i);
      abort.abort();
      res.body.cancel?.().catch(() => {});
      await Promise.race([reading, delay(500)]);
      for (const name of ["snapshot", "state", "level", "transcript"]) assert(events.includes("event: " + name), "no live " + name);
      assert(commits() > before);
      return "refused without consent, two tracks labelled, live transcript streamed";
    } finally {
      // A second recording is cut off by a restart, as in a crash or reboot.
      try {
        await test("Interrupted recording is recovered", async () => {
          const cut = (await create("Cut off")).id;
          await post(at(cut, "/start"), { consent: true, mic: "brain-backtest-mic", monitor: "none" });
          const player = spawn("pw-play", ["--target", "brain-backtest-mic-in", file("left.wav")], { stdio: "ignore" });
          await delay(5000);
          await restart();
          player.kill();
          assert.equal((await api(at(cut))).status, "interrupted");
          const m = await api(at(cut, "/process"), { method: "POST", body: {}, timeout: 60000 });
          assert.equal(m.status, "ready", m.error);
          assert.match(m.segments.map((s) => s.text).join(" "), /pilot/i);
          return "audio captured before the restart was transcribed";
        });
      } finally { for (const n of nodes) n.kill(); }
    }
  });

  await test("Recording retention", async () => {
    await put("/meetings/settings", { retentionDays: 7 });
    assert.deepEqual((await post("/meetings/cleanup", { dryRun: true })).removed, []);
    const state = path.join(vault, `attachments/meetings/.state/${main}.json`), old = JSON.parse(fs.readFileSync(state, "utf8"));
    old.createdAt = old.endedAt = new Date(Date.now() - 8 * 864e5).toISOString();
    fs.writeFileSync(state, JSON.stringify(old));
    await restart(); // It sweeps at startup.
    const deadline = Date.now() + 5000;
    while ((await api(at(main))).hasAudio && Date.now() < deadline) await delay(100);
    const m = await api(at(main));
    assert(!m.hasAudio && m.segments.length && read(m.notePath).includes("## Transcript"));
    await request("/api/v1" + at(main, "/audio"), { status: 404 });
    const other = (await api("/meetings")).find((x) => x.hasAudio);
    assert.equal((await api(at(other.id, "/audio"), { method: "DELETE", body: {} })).hasAudio, false);
    return "old audio removed, notes and transcript kept, one recording deleted by hand";
  });
}
