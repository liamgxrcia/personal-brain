import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as vault from "./vault.mjs";

const SAVED_QUERIES_PATH = "saved-queries.md";

function noteTitleFrom(rel, raw, frontmatter) {
  const { body } = vault.parseFrontmatter(raw);
  const heading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return String(frontmatter?.title || frontmatter?.name || heading || path.basename(rel, ".md"));
}

function normalizeId(rawId) {
  let id = String(rawId || "").trim();
  const embed = id.match(/^\{\{\s*embed\s+\(\(([^)]+)\)\)\s*\}\}$/i);
  if (embed) id = embed[1];
  const ref = id.match(/^\(\(([^)]+)\)\)$/);
  if (ref) id = ref[1];
  id = id.replace(/^\^/, "").trim();
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error("Invalid block ID");
  }
  return id;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const toLf = (raw) => String(raw ?? "").replace(/\r\n?/g, "\n");
const withEol = (raw, text) => /\r\n/.test(raw) ? text.replace(/\n/g, "\r\n") : text;
const oneLine = (v) => String(v ?? "").replace(/\s*[\r\n]+\s*/g, " ").trim();
const leading = (line) => line.match(/^[ \t]*/)[0];

// Identifies the exact text an editor loaded, so a stale save can be refused.
export function revisionOf(raw) {
  return createHash("sha256").update(raw).digest("hex").slice(0, 16);
}

// Tabs advance to the next multiple of four, as in Markdown.
function indentColumns(ws) {
  let cols = 0;
  for (const ch of ws) cols += ch === "\t" ? 4 - (cols % 4) : 1;
  return cols;
}

// A fence may open on a bullet line ("- ```js"). Backtick fences cannot have backticks after them.
function fenceOpening(line) {
  const m = line.match(/^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]?)*(`{3,}|~{3,})(.*)$/);
  return m && !(m[1][0] === "`" && m[2].includes("`")) ? m[1] : null;
}

function fenceCloses(line, fence) {
  const m = line.match(/^[ \t>]*(`{3,}|~{3,})[ \t]*$/);
  return Boolean(m && m[1][0] === fence[0] && m[1].length >= fence.length);
}

// For each line: is it YAML frontmatter or inside a code fence?
function literalLines(lines, bodyStart) {
  let fence = null;
  return lines.map((line, i) => {
    if (i < bodyStart) return true;
    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
      return true;
    }
    fence = fenceOpening(line);
    return Boolean(fence);
  });
}

function splitFrontmatter(text) {
  const m = text.match(/^---\n((?:[\s\S]*?\n)?)---(?:\n|$)/);
  return m ? { yaml: m[1], body: text.slice(m[0].length), bodyStart: m[0].split("\n").length - 1 }
    : { yaml: null, body: text, bodyStart: 0 };
}

function maskInlineCode(line) {
  return line.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));
}

