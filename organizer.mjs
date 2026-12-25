import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import * as vault from "./vault.mjs";

const PROTECTED_INBOX = new Set([
  "inbox/index.md",
  "inbox/meeting-action-items.md",
]);

const INFRA_FOLDERS = new Set([
  "inbox",
  "templates",
  "attachments",
  "journal",
]);

const STOPWORDS = new Set([
  "a", "about", "above", "after", "again", "against", "all", "also", "am", "an", "and", "any",
  "are", "as", "at", "be", "because", "been", "before", "being", "below", "between", "both",
  "but", "by", "can", "could", "did", "do", "does", "doing", "down", "during", "each", "few",
  "for", "from", "further", "get", "got", "had", "has", "have", "having", "he", "her", "here",
  "hers", "herself", "him", "himself", "his", "how", "i", "if", "in", "into", "is", "it", "its",
  "itself", "just", "like", "make", "may", "me", "more", "most", "my", "myself", "new", "no",
  "nor", "not", "now", "of", "off", "on", "once", "only", "or", "other", "our", "ours",
  "ourselves", "out", "over", "own", "same", "she", "should", "so", "some", "such", "than",
  "that", "the", "their", "theirs", "them", "themselves", "then", "there", "these", "they",
  "this", "those", "through", "to", "too", "under", "until", "up", "use", "used", "using",
  "very", "want", "was", "we", "were", "what", "when", "where", "which", "while", "who",
  "whom", "why", "will", "with", "would", "you", "your", "yours", "yourself", "yourselves",
  // Generic note/document words that should not drive organic folder names
  "note", "notes", "todo", "list", "summary", "update", "draft", "untitled", "inbox",
  "import", "imports", "meeting", "action", "items", "item", "date", "time", "file", "page",
  "section", "related", "index", "misc", "general", "stuff", "thing", "things", "idea", "ideas",
  "http", "https", "www", "com", "org", "net", "markdown", "today", "yesterday", "tomorrow",
]);

const SHORT_DOMAIN_TOKENS = new Set([
  "ai", "ml", "ui", "ux", "db", "os", "io", "go", "js", "ts", "py", "c", "r", "ci", "cd", "qa",
]);

const GENERIC_FILENAMES = new Set([
  "note", "notes", "untitled", "draft", "capture", "memo", "doc", "document", "temp", "tmp",
  "import", "clip", "clipping", "index", "readme", "misc",
]);

function envNum(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const config = {
  autoEnabled: () => process.env.BRAIN_ORGANIZER_AUTO !== "0",
  debounceMs: () => envNum("BRAIN_ORGANIZER_DEBOUNCE_MS", 15_000),
  cooldownMs: () => envNum("BRAIN_ORGANIZER_COOLDOWN_MS", 30_000),
  batchLimit: () => Math.max(1, envNum("BRAIN_ORGANIZER_BATCH_LIMIT", 15)),
  cliTimeoutMs: () => Math.max(1000, envNum("BRAIN_ORGANIZER_CLI_TIMEOUT_MS", 45_000)),
  cliPreference: () => (process.env.BRAIN_ORGANIZER_CLI || "auto").toLowerCase(),
};

const state = {
  running: false,
  paused: false,
  lastRun: null,
  lastAutoRunAt: 0,
  history: [],
  // Notes auto runs leave alone: moves someone undid, and notes that failed to organize.
  undone: new Set(),
  failed: new Set(),
};

let debounceTimer = null;
let watchers = [];
let stopping = false;
let cliChild = null;
let seeding = null;

// Pausing or undoing a move must survive a restart. Kept in .git so it is never a vault change.
const STATE_FILE = path.join(vault.VAULT_DIR, ".git", "brain-organizer.json");
try {
  const saved = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  state.paused = saved.paused === true;
  if (Array.isArray(saved.undone)) state.undone = new Set(saved.undone.map(String));
} catch {
  // First run, or an unreadable file: start with the defaults.
}

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ paused: state.paused, undone: [...state.undone] }));
  } catch (err) {
    console.error("[organizer] could not save state:", err.message);
  }
}

