// node tests/test-organizer.mjs              (all suites, about 40 s)
// node tests/test-organizer.mjs main|edge|auto  (one suite; set BRAIN_PORT and SB_PORT to run several at once)
// End-to-end organizer tests on a disposable Git vault. Never touches the real vault, port 8785 or an AI CLI.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";

const app = path.dirname(import.meta.dirname);
const PORT = process.env.BRAIN_PORT || "8795";
const SB_PORT = process.env.SB_PORT || "8796";
assert(![PORT, SB_PORT].some((p) => ["8785", "8786", "8780", "8791"].includes(p)), "refusing to use a live port");
const base = "http://127.0.0.1:" + PORT;

const results = [];
async function test(name, run) {
  try {
    const detail = await run();
    results.push(true);
    console.log(`PASS ${name}${detail ? " - " + detail : ""}`);
  } catch (err) {
    results.push(false);
    console.log(`FAIL ${name} - ${String(err.message).replace(/\s+/g, " ").slice(0, 600)}`);
  }
}

// ---------- 50 synthetic imports: five unrelated subjects, ten notes each ----------
const TOPICS = {
  beekeeping: {
    words: ["beekeeping", "hive", "honey", "queen", "brood", "nectar", "apiary", "swarm", "pollen", "frames"],
    titles: ["Spring hive inspection", "Finding the queen", "Honey harvest log", "Swarm prevention", "Brood frame patterns",
      "Winter apiary checks", "Pollen patties", "Nectar flow calendar", "Beekeeping gear", "Splitting a hive"],
  },
  sourdough: {
    words: ["sourdough", "starter", "flour", "levain", "crumb", "dough", "oven", "loaf", "hydration", "proofing"],
    titles: ["Feeding the starter", "Rye levain ratios", "Open crumb experiments", "Dutch oven loaf", "Cold proofing dough",
      "Sourdough hydration table", "Whole wheat flour blend", "Shaping a loaf", "Sourdough discard crackers", "Oven steam tricks"],
  },
  astronomy: {
    words: ["astronomy", "telescope", "nebula", "galaxy", "eyepiece", "constellation", "orbit", "saturn", "lunar", "aperture"],
    titles: ["Orion nebula sketch", "Choosing a telescope", "Eyepiece comparison", "Saturn opposition", "Lunar craters tour",
      "Andromeda galaxy session", "Constellation practice", "Aperture and seeing", "Astronomy club night", "Comet orbit basics"],
  },
  cycling: {
    words: ["cycling", "bicycle", "derailleur", "cassette", "pedal", "chain", "saddle", "tire", "gravel", "cadence"],
    titles: ["Derailleur indexing", "Gravel tire pressure", "Chain wear check", "Saddle height fit", "Cassette swap",
      "Cadence drills", "Bicycle packing list", "Pedal bearing service", "Cycling route scouting", "Tubeless tire setup"],
  },
  pottery: {
    words: ["pottery", "clay", "glaze", "kiln", "wheel", "stoneware", "bisque", "porcelain", "trimming", "ceramic"],
    titles: ["Centering clay", "Celadon glaze tests", "Kiln firing schedule", "Bisque cracks", "Trimming a bowl",
      "Porcelain shrinkage", "Stoneware mug handles", "Pottery wheel cleanup", "Ceramic decals", "Reclaiming clay"],
  },
};
const PRESETS = ["school", "career", "alpha", "beta", "work", "personal", "health", "finance", "family", "projects"];
const seeds = [];
for (const [topic, { words, titles }] of Object.entries(TOPICS)) {
  titles.forEach((title, i) => {
    const id = `marker${topic}${i}end`;
    const w = (n) => words[(i + n) % words.length];
    const body = `Observed ${w(1)} and ${w(2)} closely, then compared ${w(3)} against ${w(4)}.\n\n` +
      `- ${words[0]}: ${w(5)} with ${w(6)}\n- ${w(7)} before ${w(8)}\n\nReference ${id}.\n`;
    // Vary the shapes real imports arrive in.
    const front = i % 5 === 0 ? `---\ntags: [${words[0]}]\nCreated time: 2024-03-0${i % 9 + 1}\n---\n`
      : i % 5 === 1 ? `---\nsource: export\nsummary: |\n  first line\n  second line\n# a comment\n---\n` : "";
    const name = i % 5 === 2 ? title : title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const heading = i % 5 === 3 ? "" : `# ${title}\n\n`;
    seeds.push({ topic, id, front, path: `inbox/imports/${name}.md`, content: front + heading + body, body });
  });
}
const topicOf = (text) => seeds.find((s) => text.includes(s.id))?.topic;
const PINNED = {
  "inbox/index.md": "# Inbox\n\nPinned landing page.\n",
  "inbox/meeting-action-items.md": "# Meeting action items\n\n- [ ] Pinned list\n",
};