function extractInlineTags(text) {
  const masked = maskInlineCode(String(text || ""));
  const tags = [];
  const re = /(^|[\s(>\[{'"*,;])#([A-Za-z0-9_\-/]*[A-Za-z_\-/][A-Za-z0-9_\-/]*)/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    tags.push(m[2].toLowerCase());
  }
  return [...new Set(tags)];
}

// `SCHEDULED: 2026-12-31` or Logseq's `SCHEDULED: <2026-12-31 Thu 10:00 .+1w>`. Extra words
// only belong to the date inside angle brackets.
const DATE_TOKEN = /\b(SCHEDULED|DEADLINE):\s*(?:<(\d{4}-\d{2}-\d{2})[^<>\n]*>|(\d{4}-\d{2}-\d{2})(?!\d))/g;

function parseDateTokens(line) {
  const out = { scheduled: null, deadline: null };
  for (const [, kind, bracketed, bare] of maskInlineCode(line).matchAll(DATE_TOKEN)) {
    out[kind.toLowerCase()] ??= bracketed || bare;
  }
  return out;
}

function stripDateTokens(line) {
  let out = "", at = 0;
  for (const m of maskInlineCode(line).matchAll(DATE_TOKEN)) {
    out += line.slice(at, m.index).trimEnd();
    at = m.index + m[0].length;
  }
  return (out + line.slice(at)).trim();
}

function isTaskOverdue(status, scheduled, deadline, today) {
  if (status === "DONE") return false;
  if (deadline) return deadline < today;
  if (scheduled) return scheduled < today;
  return false;
}

function parseTaskFromText(text) {
  const m = text.match(/^(?:\[([ xX/])\]\s+)?(TODO|DOING|DONE)\s+(.*)$/);
  if (!m) return null;
  const checkbox = Boolean(m[1]);
  const status = m[2];
  const rest = m[3];
  const { scheduled, deadline } = parseDateTokens(rest);
  const title = stripDateTokens(rest);
  return {
    status,
    checkbox,
    title,
    scheduled,
    deadline,
    datesInline: Boolean(scheduled || deadline),
  };
}

// `key:: value`. The space matters: "std::vector" is text.
const propertyOf = (line) => {
  const m = line.match(/^([A-Za-z0-9_.-]+)::(?:\s+(.*))?$/);
  return m && { key: m[1], value: (m[2] ?? "").trim() };
};
const VALID_ID = /^[a-zA-Z0-9_-]+$/;

// Dates written under a block, unless its own text already has them.
function mergeDates(textDates, dateLines) {
  const out = { ...textDates };
  for (const line of dateLines) {
    const { scheduled, deadline } = parseDateTokens(line);
    out.scheduled ??= scheduled;
    out.deadline ??= deadline;
  }
  return out;
}

function resolveTask(text, dateLines) {
  const task = parseTaskFromText(text);
  return task && { ...task, ...mergeDates({ scheduled: task.scheduled, deadline: task.deadline }, dateLines) };
}

/**
 * Parse a Markdown note into YAML frontmatter, Logseq page properties,
 * and ordered sections of preserved non-bullet Markdown and outliner block trees.
 * Every block also remembers its source lines in `src`, so serializeOutline can
 * write back anything that did not change exactly as it was.
 */
export function parseOutline(raw) {
  const text = toLf(raw);
  const { yaml, body, bodyStart } = splitFrontmatter(text);
  const frontmatter = yaml === null ? {} : vault.parseFrontmatter(`---\n${yaml}---\n`).data;
  const lines = body.split("\n");

  // Page properties: `key:: value` lines at the very top, possibly spaced out.
  const pageProperties = {};
  let cursor = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const prop = propertyOf(lines[i]);
    if (!prop) break;
    pageProperties[prop.key] = prop.value;
    cursor = i + 1;
  }
  if (cursor && cursor < lines.length - 1 && !lines[cursor].trim()) cursor++;

  const sections = [];
  const allBlocks = [];
  let blockSection = null;
  let stack = [];
  let fence = null;
  let rootSeq = 0;

  const markdown = (line) => {
    blockSection = null;
    stack = [];
    const prev = sections.at(-1);
    if (prev?.type === "markdown") prev.lines.push(line);
    else sections.push({ type: "markdown", lines: [line] });
  };
  // Keep a line with the current block; `extra` is what editors see, without the indentation.
  const own = (line, lineNo, extra) => {
    const { block } = stack.at(-1);
    block.src.lines.push(line);
    block.lineEnd = lineNo;
    if (extra === undefined) return;
    const rest = line.startsWith(block.src.ws) ? line.slice(block.src.ws.length) : line.trimStart();
    block.extraLines.push(rest.replace(/^(?:\t| {1,2})/, ""));
  };

  for (let i = cursor; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = bodyStart + i + 1;
    const blank = !line.trim();
    const cols = indentColumns(leading(line));
    const inBlock = stack.length > 0 && cols > stack.at(-1).cols;

    if (fence) {
      if (fenceCloses(line, fence)) fence = null;
      if (stack.length && (inBlock || blank)) own(line, lineNo, true);
      else markdown(line);
      continue;
    }

    if (blank) {
      // A blank line stays inside a loose list when nested content follows it.
      const next = stack.length ? lines.slice(i + 1).find((l) => l.trim()) : undefined;
      if (next !== undefined && indentColumns(leading(next)) > stack[0].cols) own(line, lineNo, true);
      else markdown(line);
      continue;
    }

    fence = fenceOpening(line);
    const bullet = line.match(/^([ \t]*)([-*+])(?:\s+(.*)|$)/);
    if (bullet) {
      while (stack.length && stack.at(-1).cols >= cols) stack.pop();
      const rawText = bullet[3] ?? "";
      let id = null, idStyle = null, blockText = rawText;
      const anchor = maskInlineCode(rawText).match(/(?:^|\s)\^([a-zA-Z0-9_-]+)\s*$/);
      if (anchor && !fence) {
        id = anchor[1];
        idStyle = "obsidian";
        blockText = rawText.slice(0, anchor.index).trimEnd();
      }

      const parent = stack.at(-1)?.block ?? null;
      if (!blockSection) {
        blockSection = { type: "blocks", blocks: [] };
        sections.push(blockSection);
      }
      const siblings = parent ? parent.children : blockSection.blocks;
      const block = {
        uid: parent ? `${parent.uid}.${siblings.length}` : `b-${rootSeq++}`,
        id,
        idStyle,
        text: blockText,
        rawText,
        marker: bullet[2],
        depth: stack.length,
        line: lineNo,
        lineEnd: lineNo,
        properties: {},
        task: null,
        dates: null,
        dateLines: [],
        extraLines: [],
        children: [],
        src: { ws: bullet[1], lines: [line] },
      };
      siblings.push(block);
      allBlocks.push(block);
      stack.push({ block, cols });
      continue;
    }

    if (!inBlock) { markdown(line); continue; }
    const { block } = stack.at(-1);
    const trimmed = line.trim();
    const prop = fence ? null : propertyOf(trimmed);
    if (prop) {
      own(line, lineNo);
      if (prop.key === "id" && VALID_ID.test(prop.value)) {
        block.id = prop.value;
        block.idStyle = "logseq";
      } else {
        block.properties[prop.key] = prop.value;
      }
      continue;
    }
    const dates = parseDateTokens(trimmed);
    if (!fence && (dates.scheduled || dates.deadline) && !stripDateTokens(trimmed)) {
      own(line, lineNo);
      block.dateLines.push(trimmed);
      continue;
    }
    own(line, lineNo, true);
  }

  for (const b of allBlocks) {
    b.task = resolveTask(b.text, b.dateLines);
    b.dates = mergeDates({ scheduled: null, deadline: null }, b.dateLines);
  }

  return {
    yaml,
    frontmatter,
    pageProperties,
    mergedProperties: { ...frontmatter, ...pageProperties },
    prefix: lines.slice(0, cursor),
    sections,
    blocks: allBlocks,
  };
}

function checkKey(key) {
  if (!/^[A-Za-z0-9_.-]+$/.test(key)) throw new Error("Invalid property key: " + key);
}

function checkDate(date) {
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Dates must be YYYY-MM-DD");
  return date || null;
}

// The line text is what gets saved. When a caller changed `task` instead, rewrite the text to match.
function applyTask(text, task, dateLines) {
  if (!task) return { text, dateLines };
  if (!["TODO", "DOING", "DONE"].includes(task.status)) throw new Error("Task status must be TODO, DOING, or DONE");
  const now = resolveTask(text, dateLines);
  const box = task.checkbox ?? now?.checkbox ?? false;
  const title = oneLine(task.title ?? now?.title ?? text);
  const scheduled = checkDate(task.scheduled), deadline = checkDate(task.deadline);
  const prefix = `${box ? `[${task.status === "DONE" ? "x" : " "}] ` : ""}${task.status}`;
  if (now && now.title.replace(/\s+/g, " ") === title.replace(/\s+/g, " ") && now.scheduled === scheduled && now.deadline === deadline) {
    if (now.status === task.status && now.checkbox === box) return { text, dateLines };
    return { text: text.replace(/^(?:\[[ xX/]\]\s+)?(?:TODO|DOING|DONE)/, prefix), dateLines };
  }
  const dates = [scheduled && `SCHEDULED: ${scheduled}`, deadline && `DEADLINE: ${deadline}`].filter(Boolean);
  const inline = task.datesInline ?? now?.datesInline ?? false;
  return { text: [prefix, title, ...(inline ? dates : [])].filter(Boolean).join(" "), dateLines: inline ? [] : dates };
}

// Clean up a block from a client: one line of text, safe IDs and keys, no stray newlines.
function normalizeBlock(block) {
  if (!block || typeof block !== "object") throw new Error("Each block must be an object");
  const strings = (list, name) => {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list) || list.some((l) => typeof l !== "string")) throw new Error(name + " must be a list of strings");
    return list.flatMap((l) => toLf(l).split("\n"));
  };
  const id = block.id || null;
  if (id !== null && !VALID_ID.test(id)) throw new Error("Invalid block ID");
  const [first, ...more] = toLf(block.text).split("\n");
  const dateLines = strings(block.dateLines, "dateLines").map((l) => l.trim())
    .filter((l) => /\b(?:SCHEDULED|DEADLINE):/.test(l) && !stripDateTokens(l));
  const properties = {};
  for (const [k, v] of Object.entries(block.properties || {})) {
    checkKey(k);
    if (v !== undefined && v !== null) properties[k] = oneLine(v);
  }
  if (id) delete properties.id;
  if (block.children !== undefined && !Array.isArray(block.children)) throw new Error("children must be a list");
  return {
    marker: ["-", "*", "+"].includes(block.marker) ? block.marker : "-",
    id,
    idStyle: id ? (block.idStyle === "obsidian" ? "obsidian" : "logseq") : null,
    ...applyTask(first.trim(), block.task, dateLines),
    properties,
    extraLines: [...more, ...strings(block.extraLines, "extraLines")],
  };
}

function indentUnit(blocks) {
  for (const b of blocks) {
    const ws = b.children[0]?.src.ws;
    if (ws?.startsWith(b.src.ws) && indentColumns(ws.slice(b.src.ws.length)) > 1) return ws.slice(b.src.ws.length);
  }
  return "  ";
}

function serializeBlocks(blocks, source, parentWs, depth, out) {
  let prevWs = null;
  for (const block of blocks) {
    const next = normalizeBlock(block);
    const orig = source.byUid.get(block.uid);

    // Keep the original indentation wherever it still gives the same nesting.
    let ws = prevWs ?? (parentWs === null ? "" : parentWs + source.unit);
    if (orig?.depth === depth) {
      const cols = indentColumns(orig.src.ws);
      if ((parentWs === null || cols > indentColumns(parentWs)) && (prevWs === null || cols <= indentColumns(prevWs))) ws = orig.src.ws;
    }
    prevWs = ws;
    const inner = ws + (source.unit.includes("\t") ? "\t" : "  ");

    if (orig && JSON.stringify(normalizeBlock({ ...orig, task: null })) === JSON.stringify(next)) {
      const from = orig.src.ws;
      out.push(...orig.src.lines.map((l) => ws === from || !l.trim() ? l
        : l.startsWith(from) ? ws + l.slice(from.length) : inner + l.trimStart()));
    } else {
      const meta = [
        ...(next.idStyle === "logseq" ? [`id:: ${next.id}`] : []),
        ...Object.entries(next.properties).map(([k, v]) => `${k}:: ${v}`.trimEnd()),
        ...next.dateLines,
      ];
      const head = `${ws}${next.marker} ${next.text}${next.idStyle === "obsidian" ? ` ^${next.id}` : ""}`;
      // Properties cannot go between a fence that opens on the bullet and its code.
      const rest = fenceOpening(next.text) ? [...next.extraLines, ...meta] : [...meta, ...next.extraLines];
      out.push(head.trimEnd(), ...rest.map((l) => l.trim() ? inner + l : ""));
    }
    serializeBlocks(block.children || [], source, ws, depth + 1, out);
  }
}

// Change only the given top-level YAML keys. Comments, order, and any YAML our small parser
// does not understand stay exactly as written.
function patchYaml(yaml, changes) {
  if (!changes.size) return yaml;
  const segments = [{ key: null, lines: [] }];
  for (const line of (yaml ?? "").split("\n").slice(0, -1)) {
    const m = line.match(/^(?:"([^"]+)"|'([^']+)'|([^\s#"'-][^:]*?))\s*:(?:\s|$)/);
    if (m) segments.push({ key: m[1] ?? m[2] ?? m[3], lines: [line] });
    else if (line.startsWith("#")) segments.push({ key: null, lines: [line] });
    else segments.at(-1).lines.push(line);
  }
  for (const [key, value] of changes) {
    const at = segments.findIndex((s) => s.key === key);
    const lines = value === undefined ? [] : vault.serializeFrontmatter({ [key]: value }, "").split("\n---\n")[0].split("\n").slice(1);
    if (at >= 0) segments[at].lines = lines;
    else segments.push({ key, lines });
  }
  const lines = segments.flatMap((s) => s.lines);
  return lines.some((l) => l.trim()) ? lines.join("\n") + "\n" : null;
}

function patchPrefix(prefix, changes) {
  const lines = [...prefix];
  for (const [key, value] of changes) {
    const at = lines.findIndex((l) => propertyOf(l)?.key === key);
    for (let i = lines.length - 1; i >= 0; i--) if (propertyOf(lines[i])?.key === key) lines.splice(i, 1);
    if (value === undefined) continue;
    const last = lines.findLastIndex((l) => propertyOf(l));
    lines.splice(at >= 0 ? at : last + 1, 0, `${key}:: ${oneLine(value)}`.trimEnd());
  }
  return lines.some((l) => propertyOf(l)) ? lines : [];
}

function changedKeys(before, after) {
  const changes = new Map();
  for (const k of Object.keys(before)) if (!Object.hasOwn(after, k)) changes.set(k, undefined);
  for (const [k, v] of Object.entries(after)) {
    if (!Object.hasOwn(before, k) || JSON.stringify(before[k]) !== JSON.stringify(v)) changes.set(k, v);
  }
  return changes;
}

/**
 * Serialize an outline back into Obsidian-compatible Markdown. `source` is a fresh parse of
 * the text being replaced: everything equal to it is written back unchanged.
 */
export function serializeOutline(doc, source = doc) {
  const origin = { byUid: new Map(source.blocks.map((b) => [b.uid, b])), unit: indentUnit(source.blocks) };
  const yaml = patchYaml(source.yaml, changedKeys(source.frontmatter, doc.frontmatter));
  const pageChanges = changedKeys(source.pageProperties, doc.pageProperties);
  const prefix = pageChanges.size ? patchPrefix(source.prefix, pageChanges) : [...source.prefix];

  const out = [];
  if (!Array.isArray(doc.sections)) throw new Error("sections must be a list");
  for (const sec of doc.sections) {
    if (sec?.type === "markdown" && Array.isArray(sec.lines) && sec.lines.every((l) => typeof l === "string")) out.push(...sec.lines);
    else if (sec?.type === "blocks" && Array.isArray(sec.blocks)) serializeBlocks(sec.blocks, origin, null, 0, out);
    else throw new Error("Each section needs type markdown with lines, or type blocks with blocks");
  }
  // New properties need a blank line before whatever follows them.
  if (prefix.length && !source.prefix.length && out[0]?.trim()) prefix.push("");
  let body = [...prefix, ...out].join("\n");
  if (body && !body.endsWith("\n")) body += "\n";
  if (yaml === null) return body;
  const gap = source.yaml === null && body && !body.startsWith("\n") ? "\n" : "";
  return `---\n${yaml}---\n${gap}${body}`;
}

/**
 * Scan the entire vault for blocks with IDs (Logseq id:: or Obsidian ^id)
 * and all ((uuid)) / {{embed ((uuid))}} references.
 */
export function indexVaultBlocks() {
  const byId = new Map();
  const byIdLower = new Map();
  const references = [];
  const today = vault.todayET();

  for (const file of vault.walkMarkdownFiles()) {
    const raw = fs.readFileSync(file.abs, "utf8");
    const outline = parseOutline(raw);
    const title = noteTitleFrom(file.rel, raw, outline.frontmatter);

    for (const b of outline.blocks) {
      if (b.id && !byId.has(b.id)) {
        const entry = {
          id: b.id,
          idStyle: b.idStyle,
          path: file.rel,
          title,
          line: b.line,
          text: b.text,
          rawText: b.rawText,
          properties: b.properties,
          task: b.task ? { ...b.task, overdue: isTaskOverdue(b.task.status, b.task.scheduled, b.task.deadline, today) } : null,
          children: b.children,
        };
        byId.set(b.id, entry);
        byIdLower.set(b.id.toLowerCase(), entry);
      }
    }

    // Also include non-bullet Obsidian ^blockid anchors from vault.listBlocks.
    for (const ob of vault.listBlocks(file.rel) || []) {
      if (!byId.has(ob.id)) {
        const lineIdx = raw.split(/\r?\n/).findIndex((l) => l.match(/(?:^|\s)\^([a-zA-Z0-9_-]+)\s*$/)?.[1] === ob.id);
        const entry = {
          id: ob.id,
          idStyle: "obsidian",
          path: file.rel,
          title,
          line: lineIdx >= 0 ? lineIdx + 1 : 1,
          text: ob.text,
          rawText: ob.text,
          properties: {},
          task: null,
          children: [],
        };
        byId.set(ob.id, entry);
        byIdLower.set(ob.id.toLowerCase(), entry);
      }
    }

    // Collect references & embeds outside fenced/inline code.
    const text = toLf(raw);
    const lines = text.split("\n");
    const literal = literalLines(lines, splitFrontmatter(text).bodyStart);
    for (let i = 0; i < lines.length; i++) {
      if (literal[i]) continue;
      const line = lines[i];
      const masked = maskInlineCode(line);
      const embedRanges = [];
      for (const em of masked.matchAll(/\{\{\s*embed\s+\(\(([a-zA-Z0-9_-]+)\)\)\s*\}\}/gi)) {
        embedRanges.push([em.index, em.index + em[0].length]);
        references.push({
          targetId: em[1],
          kind: "embed",
          path: file.rel,
          title,
          line: i + 1,
          context: line.trim(),
        });
      }
      for (const rm of masked.matchAll(/\(\(([a-zA-Z0-9_-]+)\)\)/g)) {
        const insideEmbed = embedRanges.some(([s, e]) => rm.index >= s && rm.index < e);
        if (insideEmbed) continue;
        references.push({
          targetId: rm[1],
          kind: "ref",
          path: file.rel,
          title,
          line: i + 1,
          context: line.trim(),
        });
      }
    }
  }

  return { byId, byIdLower, references };
}

function lookupBlock(index, rawId) {
  const id = normalizeId(rawId);
  return index.byId.get(id) || index.byIdLower.get(id.toLowerCase()) || null;
}

function formatChildrenForApi(children) {
  return (children || []).map((c) => ({
    uid: c.uid,
    id: c.id || null,
    line: c.line,
    text: c.text,
    properties: c.properties,
    task: c.task || null,
    children: formatChildrenForApi(c.children),
  }));
}

function backlinksFor(index, id) {
  const low = id.toLowerCase();
  return index.references
    .filter((r) => r.targetId.toLowerCase() === low)
    .map(({ path: p, title, line, kind, context }) => ({ path: p, title, line, kind, context }));
}

export function resolveBlockRef(rawId) {
  const index = indexVaultBlocks();
  const hit = lookupBlock(index, rawId);
  if (!hit) return null;
  return {
    id: hit.id,
    idStyle: hit.idStyle,
    path: hit.path,
    title: hit.title,
    line: hit.line,
    text: hit.text,
    rawText: hit.rawText,
    properties: hit.properties,
    task: hit.task,
    children: formatChildrenForApi(hit.children),
    backlinks: backlinksFor(index, hit.id),
  };
}

export function resolveBlockEmbed(rawId, maxDepth = 4) {
  const index = indexVaultBlocks();
  const hit = lookupBlock(index, rawId);
  if (!hit) return null;

  const expandInlineRefs = (text, visited) => {
    const resolvedRefs = {};
    const expandRef = (id) => {
      if (visited.has(id.toLowerCase())) return null;
      const target = index.byId.get(id) || index.byIdLower.get(id.toLowerCase());
      if (!target) return null;
      resolvedRefs[id] = { id: target.id, path: target.path, title: target.title, text: target.text };
      return target;
    };
    for (const m of maskInlineCode(String(text || "")).matchAll(/\(\(([a-zA-Z0-9_-]+)\)\)/g)) {
      expandRef(m[1]);
    }
    return resolvedRefs;
  };

  const expandTree = (blocks, visited, depth) =>
    (blocks || []).map((b) => {
      const nextVisited = new Set(visited);
      if (b.id) nextVisited.add(b.id.toLowerCase());
      return {
        uid: b.uid,
        id: b.id || null,
        line: b.line,
        text: b.text,
        properties: b.properties,
        task: b.task || null,
        resolvedRefs: depth < maxDepth ? expandInlineRefs(b.text, nextVisited) : {},
        children: depth < maxDepth ? expandTree(b.children, nextVisited, depth + 1) : [],
      };
    });

  const visited = new Set([hit.id.toLowerCase()]);
  return {
    id: hit.id,
    idStyle: hit.idStyle,
    path: hit.path,
    title: hit.title,
    line: hit.line,
    text: hit.text,
    rawText: hit.rawText,
    properties: hit.properties,
    task: hit.task,
    resolvedRefs: expandInlineRefs(hit.text, visited),
    children: expandTree(hit.children, visited, 1),
    backlinks: backlinksFor(index, hit.id),
  };
}

function checkRevision(raw, revision) {
  if (revision !== undefined && revision !== null && revision !== revisionOf(raw)) {
    throw httpError(409, "This note changed since it was loaded. Reload it and try again.");
  }
}

function rewriteOutline(raw, change) {
  const doc = parseOutline(raw);
  change(doc);
  return withEol(raw, serializeOutline(doc, parseOutline(raw)));
}

/**
 * Ensure a block (or line) in a note has a persistent UUID.
 */
export async function ensureBlockId({ relPath, line, uid, style = "logseq", actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, summary = "" }) {
  if (!["logseq", "obsidian"].includes(style)) throw new Error("style must be 'logseq' or 'obsidian'");
  const lineNum = line === undefined || line === null ? null : Number(line);
  if (lineNum === null ? !uid : !Number.isInteger(lineNum) || lineNum < 1) {
    throw new Error("Block uid or a valid 1-based line is required");
  }
  const newId = randomUUID();
  let result;
  const written = await vault.updateNote({
    relPath, actor, isAgent, summary: summary || `Assigned block ID ${newId}`,
    update(raw) {
      const outline = parseOutline(raw);
      const byUid = uid ? outline.blocks.find((b) => b.uid === uid) : null;
      if (byUid && lineNum !== null && byUid.line !== lineNum) {
        throw httpError(409, "This note changed since it was loaded. Reload it and try again.");
      }
      if (uid && !byUid && lineNum === null) throw httpError(404, "Block not found: " + uid);
      // Any line of a block (its properties, dates or extra text) means that block.
      const target = byUid || outline.blocks.find((b) => b.line <= lineNum && lineNum <= b.lineEnd);
      if (target) {
        result = { id: target.id || newId, line: target.line, style: target.id ? target.idStyle : style, created: !target.id };
        if (target.id) return raw;
        return rewriteOutline(raw, (doc) => {
          const block = doc.blocks.find((b) => b.uid === target.uid);
          block.id = newId;
          // An anchor after "```js" would break the fence, so those blocks use a property.
          block.idStyle = result.style = fenceOpening(block.text) ? "logseq" : style;
        });
      }

      // Otherwise attach an Obsidian ^anchor to the plain Markdown line.
      const text = toLf(raw);
      const lines = text.split("\n");
      const { bodyStart } = splitFrontmatter(text);
      if (lineNum > lines.length) throw new Error("Line out of range");
      const current = lines[lineNum - 1];
      if (!current.trim()) throw new Error("Cannot attach block ID to an empty line");
      if (literalLines(lines, bodyStart)[lineNum - 1] || lineNum <= bodyStart + outline.prefix.length) {
        throw new Error("Cannot attach a block ID to frontmatter, page properties or code");
      }
      const existing = current.match(/(?:^|\s)\^([a-zA-Z0-9_-]+)\s*$/);
      result = { id: existing?.[1] ?? newId, line: lineNum, style: "obsidian", created: !existing };
      if (existing) return raw;
      lines[lineNum - 1] = `${current.trimEnd()} ^${newId}`;
      return withEol(raw, lines.join("\n"));
    },
  });
  return { ...result, path: written.path, commit: written.commit, revision: revisionOf(vault.readNote(written.path).raw) };
}

export function getOutlinerNote(relPath) {
  const note = vault.readNote(relPath);
  if (!note) return null;
  const outline = parseOutline(note.raw);
  const index = indexVaultBlocks();

  const attachBacklinks = (blocks) =>
    blocks.map((b) => ({
      uid: b.uid,
      id: b.id,
      idStyle: b.idStyle,
      text: b.text,
      marker: b.marker,
      depth: b.depth,
      line: b.line,
      lineEnd: b.lineEnd,
      properties: b.properties,
      task: b.task,
      dateLines: b.dateLines,
      extraLines: b.extraLines,
      backlinks: b.id ? backlinksFor(index, b.id) : [],
      children: attachBacklinks(b.children),
    }));

  const sections = outline.sections.map((sec) =>
    sec.type === "blocks" ? { type: "blocks", blocks: attachBacklinks(sec.blocks) } : sec
  );

  return {
    path: note.path,
    title: noteTitleFrom(note.path, note.raw, outline.frontmatter),
    frontmatter: outline.frontmatter,
    pageProperties: outline.pageProperties,
    properties: outline.mergedProperties,
    tags: note.tags,
    links: note.links,
    backlinks: note.backlinks,
    sections,
    raw: note.raw,
    revision: revisionOf(note.raw),
  };
}

export async function saveOutlinerNote({ relPath, sections, frontmatter, pageProperties, revision, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, summary = "" }) {
  if (sections === undefined && frontmatter === undefined && pageProperties === undefined) throw new Error("Nothing to save: send sections, frontmatter or pageProperties");
  if (frontmatter !== undefined) checkProperties(frontmatter, "frontmatter");
  if (pageProperties !== undefined) checkProperties(pageProperties, "pageProperties");
  const written = await vault.updateNote({
    relPath, actor, isAgent, summary: summary || "Updated outline",
    update(raw) {
      checkRevision(raw, revision);
      return rewriteOutline(raw, (doc) => {
        if (sections !== undefined) doc.sections = sections;
        if (frontmatter !== undefined) doc.frontmatter = frontmatter;
        if (pageProperties !== undefined) doc.pageProperties = asText(pageProperties);
      });
    },
  });
  return { ...written, note: getOutlinerNote(written.path) };
}

// --- Properties ---

export function getNoteProperties(relPath) {
  const note = vault.readNote(relPath);
  if (!note) return null;
  const outline = parseOutline(note.raw);
  const blocks = outline.blocks
    .filter((b) => b.id || Object.keys(b.properties).length > 0)
    .map((b) => ({
      uid: b.uid,
      id: b.id,
      line: b.line,
      text: b.text,
      properties: b.properties,
    }));
  return {
    path: note.path,
    title: noteTitleFrom(note.path, note.raw, outline.frontmatter),
    frontmatter: outline.frontmatter,
    pageProperties: outline.pageProperties,
    properties: outline.mergedProperties,
    blocks,
  };
}

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

// Refuse anything the YAML or `key::` writers could not store and read back.
function checkProperties(props, scope) {
  if (!isObject(props)) throw new Error(scope + " must be an object");
  const scalar = (v) => v === null || ["string", "number", "boolean"].includes(typeof v);
  const flat = (v) => isObject(v) && Object.entries(v).every(([k, x]) => /^[A-Za-z0-9_-]+$/.test(k) && scalar(x));
  for (const [k, v] of Object.entries(props)) {
    checkKey(k);
    if (scope === "frontmatter" && k.includes(".")) throw new Error("YAML property keys cannot contain a dot: " + k);
    if (v === undefined || scalar(v)) continue;
    const ok = Array.isArray(v) ? v.every(scalar) || (scope === "frontmatter" && v.every(flat)) : scope === "frontmatter" && flat(v);
    if (!ok) throw new Error("Unsupported value for property: " + k);
  }
}

function asText(props) {
  return Object.fromEntries(Object.entries(props).map(([k, v]) =>
    [k, v === null || v === undefined ? v : oneLine(Array.isArray(v) ? v.join(", ") : v)]));
}

function applyPropertyPatch(target, patch, replace = false) {
  const out = replace ? {} : { ...target };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

export async function updateNoteProperties({
  relPath,
  frontmatter,
  pageProperties,
  properties,
  blockProperties,
  mode = "merge",
  style = "auto",
  actor = (process.env.BRAIN_OWNER_NAME || "Owner"),
  isAgent = false,
  summary = "",
}) {
  if (!["merge", "replace"].includes(mode)) throw new Error("mode must be merge or replace");
  if (!["auto", "logseq", "yaml"].includes(style)) throw new Error("style must be auto, logseq or yaml");
  if ([frontmatter, pageProperties, properties, blockProperties].every((p) => p === undefined)) throw new Error("No properties to update");
  if (frontmatter !== undefined) checkProperties(frontmatter, "frontmatter");
  if (pageProperties !== undefined) checkProperties(pageProperties, "pageProperties");
  if (properties !== undefined) checkProperties(properties, "properties");
  const updates = blockProperties === undefined ? [] : [blockProperties].flat();
  for (const upd of updates) {
    if (!isObject(upd)) throw new Error("blockProperties must be an object or a list of objects");
    checkProperties(upd.properties, "block properties");
    if (Object.hasOwn(upd.properties, "id")) throw new Error("Use /outliner/ensure-id to assign a block ID");
  }

  const written = await vault.updateNote({
    relPath, actor, isAgent, summary: summary || "Updated properties",
    update: (raw) => rewriteOutline(raw, (outline) => {
      if (frontmatter) outline.frontmatter = applyPropertyPatch(outline.frontmatter, frontmatter, mode === "replace");
      if (pageProperties) outline.pageProperties = applyPropertyPatch(outline.pageProperties, asText(pageProperties), mode === "replace");
      for (const [k, v] of Object.entries(properties || {})) {
        const useLogseq = style === "logseq" || (style === "auto" && Object.hasOwn(outline.pageProperties, k) && !Object.hasOwn(outline.frontmatter, k));
        if (useLogseq) {
          outline.pageProperties = applyPropertyPatch(outline.pageProperties, asText({ [k]: v }));
        } else {
          checkProperties({ [k]: v }, "frontmatter");
          outline.frontmatter = applyPropertyPatch(outline.frontmatter, { [k]: v });
        }
      }
      for (const upd of updates) {
        const blk = outline.blocks.find((b) => (upd.blockId ? b.id === upd.blockId : b.line === Number(upd.line)));
        if (!blk) throw httpError(404, "Target block not found for blockProperties update");
        blk.properties = applyPropertyPatch(blk.properties, asText(upd.properties));
      }
    }),
  });
  return { ...written, properties: getNoteProperties(written.path) };
}

export function indexProperties() {
  const keysMap = new Map();
  const files = vault.walkMarkdownFiles();

  const record = (key, val, rel) => {
    if (!key) return;
    if (!keysMap.has(key)) keysMap.set(key, { key, count: 0, values: new Map(), notes: new Set() });
    const entry = keysMap.get(key);
    entry.count++;
    entry.notes.add(rel);
    const vals = Array.isArray(val) ? val : [val];
    for (const item of vals) {
      const str = item === null || item === undefined ? "" : typeof item === "object" ? JSON.stringify(item) : String(item);
      if (str !== "") entry.values.set(str, (entry.values.get(str) || 0) + 1);
    }
  };

  for (const f of files) {
    if (f.rel === SAVED_QUERIES_PATH) continue;
    const raw = fs.readFileSync(f.abs, "utf8");
    const outline = parseOutline(raw);
    for (const [k, v] of Object.entries(outline.frontmatter)) record(k, v, f.rel);
    for (const [k, v] of Object.entries(outline.pageProperties)) record(k, v, f.rel);
    for (const b of outline.blocks) {
      if (b.id) record("id", b.id, f.rel);
      for (const [k, v] of Object.entries(b.properties)) record(k, v, f.rel);
    }
  }

  const keys = [...keysMap.values()]
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
    .map((e) => ({
      key: e.key,
      count: e.count,
      notes: [...e.notes].sort(),
      values: [...e.values.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([value, count]) => ({ value, count })),
    }));

  return { keys, totalNotes: files.length };
}

// A bullet has its own tags, those of the bullets above it, and those of the page. Page tags come
// from YAML and plain text, so tagging one bullet does not tag every other task in the note.
function tagScopes(outline) {
  const text = outline.sections.filter((s) => s.type === "markdown").flatMap((s) => s.lines).filter((l) => !parseTaskFromText(l.trim()));
  const page = vault.extractTags(`---\n${outline.yaml || "\n"}---\n${text.join("\n")}`);
  const byLine = new Map();
  const walk = (blocks, inherited) => {
    for (const b of blocks) {
      const tags = [...new Set([...inherited, ...vault.extractTags([b.text, ...b.extraLines].join("\n"))])].sort();
      byLine.set(b.line, tags);
      walk(b.children, tags);
    }
  };
  for (const s of outline.sections) if (s.type === "blocks") walk(s.blocks, page);
  return { page, byLine };
}

// --- Tasks Engine ---

function extractTasksFromNote(rel, raw, today = vault.todayET()) {
  const outline = parseOutline(raw);
  const noteTitle = noteTitleFrom(rel, raw, outline.frontmatter);
  const folder = rel.includes("/") ? rel.split("/")[0] : "";
  const scopes = tagScopes(outline);
  const blockByLine = new Map(outline.blocks.map((b) => [b.line, b]));

  const text = toLf(raw);
  const lines = text.split("\n");
  const literal = literalLines(lines, splitFrontmatter(text).bodyStart);

  const tasks = [];
  for (let i = 0; i < lines.length; i++) {
    if (literal[i]) continue;
    const line = lines[i];
    const tm = line.match(/^([ \t]*(?:[-*+]\s+)?)(?:\[([ xX/])\]\s+)?(TODO|DOING|DONE)\s+(.*)$/);
    if (!tm) continue;

    const lineNum = i + 1;
    const baseIndent = indentColumns(line.match(/^[ \t]*/)[0]);
    const status = tm[3];
    let rest = tm[4];
    let blockId = null;
    const obsMatch = rest.match(/(?:^|\s)\^([a-zA-Z0-9_-]+)\s*$/);
    if (obsMatch && maskInlineCode(rest).includes("^" + obsMatch[1])) {
      blockId = obsMatch[1];
      rest = rest.slice(0, obsMatch.index).trimEnd();
    }

    let { scheduled, deadline } = parseDateTokens(rest);
    const title = stripDateTokens(rest);
    const props = {};

    const blk = blockByLine.get(lineNum);
    if (blk) {
      if (blk.id) blockId = blk.id;
      Object.assign(props, blk.properties);
      if (blk.task) {
        scheduled = scheduled || blk.task.scheduled;
        deadline = deadline || blk.task.deadline;
      }
    } else {
      // Non-bullet task: check immediate indented continuation lines for SCHEDULED:/DEADLINE:/properties.
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine.trim()) break;
        const nextIndent = indentColumns(nextLine.match(/^[ \t]*/)[0]);
        if (nextIndent <= baseIndent) break;
        if (/^[ \t]*[-*+]\s+/.test(nextLine)) break;
        const d = parseDateTokens(nextLine);
        if (d.scheduled && !scheduled) scheduled = d.scheduled;
        if (d.deadline && !deadline) deadline = d.deadline;
        const pm = nextLine.trim().match(/^([A-Za-z0-9_.-]+)::(?:\s+(.*))?$/);
        if (pm) {
          if (pm[1] === "id" && !blockId) blockId = (pm[2] ?? "").trim();
          else props[pm[1]] = (pm[2] ?? "").trim();
        }
      }
    }

    const lineTags = extractInlineTags(rest);
    const tags = scopes.byLine.get(lineNum) || [...new Set([...scopes.page, ...lineTags])].sort();
    const overdue = isTaskOverdue(status, scheduled, deadline, today);

    tasks.push({
      uid: `${rel}:${lineNum}`,
      path: rel,
      noteTitle,
      folder,
      line: lineNum,
      blockId,
      status,
      checkbox: Boolean(tm[2]),
      title,
      rawLine: line,
      scheduled,
      deadline,
      overdue,
      deadlineOverdue: Boolean(status !== "DONE" && deadline && deadline < today),
      scheduledPast: Boolean(status !== "DONE" && scheduled && scheduled < today),
      tags,
      lineTags,
      properties: { ...outline.mergedProperties, ...props },
      blockProperties: props,
    });
  }

  return tasks;
}