function normalizeRel(relPath) {
  return String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

export function isEligibleInboxPath(relPath) {
  const rel = normalizeRel(relPath);
  const low = rel.toLowerCase();
  if (!low.startsWith("inbox/")) return false;
  if (!low.endsWith(".md")) return false;
  if (PROTECTED_INBOX.has(low)) return false;
  const parts = rel.split("/");
  if (parts.some((p) => !p || p.startsWith("."))) return false;
  return true;
}

// Frontmatter can make a title a boolean, list or object. Everything below expects text.
function listNotes(folder) {
  return vault.listNotes(folder).map((n) => ({ ...n, title: String(n.title) }));
}

function listPendingInbox() {
  return listNotes("inbox")
    .filter((n) => isEligibleInboxPath(n.path))
    .map((n) => ({
      path: n.path,
      title: n.title,
      mtime: n.mtime,
      tags: n.tags,
      frontmatter: n.frontmatter,
    }));
}

function listAutoPending() {
  return listPendingInbox().filter((n) => !state.undone.has(n.path) && !state.failed.has(n.path));
}

function isOrganicGroupFolder(folder) {
  if (!folder) return false;
  const low = folder.toLowerCase();
  return !INFRA_FOLDERS.has(low) && !low.startsWith(".");
}

function scanExistingGroups() {
  const all = listNotes();
  const byFolder = new Map();
  for (const note of all) {
    const folder = note.path.includes("/") ? note.path.split("/")[0] : "";
    if (!isOrganicGroupFolder(folder)) continue;
    if (!byFolder.has(folder)) byFolder.set(folder, []);
    byFolder.get(folder).push(note);
  }
  const groups = [];
  for (const [folder, notes] of [...byFolder.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const contentNotes = notes.filter((n) => n.path.toLowerCase() !== `${folder.toLowerCase()}/index.md`);
    const tagCounts = new Map();
    let latestMtime = "";
    for (const n of contentNotes) {
      if (n.mtime > latestMtime) latestMtime = n.mtime;
      for (const t of n.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }
    const indexNote = notes.find((n) => n.path.toLowerCase() === `${folder.toLowerCase()}/index.md`);
    if (indexNote && indexNote.mtime > latestMtime) latestMtime = indexNote.mtime;
    const topTags = [...tagCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 6)
      .map(([t]) => t);
    groups.push({
      folder,
      path: `${folder}/index.md`,
      noteCount: contentNotes.length,
      lastUpdated: indexNote?.frontmatter?.updated || latestMtime || null,
      tags: topTags,
      notes: contentNotes,
    });
  }
  return groups;
}

function sameCommit(a, b) {
  return Boolean(a && b) && (a.startsWith(b) || b.startsWith(a));
}

function seedHistoryFromGit() {
  return seeding ??= readHistory();
}

async function readHistory() {
  try {
    const reverted = new Set();
    const undone = [];
    // Newest first, so an undo is always seen before the move it reverted.
    for (const c of await vault.getChanges(100)) {
      const revert = c.subject.match(/^Revert "(.*)"$/);
      if (revert) reverted.add(revert[1]);
      const back = c.subject.match(/^\[[^\]]+\] undo .* — Reverted commit `([0-9a-f]+)`$/i);
      if (back) undone.push(back[1].toLowerCase());
      const m = c.subject.match(/^\[[^\]]+\] move (.+?\.md) — Moved (.+?\.md) -> .+?\.md(?:, updated links in \d+ note\(s\))?$/i);
      if (!m || !m[2].toLowerCase().startsWith("inbox/")) continue;
      const [, to, from] = m;
      if (state.history.some((h) => sameCommit(h.commitSha, c.fullHash))) continue;
      state.history.push({
        at: c.isoDate,
        from,
        to,
        group: to.includes("/") ? to.split("/")[0] : "",
        title: path.basename(to, ".md"),
        tags: [],
        links: [],
        commitSha: c.shortHash,
        mode: "git",
        ...(reverted.delete(c.subject) || undone.some((h) => sameCommit(h, c.fullHash)) ? { undone: true } : {}),
      });
    }
  } catch {
    // Scratch vault without commits yet
  }
}

export async function getStatus() {
  await seedHistoryFromGit();
  const pending = listPendingInbox();
  const groups = scanExistingGroups().map(({ notes, ...rest }) => rest);
  return {
    autoEnabled: config.autoEnabled(),
    running: state.running,
    paused: state.paused,
    pendingInboxCount: pending.length,
    pendingInbox: pending.map((p) => ({ path: p.path, title: p.title, mtime: p.mtime })),
    groups,
    lastRun: state.lastRun,
    history: state.history.slice(0, 30),
  };
}

// --- Text analysis & TF-IDF heuristic clustering ---
function cleanMarkdownForAnalysis(raw) {
  const { data, body } = vault.parseFrontmatter(raw);
  const stripped = String(body || "")
    .replace(/^(~~~|\x60\x60\x60)[\s\S]*?^\1.*$/gm, " ")
    .replace(/\x60[^\x60\n]*\x60/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/!?\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => " " + (b || a) + " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, " $1 ")
    .replace(/\(\([a-zA-Z0-9_-]+\)\)/g, " ");
  return { data, body, stripped };
}

function tokenizeText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ""))
    .filter((w) => {
      if (!w || /^\d+$/.test(w)) return false;
      if (STOPWORDS.has(w)) return false;
      if (w.length >= 3) return true;
      return SHORT_DOMAIN_TOKENS.has(w);
    });
}

