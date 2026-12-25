# Personal Brain

A local-first, zero-dependency Obsidian-compatible second brain. Notes are plain Markdown in a Git repository, shared by you and your AI agents over a REST API and MCP.

![Personal Brain demo vault](docs/screenshot.png)

![Graph view of the demo vault](docs/screenshot-graph.png)

## Features

- **Plain Markdown and Git.** Every create, edit, append, move and template write is atomic and committed, and any change can be undone with `POST /api/v1/changes/<hash>/undo`.
- **Obsidian-compatible links.** Wikilinks, aliases, headings, backlinks, tags, templates and attachments.
- **Outliner.** Logseq-style blocks, block references and embeds, page properties, tasks and saved queries.
- **Graph.** A 3D force graph with a 2D canvas fallback, plus a local graph around one note.
- **Meetings.** Local recording and transcription, speaker labels, notes, search and chat over meeting transcripts.
- **Organizer.** Groups inbox notes into topic folders, with a dry run, pause and undo.
- **Web app.** Dark glass interface, search, folder tree, people, changes and a phone layout.
- **26 MCP tools** at `POST /mcp`, a REST API at `/api/v1/`, and OpenAPI at `/api/v1/openapi.json`.
- **SilverBullet** can be proxied at `/sb/` behind the same request guards.
- **Request guards.** Unknown `Host` headers get 421, cross-site browser requests get 403, and writes without `Content-Type: application/json` get 415. The change log is read-only through the note APIs.

## Quick start

Requires Node.js 20 or newer. There are no npm dependencies.

```bash
mkdir -p ~/brain && git -C ~/brain init
BRAIN_VAULT_DIR=~/brain BRAIN_PORT=8785 node server.mjs
```

Open http://127.0.0.1:8785/

Meeting transcription needs a Python environment with faster-whisper. Point `BRAIN_WHISPER_PYTHON` at that interpreter.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `BRAIN_PORT` | `8785` | HTTP port |
| `BRAIN_VAULT_DIR` | `~/brain` | Markdown Git vault |
| `BRAIN_ALLOWED_HOSTS` | `127.0.0.1` | Comma-separated addresses the server may bind and answer |
| `BRAIN_BIND_HOSTS` | same as allowed hosts | Addresses to bind |
| `BRAIN_TAILNET_HOST` | empty | Optional extra hostname accepted in Host and Origin |
| `BRAIN_OWNER_NAME` | `Owner` | Git author name for edits made in the web app |
| `BRAIN_OWNER_EMAIL` | `owner@brain.local` | Git author email for those edits |
| `BRAIN_WHISPER_PYTHON` | `~/.local/share/personal-brain/whisper-venv/bin/python` | Python used for transcription |
| `SB_PORT` | `8786` | SilverBullet port |
| `SB_BIN` | `~/.local/bin/silverbullet` | SilverBullet binary |

## MCP

```bash
claude mcp add --transport http --scope user personal-brain http://127.0.0.1:8785/mcp
codex mcp add personal-brain --url http://127.0.0.1:8785/mcp
```

## Tests

The suites start their own server on ports 8795 and 8796 with a disposable vault.

```bash
node tests/backtest.mjs
node tests/test-outliner.mjs
node tests/test-organizer.mjs
node tests/test-graph.mjs
```

## License

MIT. See [LICENSE](LICENSE). Vendored graph libraries keep their own MIT notices in [vendor/LICENSES.txt](vendor/LICENSES.txt). Design guides under `docs/skills/` keep their MIT attribution in [docs/skills/ATTRIBUTION.md](docs/skills/ATTRIBUTION.md).
