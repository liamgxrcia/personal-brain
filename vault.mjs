import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const VAULT_DIR = path.resolve(process.env.BRAIN_VAULT_DIR || path.join(process.env.HOME, "brain"));

// Serialized write queue to prevent git index.lock races
let writeQueue = Promise.resolve();
export function enqueueWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => {});
  return next;
}

export function nowET() {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date()) + " ET";
}

export function todayET() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year").value;
  const m = parts.find((p) => p.type === "month").value;
  const d = parts.find((p) => p.type === "day").value;
  return `${y}-${m}-${d}`;
}

export function slugify(str) {
  return String(str || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "untitled";
}

function visibleName(name) {
  return name && !name.startsWith(".") && name !== "Library" && name !== "node_modules" && !/[\\\x00-\x1f]/.test(name);
}

function vaultFile(rel) {
  let abs = VAULT_DIR;
  const parts = rel.split("/");
  for (const [i, part] of parts.entries()) {
    if (!visibleName(part)) throw new Error("Invalid or protected vault path");
    abs = path.join(abs, part);
    // Do not follow symlinks, even for a new file in an existing directory.
    const stat = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (stat && !(i === parts.length - 1 ? stat.isFile() : stat.isDirectory())) {
      throw new Error("Expected a regular file inside the vault");
    }
  }
  return { rel, abs };
}

export function sanitizeRelPath(relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) throw new Error("Path is required");
  const clean = relPath.trim();
  return vaultFile(/\.md$/i.test(clean) ? clean : clean + ".md");
}

function refusal(status, message) {
  return Object.assign(new Error(message), { status });
}

function alreadyExists(rel) {
  return refusal(409, /\.md$/i.test(rel) ? `Note already exists: ${rel} (use edit or append)`
    : `Attachment already exists: ${rel} (send "overwrite": true to replace it)`);
}

// Only logChange and link updates may touch the log. Vaults also sync to case-insensitive disks.
function assertNotLog(rel) {
  if (rel.toLowerCase() === LOG_FILE) throw refusal(403, "changes.md is the change log. It is kept automatically and cannot be edited, moved or replaced");
}

// --- Atomic file writes ---
// Readers get the old file or the complete new one, never part of a write. The leading
// dot hides the unfinished file from the vault, SilverBullet and Obsidian.
const TEMP_FILE = /^\.[0-9a-f-]{36}\.brain-tmp$/;

function tempPath(abs) {
  return path.join(path.dirname(abs), `.${randomUUID()}.brain-tmp`);
}

// Write a file's next version beside it, with the permissions of the file it will replace.
function stageFile(abs, data, original = abs) {
  const old = fs.statSync(original, { throwIfNoEntry: false });
  // Renaming over a read-only file would succeed, so check for that here.
  if (old) fs.accessSync(original, fs.constants.W_OK);
  const tmp = tempPath(abs);
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", flush: true });
    if (old) fs.chmodSync(tmp, old.mode);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  return tmp;
}

function saveFile({ rel, abs }, data, { mustBeNew = false } = {}) {
  const tmp = stageFile(abs, data);
  try {
    // Unlike a rename, a hard link fails if another program has created the file in the meantime.
    if (mustBeNew) fs.linkSync(tmp, abs);
    else fs.renameSync(tmp, abs);
  } catch (err) {
    throw err.code === "EEXIST" ? alreadyExists(rel) : err;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// A crash can strand a temporary file. Call this at startup, before Git commits external edits.
export function removeTempFiles(dir = VAULT_DIR) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && visibleName(entry.name)) removeTempFiles(full);
    else if (entry.isFile() && TEMP_FILE.test(entry.name)) fs.rmSync(full);
  }
}

async function prepareWrite(file, { mustBeNew = false, summary = "" } = {}) {
  if (typeof summary !== "string" || summary.includes("\0")) throw new Error("Invalid summary");
  assertNotLog(file.rel);
  const existed = fs.existsSync(file.abs);
  if (mustBeNew && existed) throw alreadyExists(file.rel);
  // Capture any unsaved editor version before an API write can replace it.
  if (existed) await saveExternalChanges();
  const { rel, abs } = vaultFile(file.rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  return { rel, abs, existed };
}

export function attribution(...names) {
  const actor = names.find((name) => typeof name === "string" && name.trim())?.trim() || "agent";
  if (/[\x00-\x1f<>]/.test(actor)) throw new Error("Invalid agent name");
  return { actor, isAgent: actor !== (process.env.BRAIN_OWNER_NAME || "Owner") };
}

export function assertNoSecrets(content) {
  const text = String(content || "");
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(text)) {
    throw new Error("Refusing to store private key material in vault");
  }
}

// --- YAML Frontmatter Parser / Serializer ---
export function parseFrontmatter(raw) {
  const text = String(raw || "");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { data: {}, body: text };
  const yamlText = m[1];
  const body = m[2];
  const data = parseSimpleYaml(yamlText);
  return { data, body };
}

function parseYamlValue(val) {
  const v = val.trim();
  if (v === "" || v === "null" || v === "~") return "";
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "[]") return [];
  if (v === "{}") return {};
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    if (v.startsWith('"')) {
      try { return JSON.parse(v); } catch { return v.slice(1, -1); }
    }
    return v.slice(1, -1);
  }
  if (v.startsWith("[") && v.endsWith("]")) {
    const inner = v.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(",").map((s) => parseYamlValue(s));
  }
  if (v.startsWith("{") && v.endsWith("}")) {
    try { return JSON.parse(v); } catch { return v; }
  }
  return v;
}