function extractWeightedTerms(noteMeta, raw) {
  const { data, body, stripped } = cleanMarkdownForAnalysis(raw);
  const tf = new Map();
  const addTokens = (tokens, weight) => {
    for (const tok of tokens) {
      tf.set(tok, (tf.get(tok) || 0) + weight);
      if (tok.includes("-")) {
        for (const sub of tok.split("-")) {
          if (sub.length >= 3 && !STOPWORDS.has(sub)) {
            tf.set(sub, (tf.get(sub) || 0) + weight * 0.45);
          }
        }
      }
    }
  };

  const titleTokens = tokenizeText(noteMeta.title);
  addTokens(titleTokens, 4);

  // Extract headings
  const headingMatches = [...body.matchAll(/^#{1,4}\s+(.+)$/gm)];
  for (const hm of headingMatches) {
    addTokens(tokenizeText(hm[1]), 2.5);
  }

  // Frontmatter semantic fields
  for (const key of ["tags", "tag", "topic", "topics", "category", "area", "project"]) {
    const val = data[key];
    if (Array.isArray(val)) val.forEach((v) => addTokens(tokenizeText(String(v)), 4));
    else if (typeof val === "string" && val) addTokens(tokenizeText(val), 4);
  }

  // Inline tags
  for (const tag of vault.extractTags(raw)) {
    addTokens(tokenizeText(tag.replace(/\//g, " ")), 3);
  }

  // Body tokens + bigrams from title/body
  const bodyTokens = tokenizeText(stripped);
  addTokens(bodyTokens, 1);

  const bigrams = new Map();
  for (const seq of [titleTokens, bodyTokens]) {
    for (let i = 0; i < seq.length - 1; i++) {
      const a = seq[i], b = seq[i + 1];
      if (a === b || a.includes("-") || b.includes("-")) continue;
      if (a.length < 3 || b.length < 3) continue;
      const bg = `${a}-${b}`;
      bigrams.set(bg, (bigrams.get(bg) || 0) + (seq === titleTokens ? 3 : 0.7));
    }
  }

  return { tf, bigrams, stripped, data, body };
}

function buildTfIdfVector(tf, idfMap) {
  const vec = new Map();
  let normSq = 0;
  for (const [term, count] of tf.entries()) {
    const w = (1 + Math.log(count)) * (idfMap.get(term) || 1);
    vec.set(term, w);
    normSq += w * w;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (const [term, w] of vec.entries()) vec.set(term, w / norm);
  return vec;
}

function cosineSim(a, b) {
  if (!a || !b || !a.size || !b.size) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let dot = 0;
  for (const [k, v] of small.entries()) {
    const w = large.get(k);
    if (w) dot += v * w;
  }
  return dot;
}

function mergeVectors(vectors) {
  const sum = new Map();
  for (const vec of vectors) {
    for (const [k, v] of vec.entries()) sum.set(k, (sum.get(k) || 0) + v);
  }
  let normSq = 0;
  for (const v of sum.values()) normSq += v * v;
  const norm = Math.sqrt(normSq) || 1;
  for (const [k, v] of sum.entries()) sum.set(k, v / norm);
  return sum;
}

function cleanSlug(raw, fallback = "general-notes") {
  let slug = vault.slugify(raw)
    .split("-")
    .filter((p) => p && !STOPWORDS.has(p))
    .slice(0, 3)
    .join("-");
  if (slug.length < 2) slug = vault.slugify(raw);
  if (slug === "untitled" || INFRA_FOLDERS.has(slug)) slug = fallback;
  return slug.slice(0, 36).replace(/-+$/g, "") || fallback;
}

function pickOrganicGroupSlug(clusterItems, idfMap) {
  // Check if cluster notes share a strong explicit tag that is non-generic
  const tagCounts = new Map();
  for (const item of clusterItems) {
    for (const t of item.tags) {
      const clean = vault.slugify(t.split("/")[0]);
      if (clean.length >= 3 && !STOPWORDS.has(clean) && !INFRA_FOLDERS.has(clean)) {
        tagCounts.set(clean, (tagCounts.get(clean) || 0) + 1);
      }
    }
  }
  const sharedTag = [...tagCounts.entries()]
    .filter(([, count]) => count >= Math.max(1, Math.ceil(clusterItems.length * 0.6)))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];

  // Score terms across the cluster
  const termScores = new Map();
  const bigramScores = new Map();
  // A name must describe the cluster, not the rarest words of one note in it.
  const coverage = (field, term) => clusterItems.filter((item) => item[field].has(term)).length / clusterItems.length;
  for (const item of clusterItems) {
    for (const [t, w] of item.vec.entries()) {
      termScores.set(t, (termScores.get(t) || 0) + w);
    }
    for (const [bg, w] of item.bigrams.entries()) {
      const score = w * ((idfMap.get(bg.split("-")[0]) || 1) + (idfMap.get(bg.split("-")[1]) || 1)) * 0.5;
      bigramScores.set(bg, (bigramScores.get(bg) || 0) + score);
    }
  }

  const topTerms = [...termScores.entries()]
    .filter(([t]) => !INFRA_FOLDERS.has(t) && t.length >= 2)
    .map(([t, s]) => [t, s * coverage("vec", t)])
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([t]) => t);

  const topBigram = [...bigramScores.entries()]
    .filter(([bg, s]) => s >= 2.2 && coverage("bigrams", bg) >= 0.5)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];

  if (sharedTag && (clusterItems.length > 1 || topTerms.includes(sharedTag))) {
    return cleanSlug(sharedTag, "collected-notes");
  }
  if (topBigram && !INFRA_FOLDERS.has(topBigram)) {
    return cleanSlug(topBigram, "collected-notes");
  }
  if (topTerms.length >= 2 && clusterItems.length === 1 && topTerms[0].length < 5) {
    return cleanSlug(`${topTerms[0]}-${topTerms[1]}`, "collected-notes");
  }
  if (topTerms.length >= 1) {
    return cleanSlug(topTerms[0], "collected-notes");
  }
  return cleanSlug(clusterItems[0].title, "collected-notes");
}

function findCandidateLinks(item, targetNotes, idfMap, alreadyLinked) {
  const lowerText = (item.title + "\n" + item.stripped).toLowerCase();
  const candidates = [];
  for (const target of targetNotes) {
    if (target.path === item.path) continue;
    const base = path.basename(target.path, ".md").toLowerCase();
    if (alreadyLinked.has(target.path.toLowerCase()) || alreadyLinked.has(base)) continue;

    let score = 0;
    const titleLow = String(target.title || "").trim().toLowerCase();
    for (const phrase of new Set([titleLow, base.replace(/-/g, " ")])) {
      if (phrase.length < 4 || GENERIC_FILENAMES.has(phrase)) continue;
      const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`, "i").test(lowerText)) {
        score += 5.0;
        break;
      }
    }

    const sim = cosineSim(item.vec, target.vec);
    score += sim * 4.0;

    let sharedTags = 0;
    for (const t of item.tags) {
      if (target.tags.includes(t)) sharedTags++;
    }
    score += Math.min(2, sharedTags) * 0.7;

    if (score >= 0.92) {
      candidates.push({ target, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.target.path.localeCompare(b.target.path));
  return candidates.slice(0, 3).map((c) => c.target);
}

function proposeTagsForNote(item, groupSlug) {
  const existing = new Set(item.tags.map((t) => t.toLowerCase()));
  const proposed = [];
  const add = (raw) => {
    const t = vault.slugify(raw);
    if (!t || t.length < 2 || STOPWORDS.has(t) || /^\d+$/.test(t) || existing.has(t) || proposed.includes(t)) return;
    proposed.push(t);
  };
  add(groupSlug);
  const rankedTerms = [...item.vec.entries()]
    .filter(([t]) => t.length >= 3 && !INFRA_FOLDERS.has(t))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  for (const [term] of rankedTerms) {
    // Organizing the same note again must not keep growing its tag list.
    if (proposed.length >= 3 || existing.size + proposed.length >= 6) break;
    add(term);
  }
  return proposed;
}

// The CLI can take a minute, so a listed note may be gone by the time it is read.
function readRaw(relPath) {
  try {
    return fs.readFileSync(path.join(vault.VAULT_DIR, relPath), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

function buildHeuristicPlan(inboxNotes, existingGroups, allLinkTargets) {
  // Compute document frequency across all existing vault notes + inbox notes
  const df = new Map();
  const analyzedTargets = [];
  for (const target of allLinkTargets) {
    const raw = readRaw(target.path);
    if (raw === null) continue;
    const extracted = extractWeightedTerms(target, raw);
    for (const term of extracted.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
    analyzedTargets.push({ ...target, ...extracted, raw });
  }

  const analyzedInbox = [];
  for (const n of inboxNotes) {
    const raw = readRaw(n.path);
    if (raw === null) continue;
    const extracted = extractWeightedTerms(n, raw);
    for (const term of extracted.tf.keys()) df.set(term, (df.get(term) || 0) + 1);
    analyzedInbox.push({ ...n, ...extracted, raw });
  }

  const totalDocs = Math.max(1, analyzedTargets.length + analyzedInbox.length);
  const idfMap = new Map();
  for (const [term, count] of df.entries()) {
    idfMap.set(term, Math.log(1 + totalDocs / (1 + count)));
  }

  for (const t of analyzedTargets) t.vec = buildTfIdfVector(t.tf, idfMap);
  for (const item of analyzedInbox) item.vec = buildTfIdfVector(item.tf, idfMap);

  // Build centroids for existing organic groups
  const groupCentroids = new Map();
  for (const grp of existingGroups) {
    const memberVecs = analyzedTargets
      .filter((t) => t.folder === grp.folder)
      .map((t) => t.vec);
    // Include folder slug tokens so an empty/small folder still carries its name signal
    const folderTf = new Map();
    for (const tok of tokenizeText(grp.folder.replace(/-/g, " "))) folderTf.set(tok, 3);
    memberVecs.push(buildTfIdfVector(folderTf, idfMap));
    groupCentroids.set(grp.folder, mergeVectors(memberVecs));
  }

  // Step 1: Match inbox notes to existing organic groups where similarity is strong
  const assignments = new Map(); // path -> groupSlug
  const unassigned = [];
  for (const item of analyzedInbox) {
    let bestGroup = null;
    let bestScore = 0;
    for (const [folder, centroid] of groupCentroids.entries()) {
      let score = cosineSim(item.vec, centroid);
      if (item.tags.some((t) => vault.slugify(t.split("/")[0]) === folder.toLowerCase())) {
        score += 0.18;
      }
      if (score > bestScore) {
        bestScore = score;
        bestGroup = folder;
      }
    }
    if (bestGroup && bestScore >= 0.22) {
      assignments.set(item.path, bestGroup);
    } else {
      unassigned.push(item);
    }
  }

  // Step 2: Cluster remaining unassigned notes organically by cosine similarity
  const clusters = [];
  for (const item of unassigned) {
    let bestCluster = null;
    let bestSim = 0;
    for (const cluster of clusters) {
      const sim = cosineSim(item.vec, cluster.centroid);
      if (sim > bestSim) {
        bestSim = sim;
        bestCluster = cluster;
      }
    }
    if (bestCluster && bestSim >= 0.17) {
      bestCluster.items.push(item);
      bestCluster.centroid = mergeVectors(bestCluster.items.map((i) => i.vec));
    } else {
      clusters.push({ items: [item], centroid: item.vec });
    }
  }

  for (const cluster of clusters) {
    const slug = pickOrganicGroupSlug(cluster.items, idfMap);
    for (const item of cluster.items) assignments.set(item.path, slug);
  }

  // Step 3: Build per-note enrichment + wikilink suggestions
  return analyzedInbox.map((item) => {
    const group = assignments.get(item.path) || "collected-notes";
    const existingLinks = new Set(
      vault.parseLinks(item.raw).flatMap((l) => [l.target.toLowerCase(), path.basename(l.target, ".md").toLowerCase()])
    );
    const linkTargets = findCandidateLinks(item, analyzedTargets, idfMap, existingLinks);
    const proposedTags = proposeTagsForNote(item, group);
    return {
      item,
      group,
      slug: null,
      proposedTags,
      linkTargets,
    };
  });
}

// --- CLI Engine (claude -p / codex exec) ---
function spawnWithStdin(cmd, args, input, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "pipe"], env: process.env, cwd: tmpdir() });
    cliChild = child;
    // A CLI that exits before reading the whole prompt must not crash the server with EPIPE.
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1500).unref();
      reject(new Error(`${cmd} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${cmd} exited ${code}: ${stderr.slice(0, 240)}`));
      resolve(stdout);
    });
    child.stdin.end(input);
  });
}

function extractJsonObject(text) {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("CLI response did not contain JSON");
  return JSON.parse(candidate.slice(start, end + 1));
}

async function callCliPlanner(inboxNotes, existingGroups, allLinkTargets) {
  const pref = config.cliPreference();
  if (pref === "none") throw new Error("CLI organizer disabled by BRAIN_ORGANIZER_CLI=none");

  const payload = {
    instructions: [
      "Organize each inbox note into an organic folder (slugified lowercase kebab-case, NO preset categories).",
      "Reuse an existing group folder when a note genuinely fits it; otherwise invent a clean concise 1-2 word organic folder slug from the note's topic.",
      "Never use 'inbox', 'templates', 'attachments', or 'journal' as a group folder.",
      "Propose 2-4 lowercase hyphenated tags per note and 0-3 relevant wikilink titles from existingNotes.",
      "Respond ONLY with valid JSON: {\"plan\":[{\"from\":\"inbox/...\",\"group\":\"...\",\"slug\":\"...\",\"tags\":[...],\"links\":[...]}]}",
    ],
    existingGroups: existingGroups.map((g) => ({ folder: g.folder, noteCount: g.noteCount, tags: g.tags })),
    existingNotes: allLinkTargets.slice(0, 120).map((n) => ({ path: n.path, title: n.title, tags: n.tags.slice(0, 5) })),
    inboxNotes: inboxNotes.map((n) => {
      const raw = readRaw(n.path) ?? "";
      const { data, stripped } = cleanMarkdownForAnalysis(raw);
      return {
        from: n.path,
        title: n.title,
        tags: n.tags,
        frontmatter: data,
        excerpt: stripped.replace(/\s+/g, " ").trim().slice(0, 480),
      };
    }),
  };

  const prompt = JSON.stringify(payload);
  const timeoutMs = config.cliTimeoutMs();
  const runners = pref === "codex"
    ? ["codex"]
    : pref === "claude"
      ? ["claude"]
      : ["claude", "codex"];

  let lastErr;
  for (const runner of runners) {
    if (stopping) break;
    try {
      let out;
      if (runner === "claude") {
        out = await spawnWithStdin(
          "claude",
          ["-p", "--no-session-persistence", "--tools", "", "--output-format", "text"],
          prompt,
          timeoutMs,
        );
      } else {
        out = await spawnWithStdin(
          "codex",
          ["exec", "--skip-git-repo-check", "--sandbox", "read-only", "-"],
          prompt,
          timeoutMs,
        );
      }
      const parsed = extractJsonObject(out);
      if (!Array.isArray(parsed.plan)) throw new Error("CLI JSON missing 'plan' array");
      return { runner, plan: parsed.plan };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error("No CLI organizer succeeded");
}

function buildCliPlan(cliPlan, inboxNotes, existingGroups, allLinkTargets) {
  // Use heuristic as per-note fallback if CLI omitted or returned invalid fields
  const heuristicByPath = new Map(
    buildHeuristicPlan(inboxNotes, existingGroups, allLinkTargets).map((p) => [p.item.path, p])
  );
  const byFrom = new Map(cliPlan.map((entry) => [normalizeRel(entry?.from), entry]));
  const targetByLookup = new Map();
  for (const t of allLinkTargets) {
    targetByLookup.set(t.path.toLowerCase(), t);
    targetByLookup.set(t.path.replace(/\.md$/i, "").toLowerCase(), t);
    targetByLookup.set(String(t.title || "").trim().toLowerCase(), t);
    targetByLookup.set(path.basename(t.path, ".md").toLowerCase(), t);
  }

  return inboxNotes.filter((n) => heuristicByPath.has(n.path)).map((n) => {
    const fallback = heuristicByPath.get(n.path);
    const rec = byFrom.get(n.path);
    if (!rec) return fallback;

    const rawGroup = typeof rec.group === "string" ? vault.slugify(rec.group).slice(0, 36).replace(/-+$/, "") : "untitled";
    const group = rawGroup !== "untitled" && !INFRA_FOLDERS.has(rawGroup) ? rawGroup : fallback.group;
    const slug = typeof rec.slug === "string" && rec.slug.trim() ? vault.slugify(rec.slug) : null;

    const existing = new Set(n.tags.map((t) => t.toLowerCase()));
    const proposedTags = [];
    if (Array.isArray(rec.tags)) {
      for (const rawTag of rec.tags) {
        const clean = vault.slugify(String(rawTag || "").replace(/^#/, "")).slice(0, 40).replace(/-+$/, "");
        if (clean.length >= 2 && clean !== "untitled" && !/^\d+$/.test(clean) && !existing.has(clean) && !proposedTags.includes(clean)) {
          proposedTags.push(clean);
        }
      }
    }
    if (!proposedTags.includes(group) && !existing.has(group)) proposedTags.unshift(group);

    const rawText = fallback.item.raw;
    const alreadyLinked = new Set(
      vault.parseLinks(rawText).flatMap((l) => [l.target.toLowerCase(), path.basename(l.target, ".md").toLowerCase()])
    );
    const linkTargets = [];
    if (Array.isArray(rec.links)) {
      for (const rawLink of rec.links) {
        const key = String(rawLink || "").replace(/^\[\[|\]\]$/g, "").split("|")[0].trim().toLowerCase();
        const resolved = targetByLookup.get(key);
        if (resolved && resolved.path !== n.path &&
            !alreadyLinked.has(resolved.path.toLowerCase()) &&
            !alreadyLinked.has(path.basename(resolved.path, ".md").toLowerCase()) &&
            !linkTargets.some((x) => x.path === resolved.path)) {
          linkTargets.push(resolved);
        }
      }
    }

    return {
      item: fallback.item,
      group,
      slug,
      proposedTags: proposedTags.slice(0, 4),
      linkTargets: linkTargets.length ? linkTargets.slice(0, 3) : fallback.linkTargets,
    };
  });
}

// --- Destination path, note enrichment & group index ---
function chooseDestSlug(item, customSlug) {
  const base = path.basename(item.path, ".md");
  const baseSlug = vault.slugify(base);
  const titleSlug = vault.slugify(item.title);
  const usable = (slug) => slug && !GENERIC_FILENAMES.has(slug);
  // File names are limited to 255 bytes and a heading can be any length.
  const short = (slug) => slug.slice(0, 80).replace(/-+$/, "");
  if (usable(customSlug)) return short(customSlug);
  if (usable(baseSlug) && !/^\d{6,}$/.test(baseSlug)) return short(baseSlug);
  if (usable(titleSlug)) return short(titleSlug);
  // slugify() drops non-Latin letters. Keep such a file name as it is.
  if (baseSlug === "untitled") return base;
  // <group>/index.md belongs to the group index, never to a note.
  return baseSlug === "index" ? "index-note" : baseSlug;
}

function allocateUniqueDest(group, slug, claimedPaths) {
  let candidate = `${group}/${slug}.md`;
  let n = 2;
  while (
    claimedPaths.has(candidate.toLowerCase()) ||
    fs.existsSync(path.join(vault.VAULT_DIR, candidate))
  ) {
    candidate = `${group}/${slug}-${n}.md`;
    n++;
  }
  claimedPaths.add(candidate.toLowerCase());
  return candidate;
}

function formatWikilink(target, sourcePath, files = vault.walkAllFiles()) {
  const base = path.basename(target.path, ".md");
  const unique = vault.resolveLink(base, sourcePath, { all: files }).resolved === target.path;
  const linkTarget = unique ? base : target.path.replace(/\.md$/i, "");
  // Brackets, pipes or line breaks in a title would break out of the link.
  const alias = target.title.replace(/[\[\]|\s]+/g, " ").trim();
  if (!alias || base.toLowerCase() === vault.slugify(target.title) || alias.toLowerCase() === base.toLowerCase()) {
    return `[[${linkTarget}]]`;
  }
  return `[[${linkTarget}|${alias}]]`;
}

// Edit only the lines being added. Imported frontmatter is often richer than the vault's small
// YAML parser (keys with spaces, comments, block text), so a parse and rewrite would lose data.
function enrichFrontmatter(raw, tags, title) {
  if ((!tags.length && !title) || raw.startsWith("\uFEFF")) return raw;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const titleLine = title ? [`title: ${JSON.stringify(title)}`] : [];
  const added = tags.map((t) => `  - ${t}`);
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/);
  if (!m) return ["---", ...titleLine, ...(tags.length ? ["tags:", ...added] : []), "---", "", raw].join(eol);

  const lines = m[1].split(/\r?\n/);
  const at = lines.findIndex((l) => /^tags:/.test(l));
  if (tags.length && at < 0) lines.push("tags:", ...added);
  else if (tags.length) {
    let end = at + 1;
    while (end < lines.length && /^(?:\s|-\s|$)/.test(lines[end])) end++;
    while (end > at + 1 && !lines[end - 1].trim()) end--;
    const inline = lines[at].slice(5).trim();
    const block = lines.slice(at + 1, end);
    let next;
    if (!inline && block.every((l) => /^\s*-\s+\S/.test(l))) {
      next = ["tags:", ...block.map((l) => "  " + l.trim()), ...added];
    } else if (!block.length && /^\[.*\]$/.test(inline)) {
      const inner = inline.slice(1, -1).replace(/,?\s*$/, "").trim();
      next = [`tags: [${[inner, ...tags].filter(Boolean).join(", ")}]`];
    } else if (!block.length && /^["'#\w]/.test(inline)) {
      const old = inline.replace(/^(["'])(.*)\1$/, "$2").split(/[,\s]+/).map((t) => t.replace(/^#/, "")).filter(Boolean);
      next = ["tags:", ...old.map((t) => `  - ${t}`), ...added];
    }
    // Leave a tags value in any other shape alone rather than guess.
    if (next) lines.splice(at, end - at, ...next);
  }
  if (title && !lines.some((l) => /^title:/.test(l))) lines.unshift(...titleLine);
  return ["---", ...lines, "---"].join(eol) + raw.slice(m[0].length);
}

function addRelatedLinks(raw, links) {
  if (!links.length) return raw;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.split(/\r?\n/);
  const added = links.map((l) => `- ${l}`);
  let fence = null, start = -1, end = lines.length;
  for (const [i, line] of lines.entries()) {
    const mark = line.match(/^\s{0,3}(`{3,}|~{3,})/)?.[1];
    if (mark && !fence) fence = mark;
    else if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
    if (fence || mark) continue;
    if (start < 0 && /^##\s+Related\s*$/i.test(line)) start = i;
    else if (start >= 0 && end === lines.length && /^#{1,2}\s/.test(line)) end = i;
  }
  // Text added after an unclosed code fence would become code.
  if (fence) return raw;
  if (start < 0) return raw.replace(/\s*$/, "") + eol + eol + ["## Related", ...added, ""].join(eol);
  while (end > start + 1 && !lines[end - 1].trim()) end--;
  lines.splice(end, 0, ...added);
  if (end + added.length === lines.length) lines.push("");
  return lines.join(eol);
}

function enrichNoteContent(raw, proposedTags, formattedLinks, destPath, sourcePath) {
  // A note named only by its file name would lose that name when the file is renamed to a slug.
  const { data, body } = vault.parseFrontmatter(raw);
  const base = path.basename(sourcePath, ".md");
  const unnamed = !data.title && !data.name && !/^#\s+(.+)$/m.test(body);
  const title = unnamed && path.basename(destPath, ".md") !== base ? base : null;
  return enrichFrontmatter(addRelatedLinks(raw, formattedLinks), proposedTags, title);
}

// Only the list under this heading is generated. Anything else in an index.md is the user's.
const INDEX_HEADING = "## Notes in this folder";
const INDEX_ENTRY = /^(?:- \[\[[^\]]+\]\](?: — `[^`]*`(?:, `[^`]*`)*)?|_No notes yet\._|\s*)$/;

function indexPathFor(group) {
  const dir = path.join(vault.VAULT_DIR, group);
  const name = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => f.toLowerCase() === "index.md");
  return `${group}/${name || "index.md"}`;
}

function buildGroupIndexContent(group, raw) {
  const indexPath = indexPathFor(group);
  const files = vault.walkAllFiles();
  const entries = listNotes(group)
    .filter((n) => n.path !== indexPath)
    .sort((a, b) => a.title.localeCompare(b.title) || a.path.localeCompare(b.path))
    .map((n) => {
      const tags = n.tags.map((t) => "`" + t.replace(/[`\s]+/g, " ") + "`").join(", ");
      return `- ${formatWikilink(n, indexPath, files)}${tags ? ` — ${tags}` : ""}`;
    });
  if (!entries.length) entries.push("_No notes yet._");
  const updated = vault.nowET();
  if (raw === null) {
    const heading = group.split("-").map((w) => w ? w[0].toUpperCase() + w.slice(1) : "").join(" ");
    return vault.serializeFrontmatter({ title: heading, tags: [vault.slugify(group)], updated },
      `# ${heading}\n\nLast updated: ${updated}\n\n${INDEX_HEADING}\n\n${entries.join("\n")}\n`);
  }

  const lines = raw.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trimEnd() === INDEX_HEADING);
  let next;
  if (at < 0) {
    next = [...raw.trimEnd().split(/\r?\n/), "", INDEX_HEADING, "", ...entries, ""];
  } else {
    let end = at + 1;
    while (end < lines.length && INDEX_ENTRY.test(lines[end])) end++;
    next = [...lines.slice(0, at + 1), "", ...entries, "", ...lines.slice(end)];
  }
  if (next.join("\n") === lines.join("\n")) return null;
  // Present only in an index the organizer created.
  const stamp = next.findIndex((l) => /^Last updated: .* ET$/.test(l));
  if (stamp >= 0) {
    next[stamp] = `Last updated: ${updated}`;
    const field = next.findIndex((l) => /^updated: /.test(l));
    if (field >= 0 && field < stamp) next[field] = `updated: ${JSON.stringify(updated)}`;
  }
  return next.join(raw.includes("\r\n") ? "\r\n" : "\n");
}

async function writeGroupIndex(group, by) {
  const relPath = indexPathFor(group);
  const { commit } = await vault.updateNote({
    relPath, create: true, ...by, summary: `Updated ${group} index`,
    update: (raw) => buildGroupIndexContent(group, raw),
  });
  return commit ? relPath : null;
}

// Bring existing generated indexes up to date after a note was moved by hand or a move was undone.
async function refreshIndexes(paths) {
  const groups = new Set(paths.filter((p) => p.includes("/")).map((p) => p.split("/")[0]).filter(isOrganicGroupFolder));
  for (const group of groups) {
    try {
      if (readRaw(indexPathFor(group))?.split(/\r?\n/).some((l) => l.trimEnd() === INDEX_HEADING)) {
        await writeGroupIndex(group, { actor: "Organizer", isAgent: true });
      }
    } catch (err) {
      console.error(`[organizer] could not refresh ${group} index:`, err.message);
    }
  }
}

// --- Main Run ---
async function organizeNote({ item, group, slug, proposedTags, linkTargets, movedTo, claimedPaths, actor, isAgent }) {
  let to = allocateUniqueDest(group, slug, claimedPaths);
  // Link targets may have moved earlier in this batch.
  const links = linkTargets.map((t) => ({ ...t, path: movedTo.get(t.path) ?? t.path }))
    .filter((t) => readRaw(t.path) !== null)
    .map((t) => formatWikilink(t, item.path));
  const enriched = await vault.updateNote({
    relPath: item.path, actor, isAgent, summary: `Tagged & linked for ${group}`,
    update: (raw) => {
      if (raw === null) throw new Error("Note not found: " + item.path);
      return enrichNoteContent(raw, proposedTags, links, to, item.path);
    },
  });
  for (let attempt = 0; ; attempt++) {
    try {
      const moved = await vault.moveNote({ from: item.path, to, actor, isAgent });
      return { to: moved.to, commitSha: moved.commit, enrichCommitSha: enriched.commit };
    } catch (err) {
      // Another writer took the name since it was allocated.
      if (err.status !== 409 || attempt === 3) throw err;
      to = allocateUniqueDest(group, slug, claimedPaths);
    }
  }
}

export async function run(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const mode = options.mode || "auto";
  if (!["auto", "cli", "heuristic"].includes(mode)) {
    throw Object.assign(new Error("mode must be one of: auto, cli, heuristic"), { status: 400 });
  }
  const limit = options.limit === undefined ? 50 : Number(options.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw Object.assign(new Error("limit must be an integer between 1 and 200"), { status: 400 });
  }
  const actor = options.actor || "Organizer";
  const isAgent = options.isAgent !== undefined ? Boolean(options.isAgent) : true;
  const auto = options.trigger === "auto";

  if (state.running) {
    throw Object.assign(new Error("Organizer run already in progress"), { status: 409 });
  }

  state.running = true;
  const execute = async () => {
    await seedHistoryFromGit();
    const pendingAll = auto ? listAutoPending() : listPendingInbox();
    const batch = pendingAll.slice(0, limit);
    const existingGroups = scanExistingGroups();
    // Reuse "My Projects" for the slug my-projects instead of adding a second folder.
    const folderBySlug = new Map(existingGroups.map((g) => [vault.slugify(g.folder), g.folder]));

    const allLinkTargets = listNotes()
      .filter((n) =>
        n.path !== "changes.md" &&
        n.path !== "index.md" &&
        !n.path.startsWith("templates/") &&
        !PROTECTED_INBOX.has(n.path.toLowerCase()) &&
        !/\/index\.md$/i.test(n.path)
      );

    if (batch.length === 0) {
      const result = {
        dryRun,
        mode,
        engineUsed: mode === "cli" ? "cli" : "heuristic",
        processed: 0,
        groupsCreated: [],
        moves: [],
        skipped: [],
        indexesUpdated: [],
      };
      state.lastRun = { at: new Date().toISOString(), ...result };
      return result;
    }

    let plan;
    let engineUsed = "heuristic";
    let fallbackReason = undefined;

    if (mode === "heuristic") {
      plan = buildHeuristicPlan(batch, existingGroups, allLinkTargets);
    } else {
      try {
        const cliRes = await callCliPlanner(batch, existingGroups, allLinkTargets);
        plan = buildCliPlan(cliRes.plan, batch, existingGroups, allLinkTargets);
        engineUsed = cliRes.runner;
      } catch (err) {
        if (mode === "cli") throw err;
        fallbackReason = err.message;
        plan = buildHeuristicPlan(batch, existingGroups, allLinkTargets);
        engineUsed = "heuristic";
      }
    }

    const claimedPaths = new Set();
    const groupsCreated = [];
    const touchedGroups = new Set();
    const moves = [];
    const skipped = [];
    const indexesUpdated = [];
    const movedTo = new Map();

    for (const entry of plan) {
      if (stopping || (auto && state.paused)) break;
      const { item, slug, proposedTags, linkTargets } = entry;
      const existing = folderBySlug.get(vault.slugify(entry.group));
      const group = existing ?? entry.group;
      const chosenSlug = chooseDestSlug(item, slug);
      const allTags = [...new Set([...item.tags, ...proposedTags])];
      const record = { from: item.path, group, tags: allTags, links: linkTargets.map((t) => t.title) };

      if (dryRun) {
        moves.push({ ...record, to: allocateUniqueDest(group, chosenSlug, claimedPaths) });
      } else {
        // One unreadable or refused note must not strand the rest of the batch.
        try {
          Object.assign(record, await organizeNote({ item, group, slug: chosenSlug, proposedTags, linkTargets, movedTo, claimedPaths, actor, isAgent }));
        } catch (err) {
          skipped.push({ path: item.path, error: err.message });
          state.failed.add(item.path);
          continue;
        }
        moves.push(record);
        movedTo.set(record.from, record.to);
        state.failed.delete(item.path);
        if (state.undone.delete(item.path)) saveState();
        state.history.unshift({ at: new Date().toISOString(), title: item.title, mode: engineUsed, ...record });
      }
      touchedGroups.add(group);
      if (!existing && !groupsCreated.includes(group)) groupsCreated.push(group);
    }

    if (!dryRun) {
      state.history = state.history.slice(0, 200);
      for (const group of touchedGroups) {
        try {
          const indexPath = await writeGroupIndex(group, { actor, isAgent });
          if (indexPath) indexesUpdated.push(indexPath);
        } catch (err) {
          skipped.push({ path: indexPathFor(group), error: err.message });
        }
      }
    } else {
      for (const group of touchedGroups) indexesUpdated.push(indexPathFor(group));
    }

    const result = {
      dryRun,
      mode,
      engineUsed,
      ...(fallbackReason ? { fallbackReason } : {}),
      processed: moves.length,
      groupsCreated,
      moves,
      skipped,
      indexesUpdated,
    };
    state.lastRun = { at: new Date().toISOString(), ...result };
    return result;
  };

  try {
    return await execute();
  } finally {
    state.running = false;
  }
}

// --- Pause / Resume & Throttled Watcher ---
function clearDebounce() {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
}

function scheduleAutoRun(delayOverrideMs = null) {
  if (!config.autoEnabled() || state.paused || stopping) return;
  clearDebounce();
  const sinceLast = Date.now() - state.lastAutoRunAt;
  const cooldownLeft = Math.max(0, config.cooldownMs() - sinceLast);
  const waitMs = Math.max(delayOverrideMs ?? config.debounceMs(), cooldownLeft);

  debounceTimer = setTimeout(async () => {
    debounceTimer = null;
    if (!config.autoEnabled() || state.paused) return;
    if (state.running) {
      scheduleAutoRun(config.cooldownMs());
      return;
    }
    if (!listAutoPending().length) return;
    state.lastAutoRunAt = Date.now();
    try {
      await run({ dryRun: false, limit: config.batchLimit(), mode: "auto", trigger: "auto" });
    } catch (err) {
      state.lastRun = { at: new Date().toISOString(), dryRun: false, mode: "auto", error: err.message };
      console.error("[organizer] auto run failed:", err.message);
    }
    if (!debounceTimer && listAutoPending().length > 0) {
      scheduleAutoRun(config.cooldownMs());
    }
  }, waitMs);
  debounceTimer.unref?.();
}

export function notifyInboxChange(relPath) {
  const rel = normalizeRel(relPath);
  if (!isEligibleInboxPath(rel)) return;
  // An explicit edit or write makes an undone or failed note eligible for auto runs again.
  state.failed.delete(rel);
  if (state.undone.delete(rel)) saveState();
  scheduleAutoRun();
}

export async function notifyMove({ from, to }) {
  notifyInboxChange(to);
  await refreshIndexes([from, to]);
}

export async function notifyUndo({ reverted, files }) {
  for (const h of state.history) {
    if (sameCommit(h.commitSha, reverted.toLowerCase())) h.undone = true;
  }
  // Keep auto runs from immediately moving a note that was just put back into inbox/.
  const back = files.filter((f) => isEligibleInboxPath(f) && readRaw(f) !== null);
  for (const f of back) state.undone.add(f);
  if (back.length) saveState();
  // Undoing an index update itself must stick.
  if (!files.every((f) => f === "changes.md" || /(^|\/)index\.md$/i.test(f))) await refreshIndexes(files);
}

export async function pause() {
  state.paused = true;
  saveState();
  clearDebounce();
  return { ok: true, ...(await getStatus()) };
}

export async function resume() {
  state.paused = false;
  saveState();
  if (listAutoPending().length > 0) scheduleAutoRun();
  return { ok: true, ...(await getStatus()) };
}

export function startWatcher() {
  stopWatcher();
  if (!config.autoEnabled()) return;
  const inboxDir = path.join(vault.VAULT_DIR, "inbox");

  const attachInbox = () => {
    if (!fs.existsSync(inboxDir)) return false;
    try {
      const w = fs.watch(inboxDir, { recursive: true }, (_event, filename) => {
        if (!filename) return;
        const rel = normalizeRel("inbox/" + filename);
        if (!isEligibleInboxPath(rel)) return;
        if (state.undone.has(rel)) return;
        state.failed.delete(rel);
        if (!fs.existsSync(path.join(vault.VAULT_DIR, rel))) return;
        scheduleAutoRun();
      });
      w.on("error", (err) => console.error("[organizer] watcher error:", err.message));
      watchers.push(w);
      return true;
    } catch (err) {
      console.error("[organizer] failed to watch inbox:", err.message);
      return false;
    }
  };

  if (!attachInbox() && fs.existsSync(vault.VAULT_DIR)) {
    const rootW = fs.watch(vault.VAULT_DIR, (_event, filename) => {
      if (filename === "inbox" && fs.existsSync(inboxDir)) {
        rootW.close();
        watchers = watchers.filter((x) => x !== rootW);
        attachInbox();
        scheduleAutoRun();
      }
    });
    rootW.on("error", () => {});
    watchers.push(rootW);
  }
}

export function stopWatcher() {
  clearDebounce();
  for (const w of watchers) {
    try { w.close(); } catch {}
  }
  watchers = [];
}

// Finish the note in progress, then stop. Nothing is left half moved.
export function shutdown() {
  stopping = true;
  stopWatcher();
  cliChild?.kill("SIGTERM");
}
