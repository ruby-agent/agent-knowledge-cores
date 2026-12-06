# `manifest.yaml`: the manifest of a Knowledge Core

Every core tarball (`<name>-<version>.tar.zst`) carries `<name>/manifest.yaml`,
and `kc pack` writes a copy beside the tarball. It says what the core is about,
where it came from, how it was filtered and scrubbed, how it was built, and how
to verify the store. `src/manifest.ts` (`validateManifest`) is the normative
schema; this page describes it.

## Example

```yaml
schema_version: 1
kc_format: kc/1
name: acme-widgets            # [a-z0-9][a-z0-9._-]{0,63}
version: 0.1.0                # semver, the version of this core
topic: Acme gearbox v2 widget
time_window: {from: 2026-03-02T09:00:00.000Z, to: 2026-03-03T07:59:00.000Z, timezone: UTC}
privacy:
  level: team                 # private | team | public
  owners: [widgets-team]
  notes: ""
source:
  adapter: jsonl              # which kc extract adapter produced the input
  input_sha256: 3f2a…         # sha256 of the build input (clean.jsonl)
  records: 160
  select: {mode: model, topic: …, records: 200, turns: 60, kept_turns: 40, kept_records: 160, …}   # or null
scrub:
  stage1: {total: 4, by_rule: {slack_token: 1, …}, records_changed: 4}                            # or null
  stage2: {model: claude-haiku-5-5, reviewed_records: 160, flagged: 1}                            # or null
build:
  tool: knowledge-core kc
  connectome: {connectome-host: 0.21.0, chronicle: 0.5.1, context-manager: 0.24.2, agent-framework: 0.32.0, membrane: 0.8.0}
  model: claude-haiku-5-5     # the warmup model is also the kiosk model
  agent_name: KC              # memory namespace is agents/<agent_name>
  context_budget_tokens: 32000
  warmup:
    skipped: false
    converged: true           # no folding work left: an idle kiosk makes no model calls
    wall_seconds: 28
    llm_calls: 3
    llm_errors: 0
    tokens: {input: …, output: …, cache_write_1h: …, cache_write_5m: …, cache_read: …}
    est_cost_usd: 0.008       # API-price equivalent
    chunks: 5
    chunks_compressed: 4
    summaries: {l1: 4, l2: 0, l3: 0}
store:
  session_id: e77a666b
  namespace: agents/KC
  messages: 160               # stored messages (consecutive same-role records are merged)
  bytes: 1234567
  tree_sha256: 9c1e…          # sha256 of the store.sha256 file
contents: [manifest.yaml, store.sha256, store/, recipes/, build/, raw/]
how_to_ask: {kiosk: …, ask: …, attach: …, contract: …}
```

## Fields

| field | required | meaning |
|---|---|---|
| `schema_version` | yes | integer, version of this manifest schema. Currently **1**. |
| `kc_format` | yes | tarball layout, `kc/1` (see `docs/FORMAT.md`) |
| `name`, `version` | yes | identity; the registry address is `name@version` |
| `topic` | yes | one line: what the core knows about |
| `time_window` | yes | first/last message time (UTC ISO) and the timezone used in provenance tags |
| `privacy.level` | yes | `private` (owners only), `team`, `public`: a declaration by the builder, not enforcement |
| `privacy.owners`, `privacy.notes` | yes | who decides about sharing; free text |
| `source` | yes | adapter, input hash and record count; `select` = the select report minus per-channel detail, or `null` |
| `scrub` | yes | `stage1` regex counts per rule, `stage2` model review summary; `null` when that stage did not run |
| `build` | yes | versions of the connectome packages used, model, agent name, budget, warmup numbers |
| `build.warmup.converged` | yes | `false` means kiosks must fold the history themselves before answering (slow, costs model calls) |
| `store` | yes | session id, memory namespace, message count, size, and `tree_sha256` |
| `contents` | yes | top-level entries of the tarball; always includes `manifest.yaml` and `store.sha256` |
| `how_to_ask` | no | human hints |

Verification: a kiosk accepts an unpacked core only if
`sha256(store.sha256) == store.tree_sha256` and every file listed in
`store.sha256` matches its hash, with no extra files under `store/`.

## Versioning

Two independent numbers:

- **`kc_format`** versions the tarball layout (where the store, recipes, raw
  data live). A reader refuses a format it does not know.
- **`schema_version`** versions the manifest fields. It starts at **1**.
  - Adding an optional field does **not** bump it; readers ignore fields they
    do not know.
  - Renaming or removing a field, changing a field's type or meaning, or making
    a new field required **bumps** it by one, with a CHANGELOG entry.
  - `kc` accepts any `schema_version` up to the one it was built with
    (`SCHEMA_VERSION` in `src/manifest.ts`) and refuses newer ones with
    "upgrade kc". Older versions stay readable; when one stops being readable
    that is a breaking release of `kc`.

The core's own `version` is chosen by its builder (semver): bump the patch for a
rebuild of the same input, the minor for more data, the major for a different
scope. A registry refuses to publish different bytes under an existing
`name@version`.
