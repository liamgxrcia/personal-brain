import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import * as vault from "./vault.mjs";
import * as recorder from "./recorder.mjs";
import * as outliner from "./outliner.mjs";
import * as organizer from "./organizer.mjs";
import { handleMcpJsonRpc, getOpenApiSpec } from "./mcp.mjs";
import { ICON_SVG, MANIFEST_JSON, SW_JS, renderAppHtml } from "./ui.mjs";

const PORT = Number(process.env.BRAIN_PORT || 8785);
const ALLOWED_HOSTS = (process.env.BRAIN_ALLOWED_HOSTS || "127.0.0.1").split(",").map((h) => h.trim()).filter(Boolean);
const BIND_HOSTS = new Set((process.env.BRAIN_BIND_HOSTS ?? ALLOWED_HOSTS.join(",")).split(",").map((s) => s.trim()));
for (const host of BIND_HOSTS) {
  if (!ALLOWED_HOSTS.includes(host)) {
    console.error(`Refusing unsafe BRAIN_BIND_HOSTS entry ${JSON.stringify(host)}. Allowed addresses are ${ALLOWED_HOSTS.join(", ")}.`);
    process.exit(1);
  }
}

// The names this server answers to. A request for any other host is a DNS-rebinding attempt.
const TAILNET_NAME = (process.env.BRAIN_TAILNET_HOST || "").trim().toLowerCase();
const SERVER_NAMES = [...ALLOWED_HOSTS, "localhost", "[::1]", ...(TAILNET_NAME ? [TAILNET_NAME] : [])];
const OWN_ORIGINS = new Set([...SERVER_NAMES.map((name) => `http://${name}:${PORT}`), ...(TAILNET_NAME ? [`http://${TAILNET_NAME}`, `https://${TAILNET_NAME}`] : [])]);

function serverName(host = "") {
  const wanted = host.toLowerCase();
  return SERVER_NAMES.find((name) => wanted === name || wanted === `${name}:${PORT}`);
}

// Browsers set these headers themselves, so a page on another site cannot hide where it is.
// The one thing it may do is link to the app or the editor. curl and MCP clients send neither header.
function isCrossSite(req, isApi) {
  const { origin, "sec-fetch-site": site, "sec-fetch-dest": dest } = req.headers;
  if (origin !== undefined && !OWN_ORIGINS.has(origin)) return true;
  return site === "cross-site" && (isApi || req.method !== "GET" || dest !== "document");
}

// A browser must ask permission (a CORS preflight, which we never grant) before sending JSON across origins.
function requireJson(req) {
  if (/^application\/json\s*(;|$)/i.test(req.headers["content-type"] || "")) return;
  throw Object.assign(new Error("Content-Type must be application/json"), { status: 415 });
}

const SB_PORT = Number(process.env.SB_PORT || 8786);
const SB_BIN = process.env.SB_BIN || path.join(process.env.HOME, ".local/bin/silverbullet");
const SB_DATA = process.env.SB_DATA || path.join(process.env.HOME, ".local/share/personal-brain/sb-data");

async function readBody(req, maxBytes = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      throw new Error("Payload too large");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function parseJson(bytes) {
  const body = JSON.parse(bytes.toString("utf8") || "{}");
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected a JSON object");
  return body;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}

function actorFor(req, body = {}) {
  return vault.attribution(req.headers["x-agent-name"], body.agent, req.headers["x-brain-client"] === "ui" && (process.env.BRAIN_OWNER_NAME || "Owner"));
}

// --- SilverBullet Child Process Supervisor ---
let sbProc = null;
let shuttingDown = false;

function startSilverBullet() {
  if (shuttingDown) return;
  sbProc = spawn(SB_BIN, ["--hostname", "127.0.0.1", "--port", String(SB_PORT), SB_DATA], {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, TZ: "America/New_York" },
  });
  sbProc.stdout.on("data", (d) => process.stdout.write("[sb] " + d.toString()));
  sbProc.stderr.on("data", (d) => process.stderr.write("[sb] " + d.toString()));
  sbProc.on("error", (err) => console.error("[sb]", err.message));
  sbProc.on("close", (code, sig) => {
    sbProc = null;
    console.log(`[sb] exited code=${code} sig=${sig}`);
    if (!shuttingDown) setTimeout(startSilverBullet, 3000).unref();
  });
}