export function listTasks(filters = {}) {
  const today = vault.todayET();
  const allTasks = [];
  for (const f of vault.walkMarkdownFiles()) {
    if (f.rel === SAVED_QUERIES_PATH || f.rel === "changes.md") continue;
    allTasks.push(...extractTasksFromNote(f.rel, fs.readFileSync(f.abs, "utf8"), today));
  }

  const counts = { TODO: 0, DOING: 0, DONE: 0, overdue: 0, total: allTasks.length };
  for (const t of allTasks) {
    counts[t.status] = (counts[t.status] || 0) + 1;
    if (t.overdue) counts.overdue++;
  }

  const wantStatuses = filters.status
    ? new Set(String(filters.status).split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))
    : null;
  const wantOverdue = filters.overdue === true || filters.overdue === "true" || filters.overdue === "1";
  const scheduledBefore = filters.scheduledBefore ? String(filters.scheduledBefore).trim() : "";
  const deadlineBefore = filters.deadlineBefore ? String(filters.deadlineBefore).trim() : "";
  const wantTag = filters.tag ? String(filters.tag).trim().replace(/^#/, "").toLowerCase() : "";
  const wantFolder = filters.folder ? String(filters.folder).trim().replace(/\/+$/, "").toLowerCase() : "";
  const wantPath = filters.path ? vault.sanitizeRelPath(filters.path).rel : "";

  const filtered = allTasks.filter((t) => {
    if (wantStatuses && !wantStatuses.has(t.status)) return false;
    if (wantOverdue && !t.overdue) return false;
    if (scheduledBefore && (!t.scheduled || t.scheduled > scheduledBefore)) return false;
    if (deadlineBefore && (!t.deadline || t.deadline > deadlineBefore)) return false;
    if (wantTag && !t.tags.some((tg) => tg === wantTag || tg.startsWith(wantTag + "/"))) return false;
    if (wantFolder) {
      if (wantFolder === "root") {
        if (t.folder !== "") return false;
      } else if (!t.path.toLowerCase().startsWith(wantFolder + "/")) {
        return false;
      }
    }
    if (wantPath && t.path !== wantPath) return false;
    return true;
  });

  const statusOrder = { DOING: 0, TODO: 1, DONE: 2 };
  filtered.sort((a, b) =>
    Number(b.overdue) - Number(a.overdue) ||
    statusOrder[a.status] - statusOrder[b.status] ||
    (a.deadline || "9999-99-99").localeCompare(b.deadline || "9999-99-99") ||
    (a.scheduled || "9999-99-99").localeCompare(b.scheduled || "9999-99-99") ||
    a.path.localeCompare(b.path) ||
    a.line - b.line
  );

  return { today, counts, filteredCount: filtered.length, tasks: filtered };
}

