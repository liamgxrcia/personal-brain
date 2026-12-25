
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const APP_DIR = path.resolve(import.meta.dirname, "..");
const PORT = Number(process.env.BRAIN_PORT || 8795);
const SB_PORT = Number(process.env.SB_PORT || 8796);
const BASE = "http://127.0.0.1:" + PORT;
const SHOT_DIR = process.env.BRAIN_SHOT_DIR || "/tmp/brain-screens-features";
fs.mkdirSync(SHOT_DIR, { recursive: true });

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "brain-graph-test-"));
const vault = path.join(scratch, "vault");
fs.mkdirSync(path.join(vault, "inbox"), { recursive: true });
fs.mkdirSync(path.join(vault, "projects"), { recursive: true });
fs.mkdirSync(path.join(vault, "people"), { recursive: true });

fs.writeFileSync(path.join(vault, "index.md"), "---\ntitle: Brain Home\ntags: [hub]\n---\n# Brain Home\nLinks to [[projects/alpha]], [[projects/beta]], and [[people/sam]].\n");
fs.writeFileSync(path.join(vault, "projects/alpha.md"), "---\ntitle: Alpha\ngroup: alpha\ntags: [startup, product]\n---\n# Alpha\n- TODO Ship 3D graph benchmark SCHEDULED: <2026-12-26> DEADLINE: <2026-12-28>\n  id:: 11111111-2222-4333-8444-555555555555\n- Connected to [[people/sam]] and [[index]] ^evblock\n");
fs.writeFileSync(path.join(vault, "projects/beta.md"), "---\ntitle: Beta\ngroup: beta\ntags: [startup, legal]\n---\n# Beta\nEmbed: {{embed ((11111111-2222-4333-8444-555555555555))}}\nRef: ((evblock)) and [[projects/alpha]].\n");
fs.writeFileSync(path.join(vault, "people/sam.md"), "---\ntitle: Sam Lee\ngroup: people\ntags: [team]\n---\n# Sam Lee\nWorks on [[projects/alpha]].\n");
fs.writeFileSync(path.join(vault, "inbox/orphan-idea.md"), "---\ntitle: Orphan Idea\ntags: [scratch]\n---\n# Orphan Idea\nStandalone note.\n");

let passed = 0, failed = 0;
async function test(name, fn) {
  try {
    const detail = await fn();
    passed++;
    console.log("PASS", name, "-", detail || "ok");
  } catch (err) {
    failed++;
    console.log("FAIL", name, "-", err.stack || err.message);
  }
}

const srv = spawn(process.execPath, [path.join(APP_DIR, "server.mjs")], {
  env: {
    PATH: process.env.PATH, HOME: scratch, TZ: "America/New_York",
    BRAIN_PORT: String(PORT), BRAIN_BIND_HOSTS: "127.0.0.1",
    BRAIN_VAULT_DIR: vault, BRAIN_ORGANIZER_AUTO: "0",
    SB_PORT: String(SB_PORT), SB_DATA: path.join(scratch, "sb-data"), SB_UPDATE_CHECK: "0",
    SB_BIN: process.env.SB_BIN || path.join(os.homedir(), ".local/bin/silverbullet"),
  },
  stdio: ["ignore", "pipe", "pipe"],
});

async function waitReady() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + "/health");
      if (r.ok) return;
    } catch {}
    await delay(200);
  }
  throw new Error("Server did not become ready");
}

function cdpConnect(wsUrl) {
  const u = new URL(wsUrl);
  return new Promise((resolve, reject) => {
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      host: u.hostname, port: u.port, path: u.pathname + u.search,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": key, "Sec-WebSocket-Version": "13" },
    });
    req.on("error", reject);
    req.on("upgrade", (res, socket, head) => {
      let buf = Buffer.from(head), frags = [], seq = 0;
      const pending = new Map();
      const sendFrame = (text) => {
        const data = Buffer.from(text, "utf8");
        const mask = crypto.randomBytes(4);
        let header;
        if (data.length < 126) header = Buffer.from([0x81, 0x80 | data.length]);
        else if (data.length < 65536) { header = Buffer.alloc(4); header[0]=0x81; header[1]=0xfe; header.writeUInt16BE(data.length, 2); }
        else { header = Buffer.alloc(10); header[0]=0x81; header[1]=0xff; header.writeBigUInt64BE(BigInt(data.length), 2); }
        const masked = Buffer.alloc(data.length);
        for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
        socket.write(Buffer.concat([header, mask, masked]));
      };
      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const fin = (buf[0] & 0x80) !== 0, op = buf[0] & 0x0f;
          let len = buf[1] & 0x7f, off = 2;
          if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
          else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
          if (buf.length < off + len) return;
          const data = buf.subarray(off, off + len);
          buf = buf.subarray(off + len);
          if (op === 8) { socket.end(); return; }
          if (op === 9) continue;
          frags.push(data);
          if (fin) {
            const msg = JSON.parse(Buffer.concat(frags).toString("utf8"));
            frags = [];
            if (msg.id && pending.has(msg.id)) {
              const { res, rej } = pending.get(msg.id);
              pending.delete(msg.id);
              if (msg.error) rej(new Error(msg.error.message));
              else res(msg.result);
            }
          }
        }
      });
      resolve({
        call(method, params = {}) {
          const id = ++seq;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            sendFrame(JSON.stringify({ id, method, params }));
          });
        },
        close() { socket.end(); },
      });
    });
    req.end();
  });
}