function proxyToSilverBullet(req, res) {
  const proxyReq = http.request(
    {
      hostname: "127.0.0.1",
      port: SB_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `127.0.0.1:${SB_PORT}` },
    },
    (proxyRes) => {
      const headers = { ...proxyRes.headers };
      // SilverBullet can fetch other sites' pages (/sb/.proxy/). Opened directly, one would run its scripts as ours.
      if ("x-proxy-status-code" in headers) headers["content-security-policy"] = "sandbox";
      res.writeHead(proxyRes.statusCode || 502, headers);
      proxyRes.pipe(res);
    }
  );
  proxyReq.on("error", (err) => {
    if (!res.headersSent) sendJson(res, 502, { error: "SilverBullet upstream unavailable: " + err.message });
    else res.destroy();
  });
  res.on("close", () => proxyReq.destroy());
  req.pipe(proxyReq);
}

function health() {
  return { ok: true, vault: vault.VAULT_DIR, sbRunning: Boolean(sbProc?.pid && !sbProc.killed) };
}

const MEDIA_TYPES = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".pdf": "application/pdf", ".txt": "text/plain",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".mp4": "video/mp4", ".webm": "video/webm",
};

function serveAttachment(res, name) {
  const { abs } = vault.attachmentFile(name);
  if (!fs.existsSync(abs)) return sendJson(res, 404, { error: "Attachment not found" });
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const file = fs.createReadStream(abs, { fd });
  res.on("close", () => file.destroy());
  file.on("error", () => res.destroy());
  res.writeHead(200, {
    "Content-Type": MEDIA_TYPES[path.extname(abs).toLowerCase()] || "application/octet-stream",
    "Content-Security-Policy": "sandbox",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  file.pipe(res);
}

async function uploadAttachment(req, name) {
  const body = parseJson(await readBody(req, 44 * 1024 * 1024)); // a 32 MB file as base64
  if (body.name !== undefined && vault.attachmentFile(body.name).rel !== vault.attachmentFile(name).rel) {
    throw new Error("Attachment name does not match the URL");
  }
  const data = body.contentBase64;
  if (typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 === 1 ||
      (data.includes("=") && data.length % 4 !== 0)) throw new Error("Invalid contentBase64");
  return vault.writeAttachment({ name, content: Buffer.from(data, "base64"), overwrite: body.overwrite === true, ...actorFor(req, body) });
}

async function handleApi(req, res, route, query) {
  const ok = (data) => sendJson(res, 200, data);
  const found = (data, kind = "Note") => data === null ? sendJson(res, 404, { error: kind + " not found" }) : ok(data);
  if (/^(POST|PUT|PATCH|DELETE)$/.test(req.method)) requireJson(req);
  const attachment = route.match(/^\/attachments\/(.+)$/);
  if (attachment) {
    const name = decodeURIComponent(attachment[1]);
    if (req.method === "GET") return serveAttachment(res, name);
    if (req.method === "PUT") return ok(await uploadAttachment(req, name));
  }

  if (route === "/meetings" || route.startsWith("/meetings/")) {
    return recorder.handle(req, res, route.slice("/meetings".length), query, { readBody, parseJson, sendJson, actorFor });
  }

  if (req.method === "GET") {
    switch (route) {
      case "/health": return ok(health());
      case "/notes": return ok(vault.listNotes(query.get("folder") || ""));
      case "/search": return ok(vault.searchNotes(query.get("q") || "", { tag: query.get("tag") }));
      case "/tags": return ok(vault.listTags());
      case "/today": return ok(vault.readDaily(query.get("date")));
      case "/templates": return ok(vault.listTemplates());
      case "/attachments": return ok(vault.listAttachments());
      case "/graph": return ok(vault.buildGraph());
      case "/tree": return ok(vault.listTree());
      case "/changes": return ok(await vault.getChanges(query.get("limit") || 40));
      case "/organizer/status": return ok(await organizer.getStatus());
      case "/openapi.json": return ok(getOpenApiSpec(`http://${serverName(req.headers.host)}:${PORT}`));
    }
    const blocksOf = route.match(/^\/notes\/(.+)\/blocks$/);
    if (blocksOf) {
      const name = decodeURIComponent(blocksOf[1]), blocks = vault.listBlocks(name);
      // With no blocks to list, "folder/blocks" can also be the path of a real note.
      const note = blocks?.length || /\.md$/i.test(name) ? null : vault.readNote(name + "/blocks");
      return found(note ?? blocks);
    }
    const outlinerRef = route.match(/^\/outliner\/ref\/([^/]+)$/);
    if (outlinerRef) return found(outliner.resolveBlockRef(decodeURIComponent(outlinerRef[1])), "Block");
    const outlinerEmbed = route.match(/^\/outliner\/embed\/([^/]+)$/);
    if (outlinerEmbed) return found(outliner.resolveBlockEmbed(decodeURIComponent(outlinerEmbed[1])), "Block");
    const outlinerNote = route.match(/^\/outliner\/note\/(.+)$/);
    if (outlinerNote) return found(outliner.getOutlinerNote(decodeURIComponent(outlinerNote[1])));
    if (route === "/properties") return ok(outliner.indexProperties());
    if (route.startsWith("/properties/")) return found(outliner.getNoteProperties(decodeURIComponent(route.slice("/properties/".length))));
    if (route === "/tasks") {
      return ok(outliner.listTasks({
        status: query.get("status") || "",
        overdue: query.get("overdue") || "",
        scheduledBefore: query.get("scheduledBefore") || "",
        deadlineBefore: query.get("deadlineBefore") || "",
        tag: query.get("tag") || "",
        folder: query.get("folder") || "",
        path: query.get("path") || "",
      }));
    }
    if (route === "/queries") return ok(outliner.listSavedQueries());
    if (route.startsWith("/notes/")) return found(vault.readNote(decodeURIComponent(route.slice(7))));
    if (route.startsWith("/links/")) return found(vault.getLinks(decodeURIComponent(route.slice(7))));
    if (route.startsWith("/tags/")) return ok(vault.notesByTag(decodeURIComponent(route.slice(6))));
    if (route.startsWith("/blocks/")) return found(vault.getBlock(decodeURIComponent(route.slice(8))), "Block");
  }

  if (req.method === "POST" || req.method === "PUT") {
    const body = parseJson(await readBody(req));
    const by = actorFor(req, body);
    const edit = { ...by, summary: body.summary };
    if (req.method === "PUT" && route.startsWith("/notes/")) {
      const result = await vault.writeNote({ relPath: decodeURIComponent(route.slice(7)), content: body.content, ...edit });
      organizer.notifyInboxChange(result.path);
      return ok(result);
    }
    if (req.method === "PUT" && route.startsWith("/outliner/note/")) {
      return ok(await outliner.saveOutlinerNote({
        relPath: decodeURIComponent(route.slice("/outliner/note/".length)),
        sections: body.sections,
        frontmatter: body.frontmatter,
        pageProperties: body.pageProperties,
        revision: body.revision,
        ...edit,
      }));
    }
    if (req.method === "PUT" && route.startsWith("/properties/")) {
      return ok(await outliner.updateNoteProperties({
        relPath: decodeURIComponent(route.slice("/properties/".length)),
        frontmatter: body.frontmatter,
        pageProperties: body.pageProperties,
        properties: body.properties,
        blockProperties: body.blockProperties,
        mode: body.mode,
        style: body.style,
        ...edit,
      }));
    }
    if (req.method === "POST") {
      switch (route) {
        case "/notes": {
          const result = body.template !== undefined
            ? (() => {
                if (body.content !== undefined) throw new Error("Send either content or template, not both");
                return vault.createFromTemplate({ template: body.template, relPath: body.path, vars: body.vars, ...edit });
              })()
            : vault.writeNote({ relPath: body.path, content: body.content, ...edit, action: "create", mustBeNew: true });
          const out = await result;
          organizer.notifyInboxChange(out.path);
          return ok(out);
        }
        case "/move": {
          const result = await vault.moveNote({ from: body.from, to: body.to, ...by });
          await organizer.notifyMove(result);
          return ok(result);
        }
        case "/journal/append": return ok(await vault.appendDaily(body.text, { date: body.date, ...edit }));
        case "/templates/create": {
          const result = await vault.createFromTemplate({ template: body.template, relPath: body.path, vars: body.vars, ...edit });
          organizer.notifyInboxChange(result.path);
          return ok(result);
        }
        case "/organizer/run": {
          const explicitActor = req.headers["x-agent-name"] || body.agent;
          return ok(await organizer.run({
            dryRun: body.dryRun,
            limit: body.limit,
            mode: body.mode,
            actor: explicitActor || "Organizer",
            isAgent: true,
          }));
        }
        case "/organizer/pause": return ok(await organizer.pause());
        case "/organizer/resume": return ok(await organizer.resume());
        case "/outliner/ensure-id":
          return ok(await outliner.ensureBlockId({ relPath: body.path, line: body.line, uid: body.uid, style: body.style, ...edit }));
        case "/tasks/toggle":
          return ok(await outliner.toggleTask({ path: body.path, line: body.line, status: body.status, rawLine: body.rawLine, ...edit }));
        case "/queries":
          return ok(await outliner.saveSavedQuery({ id: body.id, name: body.name, query: body.query, description: body.description, ...by }));
        case "/queries/run":
          return ok(outliner.runQuery(body.query));
      }
      const append = route.match(/^\/notes\/(.+)\/append$/);
      if (append) {
        const result = await vault.appendNote({ relPath: decodeURIComponent(append[1]), text: body.text, ...edit });
        organizer.notifyInboxChange(result.path);
        return ok(result);
      }
      const undo = route.match(/^\/changes\/([^/]+)\/undo$/);
      if (undo) {
        const result = await vault.undoCommit(undo[1], by.actor, by.isAgent);
        await organizer.notifyUndo(result);
        return ok(result);
      }
    }
  }
  if (req.method === "DELETE") {
    const delQuery = route.match(/^\/queries\/([^/]+)$/);
    if (delQuery) {
      const raw = await readBody(req);
      const body = raw.length ? parseJson(raw) : {};
      const by = actorFor(req, body);
      return ok(await outliner.deleteSavedQuery({ id: decodeURIComponent(delQuery[1]), ...by }));
    }
  }
  return sendJson(res, 404, { error: "Unknown API route" });
}

async function handleMcp(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return sendJson(res, 405, { error: "Method not allowed" });
  }
  requireJson(req);
  let body;
  try {
    body = JSON.parse((await readBody(req)).toString("utf8"));
  } catch (err) {
    return sendJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } });
  }
  const reply = await handleMcpJsonRpc(body, req.headers["x-agent-name"] || "agent");
  if (reply === null) {
    res.writeHead(202);
    return res.end();
  }
  return sendJson(res, 200, reply);
}