const NEXT_STATUS = { TODO: "DOING", DOING: "DONE", DONE: "TODO" };

export async function toggleTask({ path: relPath, line, status, rawLine, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false, summary = "" }) {
  const lineNum = Number(line);
  if (!Number.isInteger(lineNum) || lineNum < 1) throw new Error("line must be a positive integer");
  if (status !== undefined && !Object.hasOwn(NEXT_STATUS, status)) {
    throw new Error("status must be TODO, DOING, or DONE");
  }
  let result;
  const written = await vault.updateNote({
    relPath, actor, isAgent, summary: () => summary || `Task ${result.previousStatus} -> ${result.status} on line ${lineNum}`,
    update(raw, rel) {
      const lines = toLf(raw).split("\n");
      // Callers that send the line they saw never toggle a different task after an edit.
      if (rawLine !== undefined && lines[lineNum - 1] !== rawLine) {
        throw httpError(409, "This task moved or changed. Reload the list and try again.");
      }
      if (lineNum > lines.length) throw new Error("Line out of range");
      const task = extractTasksFromNote(rel, raw).find((t) => t.line === lineNum);
      if (!task) throw new Error(`Line ${lineNum} in ${rel} is not a TODO/DOING/DONE task`);

      const nextStatus = status || NEXT_STATUS[task.status];
      const updatedLine = lines[lineNum - 1].replace(/^([ \t]*(?:[-*+]\s+)?)(\[[ xX/]\]\s+)?(?:TODO|DOING|DONE)/,
        (_, lead, box) => `${lead}${box ? `[${nextStatus === "DONE" ? "x" : " "}] ` : ""}${nextStatus}`);
      lines[lineNum - 1] = updatedLine;
      const next = lines.join("\n");
      result = {
        previousStatus: task.status, status: nextStatus, rawLine: updatedLine,
        task: extractTasksFromNote(rel, next).find((t) => t.line === lineNum) || null,
      };
      return withEol(raw, next);
    },
  });
  return { ok: true, path: written.path, line: lineNum, ...result, commit: written.commit };
}