function parseSimpleYaml(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const result = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) { i++; continue; }
    const m = line.match(/^([A-Za-z0-9_-]+):(.*)$/);
    if (!m) { i++; continue; }
    const key = m[1];
    const rest = m[2].trim();
    if (rest !== "") {
      result[key] = parseYamlValue(rest);
      i++;
    } else {
      // Check indented block: array or object
      i++;
      const blockLines = [];
      // YAML accepts any indentation here, and none at all for list items (PyYAML writes them that way).
      while (i < lines.length && /^(\s|$|- )/.test(lines[i])) {
        if (lines[i].trim() !== "") blockLines.push(lines[i]);
        i++;
      }
      if (blockLines.length === 0) {
        result[key] = "";
      } else if (blockLines[0].trim().startsWith("- ")) {
        const arr = [];
        let j = 0;
        while (j < blockLines.length) {
          const itemLine = blockLines[j].trim();
          if (itemLine.startsWith("- ")) {
            const afterDash = itemLine.slice(2).trim();
            const kv = afterDash.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
            if (kv) {
              const obj = { [kv[1]]: parseYamlValue(kv[2]) };
              j++;
              while (j < blockLines.length && !blockLines[j].trim().startsWith("- ")) {
                const sub = blockLines[j].trim().match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
                if (sub) obj[sub[1]] = parseYamlValue(sub[2]);
                j++;
              }
              arr.push(obj);
            } else {
              arr.push(parseYamlValue(afterDash));
              j++;
            }
          } else {
            j++;
          }
        }
        result[key] = arr;
      } else {
        const obj = {};
        for (const bl of blockLines) {
          const kv = bl.trim().match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
          if (kv) obj[kv[1]] = parseYamlValue(kv[2]);
        }
        result[key] = obj;
      }
    }
  }
  return result;
}

function yamlScalar(v) {
  if (v === null || v === undefined || v === "") return '""';
  if (typeof v === "boolean" || typeof v === "number") return String(v);
  const s = String(v);
  if (/^[A-Za-z0-9_./@ -]+$/.test(s) && !s.startsWith(" ") && !s.endsWith(" ") && s !== "true" && s !== "false" && s !== "null") {
    return s;
  }
  return JSON.stringify(s);
}

export function serializeFrontmatter(data, body) {
  const keys = Object.keys(data || {});
  if (keys.length === 0) return body || "";
  const lines = ["---"];
  for (const key of keys) {
    const val = data[key];
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${key}: []`);
      } else if (typeof val[0] === "object" && val[0] !== null) {
        lines.push(`${key}:`);
        for (const item of val) {
          const entries = Object.entries(item);
          entries.forEach(([k, v], idx) => {
            lines.push(`  ${idx === 0 ? "- " : "  "}${k}: ${yamlScalar(v)}`);
          });
        }
      } else {
        lines.push(`${key}:`);
        for (const item of val) {
          lines.push(`  - ${yamlScalar(item)}`);
        }
      }
    } else if (typeof val === "object" && val !== null) {
      const entries = Object.entries(val);
      if (entries.length === 0) {
        lines.push(`${key}: {}`);
      } else {
        lines.push(`${key}:`);
        for (const [k, v] of entries) {
          lines.push(`  ${k}: ${yamlScalar(v)}`);
        }
      }
    } else {
      lines.push(`${key}: ${yamlScalar(val)}`);
    }
  }
  lines.push("---");
  return lines.join("\n") + "\n" + (body.startsWith("\n") ? body : "\n" + body);
}

// --- Git Operations ---
async function git(args, trim = true) {
  const { stdout } = await execFileAsync("git", args, { cwd: VAULT_DIR, maxBuffer: 4 * 1024 * 1024 });
  return trim ? stdout.trim() : stdout;
}

function gitIdentity(actor, isAgent) {
  const name = isAgent ? `${actor} (Agent)` : actor;
  const email = isAgent ? `${slugify(actor)}@agent.brain.local` : (process.env.BRAIN_OWNER_EMAIL || "owner@brain.local");
  return ["-c", "user.name=" + name, "-c", "user.email=" + email];
}

// Restrict API commits to their own paths, including when an editor has staged other changes.
async function commitFiles(identity, message, files) {
  const paths = ["--", ...files];
  await git(["--literal-pathspecs", "add", "-A", ...paths]);
  if (!await git(["--literal-pathspecs", "diff", "--cached", "--name-only", ...paths])) return null;
  await git([...identity, "--literal-pathspecs", "commit", "-m", message, "--only", ...paths]);
  return git(["rev-parse", "--short", "HEAD"]);
}

const LOG_FILE = "changes.md";
const LOG_MARKER = "| --- | --- | --- | --- | --- | --- |";

// Keep the log separate so reverting a change doesn't undo later log entries.
async function logChange(identity, hash, actor, action, relPath, summary) {
  const file = vaultFile(LOG_FILE);
  const existing = fs.existsSync(file.abs) ? fs.readFileSync(file.abs, "utf8")
    : "# Agent Changes\n\n| Time (ET) | Agent | Action | Path | Summary | Commit |\n" + LOG_MARKER + "\n";
  const safeSummary = String(summary || action).replace(/\|/g, "/").replace(/\r?\n/g, " ").slice(0, 120);
  const link = relPath ? "[[" + stripMd(relPath) + "]]" : "—";
  const row = `| ${nowET()} | ${actor} | ${action} | ${link} | ${safeSummary} | \`${hash}\` |`;
  const idx = existing.indexOf(LOG_MARKER);
  const at = idx < 0 ? existing.trimEnd().length : idx + LOG_MARKER.length;
  saveFile(file, existing.slice(0, at) + "\n" + row + existing.slice(at));
  await commitFiles(identity, "Log " + (action === "undo" ? "undo " : "change ") + hash, [LOG_FILE]);
}

async function commitVault({ actor, isAgent, action, relPath = "", summary = "", files = [relPath] }) {
  const identity = gitIdentity(actor, isAgent);
  const msg = `[${actor}] ${action}${relPath ? " " + relPath : ""}${summary ? " — " + summary : ""}`;
  const hash = await commitFiles(identity, msg, files);
  if (hash) await logChange(identity, hash, actor, action, relPath, summary);
  return hash;
}

export async function getChanges(limit = 40) {
  if (!Number.isInteger(Number(limit)) || Number(limit) < 1) throw new Error("limit must be a positive integer");
  const raw = await git([
    "log",
    `-n${Math.min(Number(limit), 100)}`,
    "--pretty=format:%h%x1f%H%x1f%an%x1f%ae%x1f%aI%x1f%s",
    "--",
    ".",
    ":(exclude)changes.md",
  ]);
  if (!raw) return [];
  const rows = raw.split("\n").filter(Boolean).map((line) => {
    const [shortHash, fullHash, author, email, isoDate, subject] = line.split("\x1f");
    const isAgent = email.endsWith("@agent.brain.local");
    return { shortHash, fullHash, author, isAgent, isoDate, subject };
  });
  return rows;
}

// A rename can rewrite the first log row, immediately next to the new rows
// added since. Resolve only this case. Any other conflict must abort the undo.
async function reconcileLog(identity) {
  const [base, current, prior] = await Promise.all([1, 2, 3].map((stage) =>
    git(["show", `:${stage}:changes.md`], false)));
  if (!base.includes(LOG_MARKER) || !prior.includes(LOG_MARKER)) return false;
  const at = base.indexOf(LOG_MARKER) + LOG_MARKER.length;
  const added = current.length - base.length;
  if (added <= 0 || current.slice(0, at) + current.slice(at + added) !== base) return false;
  const rows = current.slice(at, at + added);
  const merged = prior.replace(LOG_MARKER, () => LOG_MARKER + rows);
  saveFile(vaultFile(LOG_FILE), merged);
  await git(["add", "--", "changes.md"]);
  await git([...identity, "-c", "core.editor=true", "revert", "--continue"]);
  return true;
}

export async function undoCommit(hash, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false) {
  if (typeof hash !== "string" || !/^[0-9a-f]{4,40}$/i.test(hash)) {
    throw new Error("Invalid commit hash");
  }
  return enqueueWrite(async () => {
    const identity = gitIdentity(actor, isAgent);
    // Undoing a "Log change" commit would delete an entry from the log.
    assertNotLog(await git(["show", "--name-only", "--format=", hash]).catch(() => ""));
    await saveExternalChanges();
    try {
      await git([...identity, "revert", "--no-edit", hash]);
    } catch {
      const conflicts = await git(["diff", "--name-only", "--diff-filter=U"]);
      if (conflicts !== "changes.md" || !await reconcileLog(identity).catch(() => false)) {
        if (conflicts) await git(["revert", "--abort"]);
        const undone = await undoMove(hash, actor, isAgent).catch(() => null)
          ?? await undoEdit(hash, conflicts, actor, isAgent).catch(() => null);
        if (!undone) throw new Error("Cannot undo " + hash + ". Check the commit and any later edits to the same files.");
        return { ok: true, reverted: hash, undoCommit: undone, files: await commitPaths(undone) };
      }
    }
    const undoHash = await git(["rev-parse", "--short", "HEAD"]);
    await logChange(identity, undoHash, actor, "undo", "", "Reverted commit `" + hash + "`");
    return { ok: true, reverted: hash, undoCommit: undoHash, files: await commitPaths(undoHash) };
  });
}

async function commitPaths(hash, filter = "ADM") {
  const out = await git(["diff-tree", "-r", "--root", "--no-commit-id", "--no-renames", "--name-only", "-z",
    "--diff-filter=" + filter, hash], false);
  return out.split("\0").filter(Boolean);
}

// Moves also rewrite links in shared notes and the log, so a batch of them cannot always be
// reverted textually out of order. Moving the note back keeps every later edit.
async function undoMove(hash, actor, isAgent) {
  if (!/^\[[^\]]+\] move /.test(await git(["log", "-1", "--pretty=%s", hash]))) return null;
  const [from, to] = await Promise.all([commitPaths(hash, "A"), commitPaths(hash, "D")]);
  if (from.length !== 1 || to.length !== 1) return null;
  const { commit } = await moveFile({ from: from[0], to: to[0], actor, isAgent, action: "undo",
    summary: "Reverted commit `" + hash + "`" });
  return commit;
}