// Files the app itself ships. Only names listed here are served, so a URL never becomes a path.
const VENDOR_DIR = path.join(import.meta.dirname, "vendor");
const STATIC_TYPES = {
  ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};
const staticFiles = new Map([["/assets/graph3d-ui.js", path.join(import.meta.dirname, "graph3d-ui.js")]]);
for (const name of fs.readdirSync(VENDOR_DIR)) {
  if (STATIC_TYPES[path.extname(name)]) staticFiles.set("/vendor/" + name, path.join(VENDOR_DIR, name));
}
const staticCache = new Map();

function serveStatic(req, res, file) {
  const { mtimeMs, size } = fs.statSync(file);
  const etag = `W/"${size.toString(36)}-${Math.trunc(mtimeMs).toString(36)}"`;
  // Browsers keep a copy and revalidate it, so a deploy shows up on the next load.
  const headers = { ETag: etag, "Cache-Control": "no-cache", Vary: "Accept-Encoding", "X-Content-Type-Options": "nosniff" };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  let entry = staticCache.get(file);
  if (entry?.etag !== etag) {
    const plain = fs.readFileSync(file);
    entry = { etag, plain, gzip: zlib.gzipSync(plain) };
    staticCache.set(file, entry);
  }
  const gzip = /\bgzip\b/.test(req.headers["accept-encoding"] || "");
  const body = gzip ? entry.gzip : entry.plain;
  res.writeHead(200, {
    ...headers, "Content-Type": STATIC_TYPES[path.extname(file)], "Content-Length": body.length,
    ...(gzip && { "Content-Encoding": "gzip" }),
  });
  return res.end(req.method === "HEAD" ? undefined : body);
}

