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

```yaml
kc_format: kc/1
name: acme-widgets            # [a-z0-9][a-z0-9._-]{0,63}
version: 0.1.0                # semver
topic: Acme gearbox v2 widget
time_window: {from: <first ts>, to: <last ts>, timezone: UTC}
privacy:
  level: private              # private | team | public
  owners: [widgets-team]
  notes: ""
source:
  adapter: jsonl              # from extract_report.json
  input_sha256: <sha256 of the build input>
  records: 160
  select: {mode, topic, records, turns, kept_turns, kept_records, …, records_by_reason}   # or null
scrub:
  stage1: {total, by_rule: {rule: count}, records_changed}   # or null
  stage2: {model, reviewed_records, flagged}                 # or null (no --review)
build:
  tool: knowledge-core kc
  connectome: {connectome-host: 0.21.0, chronicle: 0.5.1, context-manager: 0.24.2, …}
  model: claude-sonnet-5-5    # warmup model = kiosk model
  agent_name: KC
  context_budget_tokens: 60000
  warmup:
    skipped: false
    converged: true           # no L1/merge work left: an idle kiosk makes no model calls
    wall_seconds, llm_calls, llm_errors, est_cost_usd
    tokens: {input, output, cache_write_1h, cache_write_5m, cache_read}
    chunks, chunks_compressed, summaries: {l1, l2, l3}
store: {session_id, namespace, messages, bytes, tree_sha256}
contents: [manifest.yaml, store.sha256, store/, recipes/, build/, raw/]
how_to_ask: {kiosk, ask, attach, contract}
```

`src/manifest.ts` (`validateManifest`) is the normative schema. Readers must
refuse a `kc_format` they do not know. Additions within `kc/1` are optional
fields only.

## 4. Registry (file backend)

```
<root>/index.json                      {name: {version: {name, version, sha256, bytes, topic, privacy, published_at}}}
<root>/<name>/<version>.tar.zst
<root>/<name>/<version>.manifest.yaml
```

Publishing an existing `name@version` with different bytes is refused. A
backend implements `publish(tarball, manifest)`, `list(name?)` and
`fetch(name, version) -> local path` (`RegistryBackend` in `src/registry.ts`).
