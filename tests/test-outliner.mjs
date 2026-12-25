// node tests/test-outliner.mjs
// Boots the server on a disposable Git vault and tests every outliner, property, task and
// query endpoint plus the three MCP tools. Needs nothing but Node and Git. Exits 1 on failure.
// BRAIN_PORT and SB_PORT override the default test ports 8795 and 8796.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const app = path.dirname(import.meta.dirname);
const PORT = Number(process.env.BRAIN_PORT || 8795);
const SB_PORT = Number(process.env.SB_PORT || 8796);
// Never aim the tests at the live service.
for (const port of [PORT, SB_PORT]) assert(Number.isInteger(port) && port > 1023 && ![8780, 8785, 8786, 8791].includes(port), `refusing test port ${port}`);
const base = `http://127.0.0.1:${PORT}`;
const enc = encodeURIComponent;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format();
const day = (n) => new Date(Date.parse(today + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);

const ID_PLAN = "11111111-1111-4111-8111-111111111111";
const ID_SELF = "22222222-2222-4222-8222-222222222222";

const fixture = {
  "projects/launch.md": `---
# keep this comment
title: Launch plan
status: active
tags: [career, launch]
due date: 2030-01-01
nested:
  deep:
    deeper: kept
---

type:: project
owner:: sam

# Launch plan

Intro paragraph with a [[index]] link.

- Plan the launch
  id:: ${ID_PLAN}
  priority:: high
  - First step
    - Deep step
  - Second step #urgent
- TODO Write brief SCHEDULED: ${day(-3)} DEADLINE: ${day(-1)}
- DOING Review budget
  DEADLINE: <${day(5)} Fri 10:00 .+1w>
  priority:: high
- DONE Book venue
  SCHEDULED: <${day(-9)}>
- [ ] TODO Checkbox task
- Obsidian block ^obsid-1

Closing paragraph.
`,
  "notes/refs.md": `# Refs

- See ((${ID_PLAN})) today
- {{embed ((${ID_PLAN}))}}
- Not a ref \`((${ID_PLAN}))\`
- Loops ((${ID_SELF}))
  id:: ${ID_SELF}

\`\`\`
((${ID_PLAN}))
- TODO inside a fence
\`\`\`

- \`\`\`js
  - TODO inside a bullet fence
  \`\`\`
- TODO After the bullet fence
`,
  "index.md": "# Home\n\nTODO Plain line task\n\n- plain bullet\n",
  "journal/2026-01-02.md": "# 2026-01-02\n\n- TODO Journal task #health\n",
};

// Every one of these must survive an edit elsewhere in the note, byte for byte.
const roundTrips = {
  "tabs and continuation text": "- a\n\ttext under a\n\t- child\n\t\tmore\n",
  "four-space nesting": "- a\n    - b\n        - c\n- d\n",
  "loose list": "- a\n\n  second paragraph\n\n  - child\n\n  - child two\n- b\n",
  "fence under a bullet": "- a\n  ```js\n  if (x) {\n\n    y::z\n  }\n  ```\n  - child\n",
  "fence opening on a bullet": "- ```js\n  - not a bullet\n  ```\n  - real child\n- b\n",
  "ordered lists, rules and tables": "1. one\n   - nested\n2. two\n\n***\n\n| a | b |\n| - | - |\n| 1 | 2 |\n",
  "YAML our parser does not model": "---\n# comment\ndue date: 2026-01-01\ntags:\n- x\n- y\nmulti: |\n  line one\n  line two\n---\n# T\n- a\n",
  "empty and repeated page properties": "alias::\nk:: v\n\nk2:: w\n\n# T\n- a\n",
  "bracketed dates with repeaters": "- TODO a\n  SCHEDULED: <2026-12-25 Fri 10:00 .+1w>\n- b SCHEDULED: <2026-12-25>\n",
  "markers and stars": "* a\n  + b\n- c\n",
  "Windows line endings": "# T\r\n\r\n- a\r\n  - b\r\n",
  "blank lines before the title": "---\ntitle: x\n---\n\n\n# T\n\n- a\n\n\n- b\n",
  "code, colons and pipes": "- `id:: x` stays\n- std::vector stays\n  std::map too\n- [[a|b]] ==hi== $x$\n",
};

let scratch, vault, server, exited, log = "";
let passed = 0;
const failures = [];
async function test(name, run) {
  try { await run(); passed++; console.log("PASS " + name); }
  catch (err) { failures.push(name); console.log(`FAIL ${name}\n     ${String(err.message).trim().replace(/\n/g, "\n     ").slice(0, 900)}`); }
}

const git = (...args) => execFileSync("git", args, {
  cwd: vault, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: scratch },
}).trimEnd();
const disk = (file) => fs.readFileSync(path.join(vault, file), "utf8");
const seed = (file, text) => { fs.mkdirSync(path.dirname(path.join(vault, file)), { recursive: true }); fs.writeFileSync(path.join(vault, file), text); };
// Remove a scratch file or folder the way an editor would, then commit it.
function drop(file) {
  fs.rmSync(path.join(vault, file), { recursive: true, force: true });
  git("add", "-A");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Drop " + file, "--allow-empty");
}
const lineOf = (file, needle) => { const i = disk(file).split(/\r?\n/).findIndex((l) => l.includes(needle)); assert(i >= 0, `no line with ${needle}`); return i + 1; };

