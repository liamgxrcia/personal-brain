// node tests/backtest.mjs                                  (disposable Git vault)
// node tests/backtest.mjs --base http://100.64.0.1:8785  (read-only on the host)
// SB_BIN and CHROME_BIN choose other SilverBullet and Chrome binaries.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { devNull, homedir, tmpdir } from "node:os";
import path from "node:path";
import { text as readText } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { meetingChecks, stubModels } from "./meetings.mjs";

const app = path.dirname(import.meta.dirname);
const report = path.join(import.meta.dirname, "backtest-report.json");
const tailnet = "http://100.64.0.1:8785";
const { values } = parseArgs({ options: { base: { type: "string" } } });
const live = values.base !== undefined;
const url = new URL(live ? values.base : "http://127.0.0.1:8795");
assert(["http:", "https:"].includes(url.protocol) && !url.username && !url.password, "Expected an HTTP URL without credentials");
const base = url.origin;
const results = [];
const requests = new Set();
const startedAt = new Date().toISOString();
const enc = encodeURIComponent;
const today = () => new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
}).format();

async function test(name, run) {
  let pass = true, detail;
  try {
    detail = await run() || "ok";
  } catch (err) {
    pass = false;
    process.exitCode = 1;
    detail = err.message;
  }
  detail = String(detail).replace(/\s+/g, " ").trim().slice(0, 400);
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} - ${detail}`);
  return pass;
}

let scratch, vault, server, serverExit, serverLog, chrome;
const canary = "outside-the-vault";
const fixture = {
  "index.md": `---
tags:
  - ListTag
  - Shared