let chrome;
try {
  await waitReady();

  await test("GET /api/v1/graph returns enriched nodes, edges, tags & blockrefs", async () => {
    const r = await fetch(BASE + "/api/v1/graph");
    assert.equal(r.status, 200);
    const g = await r.json();
    assert(Array.isArray(g.nodes) && g.nodes.length >= 5, "nodes missing");
    assert(Array.isArray(g.edges) && g.edges.length >= 4, "edges missing");
    const ev = g.nodes.find((n) => n.id === "projects/alpha.md");
    assert(ev && ev.group === "alpha" && ev.degree >= 2 && ev.orphan === false, "alpha metadata missing");
    const orph = g.nodes.find((n) => n.id === "inbox/orphan-idea.md");
    assert(orph && orph.orphan === true, "orphan flag missing");
    assert(g.edges.some((e) => e.type === "wikilink"), "wikilink edge type missing");
    assert(g.edges.some((e) => e.type === "blockref") || (g.tagNodes && g.tagNodes.length > 0), "tagNodes/blockref missing");
    return g.nodes.length + " nodes, " + g.edges.length + " edges, " + (g.tagNodes || []).length + " tagNodes";
  });

  await test("Offline /vendor/3d-force-graph and feature UI modules served with 200", async () => {
    for (const u of ["/vendor/force-graph-3d.min.mjs", "/vendor/d3-force-3d.min.js", "/assets/graph3d-ui.js", "/assets/recorder-ui.js", "/assets/outliner-ui.js", "/assets/organizer-ui.js"]) {
      const r = await fetch(BASE + u);
      assert.equal(r.status, 200, u + " returned " + r.status);
      const txt = await r.text();
      assert(txt.length > 100, u + " empty");
    }
    return "all 6 offline vendor & feature UI bundles served 200 OK";
  });

  const dbgPort = 19222 + Math.floor(Math.random() * 500);
  const userDir = path.join(scratch, "chrome-profile");
  chrome = spawn("google-chrome-stable", [
    "--headless=new", "--no-sandbox", "--disable-dev-shm-usage",
    "--enable-webgl", "--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader",
    "--remote-debugging-port=" + dbgPort,
    "--user-data-dir=" + userDir,
    "about:blank",
  ], { stdio: "ignore" });

  let targets = [];
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch("http://127.0.0.1:" + dbgPort + "/json/list");
      targets = await r.json();
      if (targets.some((t) => t.type === "page")) break;
    } catch {}
    await delay(250);
  }
  const page = targets.find((t) => t.type === "page");
  assert(page, "Chrome CDP page not found");
  const cdp = await cdpConnect(page.webSocketDebuggerUrl);
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");

  const shot = async (name, width, height) => {
    await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 2, mobile: width < 500 });
    await delay(900);
    const { data } = await cdp.call("Page.captureScreenshot", { format: "png" });
    const outPath = path.join(SHOT_DIR, name);
    fs.writeFileSync(outPath, Buffer.from(data, "base64"));
    assert(fs.statSync(outPath).size > 5000, name + " screenshot too small");
    return outPath;
  };

  const navAndWait = async (hash, waitMs = 1800) => {
    await cdp.call("Page.navigate", { url: BASE + "/" + hash });
    await delay(waitMs);
  };

  await test("Render 3D Force Graph in browser (desktop & phone screenshots)", async () => {
    await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
    await navAndWait("#/graph", 2800);
    const info = await cdp.call("Runtime.evaluate", {
      expression: "JSON.stringify({ hasBench: typeof window.__brainGraphBench === 'function', canvases: document.querySelectorAll('canvas').length, title: document.title })",
      returnByValue: true,
    });
    const parsed = JSON.parse(info.result.value);
    assert(parsed.hasBench, "window.__brainGraphBench missing");
    assert(parsed.canvases >= 1, "no graph canvas rendered");
    await shot("desktop-graph-3d.png", 1440, 900);
    await shot("phone-graph-3d.png", 390, 844);
    return "canvases=" + parsed.canvases + ", desktop + phone screenshots saved";
  });

  await test("5,000-node 3D graph benchmark via window.__brainGraphBench(5000)", async () => {
    await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    await navAndWait("#/graph", 1600);
    const res = await cdp.call("Runtime.evaluate", {
      expression: "window.__brainGraphBench(5000).then(r => JSON.stringify(r))",
      awaitPromise: true,
      returnByValue: true,
    });
    const bench = JSON.parse(res.result.value);
    assert.equal(bench.nodeCount, 5000, "expected 5000 nodes");
    assert(bench.edgeCount >= 5000, "expected >=5000 edges");
    assert(typeof bench.fps === "number" && bench.fps > 0, "invalid fps: " + bench.fps);
    return "mode=" + bench.mode + ", nodes=" + bench.nodeCount + ", edges=" + bench.edgeCount + ", fps=" + bench.fps.toFixed(1) + ", renderMs=" + bench.renderMs;
  });

  await test("Capture desktop & phone screenshots of Meetings, Outliner/Tasks/Queries & Organizer", async () => {
    const views = [
      ["#/meetings", "meetings"],
      ["#/outliner/projects/alpha.md", "outliner"],
      ["#/tasks", "tasks"],
      ["#/queries", "queries"],
      ["#/organizer", "organizer"],
    ];
    for (const [hash, label] of views) {
      await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
      await navAndWait(hash, 1200);
      await shot("desktop-" + label + ".png", 1440, 900);
      await shot("phone-" + label + ".png", 390, 844);
    }
    return "10 additional screenshots (desktop + phone for meetings, outliner, tasks, queries, organizer)";
  });

  cdp.close();
} finally {
  if (chrome && !chrome.killed) chrome.kill("SIGTERM");
  if (!srv.killed) srv.kill("SIGTERM");
  await delay(400);
  fs.rmSync(scratch, { recursive: true, force: true });
}

console.log("\n" + (failed === 0 ? "PASS" : "FAIL") + ": " + passed + " passed, " + failed + " failed, " + (passed + failed) + " total");
process.exit(failed === 0 ? 0 : 1);