// ---------- vault and server ----------
let scratch, vault, server, exited, log = "";
const git = (...args) => execFileSync("git", args, {
  cwd: vault, env: { PATH: process.env.PATH, HOME: scratch }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trimEnd();
const abs = (rel) => path.join(vault, rel);
const has = (rel) => fs.existsSync(abs(rel));
const read = (rel) => fs.readFileSync(abs(rel), "utf8");
function write(rel, content) {
  fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
  fs.writeFileSync(abs(rel), content);
}
const mdFiles = () => fs.readdirSync(vault, { recursive: true }).filter((f) => f.endsWith(".md") && !f.startsWith(".git")).sort();
const snapshot = () => Object.fromEntries(mdFiles().map((f) => [f, read(f)]));

function makeVault(files) {
  vault = fs.mkdtempSync(path.join(scratch, "vault-"));
  for (const [rel, content] of Object.entries(files)) write(rel, content);
  git("init", "-q");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Seed test vault");
}

async function start(env = {}) {
  assert(!server);
  assert(!await fetch(base + "/health").then(() => true, () => false), `port ${PORT} is already in use`);
  log = "";
  server = spawn(process.execPath, [path.join(app, "server.mjs")], {
    detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: scratch, BRAIN_PORT: PORT, SB_PORT, BRAIN_BIND_HOSTS: "127.0.0.1",
      BRAIN_VAULT_DIR: vault, SB_DATA: path.join(scratch, "sb-data"), SB_BIN: path.join(scratch, "sb-stub"),
      BRAIN_ORGANIZER_AUTO: "0", BRAIN_ORGANIZER_CLI: "none", ...env,
    },
  });
  for (const s of [server.stdout, server.stderr]) s.on("data", (d) => { log += d; });
  exited = new Promise((resolve) => server.once("close", resolve));
  for (let i = 0; i < 100; i++) {
    if (await fetch(base + "/health").then((r) => r.ok, () => false)) return;
    await delay(100);
  }
  throw new Error("server did not start: " + log.slice(-400));
}

function signal(name) {
  try { if (server?.pid) process.kill(-server.pid, name); } catch (err) { if (err.code !== "ESRCH") throw err; }
}

async function stop() {
  if (!server) return null;
  const child = server;
  child.kill("SIGTERM");
  const timer = setTimeout(() => signal("SIGKILL"), 5000);
  await exited;
  clearTimeout(timer);
  signal("SIGKILL");
  server = undefined;
  return child.signalCode;
}

process.on("exit", () => {
  signal("SIGKILL");
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
});
for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.once(name, () => process.exit(code));

async function api(route, body, { status = 200, method } = {}) {
  const res = await fetch(base + "/api/v1" + route, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  });
  const out = await res.json();
  assert.equal(res.status, status, `${route} returned ${res.status}: ${JSON.stringify(out).slice(0, 200)}`);
  return out;
}
const run = (body) => api("/organizer/run", { mode: "heuristic", dryRun: false, ...body });
const undo = (sha) => api(`/changes/${sha}/undo`, {});
async function mcp(name, args = {}) {
  const res = await fetch(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  const { result, error } = await res.json();
  assert(!error && !result.isError, "MCP error: " + JSON.stringify(error ?? result));
  return JSON.parse(result.content[0].text);
}
async function until(check, what, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await delay(100)) if (check()) return;
  throw new Error("timed out waiting for " + what);
}

