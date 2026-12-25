import * as vault from "./vault.mjs";
import * as recorder from "./recorder.mjs";
import * as outliner from "./outliner.mjs";
import * as organizer from "./organizer.mjs";

const SERVER_INFO = { name: "personal-brain-mcp", version: "2.0.0" };

const agentProp = { agent: { type: "string", description: "Your agent name, for change attribution (e.g. Claude, ChatGPT, Codex, Assistant). Optional." } };

const TOOLS = [
  { name: "search_notes", description: "Full-text search across the vault. Add tag (or 'tag:name' / '#name' in the query) to filter by Obsidian tag.",
    inputSchema: { type: "object", properties: { query: { type: "string" }, tag: { type: "string", description: "Tag filter, e.g. career" } } } },
  { name: "list_notes", description: "List notes, optionally within a folder (me, people, journal, projects, inbox, templates, attachments).",
    inputSchema: { type: "object", properties: { folder: { type: "string" } } } },
  { name: "list_tree", description: "List the vault's folder hierarchy with its notes.",
    inputSchema: { type: "object", properties: {} } },
  { name: "get_block", description: "Find an Obsidian block by its ^blockId and return its text and note path.",
    inputSchema: { type: "object", properties: { blockId: { type: "string" } }, required: ["blockId"] } },
  { name: "read_note", description: "Read a note: raw Markdown, frontmatter, tags, outgoing links (resolved Obsidian-style, unresolved flagged) and backlinks.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "e.g. me/profile.md or me/profile" } }, required: ["path"] } },
  { name: "create_note", description: "Create a new note (fails if it exists). Committed to Git and logged on the Changes page.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, summary: { type: "string" }, ...agentProp }, required: ["path", "content"] } },
  { name: "edit_note", description: "Replace a note's full content (creates it if missing). Committed to Git and logged.",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, summary: { type: "string" }, ...agentProp }, required: ["path", "content"] } },
  { name: "append_note", description: "Append Markdown to a note (creates it if missing).",
    inputSchema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" }, summary: { type: "string" }, ...agentProp }, required: ["path", "text"] } },
  { name: "get_daily", description: "Read a daily journal note (journal/YYYY-MM-DD.md). Defaults to today (ET). Never creates it: a day with no note returns exists: false and a preview built from templates/daily.md.",
    inputSchema: { type: "object", properties: { date: { type: "string", description: "YYYY-MM-DD" } } } },
  { name: "append_daily", description: "Append to a daily journal note (default today, ET), creating it from templates/daily.md if missing.",
    inputSchema: { type: "object", properties: { text: { type: "string" }, date: { type: "string" }, summary: { type: "string" }, ...agentProp }, required: ["text"] } },
  { name: "get_links", description: "Outgoing links and backlinks of a note, with Obsidian-style resolution.",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "list_tags", description: "All tags (frontmatter and inline #tags) with counts and notes.",
    inputSchema: { type: "object", properties: {} } },
  { name: "move_note", description: "Move or rename a note and update [[wikilinks]]/Markdown links that point to it, like Obsidian.",
    inputSchema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" }, ...agentProp }, required: ["from", "to"] } },
  { name: "list_templates", description: "List templates in templates/.", inputSchema: { type: "object", properties: {} } },
  { name: "create_from_template", description: "Create a new note from a template ({{title}}, {{date}} and {{key}} placeholders).",
    inputSchema: { type: "object", properties: { template: { type: "string" }, path: { type: "string" }, vars: { type: "object" }, summary: { type: "string" }, ...agentProp }, required: ["template", "path"] } },
  { name: "list_attachments", description: "List non-Markdown files (attachments).", inputSchema: { type: "object", properties: {} } },
  { name: "get_changes", description: "Recent Git commits (agent and editor changes).",
    inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
  { name: "undo_change", description: "Undo one earlier change by commit hash (git revert).",
    inputSchema: { type: "object", properties: { hash: { type: "string" }, ...agentProp }, required: ["hash"] } },
  { name: "list_meetings", description: "List recorded meetings, newest first, with date, attendees, status and note path.",
    inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
  { name: "search_meetings", description: "Search meeting titles, people, notes and transcripts. Returns matching moments with speaker and time.",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "get_meeting", description: "One meeting in full: Your notes, enhanced notes, action items and the timestamped transcript.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "Meeting id from list_meetings or search_meetings" } }, required: ["id"] } },
  { name: "chat_meetings", description: "Ask a question about one meeting (pass meeting_id) or all of them. Answers cite meeting notes as [[wikilinks]].",
    inputSchema: { type: "object", properties: { question: { type: "string" }, meeting_id: { type: "string" },
      mode: { type: "string", enum: ["auto", "local"], description: "local answers with excerpts and keeps the transcript on this computer" } }, required: ["question"] } },
  { name: "query_notes", description: "Run a shorthand (#career status:TODO deadline:<=2026-12-31 prop:priority=high folder:projects) or Logseq s-expression ((and #career (task TODO) (property priority high))) query over notes, blocks, tasks, and properties.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Query string" } }, required: ["query"] } },
  { name: "list_tasks", description: "List TODO, DOING, and DONE tasks across the vault with optional filters for status, overdue, scheduledBefore, deadlineBefore, tag, and folder.",
    inputSchema: { type: "object", properties: { status: { type: "string" }, overdue: { type: "boolean" }, scheduledBefore: { type: "string" }, deadlineBefore: { type: "string" }, tag: { type: "string" }, folder: { type: "string" } } } },
  { name: "get_block_ref", description: "Resolve a ((uuid)) or ^blockId block reference or {{embed ((uuid))}} across the vault, including nested children, properties, and backlinks.",
    inputSchema: { type: "object", properties: { uuid: { type: "string", description: "Block UUID or ^blockId" }, includeChildren: { type: "boolean", description: "Include nested child blocks (default true)" } }, required: ["uuid"] } },
  { name: "organize_inbox", description: "Organize notes in inbox/ into organic topic folders, add tags and [[wikilinks]], and update group index.md files.",
    inputSchema: { type: "object", properties: {
      dryRun: { type: "boolean", description: "Plan moves without modifying files or creating commits." },
      limit: { type: "number", description: "Max inbox notes to process (default 50)." },
      mode: { type: "string", enum: ["auto", "cli", "heuristic"], description: "Classification mode: auto (CLI with heuristic fallback), cli, or heuristic." },
      ...agentProp,
    } } },
];

export async function handleMcpJsonRpc(body, defaultAgent = "agent") {
  const { id, method, params = {} } = body ?? {};
  if (body?.jsonrpc !== "2.0" || typeof method !== "string") {
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  }
  if (id === undefined || method.startsWith("notifications/")) return null;
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return { jsonrpc: "2.0", id, error: { code: -32602, message: "Invalid parameters" } };
  }
  try {
    return await dispatch(id, method, params, defaultAgent);
  } catch (err) {
    return { jsonrpc: "2.0", id, error: { code: -32602, message: err.message } };
  }
}

async function dispatch(id, method, params, defaultAgent) {
  if (method === "initialize") {
    return { jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion || "2025-03-26", capabilities: { tools: {}, resources: {} }, serverInfo: SERVER_INFO } };
  }
  if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (method === "tools/list") return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  if (method === "resources/list") {
    return { jsonrpc: "2.0", id, result: { resources: vault.listNotes().map((n) => ({ uri: "brain:///" + n.path.split("/").map(encodeURIComponent).join("/"), name: n.title, mimeType: "text/markdown" })) } };
  }
  if (method === "resources/read") {
    const rel = decodeURIComponent(String(params.uri || "").replace(/^brain:\/\/\//, ""));
    const note = vault.readNote(rel);
    if (!note) return { jsonrpc: "2.0", id, error: { code: -32002, message: "Note not found: " + rel } };
    return { jsonrpc: "2.0", id, result: { contents: [{ uri: params.uri, mimeType: "text/markdown", text: note.raw }] } };
  }
  if (method === "tools/call") {
    const toolName = params.name;
    const args = params.arguments || {};
    try {
      const a = vault.attribution(args.agent, defaultAgent);
      let out;
      switch (toolName) {
        case "search_notes": out = vault.searchNotes(args.query || "", { tag: args.tag || "" }); break;
        case "list_notes": out = vault.listNotes(args.folder || ""); break;
        case "list_tree": out = vault.listTree(); break;
        case "get_block": out = vault.getBlock(args.blockId); if (!out) throw new Error("Block not found: " + args.blockId); break;
        case "read_note": out = vault.readNote(args.path); if (!out) throw new Error("Note not found: " + args.path); break;
        case "create_note": out = await vault.writeNote({ relPath: args.path, content: args.content, ...a, action: "create", summary: args.summary, mustBeNew: true }); organizer.notifyInboxChange(out.path); break;
        case "edit_note": out = await vault.writeNote({ relPath: args.path, content: args.content, ...a, summary: args.summary }); organizer.notifyInboxChange(out.path); break;
        case "append_note": out = await vault.appendNote({ relPath: args.path, text: args.text, ...a, summary: args.summary }); organizer.notifyInboxChange(out.path); break;
        case "get_daily": out = vault.readDaily(args.date); break;
        case "append_daily": out = await vault.appendDaily(args.text, { date: args.date, ...a, summary: args.summary }); break;
        case "get_links": out = vault.getLinks(args.path); if (!out) throw new Error("Note not found: " + args.path); break;
        case "list_tags": out = vault.listTags(); break;
        case "move_note": out = await vault.moveNote({ from: args.from, to: args.to, ...a }); await organizer.notifyMove(out); break;
        case "list_templates": out = vault.listTemplates(); break;
        case "create_from_template": out = await vault.createFromTemplate({ template: args.template, relPath: args.path, vars: args.vars, ...a, summary: args.summary }); organizer.notifyInboxChange(out.path); break;
        case "list_attachments": out = vault.listAttachments(); break;
        case "get_changes": out = await vault.getChanges(args.limit ?? 20); break;
        case "list_meetings": out = recorder.listMeetings(args.limit ?? 50); break;
        case "search_meetings": out = recorder.searchMeetings(args.query); break;
        case "get_meeting": out = recorder.getMeeting(args.id); break;
        case "chat_meetings": out = await recorder.chatMeetings(args); break;
        case "query_notes": out = outliner.runQuery(args.query); break;
        case "list_tasks": out = outliner.listTasks({ status: args.status, overdue: args.overdue, scheduledBefore: args.scheduledBefore, deadlineBefore: args.deadlineBefore, tag: args.tag, folder: args.folder }); break;
        case "get_block_ref": {
          out = args.includeChildren === false ? outliner.resolveBlockRef(args.uuid) : outliner.resolveBlockEmbed(args.uuid);
          if (!out) throw new Error("Block reference not found: " + args.uuid);
          if (args.includeChildren === false) delete out.children;
          break;
        }
        case "undo_change": out = await vault.undoCommit(args.hash, a.actor, a.isAgent); await organizer.notifyUndo(out); break;
        case "organize_inbox": out = await organizer.run({
          dryRun: args.dryRun,
          limit: args.limit,
          mode: args.mode || "auto",
          actor: vault.attribution(args.agent, defaultAgent !== "agent" && defaultAgent, "Organizer").actor,
          isAgent: true,
        }); break;
        default: return { jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown tool: " + toolName } };
      }
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] } };
    } catch (err) {
      return { jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Error: " + err.message }] } };
    }
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found: " + method } };
}

export function getOpenApiSpec(baseUrl) {
  const string = { type: "string" };
  const binary = { schema: { type: "string", format: "binary" } };
  const param = (name, location = "query", schema = string) => ({ name, in: location, required: location === "path", schema });
  const path = param("path", "path");
  const name = param("name", "path");
  const header = param("X-Agent-Name", "header");
  const responses = { 200: { description: "OK" }, 400: { description: "Invalid request" } };
  const missing = { ...responses, 404: { description: "Not found" } };
  const written = { ...responses, 403: { description: "Sent by another website, or aimed at changes.md, which is kept automatically" },
    415: { description: "Content-Type is not application/json" } };
  const get = (operationId, ...parameters) => ({ operationId, parameters, responses: parameters.some((p) => p.required) ? missing : responses });
  // Reuse the tools' request schemas. REST puts the note path or commit hash in the URL.
  function write(operationId, tool, urlParam) {
    const { properties, required = [] } = TOOLS.find((t) => t.name === tool).inputSchema;
    const fields = { ...properties };
    if (urlParam) delete fields[urlParam.name];
    const schema = { type: "object", properties: fields, required: required.filter((key) => key !== urlParam?.name) };
    return {
      operationId, parameters: urlParam ? [urlParam, header] : [header],
      requestBody: { required: schema.required.length > 0, content: { "application/json": { schema } } },
      responses: ["create_note", "create_from_template", "move_note"].includes(tool)
        ? { ...written, 409: { description: "Destination already exists" } } : written,
    };
  }
  // Outliner routes have no matching MCP write tool, so their bodies are described here.
  const object = { type: "object" };
  const call = (operationId, properties, required, ...parameters) => ({
    operationId, parameters: [...parameters, header], responses: { ...missing, 409: { description: "Changed since it was read" } },
    requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { ...properties, ...agentProp }, required } } } },
  });
  // POST /notes takes literal content or a template, so it accepts either tool's body.
  const createNote = write("createNote", "create_note");
  createNote.requestBody.content["application/json"].schema = {
    oneOf: ["create_note", "create_from_template"].map((tool) => TOOLS.find((t) => t.name === tool).inputSchema),
  };
  const meetingId = param("id", "path");
  const body = (operationId, properties = {}, required = [], ...parameters) => ({
    operationId, parameters: [...parameters, header], responses: parameters.some((p) => p.required) ? missing : responses,
    requestBody: { required: required.length > 0, content: { "application/json": { schema: { type: "object", properties: { ...properties, ...agentProp }, required } } } },
  });
  const strings = { type: "array", items: string };
  const mode = { type: "string", enum: ["auto", "local"], description: "auto tries Claude, then Codex, then the local version. local keeps everything on this PC." };
  const later = param("async", "query", { type: "string", description: "Set to 1 to get 202 at once and follow /stream" });
  const details = { title: string, attendees: strings, template: string };
  return {
    openapi: "3.1.0",
    info: { title: "Personal Brain API", version: SERVER_INFO.version,
      description: "Local and tailnet Markdown vault. Send writes as application/json. Use X-Agent-Name for attribution. URL-encode note paths including slashes and spaces." },
    servers: [{ url: baseUrl }],
    paths: {
      "/api/v1/health": { get: get("health") },
      "/api/v1/notes": { get: get("listNotes", param("folder")), post: createNote },
      "/api/v1/notes/{path}": { get: get("readNote", path), put: write("editNote", "edit_note", path) },
      "/api/v1/notes/{path}/append": { post: write("appendNote", "append_note", path) },
      "/api/v1/notes/{path}/blocks": { get: get("listBlocks", path) },
      "/api/v1/blocks/{blockId}": { get: get("getBlock", param("blockId", "path")) },
      "/api/v1/search": { get: get("searchNotes", param("q"), param("tag")) },
      "/api/v1/tags": { get: get("listTags") },
      "/api/v1/tags/{tag}": { get: get("notesByTag", param("tag", "path")) },
      "/api/v1/links/{path}": { get: get("getLinks", path) },
      "/api/v1/move": { post: write("moveNote", "move_note") },
      "/api/v1/today": { get: { ...get("getDaily", param("date", "query", { type: "string", format: "date" })),
        description: "Never creates the note. With no note yet, exists is false and note is a preview built from templates/daily.md." } },
      "/api/v1/journal/append": { post: write("appendDaily", "append_daily") },
      "/api/v1/templates": { get: get("listTemplates") },
      "/api/v1/templates/create": { post: write("createFromTemplate", "create_from_template") },
      "/api/v1/attachments": { get: get("listAttachments") },
      "/api/v1/attachments/{name}": {
        get: { ...get("getAttachment", name), responses: { ...missing, 200: { description: "File", content: { "*/*": binary } } } },
        put: { operationId: "putAttachment", parameters: [name, header],
          responses: { ...written, 409: { description: "Attachment already exists and overwrite is not true" } },
          requestBody: { required: true, content: {
            "application/json": { schema: { type: "object", properties: {
              name: string, contentBase64: { type: "string", contentEncoding: "base64" }, overwrite: { type: "boolean", default: false }, ...agentProp,
            }, required: ["contentBase64"] } },
          } },
        },
      },
      "/api/v1/graph": { get: get("getGraph") },
      "/api/v1/tree": { get: get("listTree") },
      "/api/v1/changes": { get: get("getChanges", param("limit", "query", { type: "integer", minimum: 1, maximum: 100 })) },
      "/api/v1/changes/{hash}/undo": { post: write("undoChange", "undo_change", param("hash", "path")) },
      "/api/v1/meetings": { get: get("listMeetings", param("limit", "query", { type: "integer" })), post: body("createMeeting", { ...details, notes: string }) },
      "/api/v1/meetings/sources": { get: get("listAudioSources") },
      "/api/v1/meetings/calendar": { get: get("listCalendarMeetings", param("days", "query", { type: "integer", minimum: 1, maximum: 31 })) },
      "/api/v1/meetings/templates": { get: get("listMeetingTemplates") },
      "/api/v1/meetings/recipes": { get: get("listMeetingRecipes") },
      "/api/v1/meetings/search": { get: get("searchMeetings", param("q")) },
      "/api/v1/meetings/settings": { get: get("getMeetingSettings"), put: body("updateMeetingSettings", {
        retentionDays: { type: "integer", enum: [7, 30, 90, 0], description: "0 keeps recordings forever" }, engine: { type: "string", enum: ["auto", "local"] } }) },
      "/api/v1/meetings/cleanup": { post: body("cleanupRecordings", { dryRun: { type: "boolean" } }) },
      "/api/v1/meetings/chat": { post: body("chatMeetings", { question: string, meeting_id: string, mode }, ["question"]) },
      "/api/v1/meetings/{id}": { get: get("getMeeting", meetingId), put: body("updateMeeting", details, [], meetingId),
        delete: { ...get("discardMeeting", meetingId), description: "Only for meetings that are not saved as a note yet." } },
      "/api/v1/meetings/{id}/start": { post: { ...body("startRecording", {
        consent: { type: "boolean", const: true, description: recorder.CONSENT_NOTICE },
        mic: { type: "string", description: "Source id, default or none" }, monitor: { type: "string", description: "Sink id, default or none" } }, ["consent"], meetingId),
        responses: { ...missing, 409: { description: "Already recording" }, 428: { description: "Consent not confirmed" }, 503: { description: "No audio device" } } } },
      "/api/v1/meetings/{id}/stop": { post: body("stopRecording", {}, [], meetingId, later) },
      "/api/v1/meetings/{id}/process": { post: body("retryTranscription", {}, [], meetingId, later) },
      "/api/v1/meetings/{id}/stream": { get: { ...get("streamMeeting", meetingId), responses: { ...missing, 200: { description: "Server-sent events: snapshot, state, transcript, level, notice",
        content: { "text/event-stream": { schema: string } } } } } },
      "/api/v1/meetings/{id}/audio": {
        get: { ...get("getRecording", meetingId), responses: { ...missing, 200: { description: "MP3", content: { "audio/mpeg": binary } }, 206: { description: "Part of the file" } } },
        post: { operationId: "uploadRecording", responses: { ...missing, 409: { description: "Already recorded" }, 415: { description: "Not audio" } }, parameters: [meetingId, later,
          param("speaker"), param("layout", "query", { type: "string", enum: ["dual"], description: "dual: left channel is the owner, right is Remote" }), header],
          requestBody: { required: true, content: { "audio/*": binary, "application/json": { schema: { type: "object", properties: {
            audioBase64: { type: "string", contentEncoding: "base64" }, speaker: string, layout: string }, required: ["audioBase64"] } } } } },
        delete: get("deleteRecording", meetingId),
      },
      "/api/v1/meetings/{id}/notes": { put: body("updateMeetingNotes", { notes: string }, ["notes"], meetingId) },
      "/api/v1/meetings/{id}/speakers": { put: body("renameSpeakers", { speakers: { type: "object", additionalProperties: string } }, ["speakers"], meetingId) },
      "/api/v1/meetings/{id}/enhance": { post: body("enhanceMeeting", { template: string, notes: string, mode }, [], meetingId) },
      "/api/v1/meetings/{id}/recipe": { post: body("runMeetingRecipe", { recipe: { type: "string", enum: Object.keys(recorder.RECIPES) }, prompt: string, mode }, [], meetingId) },
      "/api/v1/meetings/{id}/chat": { post: body("chatMeeting", { question: string, mode }, ["question"], meetingId) },
      "/api/v1/meetings/{id}/export": { get: { ...get("exportMeeting", meetingId), responses: { ...missing, 200: { description: "Markdown", content: { "text/markdown": { schema: string } } } } } },
      "/api/v1/outliner/note/{path}": {
        get: get("getOutline", path),
        put: call("saveOutline", { sections: { type: "array", items: { type: "object" } }, frontmatter: object, pageProperties: object,
          revision: { type: "string", description: "Revision from getOutline. A stale one is refused with 409." } }, [], path),
      },
      "/api/v1/outliner/ref/{id}": { get: get("getBlockRef", param("id", "path")) },
      "/api/v1/outliner/embed/{id}": { get: get("getBlockEmbed", param("id", "path")) },
      "/api/v1/outliner/ensure-id": { post: call("ensureBlockId", { path: string, line: { type: "integer", minimum: 1 }, uid: string,
        style: { type: "string", enum: ["logseq", "obsidian"] } }, ["path"]) },
      "/api/v1/properties": { get: get("listProperties") },
      "/api/v1/properties/{path}": {
        get: get("getProperties", path),
        put: call("updateProperties", { frontmatter: object, pageProperties: object, properties: object,
          blockProperties: { type: "array", items: { type: "object", properties: { blockId: string, line: { type: "integer" }, properties: object }, required: ["properties"] } },
          mode: { type: "string", enum: ["merge", "replace"] }, style: { type: "string", enum: ["auto", "logseq", "yaml"] } }, [], path),
      },
      "/api/v1/tasks": { get: get("listTasks", ...["status", "overdue", "scheduledBefore", "deadlineBefore", "tag", "folder", "path"].map((n) => param(n))) },
      "/api/v1/tasks/toggle": { post: call("toggleTask", { path: string, line: { type: "integer", minimum: 1 },
        status: { type: "string", enum: ["TODO", "DOING", "DONE"] },
        rawLine: { type: "string", description: "The line as last seen. If it changed, the request is refused with 409." } }, ["path", "line"]) },
      "/api/v1/queries": { get: get("listSavedQueries"), post: call("saveQuery", { id: string, name: string, query: string, description: string }, ["query"]) },
      "/api/v1/queries/run": { post: call("runQuery", { query: string }, ["query"]) },
      "/api/v1/queries/{id}": { delete: { operationId: "deleteQuery", parameters: [param("id", "path"), header], responses: missing } },
      "/api/v1/organizer/status": { get: get("organizerStatus") },
      "/api/v1/organizer/run": { post: write("organizeInbox", "organize_inbox") },
      "/api/v1/organizer/pause": { post: { operationId: "pauseOrganizer", parameters: [header], responses } },
      "/api/v1/organizer/resume": { post: { operationId: "resumeOrganizer", parameters: [header], responses } },
      "/api/v1/openapi.json": { get: get("openApiSpec") },
    },
  };
}