---
# Index
[[note]] [[note|alias]] [[note#heading]] [[NOTE]] [[folder/note]]
[x](folder/note.md) ![[attachments/img.png]] [[missing]]
#inline #area/work #inline \`#ignored [[ignored]]\`
`,
  "folder/note.md": "---\ntags: [Topic, Shared]\n---\n# Target\n## heading\n\nA unique starling. ^blockid\n",
  "a/deep/note.md": "# Longer path\n",
  "longer-folder/note.md": "# Other basename match\n",
  "people/reader.md": "# Reader\n[[folder/note#heading|other]] [[longer-folder/note]] ((blockid))\n",
  "templates/daily.md": "# {{title}}\n\nFixture day {{date}}\n",
  "templates/meeting.md": "# {{title}}\n{{date}} / {{topic}}\n",
  // The body match sorts first by path and repeats the term, so only title ranking puts the other one on top.
  "inbox/birds.md": "# Birds\n" + "kestrel ".repeat(12) + "\n",
  "projects/raptor.md": "# Kestrel\n",
  "attachments/img.png": Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l6kAAAAASUVORK5CYII=", "base64"),
};

const git = (...args) => gitIn(vault, ...args);
function gitIn(cwd, ...args) {
  return execFileSync("git", args, {
    cwd, env: { PATH: process.env.PATH, HOME: scratch }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function commitFixture(dir, message) {
  gitIn(dir, "add", "-A");
  gitIn(dir, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", message);
}

function seed(dir, files) {
  for (const [file, data] of Object.entries(files)) {
    const target = path.join(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  gitIn(dir, "init", "-q");
  commitFixture(dir, "Seed test vault");
}

// Everything in a vault except Git's own files, so that hidden leftovers show up too.
function contents(dir) {
  return Object.fromEntries(fs.readdirSync(dir, { recursive: true }).sort()
    .filter(file => !/^\.git(\/|$)/.test(file) && fs.statSync(path.join(dir, file)).isFile())
    .map(file => [file, fs.readFileSync(path.join(dir, file), "utf8")]));
}

const unfinished = dir => Object.keys(contents(dir)).filter(file => file.endsWith(".brain-tmp"));

// The same commit and a clean tree mean that no file was changed, added or left behind.
async function changesNothing(run) {
  const head = git("rev-parse", "HEAD");
  const out = await run();
  assert.equal(git("log", "--format=%s", head + "..HEAD"), "", "made a commit");
  assert.equal(git("status", "--porcelain", "--ignored"), "", "changed files");
  return out;
}

function setup() {
  scratch = fs.mkdtempSync(path.join(tmpdir(), "brain-test-vault-backtest-"));
  vault = path.join(scratch, "data", "vault");
  // Canaries beside the vault. Nothing may read, link to or replace them.
  for (const file of ["outside.md", "outside.png"]) fs.writeFileSync(path.join(scratch, file), canary);
  fs.mkdirSync(path.join(vault, "attachments"), { recursive: true });
  fs.symlinkSync(path.join(scratch, "outside.png"), path.join(vault, "attachments/escape.png"));
  seed(vault, fixture);
  // What a crash in the middle of a write leaves behind. The server has to clear it before Git can commit it.
  fs.writeFileSync(path.join(vault, "folder", `.${randomUUID()}.brain-tmp`), "# Tar");

  stubModels(scratch);
  // SilverBullet 3 stores spaces, accounts and indexes outside the Markdown vault.
  const data = path.join(scratch, "sb-data");
  fs.mkdirSync(data);
  const space = { name: "Scratch", folder: vault, binding: { prefix: "/sb" }, access: "write" };
  fs.writeFileSync(path.join(data, "spaces.json"), JSON.stringify({ [randomUUID()]: space }), { mode: 0o600 });
  fs.writeFileSync(path.join(data, "users.json"), "{}", { mode: 0o600 });
}

function listeners() {
  return execFileSync("ss", ["-H", "-ltnp"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(line => {
    const local = line.trim().split(/\s+/)[3];
    const colon = local.lastIndexOf(":");
    return { host: local.slice(0, colon), port: Number(local.slice(colon + 1)), line };
  });
}


function checkPublicBinds(brainPort, sbPort) {
  const sockets = listeners();
  const addresses = port => [...new Set(sockets.filter(s => s.port === port).map(s => s.host))].sort();
  const brain = addresses(brainPort);
  const sb = addresses(sbPort);
  assert(brain.includes("127.0.0.1"), `port ${brainPort} is not listening on 127.0.0.1 (saw ${brain.join(", ") || "nothing"})`);
  assert(!brain.some(h => h === "0.0.0.0" || h === "::"), `port ${brainPort} is listening on every interface`);
  assert.deepEqual(sb, ["127.0.0.1"], `port ${sbPort} listening on ${sb.join(", ") || "nothing"}, expected 127.0.0.1`);
  return `${brainPort} on ${brain.join(", ")}, ${sbPort} on loopback only`;
}

function checkBinds(brainPort, sbPort, hosts) {
  const sockets = listeners();
  const addresses = port => [...new Set(sockets.filter(s => s.port === port).map(s => s.host))].sort();
  for (const [port, expected] of [[brainPort, hosts], [sbPort, ["127.0.0.1"]]]) {
    const actual = addresses(port);
    assert.deepEqual(actual, [...expected].sort(), `port ${port} listening on ${actual.join(", ") || "nothing"}, expected ${expected.join(", ")}`);
  }
  return `${brainPort} on ${hosts.join(", ")}, ${sbPort} on loopback only`;
}

function start(hosts) {
  assert(!live && scratch && !server);
  const busy = listeners().filter(s => s.port === 8795 || s.port === 8796);
  assert(!busy.length, `test port in use: ${busy.map(s => s.port).join(", ")}`);
  serverLog = "";
  server = spawn(process.execPath, ["server.mjs"], {
    cwd: app, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: {
      PATH: process.env.PATH, HOME: scratch, TZ: "America/New_York",
      BRAIN_PORT: "8795", BRAIN_BIND_HOSTS: hosts, BRAIN_VAULT_DIR: vault, BRAIN_ALLOWED_HOSTS: "127.0.0.1,100.64.0.1", BRAIN_TAILNET_HOST: "brain-host.tailnet.ts.net",
      SB_PORT: "8796", SB_DATA: path.join(scratch, "sb-data"), SB_UPDATE_CHECK: "0", BRAIN_ORGANIZER_AUTO: "0",
      // The speech model is already downloaded there. Tests never fetch it.
      HF_HOME: process.env.HF_HOME || path.join(homedir(), ".cache/huggingface"), HF_HUB_OFFLINE: "1",
      SB_BIN: process.env.SB_BIN || path.join(homedir(), ".local/bin/silverbullet"),
      ...(process.env.BRAIN_WHISPER_PYTHON ? { BRAIN_WHISPER_PYTHON: process.env.BRAIN_WHISPER_PYTHON } : {}),
    },
  });
  for (const stream of [server.stdout, server.stderr]) {
    stream.on("data", chunk => { serverLog = (serverLog + chunk).slice(-1048576); });
  }
  serverExit = new Promise(resolve => {
    server.once("error", err => { serverLog += err.message; resolve(null); });
    server.once("close", resolve);
  });
}

// The server supervises SilverBullet, and Chrome has helpers. Signal only our detached process
// group, even when its first process has already exited and left a child behind.
function signalGroup(child, signal) {
  if (!child?.pid) return;
  try { process.kill(-child.pid, signal); }
  catch (err) { if (err.code !== "ESRCH") throw err; }
}

async function stop() {
  if (!server) return;
  signalGroup(server, "SIGTERM");
  const timer = setTimeout(() => signalGroup(server, "SIGKILL"), 2000);
  await serverExit;
  clearTimeout(timer);
  signalGroup(server, "SIGKILL");
  server = undefined;
}

function cleanup() {
  signalGroup(server, "SIGKILL");
  signalGroup(chrome, "SIGKILL");
  if (scratch) fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  scratch = undefined;
}
process.on("exit", cleanup);
for (const [name, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.once(name, () => process.exit(code));
}

// Live mode only posts tools/list. A server from before daily notes became read-only creates one on GET /today.
function guardLive(method, route, body) {
  if (live) {
    assert(method === "GET" ? !route.startsWith("/api/v1/today") :
      method === "POST" && route === "/mcp" && body?.method === "tools/list", "refusing a live mutation");
  }
}

async function request(route, { method = "GET", body, agent, status = 200, origin = base, timeout = 15000 } = {}) {
  guardLive(method, route, body);
  const headers = {};
  if (agent) headers["X-Agent-Name"] = agent;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  const res = await fetch(origin + route, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(timeout) });
  if (!live && res.ok) requests.add(method + " " + route.split("?")[0]);
  if (status !== null && res.status !== status) {
    const location = res.headers.get("location");
    const detail = live ? "" : (await res.text()).slice(0, 180);
    throw new Error(`${method} ${route} expected ${status}, got ${res.status} ${location || detail}`);
  }
  return res;
}

// fetch() rewrites paths and controls some headers. Send exactly these instead.
function send(route, { method = "GET", headers = {}, body } = {}) {
  guardLive(method, route);
  return new Promise((resolve, reject) => {
    const options = { path: route, method, headers, setHost: !("Host" in headers), agent: false, signal: AbortSignal.timeout(15000) };
    http.request(base, options, res => {
      readText(res).then(text => resolve({ status: res.statusCode, headers: res.headers, text }), reject);
    }).on("error", reject).end(body);
  });
}

const json = async (route, options) => (await request(route, options)).json();
const api = (route, options) => json("/api/v1" + route, options);
const post = (route, body, agent) => api(route, { method: "POST", body, agent });
const put = (route, body, agent) => api(route, { method: "PUT", body, agent });
const note = file => api("/notes/" + enc(file));
const links = file => api("/links/" + enc(file));
const paths = rows => rows.map(row => row.path).sort();
const base64 = data => Buffer.from(data).toString("base64");

async function ready(route) {
  const deadline = Date.now() + 10000;
  let error;
  do {
    if (server && (server.exitCode !== null || server.signalCode)) {
      throw new Error("server exited at startup: " + serverLog);
    }
    try { return await json(route, { timeout: 1500 }); }
    catch (err) { error = err; }
    if (!live) await delay(100);
  } while (!live && Date.now() < deadline);
  throw error;
}

let rpcId = 0;
async function rpcReply(method, params = {}, agent) {
  const id = ++rpcId;
  const reply = await json("/mcp", { method: "POST", body: { jsonrpc: "2.0", id, method, params }, agent });
  assert.equal(reply.jsonrpc, "2.0");
  assert.equal(reply.id, id);
  return reply;
}

async function rpc(method, params, agent) {
  const reply = await rpcReply(method, params, agent);
  assert(!reply.error, live ? "MCP returned an error" : reply.error?.message);
  assert(reply.result, `${method}: missing result`);
  return reply.result;
}

function checkScripts(html) {
  let count = 0;
  for (const [, attrs, js] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (/\bsrc\s*=/i.test(attrs) || !js.trim()) continue;
    const type = attrs.match(/\btype\s*=\s*["']?([^\s"'>]+)/i)?.[1];
    if (type && !/^(?:module|(?:text|application)\/(?:java|ecma)script)$/i.test(type)) continue;
    const mode = type === "module" ? "module" : "commonjs";
    const check = spawnSync(process.execPath, ["--check", "--input-type=" + mode, "-"], { input: js, encoding: "utf8" });
    assert.equal(check.status, 0, check.error?.message || check.stderr);
    count++;
  }
  assert(count, "no inline JavaScript found");
  return `node --check parsed ${count} inline script(s)`;
}

function noPassword(html) {
  assert(!/<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html), "found a password input");
}

async function checkUi(origin) {
  const res = await request("/", { origin });
  assert.match(res.headers.get("content-type") || "", /text\/html/i);
  const html = await res.text();
  assert.match(html, /<html\b/i);
  noPassword(html);
  return html;
}

async function checkConfig() {
  const read = name => JSON.parse(fs.readFileSync(path.join(process.env.BRAIN_VAULT_DIR || path.join(homedir(), 'brain'), `.obsidian/${name}.json`), "utf8"));
  await test("Obsidian app", () => {
    const settings = read("app");
    assert.equal(settings.useMarkdownLinks, false);
    assert.equal(settings.attachmentFolderPath, "attachments");
    return "wikilinks enabled, attachments folder";
  });
  await test("Obsidian daily notes", () => {
    const daily = read("daily-notes");
    assert.equal(daily.folder, "journal");
    assert.equal(daily.format, "YYYY-MM-DD");
    return "journal/YYYY-MM-DD";
  });
  await test("Obsidian templates", () => {
    assert.equal(read("templates").folder, "templates");
    return "templates folder";
  });
  await test("Obsidian core plugins", () => {
    const plugins = read("core-plugins");
    for (const plugin of ["daily-notes", "templates"]) {
      assert(Array.isArray(plugins) ? plugins.includes(plugin) : plugins[plugin] === true, `${plugin} disabled`);
    }
    return "daily notes and templates enabled";
  });
}

const target = "folder/note.md";
const block = { id: "blockid", path: target, text: "A unique starling." };
const image = "attachments/img.png";
const tools = [
  "search_notes", "list_notes", "read_note", "create_note", "edit_note", "append_note",
  "get_daily", "append_daily", "get_links", "list_tags", "move_note", "list_templates",
  "create_from_template", "list_attachments", "get_changes", "undo_change", "get_block", "list_tree",
  "list_meetings", "search_meetings", "get_meeting", "chat_meetings",
  "query_notes", "list_tasks", "get_block_ref",
  "organize_inbox",
];

const tailnetName = "brain-host.tailnet.ts.net";
const hostNames = ["127.0.0.1", "localhost", "[::1]", "100.64.0.1", tailnetName];

// A site that points its own DNS name at this server becomes same-origin with it, so only the Host header gives it away.
async function hostCheck() {
  const spoofed = { "X-Forwarded-Proto": "javascript", "X-Forwarded-Host": "rebind.example", Forwarded: "host=rebind.example" };
  for (const name of hostNames) {
    for (const Host of [name, `${name}:${url.port}`, name.toUpperCase()]) {
      for (const route of ["/", "/sb/.config", "/api/v1/tags"]) {
        assert.equal((await send(route, { headers: { Host } })).status, 200, `Host ${Host} refused on ${route}`);
      }
      const spec = await send("/api/v1/openapi.json", { headers: { Host, ...spoofed } });
      assert.deepEqual(JSON.parse(spec.text).servers, [{ url: `http://${name}:${url.port}` }]);
    }
  }
  const foreign = ["", "rebind.example", "rebind.example:" + url.port, "127.0.0.1:1", "127.0.0.1.rebind.example",
    `127.0.0.1:${url.port}.rebind.example`, "rebind.example@127.0.0.1", "0.0.0.0:" + url.port, "198.51.100.10:" + url.port];
  for (const Host of foreign) {
    for (const route of ["/", "/health", "/absent", "/sb/", "/sb/.config", "/mcp", "/api/v1/notes", "/api/v1/openapi.json"]) {
      const { status } = await send(route, { headers: { Host, ...spoofed } });
      assert.equal(status, 421, `Host "${Host}" got ${status} from ${route}`);
    }
  }
  return `${hostNames.length} own names with and without the port, ${foreign.length} others get 421, OpenAPI ignores forwarding headers`;
}