// Every seeded body must exist exactly once, and no commit may remove a path without adding one.
function assertNothingLost(expected = seeds) {
  const all = Object.values(snapshot());
  for (const s of expected) {
    assert.equal(all.filter((t) => t.includes(s.body)).length, 1, `${s.path} should exist exactly once`);
  }
  for (const block of git("log", "--no-renames", "--name-status", "--pretty=format:@%h").split("@").filter(Boolean)) {
    const count = (letter) => block.split("\n").filter((l) => l.startsWith(letter + "\t")).length;
    assert(count("D") <= count("A"), "commit deleted a file: " + block.slice(0, 200));
  }
  return `${expected.length} notes intact, 0 deleted`;
}

// ---------- tests ----------
async function mainSuite() {
  makeVault({ ...PINNED, ...Object.fromEntries(seeds.map((s) => [s.path, s.content])) });
  await start();
  let plan, batch;

  await test("Seed", async () => {
    assert.equal(seeds.length, 50);
    const s = await api("/organizer/status");
    assert.equal(s.pendingInboxCount, 50);
    assert(!s.pendingInbox.some((n) => n.path in PINNED), "pinned note queued");
    assert.deepEqual([s.autoEnabled, s.running, s.paused, s.groups.length], [false, false, false, 0]);
    return "50 imports pending, 2 pinned notes ignored, auto off";
  });

  await test("Dry run of 50 notes", async () => {
    const before = snapshot(), head = git("rev-parse", "HEAD");
    plan = await run({ dryRun: true, limit: 50 });
    assert.deepEqual([plan.dryRun, plan.engineUsed, plan.processed, plan.moves.length], [true, "heuristic", 50, 50]);
    assert.deepEqual(snapshot(), before, "dry run changed files");
    assert.equal(git("rev-parse", "HEAD"), head, "dry run committed");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(new Set(plan.moves.map((m) => m.to.toLowerCase())).size, 50, "destinations collide");
    assert(plan.moves.every((m) => m.tags.length > 0), "a note has no suggested tags");
    const linked = plan.moves.filter((m) => m.links.length).length;
    assert(linked >= 25, `only ${linked} notes have suggested links`);
    return `0 files moved, 0 deleted, tags on 50, links on ${linked}`;
  });

  await test("Groups are organic", async () => {
    const groups = Map.groupBy(plan.moves, (m) => m.group);
    assert(groups.size >= 4 && groups.size <= 15, `${groups.size} groups: ${[...groups.keys()]}`);
    assert.deepEqual([...groups.keys()].sort(), [...plan.groupsCreated].sort());
    let pure = 0;
    for (const [group, moves] of groups) {
      assert(!PRESETS.includes(group), "preset group: " + group);
      const texts = moves.map((m) => read(m.from).toLowerCase());
      for (const word of group.split("-")) {
        assert(texts.filter((t) => t.includes(word)).length >= texts.length / 2, `${group} does not describe its ${texts.length} notes`);
      }
      const topics = Object.values(Object.groupBy(texts, topicOf)).map((t) => t.length);
      pure += Math.max(...topics);
    }
    assert(pure >= 45, `only ${pure}/50 notes grouped with their own subject`);
    const source = fs.readFileSync(path.join(app, "organizer.mjs"), "utf8");
    assert(!/alpha|beta|["'`](?:school|career)["'`]/i.test(source), "hardcoded group name in organizer.mjs");
    return `${groups.size} groups from content (${[...groups.keys()].join(", ")}), ${pure}/50 with their own subject`;
  });

  await test("No delete call in the organizer", () => {
    const source = fs.readFileSync(path.join(app, "organizer.mjs"), "utf8");
    assert.deepEqual(source.match(/\b(?:unlink|rm|rmdir|truncate|rename|writeFile)(?:Sync)?\([^,)\n]*/g), ["writeFileSync(STATE_FILE"]);
    return "only its own state file is written directly, notes go through the vault queue";
  });

  await test("Real batch of 10", async () => {
    const count = mdFiles().length;
    batch = await run({ limit: 10 });
    assert.deepEqual([batch.processed, batch.moves.length, batch.skipped.length], [10, 10, 0]);
    for (const m of batch.moves) {
      assert(m.from.startsWith("inbox/imports/") && !has(m.from) && has(m.to), `${m.from} not moved`);
      assert.equal(m.to.split("/")[0], m.group);
      assert.match(git("log", "-1", "--pretty=%s", m.commitSha), /^\[Organizer\] move /);
      const { tags } = await api("/notes/" + encodeURIComponent(m.to));
      assert(m.tags.every((t) => tags.includes(t)), `${m.to} lacks its tags`);
    }
    const groups = new Set(batch.moves.map((m) => m.group));
    assert.equal(mdFiles().length, count + groups.size + 1, "expected only the group indexes and changes.md to be new");
    assert.equal((await api("/organizer/status")).pendingInboxCount, 40);
    assert.equal(git("status", "--porcelain"), "");
    return `10 moved into ${groups.size} groups. ${assertNothingLost()}`;
  });

  await test("Group indexes", async () => {
    for (const group of new Set(batch.moves.map((m) => m.group))) {
      const { outgoing } = await api("/links/" + encodeURIComponent(group + "/index.md"));
      assert.deepEqual(outgoing.map((l) => l.resolved).sort(), batch.moves.filter((m) => m.group === group).map((m) => m.to).sort());
    }
    return "each index.md links to exactly the notes in its folder";
  });

  await test("Added links resolve", async () => {
    let total = 0;
    for (const m of batch.moves) {
      const { outgoing, unresolved } = await api("/links/" + encodeURIComponent(m.to));
      assert.deepEqual(unresolved, [], m.to + " has a broken link");
      total += outgoing.length;
    }
    assert(total > 0, "no links were added");
    return `${total} links, 0 unresolved`;
  });

  await test("Undo a move and every enrichment", async () => {
    // The first move of the batch: nine later moves have touched the log since.
    const m = batch.moves[0];
    const out = await undo(git("rev-parse", m.commitSha));
    assert(out.ok && has(m.from) && !has(m.to), "move not undone");
    const { outgoing } = await api("/links/" + encodeURIComponent(m.group + "/index.md"));
    assert(!outgoing.some((l) => l.resolved === m.from || l.resolved === m.to), "index still lists the undone note");
    const s = await api("/organizer/status");
    assert.equal(s.history.find((h) => h.commitSha === m.commitSha).undone, true);
    assert.equal(s.pendingInboxCount, 41);
    for (const x of batch.moves) {
      await undo(x.enrichCommitSha);
      const now = read(x === m ? x.from : x.to), { content } = seeds.find((s) => s.path === x.from);
      assert.equal(now, content, x.from + " original text not restored");
    }
    return "full SHA accepted, index refreshed, original bytes of all 10 restored. " + assertNothingLost();
  });

  await test("Undo every other move in batch order", async () => {
    for (const m of batch.moves.slice(1)) {
      await undo(m.commitSha);
      assert(has(m.from) && !has(m.to), `${m.to} not undone`);
    }
    assert.equal((await api("/organizer/status")).pendingInboxCount, 50);
    return "9 undone oldest first. " + assertNothingLost();
  });

  await test("Pause, resume, status", async () => {
    const paused = await api("/organizer/pause", {});
    assert(paused.ok && paused.paused && (await api("/organizer/status")).paused);
    await stop();
    await start();
    const s = await api("/organizer/status");
    assert(s.paused, "pause lost on restart");
    assert(s.history.length === 10 && s.history.every((h) => h.undone), "undone moves lost on restart");
    const resumed = await api("/organizer/resume", {});
    assert(resumed.ok && !resumed.paused && !(await api("/organizer/status")).paused);
    return "pause and undo history survive a restart";
  });

  await test("MCP organize_inbox", async () => {
    const head = git("rev-parse", "HEAD");
    const dry = await mcp("organize_inbox", { dryRun: true, limit: 50, mode: "heuristic" });
    assert.deepEqual([dry.dryRun, dry.processed, git("rev-parse", "HEAD")], [true, 50, head]);
    const real = await mcp("organize_inbox", { limit: 5, mode: "heuristic", agent: "Connector" });
    assert.equal(real.processed, 5);
    assert.equal(git("log", "-1", "--pretty=%an", real.moves[0].commitSha), "Connector (Agent)");
    const back = await mcp("undo_change", { hash: real.moves[0].commitSha });
    assert(back.ok && has(real.moves[0].from));
    return "dry run, attributed real run and undo_change";
  });

  await test("Drain the inbox", async () => {
    const out = await run({ limit: 200 });
    assert.equal(out.skipped.length, 0);
    assert.equal((await api("/organizer/status")).pendingInboxCount, 0);
    for (const [rel, content] of Object.entries(PINNED)) assert.equal(read(rel), content, rel + " changed");
    assert.equal((await run({})).processed, 0);
    return `${out.processed} moved, pinned notes untouched. ${assertNothingLost()}`;
  });

  await test("Imported frontmatter survives", () => {
    const notes = Object.values(snapshot());
    let checked = 0;
    for (const seed of seeds) {
      const now = notes.find((n) => n.includes(seed.body));
      for (const line of seed.front.split("\n").filter((l) => l && !l.startsWith("tags"))) {
        assert(now.includes(line + "\n"), `${seed.path} lost ${line}`);
        checked++;
      }
    }
    assert(checked >= 90);
    return `${checked} lines kept, including keys with spaces, block text and comments`;
  });

  await test("Input validation", async () => {
    for (const body of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 }, { limit: "x" }, { mode: "rm" }]) {
      await api("/organizer/run", { dryRun: true, ...body }, { status: 400 });
    }
    return "5 bad requests rejected";
  });

  await test("Clean shutdown", async () => {
    assert.equal(await stop(), null, "server had to be killed");
    return "exits on SIGTERM";
  });
}

