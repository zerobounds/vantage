---
description: "Settings > Memory and the note tool rows in the Web UI and Desktop app."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-memory

## Summary

Web row `ui-memory` (in `dsh-web-app`, so also in the Desktop app):

- **Settings > Memory** (`settings.section`, after Account): the "Memory" and "Let the agent save notes without asking" switches, written to the Host's `memory` settings entry through the shared configuration form; every note by scope (Personal, then one group per project path) with its summary, tags and age; a note opens to read (rendered Markdown), edit or delete (after a confirmation); "New note" writes one to Personal, a known project or another project folder. Refusals (a secret, a size or count limit) show the Host's sentence.
- **Chat rows** (`tool.call.toolview` for `note_write`, `note_read`, `note_list`, `note_delete`): "Saved a note: <title>" (or Updated, Read, Searched notes, Deleted, Couldn't save…), expandable to the note as written with its scope and tags, derived from the recorded arguments and result metadata so replays match.

Notes come only from the owner-only `memory` Remote namespace. Copy is in the `memory` locale namespace (English and Chinese). The page follows Settings > Account: native rows with hairline separators, notes as hairline cards, pill-shaped fields.

## Known Limitations and Deferred Work

- The page shows a project's notes once it has at least one; a new project is chosen by folder in "New note".