// Everything a page on another site can make a browser send. None of it may reach the vault.
async function crossSiteCheck() {
  const file = "inbox/forged.md", json = { "Content-Type": "application/json" };
  const rpcCall = (method, params) => ({ jsonrpc: "2.0", id: 1, method, params });
  const writes = [
    ["POST", "/api/v1/notes", { path: file, content: "x" }],
    ["PUT", "/api/v1/notes/" + enc(file), { content: "x" }],
    ["POST", "/api/v1/notes/" + enc(file) + "/append", { text: "x" }],
    ["POST", "/api/v1/journal/append", { text: "x" }],
    ["POST", "/api/v1/templates/create", { template: "meeting", path: file }],
    ["POST", "/api/v1/move", { from: "people/reader.md", to: file }],
    ["PUT", "/api/v1/attachments/forged.png", { contentBase64: base64("x") }],
    ["POST", "/api/v1/changes/abcdef1/undo"],
    ["PATCH", "/api/v1/notes/" + enc(file), {}],
    ["DELETE", "/api/v1/notes/" + enc(target)],
    ["POST", "/mcp", rpcCall("tools/call", { name: "create_note", arguments: { path: file, content: "x" } })],
  ];
  const expect = async (status, [method, route, body], headers) => {
    const res = await send(route, { method, headers, body: JSON.stringify(body) });
    assert.equal(res.status, status, `${method} ${route} with ${JSON.stringify(headers)} got ${res.status}`);
    assert(!Object.keys(res.headers).some(name => name.startsWith("access-control-")), "CORS header on " + route);
  };
  // Only these types can cross origins without a preflight request.
  const simple = ["text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x",
    "text/plain; application/json", "application/jsonp"].map(type => ({ "Content-Type": type }));
  // Another site, a sandboxed page, SilverBullet's own port, the wrong port or scheme, a lookalike, and a browser that only says cross-site.
  const foreign = [...["https://evil.example", "null", "", "http://127.0.0.1:8796", "http://127.0.0.1", "https://127.0.0.1:8795",
    "http://127.0.0.1:8795.evil.example", `http://${tailnetName}.evil.example`].map(Origin => ({ Origin })), { "Sec-Fetch-Site": "cross-site" }];
  const pages = [["GET", "/"], ["GET", "/api/v1/notes"], ["GET", "/sb/.config"], ["PUT", "/sb/.fs/forged.md", "x"], ["POST", "/sb/.runtime/lua", "x"],
    ...["/api/v1/notes", "/mcp", "/sb/.fs/forged.md"].map(route => ["OPTIONS", route])];
  await changesNothing(async () => {
    for (const write of writes) {
      for (const headers of [{}, ...simple]) await expect(415, write, headers);
      for (const headers of foreign) await expect(403, write, { ...json, ...headers });
      await expect(421, write, { ...json, Host: "rebind.example:8795" });
    }
    for (const page of pages) {
      for (const headers of foreign) await expect(403, page, { "Access-Control-Request-Method": "POST", ...headers });
    }
    // Our own pages get past the guard, so an empty request fails for another reason.
    for (const origin of [...hostNames.map(name => `http://${name}:8795`), "http://" + tailnetName]) {
      for (const type of ["application/json", "Application/JSON; charset=utf-8"]) {
        const own = { Origin: origin, "Sec-Fetch-Site": "same-origin", "Content-Type": type };
        await expect(200, ["POST", "/mcp", rpcCall("ping")], own);
        await expect(400, ["POST", "/api/v1/notes", {}], own);
      }
    }
    // Following a link from another site still opens the app and the editor, but neither can be embedded or loaded as a script.
    for (const route of ["/", "/sb/"]) {
      for (const [dest, status] of [["document", 200], ["iframe", 403], ["script", 403]]) {
        await expect(status, ["GET", route], { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Dest": dest });
      }
    }
  });
  return `${writes.length} writes refuse other content types (415) and other sites (403), SilverBullet is covered, links from other sites still open`;
}

async function commonChecks() {
  let html;
  await test("UI " + base + "/", async () => {
    html = await checkUi(base);
    return "200 HTML, no redirect or password form";
  });
  if (live && base !== tailnet) {
    await test("Tailscale UI", async () => {
      await checkUi(tailnet);
      return tailnet + "/ returned 200 HTML";
    });
  }
  await test("UI inline JavaScript", () => {
    assert(html, "no app HTML served");
    return checkScripts(html);
  });
  await test("UI assets", async () => {
    assert(html, "no app HTML served");
    const refs = [...new Set([...html.matchAll(/<(?:link|script)\b[^>]*?\b(?:href|src)=["'](\/[^"'/][^"']*)["']/gi)].map(m => m[1]))];
    assert(refs.includes("/manifest.webmanifest"), "no web app manifest linked");
    for (const ref of refs) await request(ref);
    assert.equal((await json("/manifest.webmanifest")).display, "standalone");
    checkScripts("<script>" + await (await request("/sw.js")).text() + "</script>");
    return refs.join(", ") + " and /sw.js served, service worker parses";
  });
  await test("No login", async () => {
    const res = await request("/login", { status: null });
    const redirect = res.headers.get("location");
    assert(res.status === 404 || (res.status >= 300 && res.status < 400 && redirect &&
      new URL(redirect, base).href === base + "/"), "unexpected /login response " + res.status);
    noPassword(await res.text());
    return "GET /login returned " + res.status;
  });
  await test("SilverBullet config", async () => {
    const config = await ready("/sb/.config");
    if (!live) assert.equal(config.spaceFolderPath, vault);
    return "200 JSON without credentials";
  });
  await test("SilverBullet proxy", async () => {
    const res = await request("/sb/");
    noPassword(await res.text());
    return "200 without a login redirect";
  });
  await test("Host header", hostCheck);
  await test("API health", async () => {
    assert.equal((await api("/health")).ok, true);
    return "GET /api/v1/health";
  });
  for (const route of ["/notes", "/search?q=starling", "/tags", "/templates", "/attachments", "/changes?limit=5", "/tree", "/graph"]) {
    await test("GET /api/v1" + route, async () => {
      const data = await api(route);
      if (route === "/tree") assert(Array.isArray(data.children));
      else if (route === "/graph") assert(Array.isArray(data.nodes) && Array.isArray(data.edges));
      else assert(Array.isArray(data));
      return "200 JSON without credentials";
    });
  }
  await test("MCP tools/list", async () => {
    const result = await rpc("tools/list");
    assert.deepEqual(result.tools.map(t => t.name).sort(), [...tools].sort());
    for (const tool of result.tools) {
      assert(tool.description && tool.inputSchema?.type === "object", "incomplete definition of " + tool.name);
      for (const key of tool.inputSchema.required || []) assert(tool.inputSchema.properties[key], `${tool.name}: undeclared ${key}`);
    }
    return tools.length + " tools without credentials";
  });
}

async function checkOpenApi() {
  const spec = await api("/openapi.json");
  assert.match(spec.openapi, /^3\./);
  assert(spec.paths["/api/v1/notes"]?.get && spec.paths["/api/v1/notes"]?.post);
  assert(!spec.security?.length, "credentials required by OpenAPI");
  if (live) return "public API specification";

  // Compare actual successful requests with the spec so new routes can't silently go untested.
  const operations = Object.entries(spec.paths).flatMap(([route, item]) =>
    Object.keys(item).filter(m => /^(get|post|put|delete|patch|head|options)$/.test(m))
      .map(m => m.toUpperCase() + " " + route));
  const patterns = operations.map(op => new RegExp("^" + op.replaceAll(".", "\\.").replace(/\{[^}]+\}/g, "[^/]+") + "$"));
  const used = [...requests].filter(r => r.includes(" /api/v1/"));
  // test-outliner.mjs covers these.
  const elsewhere = / \/api\/v1\/(outliner|properties|tasks|queries)(\/|$)/;
  const missing = operations.filter((op, i) => !elsewhere.test(op) && !used.some(r => patterns[i].test(r)));
  assert.deepEqual(missing, [], "no successful request for " + missing.join(", "));
  const undocumented = used.filter(r => !patterns.some(p => p.test(r)));
  assert.deepEqual(undocumented, [], "missing from the spec: " + undocumented.join(", "));
  return operations.filter(op => !elsewhere.test(op)).length + " documented REST operations exercised";
}

function checkTree(tree) {
  const folder = tree.children.find(n => n.type === "folder" && n.path === "folder");
  assert(folder?.children.some(n => n.type === "note" && n.path === target), "missing folder/note.md in tree");
}

function checkLinks(data) {
  const actual = data.outgoing.map(l => [l.kind, l.target, l.alias, l.subpath, l.resolved]);
  assert.deepEqual(actual, [
    ["wiki", "note", undefined, undefined, target],
    ["wiki", "note", "alias", undefined, target],
    ["wiki", "note", undefined, "#heading", target],
    ["wiki", "NOTE", undefined, undefined, target],
    ["wiki", "folder/note", undefined, undefined, target],
    ["markdown", "folder/note.md", "x", undefined, target],
    ["embed", image, undefined, undefined, image],
    ["wiki", "missing", undefined, undefined, null],
  ]);
  assert.deepEqual(data.unresolved.map(l => l.target), ["missing"]);
  assert.equal(data.unresolved[0].unresolved, true);
}

function checkTags(tags) {
  const byName = new Map(tags.map(t => [t.tag, t]));
  for (const [name, files] of Object.entries({
    topic: [target], shared: [target, "index.md"], inline: ["index.md"], listtag: ["index.md"], "area/work": ["index.md"],
  })) {
    assert.equal(byName.get(name)?.count, files.length, "wrong count for " + name);
    assert.deepEqual(byName.get(name).notes.sort(), files);
  }
  assert(!byName.has("ignored"), "tag inside code was indexed");
}

async function fixtureReads() {
  await test("Notes and tree", async () => {
    assert.deepEqual(paths(await api("/notes?folder=people")), ["people/reader.md"]);
    const n = await note("folder/note");
    assert.equal(n.raw, fixture[target]);
    assert.deepEqual(n.frontmatter.tags, ["Topic", "Shared"]);
    assert.deepEqual(n.tags, ["shared", "topic"]);
    checkTree(await api("/tree"));
    await request("/api/v1/notes/absent", { status: 404 });
    return "folder filter, extensionless read, metadata, tree and 404";
  });
  await test("Wikilink resolution", async () => {
    checkLinks(await links("index.md"));
    const index = await note("index.md");
    checkLinks({ outgoing: index.links, unresolved: index.unresolved });
    return "shortest duplicate, alias, heading, case, path, Markdown, embed and missing target";
  });
  await test("Backlinks", async () => {
    const incoming = (await links(target)).backlinks;
    assert.deepEqual(incoming.map(b => [b.path, b.count]), [["index.md", 6], ["people/reader.md", 2]]);
    assert.deepEqual((await links("a/deep/note.md")).backlinks, []);
    assert.deepEqual(paths((await links("longer-folder/note.md")).backlinks), ["people/reader.md"]);
    return "8 incoming links including the block reference, explicit path selects the longer match";
  });
  await test("Tags and search", async () => {
    checkTags(await api("/tags"));
    assert.deepEqual(paths(await api("/tags/" + enc("area/work"))), ["index.md"]);
    for (const query of ["tag=area", "q=tag:listtag", "q=%23inline"]) {
      assert.deepEqual(paths(await api("/search?" + query)), ["index.md"]);
    }
    assert.deepEqual(paths(await api("/search?q=starling&tag=shared")), [target]);
    assert.deepEqual(await api("/search?q=starling&tag=inline"), []);
    assert.deepEqual(await api("/search?tag=are"), [], "partial tag name matched");
    assert.deepEqual((await api("/search?q=kestrel")).map(n => n.path), ["projects/raptor.md", "inbox/birds.md"], "title match not ranked first");
    return "title-first ranking, YAML list and array, inline and nested tags, text plus tag filtering";
  });
  await test("Block references", async () => {
    assert.deepEqual(await api("/blocks/blockid"), block);
    assert.deepEqual(await api("/notes/" + enc(target) + "/blocks"), [block]);
    const ref = (await links("people/reader.md")).outgoing.find(l => l.kind === "block");
    assert.equal(ref?.resolved, target);
    assert.equal(ref.subpath, "#^blockid");
    return "((blockid)) resolves to the expected ^blockid text and path";
  });
  await test("Graph", async () => {
    const { nodes, edges } = await api("/graph");
    assert(nodes.some(n => n.id === "attachment:" + image && n.attachment));
    assert(nodes.some(n => n.id === "unresolved:missing" && n.unresolved));
    assert.deepEqual(edges.filter(e => e.source === "index.md").map(e => e.target).sort(),
      ["attachment:" + image, target, "unresolved:missing"]);
    return "resolved, attachment and unresolved edges";
  });
  await test("Reads change nothing", () => changesNothing(async () => {
    const fill = { path: enc(target), name: "img.png", tag: "topic", blockId: "blockid", uuid: "blockid", id: "blockid" };
    const routes = Object.entries((await api("/openapi.json")).paths).filter(([route, methods]) => methods.get && !route.startsWith("/api/v1/meetings"))
      .map(([route]) => route.replace(/\{(\w+)\}/g, (_, key) => fill[key]));
    for (const route of [...routes, "/api/v1/today?date=2030-01-01"]) await request(route);
    const readers = (await rpc("tools/list")).tools.map(t => t.name).filter(name => /^(get|list|read|search)_/.test(name) && name !== "get_meeting");
    for (const name of readers) {
      const args = { path: target, blockId: "blockid", uuid: "blockid", query: "starling", date: "2030-01-01" };
      const result = await rpc("tools/call", { name, arguments: args });
      assert(!result.isError, name + ": " + result.content[0].text);
    }
    return `${routes.length} GET routes and ${readers.length} MCP tools made no commit and no file`;
  }));
  await test("Path traversal", traversalCheck);
  await test("Removed workflows", async () => {
    for (const route of ["/api/v1/people", "/api/v1/pending-contacts"]) await request(route, { status: 404 });
    for (const route of ["/api/login", "/api/logout"]) await request(route, { method: "POST", status: 404 });
    return "old People and auth endpoints return 404";
  });
}

// Every route and tool that takes a path, checked against files that really exist outside the vault.
async function traversalCheck() {
  const head = git("rev-parse", "HEAD");
  const before = fs.readdirSync(scratch).sort();
  const note = "../../outside.md", asset = "../../../outside.png"; // asset names start in attachments/
  let count = 0;
  const reject = async (route, options) => {
    const res = await request(route, { ...options, status: null });
    const label = (options?.method || "GET") + " " + route;
    assert.equal(res.status, 400, label + " returned " + res.status);
    assert(!(await res.text()).includes(canary), label + " leaked a file");
    count++;
  };
  // Encoded slashes reach the server intact. fetch() would normalize literal '..' segments away.
  for (const p of [note, "../../etc/passwd", "folder/../../../outside.md", "..\\..\\outside.md", path.join(scratch, "outside.md"), ".git/config"]) {
    await reject("/api/v1/notes/" + enc(p));
    await reject("/api/v1/notes", { method: "POST", body: { path: p, content: "x" } });
  }
  for (const route of ["/api/v1/links/" + enc(note), "/api/v1/notes/" + enc(note) + "/blocks", "/api/v1/notes?folder=" + enc("../.."),
    "/api/v1/attachments/" + enc(asset), "/api/v1/attachments/escape.png"]) await reject(route);
  for (const [method, route, body] of [
    ["PUT", "/notes/" + enc(note), { content: "x" }],
    ["POST", "/notes/" + enc(note) + "/append", { text: "x" }],
    ["POST", "/move", { from: target, to: note }],
    ["POST", "/move", { from: note, to: "inbox/stolen.md" }],
    ["POST", "/templates/create", { template: "../../../outside", path: "inbox/stolen.md" }],
    ["POST", "/templates/create", { template: "meeting", path: note }],
    ["GET", "/today?date=" + enc("../../../outside")],
    ["POST", "/journal/append", { date: "../../../outside", text: "x" }],
    ["PUT", "/attachments/" + enc(asset), { contentBase64: base64("x") }],
    ["PUT", "/attachments/escape.png", { contentBase64: base64("x"), overwrite: true }],
  ]) await reject("/api/v1" + route, { method, body });

  const raw = await send("/api/v1/notes/" + note);
  assert(raw.status >= 400 && raw.status < 500 && !raw.text.includes(canary), "literal .. segments returned " + raw.status);

  for (const [name, args] of [
    ["read_note", { path: note }], ["get_links", { path: note }], ["list_notes", { folder: "../.." }],
    ["create_note", { path: note, content: "x" }], ["edit_note", { path: note, content: "x" }],
    ["append_note", { path: note, text: "x" }], ["move_note", { from: target, to: note }],
    ["move_note", { from: note, to: "inbox/stolen.md" }],
    ["create_from_template", { template: "../../../outside", path: "inbox/stolen.md" }],
    ["get_daily", { date: "../../../outside" }], ["append_daily", { date: "../../../outside", text: "x" }],
  ]) {
    const reply = await rpcReply("tools/call", { name, arguments: args });
    assert(reply.error || reply.result.isError, "MCP " + name + " accepted " + JSON.stringify(args));
    assert(!JSON.stringify(reply).includes(canary), "MCP " + name + " leaked a file");
    count++;
  }
  assert((await rpcReply("resources/read", { uri: "brain:///" + note })).error, "MCP resource outside the vault");

  for (const file of ["outside.md", "outside.png"]) assert.equal(fs.readFileSync(path.join(scratch, file), "utf8"), canary);
  assert.deepEqual(fs.readdirSync(scratch).sort(), before, "a file was created outside the vault");
  assert.equal(git("rev-parse", "HEAD"), head);
  assert.equal(git("status", "--porcelain"), "");
  return count + 2 + " REST and MCP attempts rejected, files outside the vault and Git history untouched";
}

function checkCommit(hash, agent, file, content, files = [file]) {
  assert.match(hash, /^[a-f0-9]{7,40}$/);
  const [latest, author] = git("log", "-1", "--format=%H%n%an", "--", file).split("\n");
  assert(latest.startsWith(hash), file + " was not committed by " + hash);
  assert.equal(author, agent + " (Agent)");
  assert.deepEqual(fs.readFileSync(path.join(vault, file)), Buffer.from(content), "unexpected contents of " + file);
  assert.equal(git("status", "--porcelain", "--", file), "", "uncommitted changes in " + file);
  const log = fs.readFileSync(path.join(vault, "changes.md"), "utf8");
  const row = log.split("\n").find(line => line.includes("`" + hash + "`"));
  assert(row?.includes("| " + agent + " |"), "missing changes.md entry for " + hash);
  if (!row.includes("| undo |")) assert(row.includes(file.replace(/\.md$/, "")), "changes.md entry omits " + file);
  const touched = git("show", "--no-renames", "--name-only", "--format=", hash).split("\n").sort();
  assert.deepEqual(touched, [...files].sort(), "unexpected files in commit " + hash);
  return row;
}

async function restWrites() {
  const file = "inbox/First draft.md";
  const route = "/notes/" + enc(file);
  const original = "# Draft\n";
  const edited = "# Revised\n";
  await test("Create and attribute note", async () => {
    const out = await post("/notes", { path: file, content: original, agent: "Body", summary: "Test draft" }, "Writer");
    assert.equal(out.path, file);
    const row = checkCommit(out.commit, "Writer", file, original);
    assert(row.includes("inbox/First draft") && row.includes("Test draft"));
    await request("/api/v1/notes", { method: "POST", body: { path: file, content: "overwrite" }, status: 409 });
    assert.equal((await note(file)).raw, original);
    return "header wins, Git author and changes.md match, duplicate refused";
  });
  await test("Edit and append", async () => {
    const edit = await put(route, { content: edited, agent: "Editor" });
    checkCommit(edit.commit, "Editor", file, edited);
    const append = await post(route + "/append", { text: "Last line" }, "Writer");
    checkCommit(append.commit, "Writer", file, edited + "Last line\n");
    assert.notEqual(edit.commit, append.commit);
    const changes = await api("/changes?limit=2");
    assert.deepEqual(changes.map(c => c.shortHash), [append.commit, edit.commit]);
    assert(changes.every(c => c.isAgent));
    return "two distinct agent commits reported in order";
  });
  await test("Organizer routes", async () => {
    const plan = await post("/organizer/run", { dryRun: true, mode: "heuristic" });
    assert(plan.dryRun && plan.moves.some(m => m.from === "inbox/birds.md"));
    assert.equal((await post("/organizer/pause", {})).paused, true);
    assert.equal((await post("/organizer/resume", {})).paused, false);
    assert.equal((await api("/organizer/status")).pendingInboxCount, plan.moves.length);
    return "status, dry run, pause and resume (full coverage in test-organizer.mjs)";
  });

  await test("Undo", async () => {
    const { commit } = await put(route, { content: "Replace this" }, "Writer");
    assert.equal((await note(file)).raw, "Replace this");
    // Undoing an older change must leave later work alone.
    const later = await post("/notes", { path: "inbox/later.md", content: "Keep me" }, "Writer");
    const undo = await post("/changes/" + commit + "/undo", {}, "Reviewer");
    assert.equal(undo.reverted, commit);
    const restored = edited + "Last line\n";
    assert.equal((await note(file)).raw, restored);
    const row = checkCommit(undo.undoCommit, "Reviewer", file, restored);
    assert(row.includes("| undo |") && row.includes(commit));
    assert.equal((await note("inbox/later.md")).raw, "Keep me");
    await post("/changes/" + later.commit + "/undo", {}, "Reviewer");
    await request("/api/v1/notes/" + enc("inbox/later.md"), { status: 404 });
    await request("/api/v1/changes/not-a-hash/undo", { method: "POST", body: {}, status: 400 });
    return "older edit reverted without touching later work, undone creation removed, both committed and logged";
  });
  await test("Daily journal", async () => {
    const date = today();
    const file = "journal/" + date + ".md";
    const text = "# " + date + "\n\nFixture day " + date + "\n";
    const daily = async (query = "") => {
      const { date, exists, note } = await api("/today" + query);
      return [date, exists, note.path, note.raw];
    };
    await changesNothing(async () => {
      assert.deepEqual(await daily(), [date, false, file, text]);
      await request("/api/v1/notes/" + enc(file), { status: 404 });
    });
    const out = await post("/journal/append", { text: "- Entry" }, "Journalist");
    checkCommit(out.commit, "Journalist", file, text + "- Entry\n");
    assert.deepEqual(await daily("?date=" + date), [date, true, file, text + "- Entry\n"]);
    const old = "2001-02-04";
    const first = await post("/journal/append", { text: "- Late entry", date: old }, "Journalist");
    checkCommit(first.commit, "Journalist", "journal/" + old + ".md", "# " + old + "\n\nFixture day " + old + "\n- Late entry\n");
    await request("/api/v1/today?date=2001-02-30", { status: 400 });
    return file + " previewed without a commit, then created from the template by the first append";
  });
  await test("Template creation", async () => {
    assert.deepEqual(paths(await api("/templates")), ["templates/daily.md", "templates/meeting.md"]);
    const file = "projects/Test meeting.md";
    const out = await post("/templates/create", { template: "meeting", path: file, vars: { topic: "Robins" } }, "Planner");
    checkCommit(out.commit, "Planner", file, "# Test meeting\n" + today() + " / Robins\n");
    return "title, date and custom placeholders expanded";
  });
  await test("Attachments", async () => {
    const download = async name => Buffer.from(await (await request("/api/v1/attachments/" + enc(name))).arrayBuffer());
    assert.deepEqual(await download("img.png"), fixture[image]);
    const name = "sample data.png", route = "/attachments/" + enc(name);
    const first = Buffer.from([0, 1, 127, 128, 255]), second = Buffer.from([255, 0, 9]);
    const out = await put(route, { name, contentBase64: base64(first) }, "Uploader");
    assert.equal(out.path, "attachments/" + name);
    checkCommit(out.commit, "Uploader", out.path, first);
    assert.deepEqual(await download(name), first);
    assert((await api("/attachments")).includes(out.path));

    await changesNothing(async () => {
      for (const overwrite of [undefined, false, "true", 1]) {
        await request("/api/v1" + route, { method: "PUT", body: { contentBase64: base64(second), overwrite }, status: 409 });
      }
    });
    assert.deepEqual(await download(name), first);
    const replaced = await put(route, { contentBase64: base64(second), overwrite: true }, "Uploader");
    checkCommit(replaced.commit, "Uploader", out.path, second);
    assert.deepEqual(await download(name), second);
    return "uploaded, listed and downloaded byte for byte, replaced only with overwrite: true";
  });
}

async function protectedLog() {
  const log = git("log", "-1", "--format=%h", "--", "changes.md");
  const names = ["changes.md", "changes", "Changes.MD"];
  const refused = text => assert.match(text, /changes\.md is the change log/);
  await changesNothing(async () => {
    const writes = names.flatMap(name => [
      ["PUT", "/notes/" + name, { content: "x" }],
      ["POST", "/notes", { path: name, content: "x" }],
      ["POST", "/notes", { path: name, template: "meeting" }],
      ["POST", "/notes/" + name + "/append", { text: "x" }],
      ["POST", "/templates/create", { path: name, template: "meeting" }],
      ["POST", "/move", { from: name, to: "inbox/log.md" }],
      ["POST", "/move", { from: target, to: name }],
    ]);
    for (const [method, route, body] of [...writes, ["POST", `/changes/${log}/undo`, {}]]) {
      refused(await (await request("/api/v1" + route, { method, body, status: 403 })).text());
    }
    const calls = names.flatMap(name => [
      ["create_note", { path: name, content: "x" }], ["edit_note", { path: name, content: "x" }], ["append_note", { path: name, text: "x" }],
      ["create_from_template", { path: name, template: "meeting" }], ["move_note", { from: name, to: "inbox/log.md" }], ["move_note", { from: target, to: name }],
    ]);
    for (const [name, args] of [...calls, ["undo_change", { hash: log }]]) {
      const result = await rpc("tools/call", { name, arguments: args });
      assert(result.isError, "MCP " + name + " accepted " + JSON.stringify(args));
      refused(result.content[0].text);
    }
  });
  // Only the log itself is special, not every note with its name.
  const out = await post("/notes", { path: "inbox/changes.md", content: "# Mine\n" }, "Writer");
  checkCommit(out.commit, "Writer", "inbox/changes.md", "# Mine\n");
  return "REST 403 and MCP errors for writes, appends, moves and undo, while Brain still adds its own rows";
}

async function parsingChecks() {
  await test("Note named blocks", async () => {
    const file = "projects/blocks.md", content = "# Building blocks\n";
    await post("/notes", { path: file, content }, "Writer");
    for (const route of ["/notes/projects/blocks", "/notes/" + enc("projects/blocks")]) assert.equal((await api(route)).raw, content);
    assert.deepEqual(await api("/notes/" + enc(target) + "/blocks"), [block], "a note's own block list has to win");
    for (const name of ["index.md", "index"]) assert.deepEqual(await api("/notes/" + name + "/blocks"), []);
    await request("/api/v1/notes/absent/blocks", { status: 404 });
    return "GET /notes/projects/blocks reads the note, block lists are unchanged";
  });
  await test("Escaped pipes in tables", async () => {
    const from = "inbox/wren.md", to = "archive/winter wren.md", file = "inbox/table.md";
    const table = name => `| Bird | Photo |\n| --- | --- |\n| [[${name}\\|Small one]] | ![[img.png\\|40]] |\n| [[${name}#Song\\|Its song]] | [[${name}]] |\n`;
    await post("/notes", { path: from, content: "# Wren\n\n## Song\n" }, "Writer");
    await post("/notes", { path: file, content: table("wren") }, "Writer");
    const found = async () => (await links(file)).outgoing.map(l => [l.target, l.subpath, l.alias, l.resolved]);
    const expected = (name, note) => [[name, undefined, "Small one", note], ["img.png", undefined, "40", image], [name, "#Song", "Its song", note], [name, undefined, undefined, note]];
    assert.deepEqual(await found(), expected("wren", from));
    assert.deepEqual((await links(from)).backlinks.find(b => b.path === file)?.count, 3);
    await post("/move", { from, to }, "Organizer");
    assert.equal((await note(file)).raw, table("winter wren"));
    assert.deepEqual(await found(), expected("winter wren", to));
    return "[[note\\|Alias]] resolves, counts as a backlink and keeps its escape when the note moves";
  });
  await test("YAML list indentation", async () => {
    const content = "---\ntitle: Dunlin\ntags:\n - Wader\n - Shore/Bird\naliases:\n- Stint\nsource:\n name: Field guide\nseen: true\n---\nText\n";
    await post("/notes", { path: "inbox/dunlin.md", content }, "Writer");
    const dunlin = await note("inbox/dunlin.md");
    assert.deepEqual(dunlin.frontmatter, { title: "Dunlin", tags: ["Wader", "Shore/Bird"], aliases: ["Stint"], source: { name: "Field guide" }, seen: true });
    assert.deepEqual(dunlin.tags, ["shore/bird", "wader"]);
    assert.deepEqual(paths(await api("/tags/wader")), ["inbox/dunlin.md"]);
    return "lists and maps indented by one space, and lists that are not indented";
  });
}

async function moveCheck() {
  const to = "archive/renamed.md";
  const files = [target, to, "index.md", "people/reader.md"];
  await request("/api/v1/move", { method: "POST", body: { from: target, to: "a/deep/note.md" }, status: 409 });
  const moved = await post("/move", { from: target, to }, "Organizer");
  checkCommit(moved.commit, "Organizer", to, fixture[target], files);
  assert.deepEqual(moved.updated.sort(), ["index.md", "people/reader.md"]);
  await request("/api/v1/notes/" + enc(target), { status: 404 });
  assert.equal((await note(to)).raw, fixture[target]);
  const index = await note("index.md");
  // Either the short or the full path is valid. Everything except the destinations must survive byte for byte.
  const normalize = raw => raw.replace(/\[\[(?:archive\/)?renamed(?=[|#\]])/g, "[[DEST")
    .replace(/\]\((?:\.\/)?archive\/renamed\.md\)/g, "](DEST)");
  const expected = raw => raw.replace(/\[\[(?:folder\/)?note(?=[|#\]])/gi, "[[DEST").replace("](folder/note.md)", "](DEST)");
  assert.equal(normalize(index.raw), expected(fixture["index.md"]));
  assert.equal(index.links.filter(l => l.resolved === to).length, 6);
  const reader = await note("people/reader.md");
  assert.equal(normalize(reader.raw), expected(fixture["people/reader.md"]));
  assert.equal(reader.links[0].resolved, to);
  assert.equal(reader.links[1].resolved, "longer-folder/note.md");
  assert.equal(reader.links[2].resolved, to);
  assert.deepEqual(await api("/blocks/blockid"), { ...block, path: to });
  // The move itself adds a wikilink to the destination in the change log.
  assert.deepEqual(paths((await links(to)).backlinks), ["changes.md", "index.md", "people/reader.md"]);

  const undo = await post("/changes/" + moved.commit + "/undo", {}, "Reviewer");
  checkCommit(undo.undoCommit, "Reviewer", target, fixture[target], files);
  assert(!fs.existsSync(path.join(vault, to)), "undo kept the moved copy");
  for (const file of ["index.md", "people/reader.md"]) assert.equal((await note(file)).raw, fixture[file]);
  return "one commit moves the note and rewrites both referrers, all other text intact, undo restores all of it";
}

async function concurrentWrites() {
  const start = git("rev-parse", "HEAD");
  const jobs = Array.from({ length: 20 }, (_, i) => {
    const agent = i % 2 ? "B" : "A";
    const file = "parallel/" + agent + "-" + Math.floor(i / 2) + ".md";
    return { agent, file, content: "# " + file + "\n" };
  });
  const results = await Promise.allSettled(jobs.map(({ agent, file, content }) =>
    post("/notes", { path: file, content }, agent)));
  const errors = results.filter(r => r.status === "rejected");
  assert(!errors.length, errors.length + " failed requests: " + errors[0]?.reason);
  const commits = results.map(r => r.value.commit);
  assert.equal(new Set(commits).size, 20, "each write needs its own commit");
  for (const [i, { agent, file, content }] of jobs.entries()) {
    checkCommit(commits[i], agent, file, content);
  }
  assert.deepEqual(paths(await api("/notes?folder=parallel")), jobs.map(j => j.file).sort());
  assert(!/index\.lock/i.test(serverLog), "server reported a Git index.lock error");
  assert(!fs.existsSync(path.join(vault, ".git/index.lock")));
  assert.equal(git("status", "--porcelain"), "");
  // One content commit and one changes.md commit per write.
  assert.equal(git("rev-list", "--count", start + "..HEAD"), "40");
  git("fsck", "--no-dangling");
  return "10 writes each by A and B, 20 intact files, commits and log entries, clean Git index";
}

// Distinct files cannot reveal a lost update, so make both agents append to the same one.
async function contendedWrites() {
  const file = "parallel/shared.md";
  const jobs = Array.from({ length: 20 }, (_, i) => ({ agent: i % 2 ? "B" : "A", text: "line " + i }));
  const commits = await Promise.all(jobs.map(({ agent, text }) =>
    post("/notes/" + enc(file) + "/append", { text }, agent).then(out => out.commit)));
  const lines = fs.readFileSync(path.join(vault, file), "utf8").trimEnd().split("\n");
  assert.deepEqual(lines.sort(), jobs.map(j => j.text).sort(), "lost or duplicated appends");
  assert.equal(new Set(commits).size, 20);
  for (const [i, { agent, text }] of jobs.entries()) {
    assert.equal(git("log", "-1", "--format=%an", commits[i]), agent + " (Agent)");
    const added = git("show", "--format=", "--unified=0", commits[i]).split("\n").filter(l => /^\+(?!\+\+ )/.test(l));
    assert.deepEqual(added, ["+" + text], "commit " + commits[i] + " contains another agent's text");
  }

  const date = "2001-03-04";
  await Promise.all(["A", "B", "A", "B"].map((agent, i) => post("/journal/append", { date, text: "- " + i }, agent)));
  const day = fs.readFileSync(path.join(vault, "journal", date + ".md"), "utf8").split("\n");
  assert.deepEqual(day.sort(), ["", "", "# " + date, "- 0", "- 1", "- 2", "- 3", "Fixture day " + date], "template repeated or entries lost");
  assert.equal(git("status", "--porcelain"), "");
  return "20 appends to one note all kept and attributed, 4 racing journal entries start one day";
}

// Make one disk operation fail, a write only after half of its data. After a crash, no later operation runs either.
async function withFailure(step, crash, run) {
  const real = {};
  let count = 0;
  for (const name of ["writeFileSync", "linkSync", "renameSync", "rmSync"]) {
    real[name] = fs[name];
    fs[name] = (...args) => {
      const tidying = name === "rmSync" && args[0].endsWith(".brain-tmp");
      if (!tidying) count++;
      if (tidying ? !crash || count < step : count !== step && !(crash && count > step)) return real[name](...args);
      if (name === "writeFileSync" && count === step) real[name](args[0], Buffer.from(args[1]).subarray(0, 4));
      throw Object.assign(new Error("simulated disk failure"), { code: "EIO" });
    };
  }
  let failure;
  try { await run(); } catch (err) { failure = err; } finally { Object.assign(fs, real); }
  assert.equal(failure?.code, count >= step ? "EIO" : undefined, failure?.message || "a failed write was reported as done");
  return count >= step;
}

// These load the vault module into this process, on a small vault of its own, to interfere with its disk operations.
async function failureChecks() {
  const dir = path.join(scratch, "direct");
  const header = "# Agent Changes\n\n| Time (ET) | Agent | Action | Path | Summary | Commit |\n| --- | --- | --- | --- | --- | --- |\n";
  seed(dir, {
    "folder/note.md": "# Note\n[up](../index.md) [[reader]]\n",
    "index.md": "# Index\n[[folder/note\\|n]] [x](folder/note.md)\n",
    "reader.md": "# Reader\n[[note]]\n",
    "attachments/img.png": "old image",
    "changes.md": header + "| seeded | A | create | [[folder/note]] | first | `seeded` |\n",
  });
  Object.assign(process.env, { BRAIN_VAULT_DIR: dir, GIT_CONFIG_GLOBAL: devNull });
  const direct = await import("../vault.mjs");
  assert.equal(direct.VAULT_DIR, dir, "refusing to touch another vault");

  // New log rows contain the time and a commit hash, so leave them out of comparisons.
  const state = () => {
    const files = contents(dir);
    return { ...files, "changes.md": files["changes.md"].replace(/^\|.* `[0-9a-f]{7,}` \|\n/gm, "") };
  };
  const reset = () => { gitIn(dir, "reset", "-q", "--hard", start); gitIn(dir, "clean", "-qfdx"); };
  const start = gitIn(dir, "rev-parse", "HEAD"), before = state();
  const move = () => direct.moveNote({ from: "folder/note.md", to: "archive/2026/moved.md" });
  const create = () => direct.writeNote({ relPath: "new/created.md", content: "# Created\n", mustBeNew: true });
  const attach = overwrite => direct.writeAttachment({ name: "img.png", content: Buffer.from("new image"), overwrite });

  for (const [name, run] of Object.entries({
    create, edit: () => direct.writeNote({ relPath: "index.md", content: "# New index\n" }),
    append: () => direct.appendNote({ relPath: "index.md", text: "One more line" }), attachment: () => attach(true), move,
  })) {
    await test(`Interrupted ${name}`, async () => {
      reset();
      await run();
      const after = state();
      assert.notDeepEqual(after, before);
      let steps;
      for (const crash of [false, true]) {
        for (let step = 1; ; step++) {
          reset();
          if (!await withFailure(step, crash, run)) { steps = step - 1; break; }
          const label = `${crash ? "crash" : "failure"} at step ${step}: `, now = state();
          if (!crash) {
            const undone = gitIn(dir, "rev-parse", "HEAD") === start;
            assert.deepEqual(now, undone ? before : after, label + "neither the old nor the new state");
            continue;
          }
          // Nothing could be undone. Even so, each file is whole, no file is lost and every link works.
          for (const [file, text] of Object.entries(now)) {
            if (!file.endsWith(".brain-tmp")) assert([before[file], after[file]].includes(text), label + file + " is incomplete");
          }
          const kept = files => Object.keys(files).every(file => file in now);
          assert(kept(before) || kept(after), label + "a file is missing");
          for (const { rel } of direct.walkMarkdownFiles()) assert.deepEqual(direct.getLinks(rel).unresolved, [], label + "broken link in " + rel);
          direct.removeTempFiles();
          assert.deepEqual(unfinished(dir), []);
        }
      }
      assert(steps >= 4, "only " + steps + " disk operations were seen");
      return `old or new version after an error or a crash at each of ${steps} disk operations`;
    });
  }
  await test("Name taken during a write", async () => {
    // Another program creates the file after Brain has checked that the name is free.
    const write = fs.writeFileSync;
    for (const [file, run] of [["new/created.md", create], ["attachments/new.png", () => direct.writeAttachment({ name: "new.png", content: "ours" })], ["archive/2026/moved.md", move]]) {
      reset();
      fs.writeFileSync = (...args) => {
        fs.writeFileSync = write;
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        write(path.join(dir, file), "theirs");
        return write(...args);
      };
      try { await assert.rejects(run, { status: 409 }, file + " was not refused"); } finally { fs.writeFileSync = write; }
      assert.deepEqual(state(), { ...before, [file]: "theirs" });
    }
    return "create, upload and move return 409 and keep the other program's file";
  });
  await test("File permissions", async () => {
    reset();
    const mode = file => (fs.statSync(path.join(dir, file)).mode & 0o777).toString(8);
    fs.chmodSync(path.join(dir, "index.md"), 0o600);
    await direct.writeNote({ relPath: "index.md", content: "# Private\n[[folder/note]]\n" });
    assert.equal(mode("index.md"), "600");
    // Replacing a file needs no write permission on it, so a read-only note has to be refused on purpose.
    fs.chmodSync(path.join(dir, "reader.md"), 0o444);
    const now = state();
    for (const run of [move, () => direct.appendNote({ relPath: "reader.md", text: "x" })]) {
      await assert.rejects(run, { code: "EACCES" });
      assert.deepEqual(state(), now);
    }
    assert.equal(mode("reader.md"), "444");
    return "edits keep a note's mode, and a read-only note stops the edit or the whole move";
  });
}

async function mcpChecks() {
  await test("MCP initialization and resources", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "backtest", version: "1" } });
    assert(init.capabilities.tools);
    await request("/mcp", { method: "POST", status: 202, body: { jsonrpc: "2.0", method: "notifications/initialized" } });
    await rpc("ping");
    const uri = "brain:///" + target;
    assert((await rpc("resources/list")).resources.some(r => r.uri === uri));
    assert.equal((await rpc("resources/read", { uri })).contents[0].text, fixture[target]);
    return "initialize, notification, ping, resources/list and resources/read";
  });

  const call = (name, args, verify) => test("MCP " + name, async () => {
    const result = await rpc("tools/call", { name, arguments: args }, "Connector");
    const part = result.content[0];
    assert(!result.isError, part.text);
    assert.equal(part.type, "text");
    await verify(JSON.parse(part.text));
    return "tools/call result verified";
  });
  await call("search_notes", { query: "starling", tag: "topic" }, rows => assert.deepEqual(paths(rows), [target]));
  await call("list_notes", { folder: "folder" }, rows => assert.deepEqual(paths(rows), [target]));
  await call("read_note", { path: target }, n => assert.equal(n.raw, fixture[target]));
  await call("get_links", { path: "index.md" }, checkLinks);
  await call("list_tags", {}, checkTags);
  await call("list_tree", {}, checkTree);
  await call("get_block", { blockId: "blockid" }, result => assert.deepEqual(result, block));
  await call("list_templates", {}, rows => assert(paths(rows).includes("templates/meeting.md")));
  await call("list_attachments", {}, files => assert(files.includes(image)));

  const file = "inbox/mcp.md";
  const verify = (file, content) => out => checkCommit(out.commit, "Connector", file, content);
  await call("create_note", { path: file, content: "First" }, verify(file, "First"));
  await call("edit_note", { path: file, content: "Second" }, verify(file, "Second"));
  let hash;
  await call("append_note", { path: file, text: "Third" }, out => {
    hash = out.commit;
    verify(file, "Second\nThird\n")(out);
  });
  await call("get_changes", { limit: 1 }, rows => {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].shortHash, hash);
  });
  await call("undo_change", { hash }, out => {
    assert.equal(out.reverted, hash);
    assert(checkCommit(out.undoCommit, "Connector", file, "Second").includes("| undo |"));
  });
  const to = "projects/moved.md";
  await call("move_note", { from: file, to }, out => {
    // Earlier log entries link to this note, so the move rewrites them too.
    checkCommit(out.commit, "Connector", to, "Second", [file, to, "changes.md"]);
    assert(!fs.existsSync(path.join(vault, file)));
  });
  const date = "2001-02-03";
  const text = "# " + date + "\n\nFixture day " + date + "\n";
  await call("get_daily", { date }, daily => {
    assert.deepEqual([daily.date, daily.exists, daily.note.raw], [date, false, text]);
    assert(!fs.existsSync(path.join(vault, daily.note.path)), "reading a day created its note");
  });
  await call("append_daily", { date, text: "MCP entry" }, verify("journal/" + date + ".md", text + "MCP entry\n"));
  await call("create_from_template", { template: "meeting", path: "inbox/Agenda.md", vars: { topic: "Finches" } },
    verify("inbox/Agenda.md", "# Agenda\n" + today() + " / Finches\n"));

  await test("MCP agent argument", async () => {
    const result = await rpc("tools/call", { name: "create_note", arguments: { path: "inbox/named.md", content: "Hi", agent: "Named" } }, "Connector");
    checkCommit(JSON.parse(result.content[0].text).commit, "Named", "inbox/named.md", "Hi");
    return "explicit agent name used as Git author";
  });
  await test("MCP errors", async () => {
    const head = git("rev-parse", "HEAD");
    for (const [name, args] of [["create_note", { path: target, content: "x" }], ["read_note", { path: "absent" }],
      ["edit_note", { path: target }], ["get_block", { blockId: "absent" }], ["undo_change", { hash: "nope" }], ["no_such_tool", {}]]) {
      const reply = await rpcReply("tools/call", { name, arguments: args });
      assert(reply.error?.message || (reply.result?.isError && reply.result.content[0].text), name + " did not report an error");
    }
    assert((await rpcReply("no/such/method")).error);
    assert.equal(git("rev-parse", "HEAD"), head);
    return "duplicate, missing, invalid and unknown calls report errors without a commit";
  });
}

// A real Chrome, driven over its debugging pipe: no package to install and no port to open.
async function openBrowser() {
  const bin = process.env.CHROME_BIN || "/usr/bin/google-chrome";
  fs.accessSync(bin, fs.constants.X_OK);
  chrome = spawn(bin, ["--headless=new", "--remote-debugging-pipe", "--user-data-dir=" + path.join(scratch, "chrome"), "--window-size=1280,800",
    "--no-first-run", "--disable-background-networking", "--disable-component-update", "about:blank"], {
    detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: { PATH: process.env.PATH, HOME: scratch },
  });
  const waiting = new Map(), problems = [];
  let lastId = 0, loads = 0, buffer = "", sessionId;
  const settle = (id, error, result) => {
    const call = waiting.get(id);
    if (!call) return;
    waiting.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(error); else call.resolve(result);
  };
  const closed = () => { for (const id of [...waiting.keys()]) settle(id, new Error("Chrome closed")); };
  for (const source of [chrome, ...chrome.stdio.slice(3)]) source.on("error", closed).on("close", closed);
  chrome.stdio[4].setEncoding("utf8").on("data", chunk => {
    const messages = (buffer + chunk).split("\0");
    buffer = messages.pop();
    for (const { id, result, error, method, params } of messages.map(text => JSON.parse(text))) {
      if (method === "Runtime.exceptionThrown") problems.push(params.exceptionDetails.exception?.description || params.exceptionDetails.text);
      if (method === "Log.entryAdded" && params.entry.level === "error") problems.push(params.entry.text);
      // A failed test can leave unsaved text behind. Leave the page anyway, so the next test still runs.
      if (method === "Page.javascriptDialogOpening") call("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
      if (id) settle(id, error && new Error(error.message), result);
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = ++lastId;
    const timer = setTimeout(() => settle(id, new Error("Chrome did not answer " + method)), 10000);
    waiting.set(id, { resolve, reject, timer });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  });
  const { targetId } = await call("Target.createTarget", { url: "about:blank" });
  ({ sessionId } = await call("Target.attachToTarget", { targetId, flatten: true }));
  for (const domain of ["Page", "Runtime", "Log"]) await call(domain + ".enable");

  const run = async expression => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  };
  const until = async expression => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const value = await run(expression).catch(() => null);
      if (value) return value;
      assert(Date.now() < deadline, "the page never reached " + expression);
      await delay(20);
    }
  };
  return {
    problems, run, until,
    async open(href) {
      // With only a new #fragment, the browser would keep the old page and the list of notes it has loaded.
      const url = new URL(href);
      url.searchParams.set("load", ++loads);
      const { errorText } = await call("Page.navigate", { url: url.href });
      assert(!errorText, `${href} did not open: ${errorText}`);
      await until("document.readyState === 'complete'");
    },
    type: text => call("Input.insertText", { text }),
    async enter() {
      for (const type of ["keyDown", "keyUp"]) {
        await call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" && { text: "\r" }) });
      }
    },
  };
}

async function browserChecks() {
  let page;
  if (!await test("Chrome", async () => { page = await openBrowser(); return page.run("navigator.userAgent"); })) return;
  const find = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const uiTest = (name, run) => test("UI " + name, async () => {
    page.problems.length = 0;
    const detail = await run();
    assert.deepEqual(page.problems, [], "errors in the browser console");
    return detail;
  });

  const date = today(), file = `journal/${date}.md`, href = "#/note/" + file;
  const template = `# ${date}\n\nFixture day ${date}\n`;
  const inRail = find(`#railTree a[href="${href}"]`);
  const saved = () => fs.readFileSync(path.join(vault, file), "utf8");
  // Earlier checks have written today's note. Take it away, as on a new morning.
  const newDay = () => { fs.rmSync(path.join(vault, file)); commitFixture(vault, "New day"); };

  await uiTest("today's first line", async () => {
    newDay();
    await changesNothing(async () => {
      await page.open(base + "/#/today");
      await page.until(find("#railTree a"));
      await page.until(find(".md") + ".textContent.includes('Fixture day')");
      await page.run(find(`.cols a.textlink[href="${href}"]`) + ".click()");
      await page.until(find(".facts") + ".textContent.includes('Not created yet')");
      assert.equal(await page.run(find(".editor") + ".value"), template);
      assert.equal(await page.run(find("[data-move]")), null, "offers to move a note that does not exist");
      assert(!await page.run("!!" + inRail));
    });
    await page.run(find("[data-back]") + ".click()");
    await page.until(find(".composer textarea"));
    await page.run(find(".composer textarea") + ".focus()");
    await page.type("Heard a wren");
    await page.enter();
    await page.until(inRail);
    await page.until(find(".md li") + ".textContent === 'Heard a wren'");
    assert.equal(saved(), template + "- Heard a wren\n");
    return "opening Today and its note writes nothing, the first line starts the day from its template and the rail lists it";
  });
  await uiTest("today's note in the editor", async () => {
    newDay();
    await page.open(`${base}/${href}?edit=1`);
    await page.until(find(".editor") + ".hidden === false");
    await page.run(`{ const box = ${find(".editor")}; box.focus(); box.setSelectionRange(box.value.length, box.value.length); }`);
    await page.type("Typed in the editor");
    await page.run(find("[data-save]") + ".click()");
    await page.until(inRail);
    await page.until(find(".facts") + ".textContent.includes('Edited')");
    assert.equal(saved(), template + "Typed in the editor");
    return "saving the preview creates the note and refreshes the rail";
  });
  await uiTest("change log", async () => {
    await page.open(base + "/#/note/changes.md?edit=1");
    await page.until(find(".md table"));
    const shown = await page.run(`[".seg", "[data-move]", ".editor"].filter(s => document.querySelector(s)?.checkVisibility())`);
    assert.deepEqual(shown, [], "offers changes that the server refuses");
    return "read-only: no Edit switch, editor or Move button";
  });
  await uiTest("search highlights", async () => {
    const file = "projects/entities.md", title = "Salt & <pepper>", text = `lt gt amp quot 39: a<b && c>d "e"`;
    await post("/notes", { path: file, content: `# ${title}\n\n${text}\n` }, "Writer");
    const terms = ["lt", "gt", "amp", "quot", "39", "<", "&&", '"e"'];
    for (const term of terms) {
      await page.open(base + "/#/search?q=" + enc(term));
      const row = find(`.results a[href="#/note/${file}"]`);
      await page.until(row);
      const [shown, marks] = await page.run(`[${row}.textContent, [...${row}.querySelectorAll("mark")].map(m => m.textContent.toLowerCase())]`);
      assert(shown.startsWith(title) && shown.endsWith(text), `searching for ${term} shows ${shown}`);
      const count = (title + text).toLowerCase().split(term).length - 1;
      assert.deepEqual(marks, Array(count).fill(term), "wrong highlights for " + term);
    }
    return terms.join(" ") + " highlighted without breaking the text around them";
  });
  await test("Forged requests in a browser", async () => {
    const site = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<title>Elsewhere</title><p>Another site</p><script>document.title = 'Ran at ' + origin</script>");
    });
    await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
    const { port } = site.address(), create = { path: "inbox/forged.md", content: "x" };
    const forged = [["/api/v1/notes", create], ["/api/v1/notes", create, "application/json"],
      ["/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_note", arguments: create } }],
      ["/sb/.runtime/lua", `space.writePage("forged", "x")`]];
    try {
      await changesNothing(async () => {
        for (const origin of [`http://localhost:${port}`, `http://127.0.0.1:${port}`]) { // another site, and another port of this one
          await page.open(origin);
          await page.until(`document.title === "Ran at ${origin}"`);
          await page.run(`Promise.allSettled(${JSON.stringify(forged)}.map(([route, body, type]) => fetch(${JSON.stringify(base)} + route, {
            method: "POST", mode: type ? "cors" : "no-cors", headers: type ? { "Content-Type": type } : {}, body: body.path || body.id ? JSON.stringify(body) : body,
          })))`);
        }
      });
      // SilverBullet fetches pages from other sites for its plugins. Opened directly, one would run as part of Brain.
      await page.open(`${base}/sb/.proxy/127.0.0.1:${port}/`);
      assert.deepEqual(await page.run(`[${find("p")}.textContent, document.title]`), ["Another site", "Elsewhere"], "a proxied page ran its script");
    } finally {
      site.close();
      site.closeAllConnections();
    }
    return "another site's page cannot write through the API, MCP or SilverBullet, nor run scripts through SilverBullet's proxy";
  });
}

async function run() {
  await test("Service bind addresses", () => checkPublicBinds(8785, 8786));
  await checkConfig();
  if (!live) {
    setup();
    await test("Reject unsafe binds", async () => {
      // Node treats an empty host as every interface. A safe first entry must not start listening either.
      const unsafe = ["0.0.0.0", "::", "198.51.100.10", "127.0.0.1,0.0.0.0", ""];
      for (const hosts of unsafe) {
        const label = `BRAIN_BIND_HOSTS="${hosts}"`;
        start(hosts);
        try {
          const code = await Promise.race([serverExit, delay(3000, null, { ref: false })]);
          assert(code > 0, label + " was not refused with a nonzero exit");
          const reason = hosts.split(",").at(-1) || "BIND_HOSTS";
          assert(serverLog.includes(reason), `${label} failed for another reason: ${serverLog}`);
          assert.doesNotMatch(serverLog, /EADDR|listening on/i);
        } finally { await stop(); }
      }
      return "refused before listening: " + unsafe.map(h => JSON.stringify(h)).join(" ");
    });
  }
  const healthy = await test("Server health", async () => {
    if (!live) start("127.0.0.1");
    const health = await ready("/health");
    assert.equal(health.ok, true);
    if (!live) {
      assert.equal(health.vault, vault, "wrong scratch vault");
      assert(listeners().some(s => s.port === 8795 && s.line.includes("pid=" + server.pid + ",")), "server does not own 8795");
    }
    return base + "/health";
  });
  if (!healthy && !live) {
    await test("UI inline JavaScript", () => checkScripts(fs.readFileSync(path.join(app, "index.html"), "utf8")));
    return;
  }
  await commonChecks();
  if (!live) {
    await test("Scratch bind addresses", () => checkBinds(8795, 8796, ["127.0.0.1"]));
    await test("Unfinished write", () => {
      assert.deepEqual(unfinished(vault), []);
      return "leftover from a crash cleared at startup";
    });
    await test("Cross-site requests", crossSiteCheck);
    await fixtureReads();
    await restWrites();
    await mcpChecks();
    await test("Protected change log", protectedLog);
    await test("Move and rewrite links", moveCheck);
    await parsingChecks();
    await test("Concurrent agent writes", concurrentWrites);
    await test("Contended agent writes", contendedWrites);
    await failureChecks();
    await browserChecks();
    const restart = async () => { await stop(); start("127.0.0.1"); await ready("/health"); };
    await meetingChecks({ test, api, post, put, request, rpc, base, vault, scratch, git, restart });
  } else {
    await test("Read a note", async () => {
      // Keep paths and text out of the messages, because these are personal notes.
      const [first] = await api("/notes");
      assert(first?.path, "vault has no notes");
      const n = await note(first.path);
      assert(n.path === first.path && typeof n.raw === "string", "note read does not match the listing");
      assert(Array.isArray(n.links) && Array.isArray((await links(first.path)).backlinks), "links missing");
      return "note, links and backlinks readable without credentials";
    });
  }
  await test("OpenAPI", checkOpenApi);
}

try {
  await run();
} catch (err) {
  await test("Runner", () => { throw err; });
} finally {
  try {
    await stop();
    cleanup();
  } catch (err) {
    await test("Cleanup", () => { throw err; });
  }
  const passed = results.filter(r => r.pass).length;
  const summary = { startedAt, mode: live ? "read-only" : "scratch", base, passed, failed: results.length - passed, tests: results };
  fs.writeFileSync(report, JSON.stringify(summary, null, 2) + "\n");
}