async function edgeSuite() {
  makeVault({
    ...PINNED,
    "astronomy/index.md": "# My hub\n\nHandwritten intro.\n",
    "astronomy/nebula.md": "---\ntags: [astronomy]\n---\n# Nebula\n\ntelescope nebula galaxy\n",
  });
  await start();

  await test("Handwritten index is kept", async () => {
    write("inbox/imports/galaxy.md", "---\ntags: [astronomy]\n---\n# Galaxy\n\ntelescope nebula galaxy\n");
    const { moves } = await run({});
    assert.equal(moves[0].group, "astronomy", "existing group not reused");
    assert(read("astronomy/index.md").startsWith("# My hub\n\nHandwritten intro.\n"));
    assert(read("astronomy/index.md").includes("[[galaxy]]"));
    return "list added below the user's own text";
  });

  await test("A note called Index is not overwritten", async () => {
    write("inbox/imports/index.md", "# Index\n\nprecious kubernetes cluster text\n");
    const { moves } = await run({});
    assert(!/\/index\.md$/i.test(moves[0].to) && read(moves[0].to).includes("precious kubernetes"));
    return "stored as " + moves[0].to;
  });

  await test("One refused note does not block a batch", async () => {
    write("inbox/a-key.md", "# Key\n\n-----BEGIN " + "PRIVATE KEY-----\n");
    write("inbox/bicycle.md", "# Bicycle derailleur\n\nbicycle derailleur gears\n");
    const { moves, skipped } = await run({});
    assert.deepEqual([moves.map((m) => m.from), skipped.map((s) => s.path)], [["inbox/bicycle.md"], ["inbox/a-key.md"]]);
    assert(has("inbox/a-key.md") && has(moves[0].group + "/index.md"));
    return "skipped note reported and left in place";
  });

  await test("Hostile names and titles stay inside the vault", async () => {
    write("inbox/imports/x.md", "---\ntitle: ../../../outside\ntags: [../../etc]\n---\nwalrus walrus tusk\n");
    write("inbox/imports/日本.md", "漢字だけ\n");
    write("inbox/imports/draft.md", "---\ntitle: true\n---\n]] | [[evil\n");
    write("inbox/imports/note.md", `# ${"verylongword ".repeat(60)}\n`);
    const { moves, skipped } = await run({ limit: 200 });
    assert.deepEqual(skipped.map((s) => s.path), ["inbox/a-key.md"]);
    assert.equal(moves.length, 4);
    for (const m of moves) assert(/^[a-z0-9-]+\/[^/]+\.md$/.test(m.to) && path.dirname(path.dirname(abs(m.to))) === vault, m.to);
    assert(moves.some((m) => m.to.endsWith("/日本.md")), "non-Latin file name lost");
    assert.deepEqual(fs.readdirSync(scratch).filter((f) => f.endsWith(".md")), []);
    return "4 moved safely";
  });

  await test("Undo after shared notes changed", async () => {
    // Created through the API so the log holds adjacent rows, plus two links on one line.
    for (const n of ["one", "two", "three"]) await api("/notes", { path: `inbox/Pan ${n}.md`, content: `# Skillet ${n}\n\nskillet seasoning iron ${n}\n` });
    const hub = "# Hub\n\n[[inbox/Pan one]] and [[inbox/Pan two]] and [[inbox/Pan three]]\n";
    await api("/notes", { path: "hub.md", content: hub });
    const { moves } = await run({ limit: 200 });
    assert.equal(moves.length, 3);
    for (const m of moves) {
      await undo(m.commitSha);
      assert(has(m.from) && !has(m.to), m.to + " not undone");
    }
    const { unresolved, outgoing } = await api("/links/hub.md");
    assert.deepEqual([unresolved.length, outgoing.map((l) => l.resolved).sort()], [0, moves.map((m) => m.from).sort()]);
    assert.equal(git("status", "--porcelain"), "");
    return "3 undone oldest first, shared links still resolve";
  });

  await test("Concurrent writes during a run", async () => {
    write("inbox/imports/loom.md", "# Loom weaving\n\nloom weaving warp weft\n");
    write("inbox/imports/warp.md", "# Warp threads\n\nloom weaving warp weft\n");
    const appended = Array.from({ length: 8 }, (_, i) => api("/notes/scratch.md/append", { text: "line " + i }));
    const [first, second] = await Promise.allSettled([run({ limit: 200 }), run({ limit: 200 })]);
    await Promise.all(appended);
    assert.deepEqual([first.status, second.status].sort(), ["fulfilled", "rejected"], "overlapping runs must not both start");
    assert.equal(read("scratch.md").trim().split("\n").length, 8);
    assert.equal(git("status", "--porcelain"), "");
    return "second run refused, 8 parallel appends kept";
  });

  await test("Organizer UI escapes note data", async () => {
    const evil = `<img src=x onerror=alert(1)>"'`;
    const page = fs.readFileSync(path.join(app, "index.html"), "utf8");
    const pick = (name) => page.match(new RegExp(`^const ${name} = .*$`, "m"))[0];
    const context = vm.createContext({ window: {}, encodeURIComponent });
    vm.runInContext(["esc", "plural"].map(pick).join("\n") + "\nthis.B = { esc, plural };", context);
    let html = "", click;
    const host = {};
    const item = { path: evil, from: evil, to: evil, title: evil, group: evil, folder: evil, commitSha: evil, tags: [evil], links: [evil], noteCount: 1 };
    context.window.BrainApp = {
      ...context.B, nice: (t) => t, ago: () => "now", noteHref: (p) => "#/note/" + p, toast() {}, fail(err) { throw err; },
      emptyState: () => "",
      api: async (route) => route === "organizer/status"
        ? { pendingInbox: [item], pendingInboxCount: 1, groups: [item], history: [item, { ...item, undone: true }], lastRun: null }
        : { processed: 1, engineUsed: evil, groupsCreated: [evil], moves: [item] },
      el: (markup) => { html = markup; return { querySelectorAll: () => [], querySelector: () => host, addEventListener: (_, fn) => { click = fn; } }; },
    };
    vm.runInContext(fs.readFileSync(path.join(app, "organizer-ui.js"), "utf8"), context);
    await context.window.BrainOrganizer.renderView();
    await click({ target: { closest: (sel) => sel === "[data-dry-run]" ? {} : null } });
    for (const markup of [html, host.innerHTML]) assert(markup.includes("&lt;img") && !markup.includes("<img"), "unescaped note data");
    return "status, groups, history and dry run";
  });

  await test("REST surface", async () => {
    const { paths } = await api("/openapi.json");
    for (const p of ["status", "run", "pause", "resume"]) assert(paths["/api/v1/organizer/" + p], p + " undocumented");
    const asset = await fetch(base + "/assets/organizer-ui.js");
    assert.equal(asset.status, 200);
    return "4 routes documented, UI script served";
  });
  await stop();

  // Stand-ins for the claude CLI, so no real model is ever called.
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(bin);
  const stub = (body) => fs.writeFileSync(path.join(bin, "claude"), `#!${process.execPath}\n${body}`, { mode: 0o755 });
  await start({ BRAIN_ORGANIZER_CLI: "claude", PATH: bin + ":" + process.env.PATH });

  await test("Crashing CLI falls back", async () => {
    stub("process.exit(3);");
    // Far larger than a pipe buffer, so the prompt is still being written when the CLI exits.
    for (let i = 0; i < 150; i++) write(`inbox/imports/quilt-${i}.md`, `# Quilt block ${i}\n\n${"quilt fabric stitch ".repeat(30)}\n`);
    const out = await api("/organizer/run", { mode: "auto", dryRun: true, limit: 200 });
    assert.equal(out.engineUsed, "heuristic");
    assert.match(out.fallbackReason, /exited 3/);
    await api("/organizer/run", { mode: "cli", dryRun: true }, { status: 400 });
    assert((await api("/health")).ok, "server died");
    return "server survives, heuristic used, cli mode reports the error";
  });

  await test("Hostile CLI plan is contained", async () => {
    const names = ["../../etc", "inbox", "", null, "Templates", "x".repeat(400)];
    stub(`let s = ""; process.stdin.on("data", (d) => s += d).on("end", () => {
      const names = ${JSON.stringify(names)};
      const plan = JSON.parse(s).inboxNotes.map((n, i) => ({ from: n.from, group: names[i % 6], slug: i % 2 ? "index" : "../" + "y".repeat(400), tags: ["<b>", null, "123"], links: ["/etc/passwd", "nope"] }));
      console.log(JSON.stringify({ plan: [null, { from: "../outside.md", group: "x" }, ...plan] }));
    });`);
    const out = await api("/organizer/run", { mode: "cli", limit: 12 });
    assert.deepEqual([out.engineUsed, out.processed + out.skipped.length], ["claude", 12]);
    for (const m of out.moves) {
      assert(/^[a-z0-9-]{1,36}\/[^/]{1,90}\.md$/.test(m.to) && !/\/index\.md$/.test(m.to), m.to);
      assert(!["inbox", "templates", "untitled"].includes(m.group), m.group);
      assert(has(m.to));
    }
    return `${out.processed} notes moved to safe paths`;
  });
  await stop();
}

