# Formats

## 1. Messages (`messages.jsonl`)

Every stage reads and writes JSON Lines, one message per line:

```json
{"id": "1013", "ts": "2026-03-02T10:31:00.000Z", "role": "assistant", "author": "acme-bot", "channel": "#widgets", "text": "…"}
```

| field | type | meaning |
|---|---|---|
| `id` | string | stable id from the source (numbers are stringified) |
| `ts` | ISO-8601 | UTC time the message was sent |
| `role` | `user` \| `assistant` | `assistant` = the agent whose memory this is; everything else (people, tools, other bots) is `user` |
| `author` | string | who wrote it (person, model, `tool`) |
| `channel` | string | where (chat channel, session, conversation id) |
| `text` | string | plain text. Tool calls appear as `[tool_use NAME] {json}`, results as `[result: NAME] …` |

`kc extract --from jsonl` validates a file against this and normalizes `id`/`ts`.

Side files written next to the output: `extract_report.json`, and by `kc select`
`dropped.jsonl` (`{id, ts, channel, author, head, reason}`) +
`select_report.json`, by `kc scrub` `scrub_report.json`. `kc build` copies the
reports it finds next to its input into the build and summarizes them in the
manifest.

### Turns

`kc select` works on turns: a turn starts at each `user` message that is not a
tool result (`[result: …`) or delivery receipt (`[delivered …`) and runs until
the next one. Turns are kept or dropped whole.

## 2. The core tarball (`<name>-<version>.tar.zst`, format `kc/1`)

```
<name>/
  manifest.yaml        see below
  store.sha256         "<sha256>  store/…" for every file under store/, byte-sorted
  store/data/          a connectome data dir:
    sessions.json        {version: 1, activeSessionId, sessions: {id: {...}}}
    sessions/<id>/       the Chronicle store (records.log, state*.bin, branches.bin, blobs/, MANIFEST)
    sessions/<id>.import-source.json
  recipes/
    kiosk.json           connectome-host recipe: folded memory + history tools
    kiosk-folded.json    folded memory only, no tools
  raw/                   (absent with --no-raw)
    messages.jsonl       the scrubbed messages the store was built from
    select_report.json, scrub_report.json
  build/
    llm-usage.jsonl      one row per warmup call: time, model, token usage (no prompts, no outputs)
    warmup-progress.jsonl
```

The tarball is deterministic: entries sorted by name, mtime = the last message
time, owner 0/0, mode `u+rwX,go-rwx`, GNU format, `zstd -19 -T1`. Packing the
same build directory twice gives the same bytes; `<tarball>.sha256` is written
beside it. (Two *builds* of the same input differ: the warmup samples a model.)

Every stored message starts with a provenance tag that the kiosk cites:
`⟦2026-03-02 10:31:00 UTC · #widgets · acme-bot · id 1013⟧ text`. Consecutive
messages of the same role are merged into one stored message (up to 12,000
chars), so `store.messages` ≤ `source.records`. The memory namespace is
`agents/<build.agent_name>`.

### Verification

A kiosk unpack is accepted only if
`sha256(store.sha256) == manifest.store.tree_sha256` and every listed file
matches its hash with no extra files under `store/`.

## 3. `manifest.yaml`

Described in [`manifest.md`](manifest.md), including `schema_version` and the
versioning policy.

## 4. Registry (file backend)

```
<root>/index.json                      {name: {version: {name, version, sha256, bytes, topic, privacy, published_at}}}
<root>/<name>/<version>.tar.zst
<root>/<name>/<version>.manifest.yaml
```

Publishing an existing `name@version` with different bytes is refused. A
backend implements `publish(tarball, manifest)`, `list(name?)` and
`fetch(name, version) -> local path` (`RegistryBackend` in `src/registry.ts`).