// --- Query Parser & Evaluator ---

function parseDateFilter(expr, today) {
  const s = String(expr || "").trim();
  if (!s) throw new Error("Empty date filter");
  if (s.toLowerCase() === "overdue") return { cmp: "<", date: today, overdueOnly: true };
  if (s.toLowerCase() === "today") return { cmp: "=", date: today };
  const m = s.match(/^(<=|>=|<|>|=)?\s*(\d{4}-\d{2}-\d{2})$/);
  if (!m) throw new Error("Invalid date filter: " + s);
  return { cmp: m[1] || "=", date: m[2] };
}

function compareDate(value, filter) {
  if (!value) return false;
  switch (filter.cmp) {
    case "<=": return value <= filter.date;
    case ">=": return value >= filter.date;
    case "<": return value < filter.date;
    case ">": return value > filter.date;
    default: return value === filter.date;
  }
}

function tokenizeSexp(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "(" || ch === ")") { tokens.push(ch); i++; continue; }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let val = "";
      i++;
      while (i < input.length && input[i] !== quote) {
        if (input[i] === "\\" && i + 1 < input.length) { val += input[i + 1]; i += 2; }
        else { val += input[i++]; }
      }
      if (i >= input.length) throw new Error("Unterminated string in query");
      i++;
      tokens.push({ str: val });
      continue;
    }
    let sym = "";
    while (i < input.length && !/[\s()]/.test(input[i])) sym += input[i++];
    tokens.push(sym);
  }
  return tokens;
}