async function autoSuite() {
  const fast = { BRAIN_ORGANIZER_DEBOUNCE_MS: "700", BRAIN_ORGANIZER_COOLDOWN_MS: "1500", BRAIN_ORGANIZER_BATCH_LIMIT: "3" };
  const commits = () => git("log", "--pretty=%s").split("\n").filter((s) => /\] move /.test(s)).length;
  const imports = (from, to) => seeds.slice(from, to).forEach((s) => write(s.path, s.content));
  makeVault({ "seed.md": "# Seed\n" });

  await start({ ...fast, BRAIN_ORGANIZER_AUTO: "0" });
  await test("BRAIN_ORGANIZER_AUTO=0", async () => {
    await api("/notes", { path: "inbox/imports/pump.md", content: "# Pump\n\nwell pump pressure\n" });
    await delay(2500);
    assert(has("inbox/imports/pump.md") && commits() === 0);
    return "inbox left alone after a write";
  });
  await stop();
  await start({ ...fast, BRAIN_ORGANIZER_AUTO: "1" });

  await test("Pinned notes never trigger a run", async () => {
    await api("/organizer/pause", {});
    for (const [rel, content] of Object.entries(PINNED)) write(rel, content);
    await delay(500);
    await api("/organizer/resume", {});
    await until(() => !has("inbox/imports/pump.md"), "the backlog after resume");
    await delay(1000);
    const { lastRun } = await api("/organizer/status");
    for (const [rel, content] of Object.entries(PINNED)) await api("/notes/" + encodeURIComponent(rel), { content: content + "\n" }, { method: "PUT" });
    await delay(3000);
    assert.equal((await api("/organizer/status")).lastRun.at, lastRun.at);
    for (const rel of Object.keys(PINNED)) assert(has(rel));
    return "no run after both were edited";
  });

  await test("Watcher batches nested imports", async () => {
    const before = commits(), started = Date.now();
    imports(0, 7);
    await delay(300);
    assert.equal(commits(), before, "did not wait for the debounce");
    let biggest = 0, last = null;
    await until(() => {
      const left = seeds.slice(0, 7).filter((s) => has(s.path)).length;
      if (last !== null) biggest = Math.max(biggest, last - left);
      last = left;
      return left === 0;
    }, "7 imports", 30_000);
    const elapsed = Date.now() - started;
    assert(elapsed >= 3000, `3 batches took only ${elapsed} ms, cooldown ignored`);
    assert.equal(commits() - before, 7);
    return `7 files written outside the API moved in batches of 3 over ${(elapsed / 1000).toFixed(1)} s`;
  });

  await test("Auto run respects an undo", async () => {
    await until(() => git("status", "--porcelain") === "", "a clean tree");
    await delay(1500);
    const { history } = await api("/organizer/status");
    await undo(history[0].commitSha);
    await delay(3500);
    assert(has(history[0].from), "undone note was moved again");
    await stop();
    await start({ ...fast, BRAIN_ORGANIZER_AUTO: "1" });
    await api("/notes", { path: "inbox/lighthouse.md", content: "# Lighthouse\n\nlighthouse keeper lantern\n" });
    await until(() => !has("inbox/lighthouse.md"), "the post-write hook");
    await delay(2000);
    assert(has(history[0].from), "undone note was moved after a restart");
    return "stays put, also after a restart, while new writes are organized";
  });

  await test("Failed note does not loop", async () => {
    write("inbox/key.md", "# Key\n\n-----BEGIN " + "PRIVATE KEY-----\n");
    await until(() => log.includes("listening"), "server");
    await delay(2500);
    const { lastRun } = await api("/organizer/status");
    assert.equal(lastRun.skipped?.[0]?.path, "inbox/key.md");
    await delay(3500);
    assert.equal((await api("/organizer/status")).lastRun.at, lastRun.at, "kept retrying");
    return "tried once";
  });

  await test("Paused watcher", async () => {
    await api("/organizer/pause", {});
    imports(10, 12);
    await delay(3000);
    assert(seeds.slice(10, 12).every((s) => has(s.path)), "moved while paused");
    await api("/organizer/resume", {});
    await until(() => seeds.slice(10, 12).every((s) => !has(s.path)), "resume");
    return assertNothingLost([...seeds.slice(0, 7), ...seeds.slice(10, 12)]);
  });
  await stop();
}

scratch = fs.mkdtempSync(path.join(tmpdir(), "brain-test-organizer-"));
// The organizer does not use SilverBullet, so a stub keeps this suite independent of it.
fs.writeFileSync(path.join(scratch, "sb-stub"), "#!/bin/sh\nexec sleep 3600\n", { mode: 0o755 });
const suites = { main: mainSuite, edge: edgeSuite, auto: autoSuite };
const chosen = process.argv.slice(2);
assert(chosen.every((name) => name in suites), "suites are " + Object.keys(suites).join(", "));
for (const name of chosen.length ? chosen : Object.keys(suites)) {
  try {
    await suites[name]();
  } catch (err) {
    results.push(false);
    console.log(`FAIL ${name} suite stopped - ${err.stack}\n${log.slice(-800)}`);
  }
  await stop();
}
const failed = results.filter((ok) => !ok).length;
console.log(`\n${failed ? "FAIL" : "PASS"}: ${results.length - failed} passed, ${failed} failed, ${results.length} total`);
process.exit(failed ? 1 : 0);