async function handleRequest(req, res) {
  if (!serverName(req.headers.host)) {
    return sendJson(res, 421, { error: "Unknown host name. Use this server's IP address or its full Tailscale name" });
  }
  // Preserve raw path segments until the vault has a chance to reject dot paths.
  const [pathname, query] = req.url.split(/\?(.*)/s, 2);
  if (isCrossSite(req, pathname === "/mcp" || pathname.startsWith("/api/v1/"))) {
    return sendJson(res, 403, { error: "Requests from other sites are not allowed" });
  }
  if (pathname === "/sb" || pathname.startsWith("/sb/")) return proxyToSilverBullet(req, res);
  if (pathname === "/mcp") return handleMcp(req, res);
  if (pathname.startsWith("/api/v1/")) {
    return handleApi(req, res, pathname.slice("/api/v1".length), new URLSearchParams(query));
  }
  if (pathname === "/health") return sendJson(res, 200, health());
  if (staticFiles.has(pathname) && (req.method === "GET" || req.method === "HEAD")) {
    return serveStatic(req, res, staticFiles.get(pathname));
  }
  if (pathname === "/icon.svg") {
    res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
    return res.end(ICON_SVG);
  }
  if (pathname === "/manifest.webmanifest") {
    res.writeHead(200, { "Content-Type": "application/manifest+json" });
    return res.end(MANIFEST_JSON);
  }
  if (pathname === "/sw.js") {
    res.writeHead(200, { "Content-Type": "application/javascript" });
    return res.end(SW_JS);
  }
  if (pathname === "/assets/recorder-ui.js") {
    res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache" });
    return res.end(fs.readFileSync(path.join(import.meta.dirname, "recorder-ui.js")));
  }
  if (pathname === "/assets/outliner-ui.js") {
    const file = path.join(import.meta.dirname, "outliner-ui.js");
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(fs.readFileSync(file, "utf8"));
  }
  if (pathname === "/assets/organizer-ui.js") {
    const file = path.join(import.meta.dirname, "organizer-ui.js");
    res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(fs.readFileSync(file, "utf8"));
  }
  if (pathname === "/" || pathname === "/index.html") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(renderAppHtml());
  }
  return sendJson(res, 404, { error: "Not found" });
}

try {
  vault.removeTempFiles();
} catch (err) {
  console.error("Could not clear unfinished writes:", err.message);
}
const servers = [];
for (const host of BIND_HOSTS) {
  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (res.headersSent) return res.destroy();
      sendJson(res, err.status || 400, { error: err.message });
    });
  });
  servers.push(server);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(PORT, host, resolve);
  });
  console.log(`Personal Brain listening on http://${host}:${PORT}`);
}

startSilverBullet();
recorder.start();
organizer.startWatcher();
const editorTimer = setInterval(() => {
  vault.commitExternalChanges().catch((err) => console.error("External edit commit failed:", err.message));
}, 60_000);

function shutdown() {
  shuttingDown = true;
  clearInterval(editorTimer);
  recorder.shutdown();
  organizer.shutdown();
  for (const server of servers) server.close();
  if (sbProc && !sbProc.killed) sbProc.kill("SIGTERM");
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