function parseSexpTokens(tokens, pos = { i: 0 }) {
  if (pos.i >= tokens.length) throw new Error("Unexpected end of query");
  const tok = tokens[pos.i++];
  if (tok === ")") throw new Error("Unexpected ')' in query");
  if (tok !== "(") return tok;
  const list = [];
  while (pos.i < tokens.length && tokens[pos.i] !== ")") {
    list.push(parseSexpTokens(tokens, pos));
  }
  if (pos.i >= tokens.length) throw new Error("Unclosed '(' in query");
  pos.i++;
  return list;
}

function compileSexpNode(node, today) {
  if (typeof node === "object" && node !== null && "str" in node) {
    return { op: "pred", kind: "text", value: node.str.toLowerCase() };
  }
  if (typeof node === "string") {
    if (node.startsWith("#") && node.length > 1) {
      return { op: "pred", kind: "tag", value: node.slice(1).toLowerCase() };
    }
    return { op: "pred", kind: "text", value: node.toLowerCase() };
  }
  if (!Array.isArray(node) || node.length === 0) {
    throw new Error("Empty s-expression in query");
  }
  const head = typeof node[0] === "string" ? node[0].toLowerCase() : "";
  const args = node.slice(1);
  const strVal = (x) => (typeof x === "object" && "str" in x ? x.str : String(x ?? ""));

  if ((head === "and" || head === "or") && !args.length) throw new Error(`(${head} ...) requires an argument`);
  if (head === "and") {
    return { op: "and", children: args.map((a) => compileSexpNode(a, today)) };
  }
  if (head === "or") {
    return { op: "or", children: args.map((a) => compileSexpNode(a, today)) };
  }
  if (head === "not") {
    if (args.length === 0) throw new Error("(not ...) requires an argument");
    const inner = args.length === 1
      ? compileSexpNode(args[0], today)
      : { op: "and", children: args.map((a) => compileSexpNode(a, today)) };
    return { op: "not", child: inner };
  }
  if (head === "tag") {
    if (!args.length) throw new Error("(tag ...) requires a tag name");
    const kids = args.map((a) => ({ op: "pred", kind: "tag", value: strVal(a).replace(/^#/, "").toLowerCase() }));
    return kids.length === 1 ? kids[0] : { op: "and", children: kids };
  }
  if (head === "task" || head === "status") {
    if (!args.length) throw new Error("(task ...) requires a status");
    const kids = args.map((a) => ({ op: "pred", kind: "status", value: strVal(a).toUpperCase() }));
    return kids.length === 1 ? kids[0] : { op: "or", children: kids };
  }
  if (head === "property" || head === "prop" || head === "page-property") {
    if (!args.length) throw new Error("(property ...) requires a key");
    const key = strVal(args[0]).replace(/^:(?=.)/, "");
    const val = args.length > 1 ? strVal(args[1]) : null;
    return { op: "pred", kind: "prop", key, eq: true, value: val };
  }
  if (head === "folder") {
    if (!args.length) throw new Error("(folder ...) requires a folder name");
    return { op: "pred", kind: "folder", value: strVal(args[0]).replace(/\/+$/, "").toLowerCase() };
  }
  if (head === "path") {
    if (!args.length) throw new Error("(path ...) requires a substring");
    return { op: "pred", kind: "path", value: strVal(args[0]).toLowerCase() };
  }
  if (head === "deadline" || head === "scheduled") {
    const joined = args.map(strVal).join(" ");
    return { op: "pred", kind: head, filter: parseDateFilter(joined, today) };
  }
  if (head === "overdue") {
    return { op: "pred", kind: "overdue", value: args.length ? strVal(args[0]).toLowerCase() !== "false" : true };
  }
  if (head === "text") {
    return { op: "pred", kind: "text", value: args.map(strVal).join(" ").toLowerCase() };
  }
  throw new Error("Unknown query operator: " + head);
}

function tokenizeShorthand(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    while (i < input.length && /\s/.test(input[i])) i++;
    if (i >= input.length) break;
    let tok = "";
    let inQuote = null;
    while (i < input.length) {
      const ch = input[i];
      if (!inQuote && /\s/.test(ch)) break;
      if ((ch === '"' || ch === "'") && !inQuote) { inQuote = ch; i++; continue; }
      if (ch === inQuote) { inQuote = null; i++; continue; }
      tok += ch;
      i++;
    }
    if (inQuote) throw new Error("Unterminated quote in query");
    tokens.push(tok);
  }
  return tokens;
}

function compileShorthandToken(rawTok, today) {
  let neg = false;
  let tok = rawTok;
  if (tok.startsWith("-") && tok.length > 1 && !/^-\d/.test(tok)) {
    neg = true;
    tok = tok.slice(1);
  }

  let pred;
  if (tok.startsWith("#") && tok.length > 1) {
    pred = { op: "pred", kind: "tag", value: tok.slice(1).toLowerCase() };
  } else if (/^tag:/i.test(tok)) {
    pred = { op: "pred", kind: "tag", value: tok.slice(4).replace(/^#/, "").toLowerCase() };
  } else if (/^(?:status|task):/i.test(tok)) {
    const val = tok.split(":", 2)[1].toUpperCase();
    const list = val.split(",").map((s) => s.trim()).filter(Boolean);
    pred = list.length > 1
      ? { op: "or", children: list.map((s) => ({ op: "pred", kind: "status", value: s })) }
      : { op: "pred", kind: "status", value: val };
  } else if (/^deadline:/i.test(tok)) {
    pred = { op: "pred", kind: "deadline", filter: parseDateFilter(tok.slice(9), today) };
  } else if (/^scheduled:/i.test(tok)) {
    pred = { op: "pred", kind: "scheduled", filter: parseDateFilter(tok.slice(10), today) };
  } else if (/^overdue:/i.test(tok)) {
    pred = { op: "pred", kind: "overdue", value: tok.slice(8).toLowerCase() !== "false" };
  } else if (/^(?:prop|property):/i.test(tok)) {
    const body = tok.slice(tok.indexOf(":") + 1);
    const neqIdx = body.indexOf("!=");
    const eqIdx = body.indexOf("=");
    if (neqIdx >= 0) {
      pred = { op: "pred", kind: "prop", key: body.slice(0, neqIdx), eq: false, value: body.slice(neqIdx + 2) };
    } else if (eqIdx >= 0) {
      pred = { op: "pred", kind: "prop", key: body.slice(0, eqIdx), eq: true, value: body.slice(eqIdx + 1) };
    } else {
      pred = { op: "pred", kind: "prop", key: body, eq: true, value: null };
    }
  } else if (/^folder:/i.test(tok)) {
    pred = { op: "pred", kind: "folder", value: tok.slice(7).replace(/\/+$/, "").toLowerCase() };
  } else if (/^path:/i.test(tok)) {
    pred = { op: "pred", kind: "path", value: tok.slice(5).toLowerCase() };
  } else {
    pred = { op: "pred", kind: "text", value: tok.toLowerCase() };
  }

  return neg ? { op: "not", child: pred } : pred;
}

export function parseQuery(queryStr, today = vault.todayET()) {
  const src = String(queryStr || "").trim();
  if (!src) throw new Error("Query string is required");
  if (src.startsWith("(")) {
    const tokens = tokenizeSexp(src);
    const pos = { i: 0 };
    const tree = parseSexpTokens(tokens, pos);
    if (pos.i !== tokens.length) throw new Error("Unexpected trailing tokens in s-expression query");
    return compileSexpNode(tree, today);
  }
  const tokens = tokenizeShorthand(src);
  const children = tokens.map((t) => compileShorthandToken(t, today));
  return children.length === 1 ? children[0] : { op: "and", children };
}

function propMatches(propsObj, key, eq, value) {
  const keyLower = key.toLowerCase();
  const entry = Object.entries(propsObj || {}).find(([k]) => k.toLowerCase() === keyLower);
  if (!entry) return false;
  const actual = entry[1];
  if (value === null) return actual !== "" && actual !== undefined && actual !== null;
  const want = String(value).toLowerCase();
  const actualList = Array.isArray(actual) ? actual.map((v) => String(v).toLowerCase()) : [String(actual).toLowerCase()];
  const has = actualList.some((v) => v === want || v.split(/[,\s]+/).includes(want));
  return eq ? has : !has;
}

function astUsesBlockFields(ast) {
  if (!ast) return false;
  if (ast.op === "pred") return ["status", "deadline", "scheduled", "overdue"].includes(ast.kind);
  if (ast.op === "not") return astUsesBlockFields(ast.child);
  return (ast.children || []).some(astUsesBlockFields);
}

function evalPredOnBlock(pred, item) {
  switch (pred.kind) {
    case "tag":
      return item.tags.some((t) => t === pred.value || t.startsWith(pred.value + "/"));
    case "status":
      return item.status === pred.value;
    case "deadline":
      if (pred.filter.overdueOnly) return Boolean(item.deadline && item.status !== "DONE" && item.deadline < pred.filter.date);
      return compareDate(item.deadline, pred.filter);
    case "scheduled":
      return compareDate(item.scheduled, pred.filter);
    case "overdue":
      return Boolean(item.overdue) === pred.value;
    case "prop":
      return propMatches(item.properties, pred.key, pred.eq, pred.value);
    case "folder":
      return pred.value === "root" ? item.folder === "" : item.path.toLowerCase().startsWith(pred.value + "/");
    case "path":
      return item.path.toLowerCase().includes(pred.value);
    case "text":
      return item.searchText.includes(pred.value);
    default:
      return false;
  }
}

function evalAstOnBlock(ast, item) {
  if (ast.op === "pred") return evalPredOnBlock(ast, item);
  if (ast.op === "not") return !evalAstOnBlock(ast.child, item);
  if (ast.op === "and") return ast.children.every((c) => evalAstOnBlock(c, item));
  if (ast.op === "or") return ast.children.some((c) => evalAstOnBlock(c, item));
  return false;
}

function evalPredOnNote(pred, noteCtx) {
  switch (pred.kind) {
    case "tag":
      return noteCtx.tags.some((t) => t === pred.value || t.startsWith(pred.value + "/"));
    case "prop":
      return propMatches(noteCtx.properties, pred.key, pred.eq, pred.value) ||
        noteCtx.blocks.some((b) => propMatches(b.blockProperties, pred.key, pred.eq, pred.value));
    case "folder":
      return pred.value === "root" ? noteCtx.folder === "" : noteCtx.path.toLowerCase().startsWith(pred.value + "/");
    case "path":
      return noteCtx.path.toLowerCase().includes(pred.value);
    case "text":
      return noteCtx.searchText.includes(pred.value);
    case "status":
    case "deadline":
    case "scheduled":
    case "overdue":
      return noteCtx.blocks.some((b) => evalPredOnBlock(pred, b));
    default:
      return false;
  }
}

function evalAstOnNote(ast, noteCtx) {
  if (ast.op === "pred") return evalPredOnNote(ast, noteCtx);
  if (ast.op === "not") return !evalAstOnNote(ast.child, noteCtx);
  if (ast.op === "and") return ast.children.every((c) => evalAstOnNote(c, noteCtx));
  if (ast.op === "or") return ast.children.some((c) => evalAstOnNote(c, noteCtx));
  return false;
}

export function runQuery(queryStr) {
  const today = vault.todayET();
  const ast = parseQuery(queryStr, today);
  const blockFocused = astUsesBlockFields(ast);

  const matchingNotes = [];
  const matchingBlocks = [];

  for (const f of vault.walkMarkdownFiles()) {
    if (f.rel === SAVED_QUERIES_PATH || f.rel === "changes.md") continue;
    const raw = fs.readFileSync(f.abs, "utf8");
    const outline = parseOutline(raw);
    const title = noteTitleFrom(f.rel, raw, outline.frontmatter);
    const folder = f.rel.includes("/") ? f.rel.split("/")[0] : "";
    const noteTags = vault.extractTags(raw);
    const scopes = tagScopes(outline);
    const tasksByLine = new Map(extractTasksFromNote(f.rel, raw, today).map((t) => [t.line, t]));

    const blockItems = outline.blocks.map((b) => {
      const taskInfo = tasksByLine.get(b.line);
      const tags = scopes.byLine.get(b.line);
      const status = taskInfo?.status || null;
      const scheduled = taskInfo?.scheduled || b.dates.scheduled;
      const deadline = taskInfo?.deadline || b.dates.deadline;
      const overdue = taskInfo ? taskInfo.overdue : false;
      const mergedProps = { ...outline.mergedProperties, ...b.properties };
      return {
        uid: `${f.rel}:${b.line}`,
        id: b.id,
        path: f.rel,
        noteTitle: title,
        folder,
        line: b.line,
        text: taskInfo ? taskInfo.title : b.text,
        rawLine: taskInfo ? taskInfo.rawLine : b.rawText,
        isTask: Boolean(taskInfo),
        status,
        scheduled,
        deadline,
        overdue,
        tags,
        properties: mergedProps,
        blockProperties: b.properties,
        searchText: `${title}\n${f.rel}\n${b.text}\n${Object.values(b.properties).join(" ")}`.toLowerCase(),
      };
    });

    // Also include non-bullet task lines not represented in outline.blocks.
    for (const [line, t] of tasksByLine) {
      if (outline.blocks.some((b) => b.line === line)) continue;
      blockItems.push({
        uid: t.uid,
        id: t.blockId,
        path: f.rel,
        noteTitle: title,
        folder,
        line: t.line,
        text: t.title,
        rawLine: t.rawLine,
        isTask: true,
        status: t.status,
        scheduled: t.scheduled,
        deadline: t.deadline,
        overdue: t.overdue,
        tags: t.tags,
        properties: t.properties,
        blockProperties: t.blockProperties,
        searchText: `${title}\n${f.rel}\n${t.rawLine}`.toLowerCase(),
      });
    }

    const matchedBlocks = blockItems.filter((item) => evalAstOnBlock(ast, item));
    for (const mb of matchedBlocks) {
      const { searchText, blockProperties, ...cleanBlock } = mb;
      matchingBlocks.push(cleanBlock);
    }

    const noteCtx = {
      path: f.rel,
      title,
      folder,
      tags: noteTags,
      properties: outline.mergedProperties,
      blocks: blockItems,
      searchText: `${title}\n${f.rel}\n${raw}`.toLowerCase(),
    };

    const noteMatches = blockFocused ? matchedBlocks.length > 0 : evalAstOnNote(ast, noteCtx);
    if (noteMatches) {
      const snippet = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").replace(/\s+/g, " ").trim().slice(0, 180);
      matchingNotes.push({
        path: f.rel,
        title,
        folder,
        tags: noteTags,
        frontmatter: outline.frontmatter,
        pageProperties: outline.pageProperties,
        mtime: f.mtime,
        snippet,
        matchedBlockCount: matchedBlocks.length,
      });
    }
  }

  return {
    query: String(queryStr || "").trim(),
    today,
    notes: matchingNotes,
    blocks: matchingBlocks,
    noteCount: matchingNotes.length,
    blockCount: matchingBlocks.length,
  };
}

// --- Saved Queries Persistence (saved-queries.md) ---

function readSavedQueriesRaw() {
  const note = vault.readNote(SAVED_QUERIES_PATH);
  if (!note) return [];
  const rawList = note.frontmatter?.queries;
  if (!Array.isArray(rawList)) return [];
  return rawList
    .filter((q) => q && typeof q === "object" && q.query)
    .map((q) => ({
      id: String(q.id || vault.slugify(q.name || q.query)),
      name: String(q.name || q.query),
      query: String(q.query),
      description: String(q.description || ""),
      updatedAt: String(q.updatedAt || ""),
    }));
}

function formatSavedQueriesNote(queries) {
  const lines = [
    "# Saved Queries",
    "",
    "Managed by Personal Brain. The list lives in this note's `queries` property; the text below is rebuilt on every save.",
    "",
  ];
  if (queries.length === 0) {
    lines.push("_No saved queries yet._", "");
  } else {
    for (const q of queries) {
      lines.push(`## ${q.name}`, `- id: \`${q.id}\``, `- query: \`${q.query}\``);
      if (q.description) lines.push(`- description: ${q.description}`);
      if (q.updatedAt) lines.push(`- updated: ${q.updatedAt}`);
      lines.push("");
    }
  }
  return vault.serializeFrontmatter({ title: "Saved Queries", queries }, lines.join("\n"));
}

export function listSavedQueries() {
  return readSavedQueriesRaw();
}

function updateSavedQueries({ change, actor, isAgent, summary }) {
  return vault.updateNote({
    relPath: SAVED_QUERIES_PATH, create: true, actor, isAgent, summary,
    update: () => formatSavedQueriesNote(change(readSavedQueriesRaw())),
  });
}

export async function saveSavedQuery({ id, name, query, description = "", actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false }) {
  if (typeof query !== "string" || !query.trim()) throw new Error("query is required");
  const cleanQuery = oneLine(query);
  // Validate query syntax before saving.
  parseQuery(cleanQuery);
  const cleanName = (typeof name === "string" && oneLine(name)) || cleanQuery.slice(0, 48);
  const wantId = typeof id === "string" ? id.trim() : "";

  let entry, queries;
  const written = await updateSavedQueries({
    actor, isAgent, summary: `Saved query "${cleanName}"`,
    change(list) {
      // Update by ID, or by name when no ID was sent. A new name never replaces another query
      // just because both shorten to the same slug.
      let idx = list.findIndex((q) => wantId ? q.id === wantId || q.id === vault.slugify(wantId) : q.name.toLowerCase() === cleanName.toLowerCase());
      let newId = idx >= 0 ? list[idx].id : "";
      if (!newId) {
        const slug = vault.slugify(wantId || cleanName);
        newId = slug;
        for (let n = 2; list.some((q) => q.id === newId); n++) newId = `${slug}-${n}`;
        idx = list.length;
      }
      entry = { id: newId, name: cleanName, query: cleanQuery, description: oneLine(description), updatedAt: new Date().toISOString() };
      queries = [...list];
      queries[idx] = entry;
      return queries;
    },
  });
  return { query: entry, queries, commit: written.commit };
}

export async function deleteSavedQuery({ id, actor = (process.env.BRAIN_OWNER_NAME || "Owner"), isAgent = false }) {
  const targetId = String(id || "").trim();
  if (!targetId) throw new Error("Query id is required");
  if (!readSavedQueriesRaw().some((q) => q.id === targetId)) throw httpError(404, "Saved query not found: " + targetId);

  let queries;
  const written = await updateSavedQueries({
    actor, isAgent, summary: `Deleted saved query "${targetId}"`,
    change(list) {
      queries = list.filter((q) => q.id !== targetId);
      if (queries.length === list.length) throw httpError(404, "Saved query not found: " + targetId);
      return queries;
    },
  });
  return { ok: true, deleted: targetId, queries, commit: written.commit };
}