// Later moves rewrite link targets inside a note, which blocks reverting an earlier edit to it.
// Undo that edit when link targets are the only thing that changed since, keeping the new targets.
async function undoEdit(hash, conflict, actor, isAgent) {
  const files = await commitPaths(hash);
  if (files.length !== 1 || !/\.md$/i.test(conflict) || conflict.includes("\n")) return null;
  const show = async (rev, file) => (await git(["show", `${rev}:${file}`], false)).split("\n");
  const [before, after, current] = await Promise.all([
    show(hash + "^", files[0]), show(hash, files[0]), show("HEAD", conflict)]);
  const shape = (line) => line.replace(/\[\[[^\]|#]*/g, "[[").replace(/\]\([^)#]*/g, "](");
  if (after.length !== current.length || after.some((line, i) => shape(line) !== shape(current[i]))) return null;
  let from = 0;
  const restored = before.map((line) => {
    const i = after.indexOf(line, from);
    if (i < 0) return line;
    from = i + 1;
    return current[i];
  });
  const { rel, abs } = vaultFile(conflict);
  fs.writeFileSync(abs, restored.join("\n"));
  return commitVault({ actor, isAgent, action: "undo", relPath: rel, summary: "Reverted commit `" + hash + "`" });
}

// --- Vault Scanning, Links, Search, Graph ---
export function walkAllFiles(dir = VAULT_DIR) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!visibleName(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkAllFiles(full));
    else if (entry.isFile()) results.push(path.relative(VAULT_DIR, full));
  }
  return results.sort();
}

export function walkMarkdownFiles() {
  return walkAllFiles().filter((rel) => /\.md$/i.test(rel)).map((rel) => {
    const abs = path.join(VAULT_DIR, rel);
    const stat = fs.statSync(abs);
    return { rel, abs, mtime: stat.mtime.toISOString(), size: stat.size };
  });
}

export function listAttachments() {
  return walkAllFiles().filter((f) => !/\.md$/i.test(f));
}

export function attachmentFile(name) {
  if (typeof name !== "string" || !name.trim() || /\.md$/i.test(name)) throw new Error("Invalid attachment name");
  return vaultFile("attachments/" + name.replace(/^attachments\//, ""));
}

export function writeAttachment({ name, content, overwrite = false, actor, isAgent }) {
  return enqueueWrite(async () => {
    const file = await prepareWrite(attachmentFile(name), { mustBeNew: !overwrite });
    saveFile(file, content, { mustBeNew: !overwrite });
    const commit = await commitVault({ actor, isAgent, action: "attach", relPath: file.rel });
    return { path: file.rel, size: content.length, commit };
  });
}

function stripMd(p) {
  return p.replace(/\.md$/i, "");
}

function maskCode(text) {
  // blank out fenced and inline code so links/tags inside code are ignored, keeping offsets
  return text
    .replace(/^(~~~)[\s\S]*?^\1.*$/gm, (m) => m.replace(/[^\n]/g, " "))
    .replace(/^(\x60\x60\x60)[\s\S]*?^\1.*$/gm, (m) => m.replace(/[^\n]/g, " "))
    .replace(/\x60[^\x60\n]*\x60/g, (m) => " ".repeat(m.length));
}

export function parseLinks(raw) {
  const text = maskCode(String(raw || ""));
  const out = [];
  const wiki = /(!?)\[\[([^\[\]\n]+?)\]\]/g;
  let m;
  while ((m = wiki.exec(text)) !== null) {
    let inner = m[2];
    const pipe = inner.indexOf("|");
    const alias = pipe >= 0 ? inner.slice(pipe + 1).trim() : "";
    // Inside a table, Obsidian escapes the pipe: [[note\|alias]].
    if (pipe >= 0) inner = inner.slice(0, pipe).replace(/\\$/, "");
    const hash = inner.indexOf("#");
    const subpath = hash >= 0 ? inner.slice(hash) : "";
    const target = (hash >= 0 ? inner.slice(0, hash) : inner).trim();
    out.push({ raw: m[0], kind: m[1] ? "embed" : "wiki", target, subpath, alias, index: m.index });
  }
  const md = /(!?)\[([^\]\n]*)\]\((<[^>\n]+>|(?:[^\s()]|\([^\n()]*\))+)(?:\s+"[^"\n]*")?\)/gd;
  while ((m = md.exec(text)) !== null) {
    const bracketed = m[3].startsWith("<");
    const dest = bracketed ? m[3].slice(1, -1) : m[3];
    if (/^[a-z][a-z0-9+.-]*:/i.test(dest) || dest.startsWith("//")) continue;
    const hash = dest.indexOf("#");
    const subpath = hash >= 0 ? dest.slice(hash) : "";
    const encoded = hash >= 0 ? dest.slice(0, hash) : dest;
    let target = encoded;
    try { target = decodeURIComponent(encoded); } catch {}
    if (!target) continue;
    out.push({ raw: m[0], kind: m[1] ? "md-embed" : "markdown", target, subpath, alias: m[2], index: m.index,
      targetIndex: m.indices[3][0] + Number(bracketed), targetLength: encoded.length });
  }
  for (const match of text.matchAll(/\(\(([a-zA-Z0-9_-]+)\)\)/g)) {
    out.push({ raw: match[0], kind: "block", target: match[1], subpath: "#^" + match[1], index: match.index });
  }
  return out.sort((a, b) => a.index - b.index);
}

// Index both full paths and suffixes once per scan. A suffix may include several
// folders. Prefer fewer folders, then fewer characters, then alphabetical order.
function buildIndex(all = walkAllFiles()) {
  const notes = all.filter((f) => /\.md$/i.test(f));
  const full = new Map(), suffix = new Map();
  const ranked = [...all].sort((a, b) => a.split("/").length - b.split("/").length ||
    a.length - b.length || a.localeCompare(b));
  for (const file of ranked) {
    const key = file.toLowerCase();
    for (const name of new Set([key, stripMd(key)])) {
      if (!full.has(name)) full.set(name, file);
      for (let part = name; ; part = part.slice(part.indexOf("/") + 1)) {
        if (!suffix.has(part)) suffix.set(part, file);
        if (!part.includes("/")) break;
      }
    }
  }
  return { all, notes, full, suffix };
}

export function resolveLink(target, sourceRel, idx = buildIndex()) {
  const want = String(target || "").trim().replace(/\\/g, "/").toLowerCase();
  if (!want) return { resolved: sourceRel, self: true };
  const { full, suffix } = idx.full ? idx : buildIndex(idx.all);
  const relative = path.posix.join(path.posix.dirname(sourceRel || ""), want).toLowerCase();
  // Explicit paths cannot silently fall back to an unrelated file of the same name.
  if (want.startsWith("/")) return { resolved: full.get(want.slice(1)) ?? null };
  if (/^\.\.?\//.test(want)) return { resolved: full.get(relative) ?? null };
  return { resolved: full.get(want) ?? full.get(relative) ?? suffix.get(want) ?? null };
}

export function outgoingLinks(rel, raw, idx = buildIndex()) {
  return parseLinks(raw)
    .filter((l) => !(l.target === "" && l.subpath))
    .map((l) => {
      const resolved = l.kind === "block" ? blockPath(l.target, idx) : resolveLink(l.target, rel, idx).resolved;
      return { target: l.target, subpath: l.subpath || undefined, alias: l.alias || undefined, kind: l.kind, resolved, unresolved: !resolved };
    });
}

function noteTitle(rel, raw) {
  const { data, body } = parseFrontmatter(raw);
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return data.title || data.name || heading || path.basename(rel, ".md");
}

export function extractLinks(text) {
  return [...new Set(parseLinks(text).map((l) => l.target).filter(Boolean))];
}

function describeLinks(rel, raw, idx = buildIndex()) {
  const outgoing = outgoingLinks(rel, raw, idx);
  const backlinks = [];
  for (const f of idx.notes) {
    if (f === rel) continue;
    const content = fs.readFileSync(path.join(VAULT_DIR, f), "utf8");
    const hits = outgoingLinks(f, content, idx).filter((l) => l.resolved === rel);
    if (hits.length) backlinks.push({ path: f, title: noteTitle(f, content), count: hits.length });
  }
  return { path: rel, outgoing, backlinks, unresolved: outgoing.filter((l) => l.unresolved) };
}

export function getLinks(relPath) {
  const { rel, abs } = sanitizeRelPath(relPath);
  return fs.existsSync(abs) ? describeLinks(rel, fs.readFileSync(abs, "utf8")) : null;
}

export function extractTags(raw) {
  const { data } = parseFrontmatter(raw);
  const tags = new Set();
  const add = (t) => {
    t = String(t || "").trim().replace(/^#/, "");
    if (t && !/^\d+$/.test(t)) tags.add(t.toLowerCase());
  };
  for (const key of ["tags", "tag"]) {
    const v = data[key];
    if (Array.isArray(v)) v.forEach(add);
    else if (typeof v === "string" && v) v.split(/[,\s]+/).forEach(add);
  }
  const body = maskCode(String(raw || ""));
  const re = /(^|[\s(>\[{'"*,;])#([A-Za-z0-9_\-/]*[A-Za-z_\-/][A-Za-z0-9_\-/]*)/g;
  let m;
  while ((m = re.exec(body)) !== null) add(m[2]);
  return [...tags].sort();
}

export function listTags() {
  const counts = new Map();
  for (const f of walkMarkdownFiles()) {
    for (const t of extractTags(fs.readFileSync(f.abs, "utf8"))) {
      if (!counts.has(t)) counts.set(t, []);
      counts.get(t).push(f.rel);
    }
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([tag, notes]) => ({ tag, count: notes.length, notes }));
}

export function notesByTag(tag) {
  const want = String(tag || "").trim().replace(/^#/, "").toLowerCase();
  if (!want) return [];
  const hits = [];
  for (const f of walkMarkdownFiles()) {
    const raw = fs.readFileSync(f.abs, "utf8");
    const tags = extractTags(raw);
    if (tags.some((t) => t === want || t.startsWith(want + "/"))) hits.push({ path: f.rel, title: noteTitle(f.rel, raw), tags });
  }
  return hits;
}

export function listNotes(folder = "") {
  const dir = folder.replace(/\/+$/, "");
  if (dir && !dir.split("/").every(visibleName)) throw new Error("Invalid folder");
  const files = walkMarkdownFiles();
  const prefix = dir ? dir + "/" : "";
  return files
    .filter((f) => !prefix || f.rel.startsWith(prefix))
    .map((f) => {
      const raw = fs.readFileSync(f.abs, "utf8");
      const { data } = parseFrontmatter(raw);
      return {
        path: f.rel,
        folder: f.rel.includes("/") ? f.rel.split("/")[0] : "",
        title: noteTitle(f.rel, raw),
        tags: extractTags(raw),
        mtime: f.mtime,
        frontmatter: data,
      };
    });
}

export function listTree() {
  const root = { type: "folder", name: "", path: "", children: [] };
  const folders = new Map([["", root]]);
  for (const { path: rel, title, tags } of listNotes()) {
    const parts = rel.split("/");
    const name = parts.pop();
    let parent = root;
    for (const part of parts) {
      const dir = parent.path ? parent.path + "/" + part : part;
      if (!folders.has(dir)) {
        const folder = { type: "folder", name: part, path: dir, children: [] };
        parent.children.push(folder);
        folders.set(dir, folder);
      }
      parent = folders.get(dir);
    }
    parent.children.push({ type: "note", name, path: rel, title, tags });
  }
  return root;
}

function parseBlocks(rel, raw) {
  const { body } = parseFrontmatter(raw);
  const lines = body.split(/\r?\n/);
  const masked = maskCode(body).split(/\r?\n/);
  const blocks = [];
  let start = 0;
  for (const [i, line] of masked.entries()) {
    if (!lines[i].trim()) continue;
    const match = lines[i].match(/(?:^|\s)\^([a-zA-Z0-9_-]+)\s*$/);
    const anchor = match && line.includes("^" + match[1]);
    if (!anchor || lines[i].slice(0, match.index).trim()) {
      if (!i || !lines[i - 1].trim() || /^#{1,6}\s/.test(masked[i - 1]) ||
          /^\s*(?:#{1,6}|[-*+]|\d+\.)\s/.test(line)) start = i;
    }
    if (anchor) {
      const text = [...lines.slice(start, i), lines[i].slice(0, match.index)].join("\n").trim();
      if (text) blocks.push({ id: match[1], path: rel, text });
      start = i + 1;
    }
  }
  return blocks;
}

export function listBlocks(relPath) {
  const { rel, abs } = sanitizeRelPath(relPath);
  return fs.existsSync(abs) ? parseBlocks(rel, fs.readFileSync(abs, "utf8")) : null;
}

// Only scan for block IDs when a note actually uses a ((blockid)) reference.
function blockPath(id, idx) {
  if (!idx.blocks) {
    idx.blocks = new Map();
    for (const rel of idx.notes) {
      for (const block of listBlocks(rel) || []) {
        if (!idx.blocks.has(block.id)) idx.blocks.set(block.id, rel);
      }
      // Outliner blocks carry their ID as an indented `id:: value` property line.
      const abs = path.join(VAULT_DIR, rel); if (!fs.existsSync(abs)) continue;
      const text = maskCode(fs.readFileSync(abs, "utf8"));
      for (const [, blockId] of text.matchAll(/^[ \t]+id::[ \t]*([a-zA-Z0-9_-]+)[ \t]*\r?$/gm)) {
        if (!idx.blocks.has(blockId)) idx.blocks.set(blockId, rel);
      }
    }
  }
  return idx.blocks.get(id) ?? null;
}

export function getBlock(blockId) {
  if (typeof blockId !== "string" || !/^\^?[a-zA-Z0-9_-]+$/.test(blockId)) throw new Error("Invalid block ID");
  const id = blockId.replace(/^\^/, "");
  for (const { rel, abs } of walkMarkdownFiles()) {
    const hit = parseBlocks(rel, fs.readFileSync(abs, "utf8")).find((block) => block.id === id);
    if (hit) return hit;
  }
  return null;
}

function describeNote(rel, raw, idx) {
  const { data, body } = parseFrontmatter(raw);
  const l = describeLinks(rel, raw, idx);
  return {
    path: rel,
    raw,
    frontmatter: data,
    body,
    tags: extractTags(raw),
    links: l.outgoing,
    backlinks: l.backlinks,
    unresolved: l.unresolved,
  };
}

export function readNote(relPath) {
  const { rel, abs } = sanitizeRelPath(relPath);
  return fs.existsSync(abs) ? describeNote(rel, fs.readFileSync(abs, "utf8")) : null;
}

export async function writeNote({ relPath, content, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, action = "edit", summary = "", mustBeNew = false }) {
  if (typeof content !== "string") throw new Error("content must be a string");
  assertNoSecrets(content);
  return enqueueWrite(async () => {
    const file = await prepareWrite(sanitizeRelPath(relPath), { mustBeNew, summary });
    saveFile(file, content, { mustBeNew });
    const act = action === "edit" && !file.existed ? "create" : action;
    const commit = await commitVault({ actor, isAgent, action: act, relPath: file.rel, summary });
    return { path: file.rel, existed: file.existed, commit };
  });
}

// Read-modify-write inside the write queue, so a queued append or edit is never overwritten
// by content computed from an older read. `update` gets the current text (null if missing
// and `create` is set) and returns the new text, or the same text for no change. `summary` may
// be a function when it depends on what the update found.
export async function updateNote({ relPath, update, create = false, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, action = "edit", summary = "" }) {
  return enqueueWrite(async () => {
    const file = sanitizeRelPath(relPath);
    const existed = fs.existsSync(file.abs);
    if (!existed && !create) throw Object.assign(new Error("Note not found: " + file.rel), { status: 404 });
    const { rel, abs } = await prepareWrite(file, { summary: typeof summary === "function" ? "" : summary });
    const raw = existed ? fs.readFileSync(abs, "utf8") : null;
    const content = update(raw, rel);
    if (content === null || content === raw) return { path: rel, existed, commit: null };
    assertNoSecrets(content);
    fs.writeFileSync(abs, content);
    const commit = await commitVault({ actor, isAgent, action: existed ? action : "create", relPath: rel,
      summary: typeof summary === "function" ? summary() : summary });
    return { path: rel, existed, commit };
  });
}


export async function appendNote({ relPath, text, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, summary = "", initialContent }) {
  if (typeof text !== "string") throw new Error("text must be a string");
  assertNoSecrets(text);
  return enqueueWrite(async () => {
    const file = await prepareWrite(sanitizeRelPath(relPath), { summary });
    const existing = fs.existsSync(file.abs) ? fs.readFileSync(file.abs, "utf8") : (initialContent?.() ?? "");
    const sep = existing && !existing.endsWith("\n") ? "\n" : "";
    saveFile(file, existing + sep + text + (text.endsWith("\n") ? "" : "\n"));
    const commit = await commitVault({ actor, isAgent, action: "append", relPath: file.rel, summary: summary || "Appended content" });
    return { path: file.rel, commit };
  });
}

export function searchNotes(query, opts = {}) {
  const q = String(query || "").trim().toLowerCase();
  const filters = new Set();
  const tag = String(opts.tag || "").trim().replace(/^#/, "").toLowerCase();
  if (tag) filters.add(tag);
  const terms = [];
  for (const term of q.split(/\s+/).filter(Boolean)) {
    const match = term.match(/^(?:tag:#?|#)(.+)$/);
    if (match) filters.add(match[1]);
    else terms.push(term);
  }
  if (!terms.length && !filters.size) return [];
  const hits = [];
  for (const f of walkMarkdownFiles()) {
    const raw = fs.readFileSync(f.abs, "utf8");
    const tags = extractTags(raw);
    if (![...filters].every((filter) => tags.some((t) => t === filter || t.startsWith(filter + "/")))) continue;
    const title = noteTitle(f.rel, raw);
    const titleLower = String(title).toLowerCase();
    const lower = raw.toLowerCase();
    const pathLower = f.rel.toLowerCase();
    let score = filters.size;
    let all = true;
    for (const t of terms) {
      let found = false;
      if (titleLower.includes(t)) { score += 10; found = true; }
      if (pathLower.includes(t)) { score += 5; found = true; }
      let idx = lower.indexOf(t);
      // Limit repetition so a body-only match cannot bury a title match.
      for (let n = 0; idx !== -1 && n < 4; n++) {
        score++; found = true; idx = lower.indexOf(t, idx + t.length);
      }
      if (!found) all = false;
    }
    if (terms.length && !all) continue;
    if (score > 0) {
      const firstIdx = terms.length ? lower.indexOf(terms[0]) : 0;
      const start = Math.max(0, firstIdx - 60);
      const snippet = raw.slice(start, start + 180).replace(/\s+/g, " ").trim();
      hits.push({ path: f.rel, title, score, snippet, tags });
    }
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 50);
}

// Palette slots for graph clusters. The main folders keep their own slot, so adding
// a folder never recolours them. 0-7 are clusters, 8 is neutral, 9 is "not created yet".
const CLUSTER_ORDER = ["me", "people", "journal", "projects", "inbox"];
const NEUTRAL_GROUPS = new Set(["root", "templates", "attachments"]);

function clusterColors(groups) {
  const others = [...groups].filter((g) => !CLUSTER_ORDER.includes(g) && !NEUTRAL_GROUPS.has(g) && g !== "unresolved").sort();
  return (group) => {
    if (group === "unresolved") return 9;
    if (NEUTRAL_GROUPS.has(group)) return 8;
    const known = CLUSTER_ORDER.indexOf(group);
    return known >= 0 ? known : (CLUSTER_ORDER.length + others.indexOf(group)) % 8;
  };
}

function excerpt(body, max = 180) {
  const text = maskCode(body)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/^\s*#{1,6}\s.*$/gm, " ")
    .replace(/!\[\[[^\]\n]*\]\]|!\[[^\]\n]*\]\([^)\n]*\)/g, " ")
    .replace(/\[\[([^\]|\n]+)(?:\|([^\]\n]+))?\]\]/g, (_, target, alias) => alias || target)
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\(\([\w-]+\)\)|(^|\s)\^[\w-]+\s*$/gm, " ")
    .replace(/^\s*(?:>|[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/^[\s|:-]+$/gm, " ")
    .replace(/\*\*|__|~~|==|\|/g, "")
    .replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max).replace(/\s+\S*$/, "") + "…" : text;
}

const frontmatterGroup = (data) => [data.group, data.area].flat()
  .find((v) => typeof v === "string" && v.trim())?.trim().replace(/^\[\[|\]\]$/g, "").toLowerCase();

// `nodes` and `edges` hold notes and the links between them. Tags are derived rather than
// linked, so they come separately in `tagNodes` and `tagEdges` for clients that draw them.
export function buildGraph() {
  const idx = buildIndex();
  const nodeMap = new Map(), tagMap = new Map();
  const edges = new Map(), tagEdges = [];
  for (const f of idx.all) {
    if (/\.md$/i.test(f)) continue;
    const id = "attachment:" + f;
    nodeMap.set(id, { id, title: path.basename(f), folder: "attachments", tags: [], unresolved: false, attachment: true, group: "attachments", excerpt: "" });
  }
  for (const f of idx.notes) {
    const raw = fs.readFileSync(path.join(VAULT_DIR, f), "utf8");
    const { data, body } = parseFrontmatter(raw);
    const folder = f.includes("/") ? f.split("/")[0] : "root";
    const tags = extractTags(raw);
    nodeMap.set(f, { id: f, title: noteTitle(f, raw), folder, tags, unresolved: false, group: frontmatterGroup(data) || folder, excerpt: excerpt(body) });
    for (const tag of tags) {
      const id = "tag:" + tag;
      if (!tagMap.has(id)) tagMap.set(id, { id, title: "#" + tag, folder: "tags", tags: [], unresolved: false, tag: true, group: "tags", excerpt: "", clusterColor: 8, degree: 0, orphan: false });
      tagMap.get(id).degree++;
      tagEdges.push({ source: f, target: id, type: "tag" });
    }
    for (const l of outgoingLinks(f, raw, idx)) {
      if (l.resolved && l.resolved === f) continue;
      const type = l.kind === "block" || l.subpath?.startsWith("#^") ? "blockref" : "wikilink";
      let edge;
      if (l.resolved) {
        edge = { source: f, target: /\.md$/i.test(l.resolved) ? l.resolved : "attachment:" + l.resolved, type };
      } else {
        const id = "unresolved:" + (l.kind === "block" ? "^" : "") + l.target.toLowerCase();
        if (!nodeMap.has(id)) nodeMap.set(id, { id, title: l.target, folder: "unresolved", tags: [], unresolved: true, group: "unresolved", excerpt: "" });
        edge = { source: f, target: id, unresolved: true, type };
      }
      const key = JSON.stringify([edge.source, edge.target, type]);
      if (!edges.has(key)) edges.set(key, edge);
    }
  }
  // Degree counts linked neighbours. The change log links to every edited note, which
  // would leave no orphans, so its links do not count towards the notes it lists.
  const near = new Map([...nodeMap.keys()].map((id) => [id, new Set()]));
  for (const { source, target } of edges.values()) {
    if (target !== "changes.md") near.get(source).add(target);
    if (source !== "changes.md") near.get(target)?.add(source);
  }
  const color = clusterColors(new Set([...nodeMap.values()].map((n) => n.group)));
  const nodes = [...nodeMap.values()].map((n) => {
    const degree = near.get(n.id).size;
    return { ...n, clusterColor: color(n.group), degree, orphan: degree === 0 };
  });
  return { nodes, edges: [...edges.values()], tagNodes: [...tagMap.values()], tagEdges };
}

// --- Daily notes & templates ---
export function dailyPath(date) {
  const d = date ?? todayET();
  const parsed = new Date(d + "T00:00:00Z");
  if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== d) {
    throw new Error("Date must be a valid YYYY-MM-DD");
  }
  return "journal/" + d + ".md";
}

function applyTemplate(tpl, vars) {
  return tpl.replace(/\{\{\s*([\w-]+)\s*\}\}/g, (token, k) => Object.hasOwn(vars, k) ? String(vars[k]) : token);
}

function dailyContent(d) {
  const { abs } = vaultFile("templates/daily.md");
  const tpl = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8")
    : "---\ntitle: {{date}}\ntags: [journal]\n---\n\n# {{date}}\n\n## Notes\n\n## Done\n\n## Follow-ups\n";
  return applyTemplate(tpl, { date: d, title: d });
}

// Reading a missing day returns the note its first append would start from, without creating it.
export function readDaily(date) {
  const rel = dailyPath(date);
  const d = path.basename(rel, ".md");
  const note = readNote(rel);
  return { date: d, exists: note !== null,
    note: note ?? describeNote(rel, dailyContent(d), buildIndex([...walkAllFiles(), rel])) };
}

export async function appendDaily(text, { date, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, summary = "" } = {}) {
  const relPath = dailyPath(date);
  const d = path.basename(relPath, ".md");
  const out = await appendNote({ relPath, text, actor, isAgent, summary: summary || "Journal entry",
    initialContent: () => dailyContent(d) });
  return { date: d, ...out };
}

export function listTemplates() {
  return walkAllFiles().filter((rel) => /^templates\/.+\.md$/i.test(rel))
    .map((rel) => ({ name: stripMd(rel.slice("templates/".length)), path: rel }));
}

export async function createFromTemplate({ template, relPath, vars = {}, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, summary = "" }) {
  if (typeof template !== "string" || !template.trim()) throw new Error("Template name is required");
  if (vars === null || typeof vars !== "object" || Array.isArray(vars)) throw new Error("vars must be an object");
  const tname = template.replace(/^templates\//, "");
  const { abs } = sanitizeRelPath("templates/" + tname);
  if (!fs.existsSync(abs)) throw new Error("Template not found: " + tname);
  const { rel } = sanitizeRelPath(relPath);
  const content = applyTemplate(fs.readFileSync(abs, "utf8"), {
    title: stripMd(path.basename(rel)), date: todayET(), ...vars,
  });
  return writeNote({ relPath: rel, content, actor, isAgent, action: "create", summary: summary || "From template " + tname, mustBeNew: true });
}

// --- Move / rename with link updates (like Obsidian) ---
function updatedLinks(raw, before, after, src, dst, oldIndex, newIndex) {
  let out = raw;
  for (const link of parseLinks(raw).reverse()) {
    if (!link.target || link.kind === "block") continue;
    const old = resolveLink(link.target, before, oldIndex).resolved;
    if (!old) continue;
    const target = old === src ? dst : old;
    const markdown = link.kind === "markdown" || link.kind === "md-embed";
    if (old !== src && !(markdown && before !== after) &&
        resolveLink(link.target, after, newIndex).resolved === target) continue;

    let dest, start, length;
    if (markdown) {
      // Preserve labels, encoded fragments, optional titles and angle brackets.
      dest = path.posix.relative(path.posix.dirname(after), target);
      if (!dest.startsWith("../")) dest = "./" + dest;
      dest = dest.split("/").map(encodeURIComponent).join("/").replace(/\(/g, "%28").replace(/\)/g, "%29");
      start = link.targetIndex;
      length = link.targetLength;
    } else {
      const base = stripMd(path.basename(target));
      dest = resolveLink(base, after, newIndex).resolved === target ? base : stripMd(target);
      start = link.index + link.raw.indexOf("[[") + 2;
      length = link.raw.slice(start - link.index, -2).split(/\\?\||#/, 1)[0].length;
    }
    out = out.slice(0, start) + dest + out.slice(start + length);
  }
  return out;
}

// All or nothing: every new version is written before anything changes, so a full disk or a
// read-only note stops the move early, and a later failure puts back what was done. Both
// paths exist until the last step, so even a crash cannot leave a link pointing nowhere.
function relocate(src, dst, edits) {
  const temps = [], undo = [];
  const stage = (edit, original) => temps.push(edit.tmp = stageFile(edit.abs, edit.content, original));
  const moved = edits.find((edit) => edit.rel === dst.rel);
  const others = edits.filter((edit) => edit !== moved);
  try {
    for (const edit of others) stage(edit);
    fs.mkdirSync(path.dirname(dst.abs), { recursive: true });
    if (moved) stage(moved, src.abs);
    fs.linkSync(moved ? moved.tmp : src.abs, dst.abs);
    undo.push(() => fs.rmSync(dst.abs));
    for (const { abs, tmp } of others) {
      const backup = tempPath(abs);
      fs.linkSync(abs, backup);
      temps.push(backup);
      fs.renameSync(tmp, abs);
      undo.push(() => fs.renameSync(backup, abs));
    }
    fs.rmSync(src.abs);
  } catch (err) {
    for (const restore of undo.reverse()) restore();
    throw err.code === "EEXIST" ? refusal(409, "Destination already exists: " + dst.rel) : err;
  } finally {
    for (const tmp of temps) fs.rmSync(tmp, { force: true });
  }
}

export function moveNote({ from, to, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false }) {
  return enqueueWrite(() => moveFile({ from, to, actor, isAgent }));
}

// Runs inside the write queue. Use moveNote everywhere else.
async function moveFile({ from, to, actor, isAgent, action = "move", summary }) {
  const src = sanitizeRelPath(from);
  if (typeof to !== "string" || !to.trim()) throw new Error("Destination path is required");
  const dst = sanitizeRelPath(to.endsWith("/") ? to + path.basename(src.rel) : to);
  assertNotLog(src.rel);
  assertNotLog(dst.rel);
  if (!fs.existsSync(src.abs)) throw new Error("Note not found: " + src.rel);
  if (src.rel === dst.rel) return { from: src.rel, to: dst.rel, updated: [], commit: null };
  if (fs.existsSync(dst.abs)) throw refusal(409, "Destination already exists: " + dst.rel);

  await saveExternalChanges();
  const oldIndex = buildIndex();
  const newIndex = buildIndex(oldIndex.all.map((f) => f === src.rel ? dst.rel : f));
  const edits = [];
  for (const before of oldIndex.notes) {
    const after = before === src.rel ? dst.rel : before;
    const raw = fs.readFileSync(path.join(VAULT_DIR, before), "utf8");
    const content = updatedLinks(raw, before, after, src.rel, dst.rel, oldIndex, newIndex);
    if (content !== raw) edits.push({ ...vaultFile(after), content });
  }
  relocate(src, dst, edits);
  const updated = edits.map((edit) => edit.rel);
  const commit = await commitVault({ actor, isAgent, action, relPath: dst.rel,
    files: [...new Set([src.rel, dst.rel, ...updated])],
    summary: summary ?? "Moved " + src.rel + " -> " + dst.rel + (updated.length ? ", updated links in " + updated.length + " note(s)" : "") });
  return { from: src.rel, to: dst.rel, updated, commit };
}

// Commit edits made outside the API (SilverBullet editor, Obsidian app, direct file edits)
async function saveExternalChanges() {
  const status = await git(["status", "--porcelain"]);
  if (!status) return null;
  return commitVault({ actor: "editor", isAgent: false, action: "external-edit", files: ["."],
    summary: status.split("\n").length + " file(s) changed outside the API" });
}

export function commitExternalChanges() {
  return enqueueWrite(saveExternalChanges);
}