async function api(route, { method = "GET", body, status = 200, agent = "tester" } = {}) {
  const res = await fetch(`${base}/api/v1${route}`, {
    method, headers: { "Content-Type": "application/json", "X-Agent-Name": agent },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  assert.equal(res.status, status, `${method} ${route}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}
const post = (route, body, status) => api(route, { method: "POST", body, status });
const put = (route, body, status) => api(route, { method: "PUT", body, status });
const outline = (file) => api("/outliner/note/" + enc(file));
const run = (query, status) => post("/queries/run", { query }, status);
const blockTexts = async (query) => (await run(query)).blocks.map((b) => b.text).sort();
const flat = (blocks) => blocks.flatMap((b) => [b, ...flat(b.children)]);
const blocksOf = (note) => note.sections.flatMap((s) => s.type === "blocks" ? flat(s.blocks) : []);

// An edit must be committed on its own path, by the agent that made it.
function assertCommit(hash, file, author = "tester (Agent)") {
  assert.match(hash ?? "", /^[0-9a-f]{7,}$/, "no commit");
  assert.equal(git("show", "-s", "--format=%an", hash), author);
  assert.deepEqual(git("show", "--name-only", "--format=", hash).split("\n"), [file]);
  assert.equal(git("status", "--porcelain"), "", "uncommitted changes left behind");
}

let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(base + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Agent-Name": "tester" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }), signal: AbortSignal.timeout(20000),
  });
  const reply = await res.json();
  assert.equal(reply.id, rpcId);
  assert(!reply.error, reply.error?.message);
  return reply.result;
}
async function tool(name, args) {
  const out = await rpc("tools/call", { name, arguments: args });
  assert(!out.isError, out.content[0].text);
  return JSON.parse(out.content[0].text);
}
async function toolError(name, args) {
  const out = await rpc("tools/call", { name, arguments: args });
  assert.equal(out.isError, true, name + " should have failed");
  return out.content[0].text;
}

async function start() {
  for (const port of [PORT, SB_PORT]) {
    await new Promise((resolve, reject) => {
      const probe = net.createServer().once("error", () => reject(new Error(`test port ${port} is in use`)));
      probe.listen(port, "127.0.0.1", () => probe.close(resolve));
    });
  }
  scratch = fs.mkdtempSync(path.join(tmpdir(), "brain-test-vault-outliner-"));
  vault = path.join(scratch, "vault");
  for (const [file, text] of Object.entries(fixture)) seed(file, text);
  fs.writeFileSync(path.join(scratch, "outside.md"), "- TODO outside-canary\n  id:: outside-canary\n");
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Seed");

  server = spawn(process.execPath, ["server.mjs"], {
    cwd: app, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: scratch, TZ: "America/New_York",
      BRAIN_PORT: String(PORT), SB_PORT: String(SB_PORT), BRAIN_BIND_HOSTS: "127.0.0.1",
      BRAIN_VAULT_DIR: vault, BRAIN_ORGANIZER_AUTO: "0",
      // The editor is not under test, so the server is given nothing to launch.
      SB_BIN: path.join(scratch, "no-silverbullet"), SB_DATA: path.join(scratch, "sb-data"),
    },
  });
  for (const stream of [server.stdout, server.stderr]) stream.on("data", (d) => { log = (log + d).slice(-20000); });
  exited = new Promise((resolve) => server.once("close", (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 100; i++) {
    if (server.exitCode !== null) throw new Error("server exited at startup:\n" + log);
    try { assert.equal((await api("/health")).vault, vault, "server is using another vault"); return; }
    catch (err) { if (err.code === "ERR_ASSERTION") throw err; }
    await delay(100);
  }
  throw new Error("server did not start:\n" + log);
}

function cleanup() {
  if (server && server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  scratch = undefined;
}
process.on("exit", cleanup);
for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.once(name, () => process.exit(code));

async function outlinerTests() {
  const file = "projects/launch.md";
  await test("GET /outliner/note: nesting, lines, IDs, properties and backlinks", async () => {
    const note = await outline(file);
    assert.equal(note.title, "Launch plan");
    assert.equal(note.raw, fixture[file]);
    assert.deepEqual(note.pageProperties, { type: "project", owner: "sam" });
    assert.equal(note.frontmatter.status, "active");
    assert.deepEqual(note.properties.tags, ["career", "launch"]);
    assert.equal(note.properties.type, "project");
    const [plan] = blocksOf(note);
    assert.deepEqual([plan.text, plan.id, plan.idStyle, plan.properties], ["Plan the launch", ID_PLAN, "logseq", { priority: "high" }]);
    assert.equal(plan.line, lineOf(file, "- Plan the launch"));
    assert.deepEqual(plan.children.map((c) => c.text), ["First step", "Second step #urgent"]);
    assert.equal(plan.children[0].children[0].text, "Deep step");
    assert.equal(plan.children[0].children[0].depth, 2);
    assert.deepEqual(plan.backlinks.map((b) => [b.path, b.kind]), [["notes/refs.md", "embed"], ["notes/refs.md", "ref"]].sort((a, b) => b[1].localeCompare(a[1])));
    assert.equal(blocksOf(note).find((b) => b.text === "Obsidian block").id, "obsid-1");
    assert.equal(new Set(blocksOf(note).map((b) => b.uid)).size, blocksOf(note).length, "duplicate uid");
  });
  await test("GET /outliner/note: unknown note is 404", () => api("/outliner/note/nope.md", { status: 404 }));

  for (const [name, text] of Object.entries(roundTrips)) {
    await test("Round trip: " + name, async () => {
      seed("scratch/rt.md", text);
      const note = await outline("scratch/rt.md");
      const saved = await put("/outliner/note/scratch%2Frt.md", { sections: note.sections, revision: note.revision });
      assert.equal(disk("scratch/rt.md"), text);
      assert.equal(saved.commit, null, "an unchanged save made a commit");
      // Editing the last block must leave every other line alone.
      const last = blocksOf(note).at(-1);
      const at = last.line - 1;
      last.text = "edited";
      last.task = null;
      await put("/outliner/note/scratch%2Frt.md", { sections: note.sections });
      const before = text.split("\n"), after = disk("scratch/rt.md").split("\n");
      assert.deepEqual(after.slice(0, at), before.slice(0, at));
      assert.match(after[at], /^\s*[-*+] edited\r?$/);
      assert.deepEqual(after.slice(last.lineEnd), before.slice(last.lineEnd));
    });
  }

  await test("PUT /outliner/note: edit, add, nest and remove blocks in one commit", async () => {
    seed("scratch/edit.md", "# Edit\n\n- one\n- two\n  - two a\n- three\n\nTail text\n");
    const note = await outline("scratch/edit.md");
    const list = note.sections.find((s) => s.type === "blocks").blocks;
    list[0].text = "one edited";
    list[0].properties = { mood: "good" };
    list[1].children.push({ text: "TODO new child\nwith a second line", children: [] });
    list[1].children[0].children = [list.pop()];
    const saved = await put("/outliner/note/scratch%2Fedit.md", { sections: note.sections, revision: note.revision });
    assert.equal(disk("scratch/edit.md"),
      "# Edit\n\n- one edited\n  mood:: good\n- two\n  - two a\n    - three\n  - TODO new child\n    with a second line\n\nTail text\n");
    assertCommit(saved.commit, "scratch/edit.md");
    assert.deepEqual(blocksOf(saved.note).map((b) => b.depth), [0, 0, 1, 2, 1]);
  });
  await test("PUT /outliner/note: a task changed through its fields keeps its dates", async () => {
    seed("scratch/task.md", `- TODO a SCHEDULED: 2026-01-01 DEADLINE: 2026-01-02\n- [ ] TODO b\n  DEADLINE: <2026-01-03 Sat 09:00>\n`);
    const note = await outline("scratch/task.md");
    const [a, b] = blocksOf(note);
    assert.deepEqual([a.task.title, a.task.scheduled, a.task.deadline], ["a", "2026-01-01", "2026-01-02"]);
    a.task.status = "DOING";
    b.task.status = "DONE";
    await put("/outliner/note/scratch%2Ftask.md", { sections: note.sections });
    assert.equal(disk("scratch/task.md"), `- DOING a SCHEDULED: 2026-01-01 DEADLINE: 2026-01-02\n- [x] DONE b\n  DEADLINE: <2026-01-03 Sat 09:00>\n`);
  });
  await test("PUT /outliner/note: a stale revision is refused with 409", async () => {
    seed("scratch/stale.md", "- a\n");
    const note = await outline("scratch/stale.md");
    await post("/notes/scratch%2Fstale.md/append", { text: "- from another agent" });
    await put("/outliner/note/scratch%2Fstale.md", { sections: note.sections, revision: note.revision }, 409);
    assert.equal(disk("scratch/stale.md"), "- a\n- from another agent\n");
  });
  await test("PUT /outliner/note: malformed input is 400 and writes nothing", async () => {
    const before = disk(file), head = git("rev-parse", "HEAD");
    for (const body of [
      {}, { sections: "x" }, { sections: [{ type: "other" }] }, { sections: [{ type: "blocks", blocks: [null] }] },
      { sections: [{ type: "blocks", blocks: [{ text: "x", id: "bad id" }] }] },
      { sections: [{ type: "blocks", blocks: [{ text: "x", properties: { "a\nb": "c" } }] }] },
      { sections: [{ type: "blocks", blocks: [{ text: "x", task: { status: "LATER" } }] }] },
      { frontmatter: { "a.b": "x" } }, { frontmatter: { a: { b: { c: 1 } } } },
    ]) await put("/outliner/note/" + enc(file), body, 400);
    await put("/outliner/note/nope.md", { sections: [] }, 404);
    assert.equal(disk(file), before);
    assert.equal(git("rev-parse", "HEAD"), head);
  });
  await test("Outline edits do not lose appends made at the same time", async () => {
    seed("scratch/race.md", Array.from({ length: 6 }, (_, i) => `- TODO t${i}\n`).join(""));
    await Promise.all(Array.from({ length: 6 }, (_, i) => [
      post("/notes/scratch%2Frace.md/append", { text: `- appended ${i}` }),
      post("/tasks/toggle", { path: "scratch/race.md", line: i + 1, status: "DONE" }),
    ]).flat());
    const text = disk("scratch/race.md");
    for (let i = 0; i < 6; i++) { assert(text.includes(`- DONE t${i}\n`), text); assert(text.includes(`- appended ${i}\n`), text); }
    assert.equal(git("status", "--porcelain"), "");
  });
}

async function idTests() {
  const ensure = (body, status) => post("/outliner/ensure-id", body, status);
  await test("POST /outliner/ensure-id: UUID is saved, committed and stable", async () => {
    const file = "projects/launch.md", before = disk(file), line = lineOf(file, "Deep step");
    const made = await ensure({ path: file, line });
    assert.match(made.id, UUID);
    assert.deepEqual([made.created, made.style, made.line, made.path], [true, "logseq", line, file]);
    assertCommit(made.commit, file);
    // Nothing but one new line, comments and unusual YAML included.
    assert.equal(disk(file), before.replace("    - Deep step\n", `    - Deep step\n      id:: ${made.id}\n`));
    const again = await ensure({ path: file, line });
    assert.deepEqual([again.id, again.created, again.commit], [made.id, false, null]);
    const hit = await api("/outliner/ref/" + made.id);
    assert.deepEqual([hit.path, hit.line, hit.text], [file, line, "Deep step"]);
  });
  await test("POST /outliner/ensure-id: by uid, and Obsidian style", async () => {
    seed("scratch/ids.md", "- a\n- b\n");
    const [, b] = blocksOf(await outline("scratch/ids.md"));
    const made = await ensure({ path: "scratch/ids.md", uid: b.uid, style: "obsidian" });
    assert.equal(disk("scratch/ids.md"), `- a\n- b ^${made.id}\n`);
    assert.equal((await api("/blocks/" + made.id)).text.replace(/^- /, ""), "b", "the existing block API cannot see it");
  });
  await test("POST /outliner/ensure-id: paragraph gets an ^anchor, any line of a block means that block", async () => {
    seed("scratch/para.md", "# T\n\nA paragraph\n\n- a\n  key:: v\n  more text\n");
    const p = await ensure({ path: "scratch/para.md", line: 3 });
    assert.equal(p.style, "obsidian");
    const a = await ensure({ path: "scratch/para.md", line: 6 });
    assert.equal(a.line, 5);
    assert.equal(disk("scratch/para.md"), `# T\n\nA paragraph ^${p.id}\n\n- a\n  id:: ${a.id}\n  key:: v\n  more text\n`);
    assert.equal((await api("/outliner/ref/" + p.id)).text, "A paragraph");
  });
  await test("POST /outliner/ensure-id: a bullet that opens a fence keeps its code intact", async () => {
    seed("scratch/fence.md", "- ```js\n  x\n  ```\n- b\n");
    const made = await ensure({ path: "scratch/fence.md", line: 1, style: "obsidian" });
    assert.equal(disk("scratch/fence.md"), `- \`\`\`js\n  x\n  \`\`\`\n  id:: ${made.id}\n- b\n`);
    assert.equal((await api("/outliner/ref/" + made.id)).line, 1);
  });
  await test("POST /outliner/ensure-id: refuses frontmatter, code, blanks and bad input", async () => {
    seed("scratch/guard.md", "---\ntitle: x\n---\nk:: v\n\npara\n\n```\ncode\n```\n");
    const before = disk("scratch/guard.md");
    for (const line of [1, 2, 3, 4, 5, 8, 9, 10, 99, 0, -1, 1.5, "x"]) await ensure({ path: "scratch/guard.md", line }, 400);
    await ensure({ path: "scratch/guard.md" }, 400);
    await ensure({ path: "scratch/guard.md", line: 6, style: "other" }, 400);
    await ensure({ path: "scratch/guard.md", uid: "b-99" }, 404);
    await ensure({ path: "nope.md", line: 1 }, 404);
    assert.equal(disk("scratch/guard.md"), before);
  });
  await test("POST /outliner/ensure-id: uid and line that disagree are 409", async () => {
    seed("scratch/disagree.md", "- a\n- b\n");
    const [a] = blocksOf(await outline("scratch/disagree.md"));
    await ensure({ path: "scratch/disagree.md", uid: a.uid, line: 2 }, 409);
    assert.equal(disk("scratch/disagree.md"), "- a\n- b\n");
  });

  await test("GET /outliner/ref: every way of writing a reference resolves", async () => {
    for (const ref of [ID_PLAN, ID_PLAN.toUpperCase(), `((${ID_PLAN}))`, `{{embed ((${ID_PLAN}))}}`]) {
      const hit = await api("/outliner/ref/" + enc(ref));
      assert.deepEqual([hit.id, hit.path, hit.text], [ID_PLAN, "projects/launch.md", "Plan the launch"]);
    }
    assert.equal((await api("/outliner/ref/" + enc("^obsid-1"))).text, "Obsidian block");
  });
  await test("GET /outliner/ref: backlinks tell refs from embeds and skip code", async () => {
    const { backlinks } = await api("/outliner/ref/" + ID_PLAN);
    assert.deepEqual(backlinks.map((b) => [b.path, b.line, b.kind]), [["notes/refs.md", 3, "ref"], ["notes/refs.md", 4, "embed"]]);
  });
  await test("GET /outliner/embed: children, properties, resolved refs, and a self-reference ends", async () => {
    const hit = await api("/outliner/embed/" + ID_PLAN);
    assert.deepEqual(hit.properties, { priority: "high" });
    assert.deepEqual(hit.children.map((c) => c.text), ["First step", "Second step #urgent"]);
    assert.equal(hit.children[0].children[0].text, "Deep step");
    assert.deepEqual((await api("/outliner/embed/" + ID_SELF)).resolvedRefs, {});
    seed("scratch/uses.md", `- wraps ((${ID_PLAN}))\n  id:: wraps-1\n`);
    assert.equal((await api("/outliner/embed/wraps-1")).resolvedRefs[ID_PLAN].text, "Plan the launch");
  });
  await test("GET /outliner/ref and embed: unknown is 404, invalid is 400", async () => {
    for (const kind of ["ref", "embed"]) {
      await api(`/outliner/${kind}/missing-id`, { status: 404 });
      for (const bad of ["a b", "../x", "<script>", "%"]) await api(`/outliner/${kind}/${enc(bad)}`, { status: 400 });
    }
  });
  await test("References to id:: blocks count as links in the vault and graph", async () => {
    const links = await api("/links/" + enc("notes/refs.md"));
    assert(links.outgoing.some((l) => l.target === ID_PLAN && l.resolved === "projects/launch.md"));
    assert(!links.unresolved.some((l) => l.target === ID_PLAN));
    assert((await api("/graph")).edges.some((e) => e.source === "notes/refs.md" && e.target === "projects/launch.md"));
  });
}

async function propertyTests() {
  const file = "projects/launch.md", route = "/properties/" + enc(file);
  await test("GET /properties: vault index with counts, values and notes", async () => {
    const { keys } = await api("/properties");
    const priority = keys.find((k) => k.key === "priority");
    assert.equal(priority.count, 2);
    assert.deepEqual(priority.values, [{ value: "high", count: 2 }]);
    assert.deepEqual(priority.notes, [file]);
    assert(keys.some((k) => k.key === "type") && keys.some((k) => k.key === "status"));
  });
  await test("GET /properties/{path}: YAML, key:: and block properties", async () => {
    const p = await api(route);
    assert.equal(p.frontmatter.title, "Launch plan");
    assert.deepEqual(p.pageProperties, { type: "project", owner: "sam" });
    assert.deepEqual(p.blocks.find((b) => b.id === ID_PLAN).properties, { priority: "high" });
    await api("/properties/nope.md", { status: 404 });
  });
  await test("PUT /properties/{path}: merge touches only the named keys", async () => {
    const before = disk(file);
    const out = await put(route, { frontmatter: { status: "paused", stage: "beta" }, pageProperties: { owner: "alex", type: null } });
    assertCommit(out.commit, file);
    const want = before.replace("status: active", "status: paused").replace("    deeper: kept\n", "    deeper: kept\nstage: beta\n")
      .replace("type:: project\n", "").replace("owner:: sam", "owner:: alex");
    assert.equal(disk(file), want);
    assert.equal(out.properties.frontmatter.stage, "beta");
    await put(route, { frontmatter: { status: "active", stage: null }, pageProperties: { owner: "sam", type: "project" } });
  });
  await test("PUT /properties/{path}: `properties` goes where the key already lives", async () => {
    await put(route, { properties: { owner: "kim", status: "live", fresh: "yes" } });
    const p = await api(route);
    assert.equal(p.pageProperties.owner, "kim");
    assert.deepEqual([p.frontmatter.status, p.frontmatter.fresh], ["live", "yes"]);
    await put(route, { properties: { level: 3 }, style: "logseq" });
    assert.equal((await api(route)).pageProperties.level, "3");
    await put(route, { properties: { owner: "sam", status: "active", fresh: null, level: null } });
  });
  await test("PUT /properties/{path}: block properties by ID and by line", async () => {
    await put(route, { blockProperties: [{ blockId: ID_PLAN, properties: { effort: "2d" } }, { line: lineOf(file, "Book venue"), properties: { cost: "900" } }] });
    const text = disk(file);
    assert(text.includes(`  id:: ${ID_PLAN}\n  priority:: high\n  effort:: 2d\n`), text);
    assert(text.includes(`- DONE Book venue\n  cost:: 900\n  SCHEDULED: <${day(-9)}>\n`), text);
    await put(route, { blockProperties: { blockId: ID_PLAN, properties: { effort: null } } });
    assert(!disk(file).includes("effort::"));
    await put(route, { blockProperties: { blockId: "missing", properties: { a: "b" } } }, 404);
  });
  await test("PUT /properties/{path}: replace, first property and last property", async () => {
    seed("scratch/props.md", "# T\n");
    const p = "/properties/scratch%2Fprops.md";
    await put(p, { frontmatter: { a: "1", tags: ["x", "y"] }, pageProperties: { k: "v" } });
    assert.equal(disk("scratch/props.md"), "---\na: 1\ntags:\n  - x\n  - y\n---\n\nk:: v\n\n# T\n");
    await put(p, { frontmatter: { b: "a: #b" }, mode: "replace" });
    const now = await api(p);
    assert.deepEqual([now.frontmatter, now.pageProperties], [{ b: "a: #b" }, { k: "v" }]);
    await put(p, { frontmatter: {}, pageProperties: {}, mode: "replace" });
    assert.equal(disk("scratch/props.md").trim(), "# T");
  });
  await test("PUT /properties/{path}: values cannot inject lines, bad input is 400", async () => {
    seed("scratch/inject.md", "- a\n");
    const p = "/properties/scratch%2Finject.md";
    await put(p, { pageProperties: { k: "v\n- TODO injected" }, frontmatter: { t: "x\n---\n- TODO injected" }, blockProperties: { line: 1, properties: { b: "1\n- TODO injected" } } });
    assert(!/^\s*- TODO injected/m.test(disk("scratch/inject.md")), disk("scratch/inject.md"));
    assert.equal((await api("/tasks?path=scratch%2Finject.md")).filteredCount, 0);
    assert.equal((await api(p)).frontmatter.t, "x\n---\n- TODO injected");
    const before = disk("scratch/inject.md");
    for (const body of [{}, { frontmatter: [] }, { frontmatter: { "a b": 1 } }, { frontmatter: { "a.b": 1 } }, { pageProperties: { "x::y": 1 } },
      { pageProperties: { x: { y: 1 } } }, { frontmatter: { x: { "y\nz": 1 } } }, { properties: { a: "b" }, mode: "wipe" },
      { blockProperties: { line: 1, properties: { id: "x" } } }]) await put(p, body, 400);
    assert.equal(disk("scratch/inject.md"), before);
  });
}

async function taskTests() {
  const titles = async (query) => (await api("/tasks?" + new URLSearchParams(query))).tasks.map((t) => t.title);
  await test("GET /tasks: status, dates, overdue and clean titles", async () => {
    const { tasks, counts } = await api("/tasks?path=" + enc("projects/launch.md"));
    const by = Object.fromEntries(tasks.map((t) => [t.title, t]));
    assert.deepEqual(Object.keys(by).sort(), ["Book venue", "Checkbox task", "Review budget", "Write brief"]);
    const pick = (t) => [t.status, t.scheduled, t.deadline, t.overdue];
    assert.deepEqual(pick(by["Write brief"]), ["TODO", day(-3), day(-1), true]);
    assert.deepEqual(pick(by["Review budget"]), ["DOING", null, day(5), false]);
    assert.deepEqual(pick(by["Book venue"]), ["DONE", day(-9), null, false]);
    assert.equal(by["Checkbox task"].checkbox, true);
    assert.equal(tasks[0].title, "Write brief", "overdue tasks come first");
    assert(counts.total >= tasks.length && counts.overdue >= 1);
  });
  await test("GET /tasks: bare and <bracketed> dates in any order never leak into the title", async () => {
    seed("scratch/dates.md", ["TODO a SCHEDULED: 2026-01-01 DEADLINE: 2026-01-02", "TODO b DEADLINE: <2026-01-02> SCHEDULED: <2026-01-01>",
      "TODO c SCHEDULED: 2026-01-01 call Bob", "TODO d `DEADLINE: 2026-01-01`"].map((t) => `- ${t}\n`).join(""));
    const { tasks } = await api("/tasks?path=scratch%2Fdates.md");
    assert.deepEqual(tasks.map((t) => [t.title, t.scheduled, t.deadline]).sort(), [
      ["a", "2026-01-01", "2026-01-02"], ["b", "2026-01-01", "2026-01-02"], ["c call Bob", "2026-01-01", null], ["d `DEADLINE: 2026-01-01`", null, null]]);
    drop("scratch/dates.md");
  });
  await test("GET /tasks: tasks inside code are ignored, tasks after it are not", async () => {
    assert.deepEqual(await titles({ path: "notes/refs.md" }), ["After the bullet fence"]);
  });
  await test("GET /tasks: every filter", async () => {
    assert((await api("/tasks?status=DOING,DONE")).tasks.every((t) => t.status !== "TODO"));
    assert.deepEqual(await titles({ status: "doing" }), ["Review budget"]);
    assert.deepEqual(await titles({ overdue: "true" }), ["Write brief"]);
    assert.deepEqual((await titles({ scheduledBefore: day(-1), path: "projects/launch.md" })).sort(), ["Book venue", "Write brief"]);
    assert.deepEqual(await titles({ deadlineBefore: day(0) }), ["Write brief"]);
    assert.deepEqual(await titles({ tag: "#health" }), ["Journal task #health"]);
    assert.deepEqual(await titles({ folder: "root" }), ["Plain line task"]);
    assert.equal((await titles({ folder: "projects" })).length, 4);
    assert.deepEqual(await titles({ folder: "nowhere" }), []);
  });
  await test("GET /tasks: a bullet's tag reaches its children, not its neighbours", async () => {
    seed("scratch/tags.md", "---\ntags: [paged]\n---\n#prose text\n\n- area #home\n  - TODO child\n- TODO other #work\n");
    const { tasks } = await api("/tasks?path=scratch%2Ftags.md");
    assert.deepEqual(tasks.map((t) => [t.title, t.tags]), [["child", ["home", "paged", "prose"]], ["other #work", ["paged", "prose", "work"]]]);
    assert.deepEqual(await blockTexts("#home status:TODO"), ["child"]);
    drop("scratch/tags.md");
  });
  await test("POST /tasks/toggle: cycles TODO, DOING, DONE, TODO with a commit each time", async () => {
    const file = "projects/launch.md", before = disk(file), line = lineOf(file, "Write brief");
    for (const [from, to] of [["TODO", "DOING"], ["DOING", "DONE"], ["DONE", "TODO"]]) {
      const out = await post("/tasks/toggle", { path: file, line });
      assert.deepEqual([out.previousStatus, out.status, out.task.status], [from, to, to]);
      assert.equal(disk(file), before.replace("- TODO Write brief", `- ${to} Write brief`));
      assertCommit(out.commit, file);
      assert.match(git("show", "-s", "--format=%s", out.commit), new RegExp(`${from} -> ${to}`));
      assert(disk("changes.md").includes("`" + out.commit + "`"), "missing from changes.md");
    }
  });
  await test("POST /tasks/toggle: explicit status, checkbox and plain-line tasks", async () => {
    const line = lineOf("projects/launch.md", "Checkbox task");
    await post("/tasks/toggle", { path: "projects/launch.md", line, status: "DONE" });
    assert(disk("projects/launch.md").includes("- [x] DONE Checkbox task\n"));
    await post("/tasks/toggle", { path: "projects/launch.md", line, status: "TODO" });
    assert(disk("projects/launch.md").includes("- [ ] TODO Checkbox task\n"));
    await post("/tasks/toggle", { path: "index.md", line: 3 });
    assert(disk("index.md").includes("\nDOING Plain line task\n"));
    await post("/tasks/toggle", { path: "index.md", line: 3, status: "TODO" });
  });
  await test("POST /tasks/toggle: a task that moved is 409, wrong lines are 400", async () => {
    seed("scratch/moved.md", "- TODO a\n- TODO b\n");
    await post("/tasks/toggle", { path: "scratch/moved.md", line: 1, rawLine: "- TODO b" }, 409);
    await post("/tasks/toggle", { path: "scratch/moved.md", line: 1, rawLine: "- TODO a" });
    assert.equal(disk("scratch/moved.md"), "- DOING a\n- TODO b\n");
    for (const body of [{ line: 99 }, { line: 0 }, {}, { line: 1, status: "LATER" }]) await post("/tasks/toggle", { path: "scratch/moved.md", ...body }, 400);
    await post("/tasks/toggle", { path: "notes/refs.md", line: lineOf("notes/refs.md", "TODO inside a fence") }, 400);
    await post("/tasks/toggle", { path: "nope.md", line: 1 }, 404);
    drop("scratch/moved.md");
  });
}

async function queryTests() {
  await test("POST /queries/run: shorthand filters", async () => {
    assert.deepEqual(await blockTexts("#career status:TODO"), ["Checkbox task", "Write brief"]);
    assert.deepEqual(await blockTexts("status:DOING,DONE folder:projects"), ["Book venue", "Review budget"]);
    assert.deepEqual(await blockTexts("deadline:overdue"), ["Write brief"]);
    assert.deepEqual(await blockTexts(`deadline:<=${day(5)} -deadline:overdue`), ["Review budget"]);
    assert.deepEqual(await blockTexts(`scheduled:${day(-3)}`), ["Write brief"]);
    assert.deepEqual(await blockTexts("overdue:true"), ["Write brief"]);
    assert.deepEqual(await blockTexts("prop:priority=high folder:projects"), ["Plan the launch", "Review budget"]);
    assert.deepEqual(await blockTexts('path:launch "second step"'), ["Second step #urgent"]);
    assert.deepEqual(await blockTexts("tag:health"), ["Journal task #health"]);
  });
  await test("POST /queries/run: s-expressions agree with the shorthand", async () => {
    for (const [sexp, short] of [
      ["(and #career (task TODO))", "#career status:TODO"],
      ["(and (task DOING DONE) (folder projects))", "status:DOING,DONE folder:projects"],
      ["(and (property priority high) (folder \"projects\"))", "prop:priority=high folder:projects"],
      ["(property :priority \"high\")", "prop:priority=high"],
      [`(and (deadline <= ${day(5)}) (not (deadline overdue)))`, `deadline:<=${day(5)} -deadline:overdue`],
      ["(overdue)", "overdue:true"],
    ]) assert.deepEqual(await blockTexts(sexp), await blockTexts(short), sexp);
    assert.deepEqual(await blockTexts("(and (folder projects) (or (task DONE) (tag urgent)))"), ["Book venue", "Second step #urgent"]);
  });
  await test("POST /queries/run: page properties and result shape", async () => {
    const out = await run("prop:type=project");
    assert.deepEqual(out.notes.map((n) => n.path), ["projects/launch.md"]);
    assert.equal(out.noteCount, 1);
    assert.equal(out.blockCount, out.blocks.length);
    assert.equal(out.today, today);
    const task = (await run("status:DOING")).blocks[0];
    assert.deepEqual([task.path, task.line, task.isTask, task.rawLine], ["projects/launch.md", lineOf("projects/launch.md", "Review budget"), true, "- DOING Review budget"]);
    assert.deepEqual(await run("nothing-matches-this").then((r) => [r.notes, r.blocks]), [[], []]);
  });
  await test("POST /queries/run: syntax errors are 400", async () => {
    for (const bad of ["", "   ", "(and #a", "(and)", "(or)", "(not)", "()", "(bogus x)", "(task)", "(and #a) extra", '"open', "deadline:soon", "(deadline)"]) await run(bad, 400);
    await post("/queries/run", {}, 400);
  });

  const rows = async () => (await api("/queries")).map((q) => [q.id, q.query]);
  await test("Saved queries: create, list and persist in saved-queries.md", async () => {
    assert.deepEqual(await rows(), []);
    const query = `(and #career (task TODO) (text "write: \\"brief\\"") (not (folder templates)))`;
    const out = await post("/queries", { name: "Career: open #1", query, description: "two\nlines" });
    assert.deepEqual([out.query.id, out.query.query, out.query.description], ["career-open-1", query, "two lines"]);
    assertCommit(out.commit, "saved-queries.md");
    assert.deepEqual(await rows(), [["career-open-1", query]]);
    const note = await api("/notes/saved-queries.md");
    assert.equal(note.frontmatter.queries[0].query, query, "query changed on its way through YAML");
    assert(note.body.includes("## Career: open #1"));
  });
  await test("Saved queries: same name updates, a look-alike name does not overwrite", async () => {
    await post("/queries", { name: "career: OPEN #1", query: "status:TODO" });
    assert.deepEqual(await rows(), [["career-open-1", "status:TODO"]]);
    await post("/queries", { name: "Career open 1", query: "status:DONE" });
    await post("/queries", { name: "日本", query: "#a" });
    await post("/queries", { name: "中文", query: "#b" });
    await post("/queries", { id: "career-open-1", name: "Renamed", query: "status:DOING" });
    assert.deepEqual(await rows(), [["career-open-1", "status:DOING"], ["career-open-1-2", "status:DONE"], ["untitled", "#a"], ["untitled-2", "#b"]]);
  });
  await test("Saved queries: run one as stored, and keep them out of results", async () => {
    const saved = (await api("/queries")).find((q) => q.name === "Renamed");
    assert.deepEqual(await blockTexts(saved.query), ["Review budget"]);
    assert(!(await run("path:saved")).notes.some((n) => n.path === "saved-queries.md"));
  });
  await test("Saved queries: invalid syntax is refused and not stored", async () => {
    const before = disk("saved-queries.md");
    await post("/queries", { name: "bad", query: "(and #a" }, 400);
    await post("/queries", { name: "bad" }, 400);
    assert.equal(disk("saved-queries.md"), before);
  });
  await test("Saved queries: lists hand-edited in standard YAML are not wiped", async () => {
    const before = disk("saved-queries.md");
    seed("saved-queries.md", "---\nqueries:\n- id: mine\n  name: Mine\n  query: status:TODO\n---\n");
    await post("/queries", { name: "Second", query: "#b" });
    assert.deepEqual((await rows()).map(([id]) => id), ["mine", "second"]);
    seed("saved-queries.md", before);
  });
  await test("Saved queries: concurrent saves are all kept", async () => {
    const names = Array.from({ length: 6 }, (_, i) => "race " + i);
    await Promise.all(names.map((name) => post("/queries", { name, query: "#x" })));
    const list = (await api("/queries")).map((q) => q.name);
    assert.deepEqual(names.filter((n) => !list.includes(n)), []);
  });
  await test("DELETE /queries/{id}: removes one, commits, then 404", async () => {
    const before = (await rows()).length;
    const out = await api("/queries/career-open-1", { method: "DELETE" });
    assert.equal(out.deleted, "career-open-1");
    assert.equal(out.queries.length, before - 1);
    assertCommit(out.commit, "saved-queries.md");
    assert(!(await rows()).some(([id]) => id === "career-open-1"));
    await api("/queries/career-open-1", { method: "DELETE", status: 404 });
  });
}

async function mcpTests() {
  await test("MCP tools/list: the three tools with their schemas", async () => {
    const { tools } = await rpc("tools/list", {});
    const schema = (name) => tools.find((t) => t.name === name)?.inputSchema;
    assert.deepEqual(schema("query_notes")?.required, ["query"]);
    assert.deepEqual(Object.keys(schema("list_tasks")?.properties || {}).sort(), ["deadlineBefore", "folder", "overdue", "scheduledBefore", "status", "tag"]);
    assert.deepEqual(schema("get_block_ref")?.required, ["uuid"]);
  });
  await test("MCP query_notes: same answer as REST, errors reported", async () => {
    for (const query of ["#career status:TODO", "(and #career (task TODO))"]) assert.deepEqual(await tool("query_notes", { query }), await run(query));
    assert.match(await toolError("query_notes", { query: "(and #a" }), /Unclosed/);
    assert.match(await toolError("query_notes", {}), /required/);
  });
  await test("MCP list_tasks: same answer as REST for each filter", async () => {
    for (const args of [{}, { status: "TODO" }, { overdue: true }, { tag: "career" }, { folder: "projects" }, { scheduledBefore: today }, { deadlineBefore: today }]) {
      assert.deepEqual(await tool("list_tasks", args), await api("/tasks?" + new URLSearchParams(args)));
    }
    assert.deepEqual((await tool("list_tasks", { overdue: true })).tasks.map((t) => t.title), ["Write brief"]);
  });
  await test("MCP get_block_ref: by any form, with nested children, or an error", async () => {
    for (const uuid of [ID_PLAN, `((${ID_PLAN}))`, `{{embed ((${ID_PLAN}))}}`]) {
      const hit = await tool("get_block_ref", { uuid });
      assert.deepEqual([hit.text, hit.children[0].children[0].text, hit.properties.priority], ["Plan the launch", "Deep step", "high"]);
      assert(hit.backlinks.length >= 2);
    }
    assert.equal((await tool("get_block_ref", { uuid: "^obsid-1" })).text, "Obsidian block");
    assert.match(await toolError("get_block_ref", { uuid: "missing-id" }), /not found/);
    assert.match(await toolError("get_block_ref", { uuid: "../../x" }), /Invalid/);
  });
  await test("MCP get_block_ref: includeChildren false leaves the children out", async () => {
    const hit = await tool("get_block_ref", { uuid: ID_PLAN, includeChildren: false });
    assert.equal(hit.text, "Plan the launch");
    assert(!hit.children?.length, "children were returned");
  });
}

async function safetyTests() {
  await test("Path traversal: every path-taking route refuses to leave the vault", async () => {
    fs.symlinkSync(path.join(scratch, "outside.md"), path.join(vault, "linked.md"));
    const head = git("rev-parse", "HEAD"), outside = fs.readFileSync(path.join(scratch, "outside.md"), "utf8");
    for (const bad of ["../outside.md", "notes/../../outside.md", "/etc/passwd", ".git/config", ".obsidian/x.md", "a\\..\\x.md", "linked.md", path.join(scratch, "outside.md")]) {
      await api("/outliner/note/" + enc(bad), { status: 400 });
      await put("/outliner/note/" + enc(bad), { sections: [] }, 400);
      await api("/properties/" + enc(bad), { status: 400 });
      await put("/properties/" + enc(bad), { frontmatter: { a: "b" } }, 400);
      await api("/tasks?path=" + enc(bad), { status: 400 });
      await post("/outliner/ensure-id", { path: bad, line: 1 }, 400);
      await post("/tasks/toggle", { path: bad, line: 1 }, 400);
    }
    for (const route of ["/tasks", "/properties", "/outliner/ref/outside-canary"]) {
      const text = await (await fetch(base + "/api/v1" + route)).text();
      assert(!text.includes("outside.md") && !text.includes("- TODO outside-canary"), route + " read a file outside the vault");
    }
    fs.rmSync(path.join(vault, "linked.md"));
    assert.equal(fs.readFileSync(path.join(scratch, "outside.md"), "utf8"), outside);
    assert.equal(git("rev-parse", "HEAD"), head);
  });
  await test("Private keys are refused by the outliner too", async () => {
    seed("scratch/secret.md", "- a\n");
    const note = await outline("scratch/secret.md");
    blocksOf(note)[0].text = "-----BEGIN " + "PRIVATE KEY-----";
    await put("/outliner/note/scratch%2Fsecret.md", { sections: note.sections }, 400);
    assert.equal(disk("scratch/secret.md"), "- a\n");
  });
  await test("UI script is served, parses, and adds no whiteboard or journal home", async () => {
    const html = await (await fetch(base + "/")).text();
    assert(html.includes('<script src="/assets/outliner-ui.js"></script>'));
    const res = await fetch(base + "/assets/outliner-ui.js");
    assert.match(res.headers.get("content-type"), /javascript/);
    const js = await res.text();
    execFileSync(process.execPath, ["--check", "-"], { input: js, stdio: ["pipe", "ignore", "pipe"] });
    assert.deepEqual([...js.matchAll(/registerView\("(\w+)"/g)].map((m) => m[1]), ["outliner", "tasks", "queries"]);
    const nav = [...new Set([...html.matchAll(/data-nav="(\w+)"/g)].map((m) => m[1]))].sort();
    assert.deepEqual(nav, ["changes", "graph", "meetings", "notes", "organizer", "outliner", "people", "queries", "search", "tasks", "today"]);
    assert.doesNotMatch(html + js, /whiteboard|excalidraw|tldraw/i);
    const dock = html.match(/<nav class="dock[\s\S]*?<\/nav>/)[0];
    assert.equal(dock.match(/<a /g).length, 5, "the phone dock has five columns");
  });
  await test("OpenAPI documents every new route", async () => {
    const { paths } = await api("/openapi.json");
    for (const [route, methods] of Object.entries({
      "/outliner/note/{path}": ["get", "put"], "/outliner/ref/{id}": ["get"], "/outliner/embed/{id}": ["get"], "/outliner/ensure-id": ["post"],
      "/properties": ["get"], "/properties/{path}": ["get", "put"], "/tasks": ["get"], "/tasks/toggle": ["post"],
      "/queries": ["get", "post"], "/queries/run": ["post"], "/queries/{id}": ["delete"],
    })) for (const m of methods) assert(paths["/api/v1" + route]?.[m]?.operationId, `${m} ${route} missing`);
  });
}

try {
  await start();
  for (const suite of [outlinerTests, idTests, propertyTests, taskTests, queryTests, mcpTests, safetyTests]) {
    await suite();
    // Leave each group the same task counts by dropping its scratch notes.
    drop("scratch");
  }
  await test("Clean shutdown on SIGTERM, ports released", async () => {
    server.kill("SIGTERM");
    const end = await Promise.race([exited, delay(8000, null, { ref: false })]);
    assert.deepEqual(end, { code: 0, signal: null }, "server did not exit cleanly: " + log.slice(-300));
    await assert.rejects(fetch(base + "/health"));
  });
} catch (err) {
  failures.push("Runner");
  console.log("FAIL Runner\n     " + (err.stack || err));
} finally {
  cleanup();
  const total = passed + failures.length;
  console.log(`\n${failures.length ? "FAIL" : "PASS"}: ${passed} passed, ${failures.length} failed, ${total} total`);
  if (failures.length) console.log("Failed: " + failures.join("; "));
  process.exitCode = failures.length ? 1 : 0;
}
