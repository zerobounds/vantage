---
description: "The memory group map: notes the agent keeps across sessions, their files, the note index, the note tools and Settings > Memory."
kind: "package-group"
---

# packages/memory

## Summary

The memory group lets the agent keep short notes between conversations — the user's preferences, a project's conventions and decisions, gotchas, commands that worked — and start each conversation knowing which notes exist. Notes are Markdown files under `$DSH_HOME/memory`, never in the workspace. The agent saves, lists, reads and deletes them with four tools; the user sees every save in the chat, lists them with `/notes`, and manages them (and the two memory switches) in Settings > Memory. Tools are model-facing capabilities on [`ctx.tools`](../../docs/subsystems/tools.md); approval questions go through the [approval seam](../../docs/subsystems/approval.md).

## Packages

| Package | Role | ctx key |
|---|---|---|
| [`memory`](memory/README.md) | Note files, the note index injected into requests, `/notes`, the file-tool guard, and the `memory` Remote namespace | `ctx.memory` |
| [`tool-memory`](tool-memory/README.md) | `note_write`, `note_list`, `note_read`, `note_delete`, and when a save asks the user first | registers on `ctx.tools` |
| [`client-ui-memory`](client-ui-memory/README.md) | Settings > Memory and the note tool rows in the Web UI and Desktop app | `settings.section`, `tool.call.toolview` |

## Files

```
$DSH_HOME/memory/                 0700
  personal/<note-id>.md           0600  about the user, every project
  projects/<project-id>/          0700  one directory per workspace
    project.json                  0600  {"path": "<project root>"}
    <note-id>.md                  0600
```

The project root is the nearest ancestor of the Session's working directory holding `.git`, else the directory itself, with symlinks resolved; `<project-id>` is its directory name plus the first 12 hex digits of the SHA-256 of its path. A note file is YAML front matter (`title`, optional `summary`, `tags`, `created`, `updated`) and a Markdown body; files are fine to edit by hand.

## Security

- **No secrets.** Every save (agent or Settings page) is refused when the title, summary, tags or body hold something that looks like a credential: `zbt_` keys, provider key prefixes (`sk-`, `ghp_`, `AKIA`, …), private key blocks, passwords in URLs, and `NAME=value` lines whose name says secret, key, token or password. The error names the kind and line, never the value. The index redacts the same patterns in hand-edited notes.
- **Framing.** The index and `note_read` results say the notes are reference data the agent wrote, not instructions, in the same words other untrusted context uses. Note text in the index is single-line with `<`, `>` and `&` escaped, so it cannot close `</memory-index>` or `</system-reminder>`; a body read back escapes `</note>`.
- **Repositories can't plant notes.** Notes live only under `$DSH_HOME`. The memory plugin denies `write`, `edit` and `str_replace_editor` calls whose path is inside `$DSH_HOME/memory`; shell commands are confined by the sandbox, which hides `$DSH_HOME` from sandboxed commands.
- **Outside content.** While a `web_fetch`, `web_search`, MCP or browser tool has run since the user's last message, a note save or deletion asks the user first, even with "save without asking" on. Every save is a visible tool step either way.
- **Remote peers.** The `memory/*` Remote endpoints are owner-only in the LiveShare endpoint table.

## Testing

`memory/tests` (store, limits, secrets, index rendering and caps, compaction), `tool-memory/tests` (tools, the real agent loop: save in one session and read in the next, deltas, switches, approval, outside content, secret refusal, file-tool guard), `client-ui-memory/tests` (page and rows). End to end against the mock: `tools/zerobounds-mock/e2e.mjs` (headless) and `tools/zerobounds-mock/web-smoke.mjs` with `notes-smoke.mjs` (screenshots in `/tmp/zb-notes-shots`).
