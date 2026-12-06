# Source adapters (`kc extract --from …`)

Every adapter produces the common format (`docs/FORMAT.md` §1), sorted by time.
`--from-ts` / `--to-ts` (ISO dates, inclusive) cut a window afterwards. Text is
flattened: `thinking` blocks are dropped, tool calls become
`[tool_use NAME] {input}` (input clipped to 2,000 chars), tool results
`[result: NAME] …` (clipped to 8,000), images `[image]`.

| `--from` | input path | notes |
|---|---|---|
| `connectome` | a connectome data dir (with `sessions.json`) or one store dir | `--session <id\|name>` (default: the active session), `--agent <participant>` |
| `claude-code` | a transcript `<session>.jsonl` or a project dir of them | |
| `claudeai` | a claude.ai export dir or its `conversations.json` | |
| `hermes` | a Hermes profile dir or its `state.db` | `--session <id>` |
| `jsonl` | a file already in the common format | validation + normalization |

## connectome

Reads the raw messages of a Chronicle store with the MIT packages
`@animalabs/chronicle` and `@animalabs/context-manager`, read-only. A store is
OS-locked by the process that has it open and a running host writes to it, so
the adapter always copies the store directory (without its `LOCK`) to a temp
dir and opens the copy. You can extract from a live agent's store.

- `role`: `assistant` for the agent's participant name (from `--agent`, else
  the importer sidecar's `agentName`, else the participant that made tool
  calls, else the most frequent non-`user` participant); everything else `user`.
- `ts`/`id`/`author`/`channel`: from `metadata.kc` for stores written by
  `kc build` (so a core round-trips), from `metadata.exportSource` for
  claude.ai imports, else the store's own timestamp and message id.
- Only the current branch is read. Folded summaries are not messages and are
  not extracted.

## claude-code

Claude Code transcripts (`~/.claude/projects/<project>/<session>.jsonl`).
Following connectome-host's `docs/claude-code-ingest.md`:

1. **Active branch only.** Rows form a tree (`uuid`/`parentUuid`); rewinds leave
   dead branches. The adapter walks back from the last `user`/`assistant` row.
2. **Harness rows dropped:** `isMeta` rows, `system`/`summary`/bookkeeping rows,
   user text that is a slash-command echo (`<command-name>`,
   `<local-command-stdout>`, …) or an interrupt marker (`[Request interrupted`).
3. **Streamed rows merged:** one API message is written as several rows (one per
   content block); consecutive rows of the same role are merged into one message.
   A tool-result row and the user text that follows it merge too.

`author` is the model id for assistant messages; `channel` is
`claude-code:<sessionId>`. A directory input reads every `*.jsonl` in it.

## claudeai

A claude.ai data export (`conversations.json`: an array of conversations with
`chat_messages`). Where a conversation branched (`parent_message_uuid`), the
adapter keeps the path to the most recent message, as the web UI shows it.
`content` blocks are preferred over the flat `text` field. `role` is `user` for
`human`; `channel` is `claudeai:<conversation uuid>`.

## hermes

The Hermes agent keeps its state in a per-profile SQLite database `state.db`
(tables `sessions` and `messages`). The adapter copies the database (and its
`-wal`/`-shm` files) and reads the copy, so a running agent is not disturbed.

- rows with `role` `user`, `assistant`, `tool` (system rows skipped), excluding
  `_compressed_summary = 1` (Hermes' own compaction summaries);
- `tool` rows become `user` messages `[result: tool_name] …`; assistant
  `tool_calls` (OpenAI shape) become `[tool_use name] arguments`;
- `ts` from `messages.timestamp` (epoch seconds); `id` = `<session_id>:<row id>`;
- `author` = the session's `display_name`/`user_id` for users, the session model
  for the assistant; `channel` = `<source>:<chat_id>`.

## jsonl

Passthrough with validation: every line must be an object with `id`, an ISO
`ts`, `role` `user|assistant` and string `text`; `author`/`channel` default to
`""`. Errors name the file and line.

## Writing a new adapter

Add `src/adapters/<name>.ts` exporting a function that returns `Message[]`,
register it in `src/adapters/index.ts`, and add a synthetic fixture test in
`tests/adapters.test.ts`. Never commit real histories as fixtures.
