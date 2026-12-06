# knowledge-core (`kc`)

Build, package, share and query **Knowledge Cores**.

A Knowledge Core (KC) is the frozen, topic-scoped memory of an agent: the part
of a long history that is about one piece of work, folded into a
[connectome](https://github.com/anima-research/connectome-host) memory store
(recollections on top, the raw record underneath), packed into one verifiable
file. Anyone with the file can start a disposable **kiosk** that answers
questions about that work from the memory, citing timestamps and record ids, and
says "not in this core" when it does not know. Another agent can **attach** a
core and ask it through one tool, then detach it again without a trace.

> **A core is memory. Review its contents before publishing a core.**
> See [Security](#security) for what `kc scrub` removes and what it does not.

## Install

Requirements: [bun](https://bun.sh) ≥ 1.2.21, GNU `tar`, `zstd`.

```bash
git clone https://github.com/ruby-agent/agent-knowledge-cores.git && cd agent-knowledge-cores && bun install
ln -s "$PWD/bin/kc" ~/.local/bin/kc          # or: bun src/cli.ts <command>
```

The npm package name is `@ruby-agent/kc-cli` (not published yet).

Building a warmed core and running kiosks needs
[`@animalabs/connectome-host`](#relationship-to-connectome) **0.21.0** (the
tested version, declared as an optional peer dependency), installed by you:

```bash
npm install --prefix ~/connectome @animalabs/connectome-host@0.21.0
export KC_CONNECTOME_HOST=~/connectome/node_modules/@animalabs/connectome-host
```

Model credentials: `ANTHROPIC_API_KEY`, or a subscription token in
`ANTHROPIC_AUTH_TOKEN`. `ANTHROPIC_BASE_URL` is honoured. No telemetry: the only
network traffic is the model API.

## 5-minute quick start (synthetic example)

Uses the made-up "Acme widgets" history that ships as a generator (no real data
in this repository). Needs connectome-host and model credentials; the warmup
with haiku costs about one cent.

```bash
mkdir -p demo && bun examples/make-acme.ts > demo/raw.jsonl        # 200 synthetic messages

# keep the widget work, drop the chatter, remove the planted fake secrets
kc select --topic "Acme gearbox v2 widget" --keywords widget,gearbox -i demo/raw.jsonl -o demo/kept.jsonl
kc scrub -i demo/kept.jsonl -o demo/clean.jsonl

# build = import + warmup to convergence + pack  ->  demo/build/dist/acme-widgets-0.1.0.tar.zst
kc build -i demo/clean.jsonl --name acme-widgets --topic "Acme gearbox v2 widget" \
         --model haiku --budget 32000 --out demo/build
kc publish demo/build/dist/acme-widgets-0.1.0.tar.zst             # into ~/.kc/registry

# kiosk: a private, verified, disposable copy that answers from the core
kc kiosk acme-widgets@0.1.0 --id k1
kc ask k1 "Which supplier ships the gearbox v2 widget bearings?"   # cites time + record id
kc ask k1 "What cake did the team order?"                          # -> not in this core
kc kiosk clean k1
```

**Attach** the core to a connectome agent: add this to its recipe and restart
it. The agent sees a short stub ("you have KC acme-widgets…") and one tool,
`kc_ask`:

```json
"mcpServers": { "kc": {
  "command": "kc", "args": ["serve-mcpl", "--core", "acme-widgets@0.1.0"],
  "enabledCapabilities": ["tools", "contextHooks.beforeInference.inject.system"],
  "requestTimeoutMs": 300000 } }
```

**Detach**: remove the entry and restart. The stub is injected per inference and
never stored in the agent's history, so it and the tool are gone; the server
cleans its kiosk on exit. What the agent learned through `kc_ask` stays in its
own history.

For your own data, start with `kc extract --from <source>` (see
[docs/ADAPTERS.md](docs/ADAPTERS.md)) and use `kc select --mode model` and
`kc scrub --review`. `kc build` is resumable; the warmup is the expensive step
(roughly one model call per folded chunk); its cost is in the manifest.

## Sharing a core: three modes

1. **File.** The tarball is self-contained and verifiable: `store.sha256` lists
   every store file, its hash is the manifest's `store.tree_sha256`, and every
   kiosk unpack is checked against both before the host touches it. Send the
   `.tar.zst` with its `.sha256`.
2. **Registry.** `kc publish <tarball>` puts it into a registry addressed by
   `name@version`; `kc ls`, `kc get name@version`, and every command that takes a
   core accepts `name@version` (or `name` for the latest). The built-in backend
   is a directory (`~/.kc/registry`; `--registry` on publish/ls/get, `KC_REGISTRY`
   for every command); `s3://` and
   `http(s)://` backends are stubbed behind the same interface
   (`src/registry.ts`).
3. **Service.** Attach the core to a running agent instead of handing out the
   file:
   - connectome agents: `kc serve-mcpl --core acme-widgets@0.1.0` is an MCPL
     server. It injects a short `system`-position stub on every inference ("you
     have KC acme-widgets about …; use kc_ask") and offers one tool,
     `kc_ask(question)`, backed by a private kiosk. Detach = remove it from the
     recipe: the stub is never stored in the consumer's history and the kiosk is
     cleaned on exit.

     ```json
     "mcpServers": { "kc": {
       "command": "kc", "args": ["serve-mcpl", "--core", "acme-widgets@0.1.0"],
       "enabledCapabilities": ["tools", "contextHooks.beforeInference.inject.system"],
       "requestTimeoutMs": 300000 } }
     ```
   - any MCP client: `kc serve-http --core acme-widgets@0.1.0 --port 8765`
     serves `kc_ask` as MCP over Streamable HTTP (stateless JSON responses) on
     `127.0.0.1`. Set `KC_HTTP_TOKEN` to require a bearer token.

## Kiosks

A Chronicle store is OS-locked while open and a host writes to it just by
starting, so a kiosk never shares a store: each one unpacks a private copy into
`$KC_HOME/run/kiosk-<id>/` (default `~/.kc`). `kc kiosk <core> --id X` on an
existing id is a reset (stop, move the used copy to `$KC_HOME/trash`, unpack a
pristine one). `kc kiosk check X` says whether the store still matches the
tarball; `stop`, `reset`, `clean`, `ls` do what they say. `--mode folded` runs
without history tools (recollections only), the default `history` mode can
search and unfold the raw record before it states a fact.

## Evaluating a core

```bash
kc eval -q questions.yaml --core acme-widgets@0.1.0 --modes A,B,C
```

A = the same model with empty memory (baseline), B = folded memory only, C =
kiosk with history tools. Every question gets a fresh instance per mode;
`results.jsonl` and a side-by-side `results.md` record answers, latency, tokens
and cost. `questions.yaml` is `{questions: [{id, q, expect?}]}`; `expect` is for
the human grader and is never sent.

## Relationship to connectome

knowledge-core is an independent MIT project built **for** connectome:

- It depends on the MIT packages `@animalabs/chronicle` and
  `@animalabs/context-manager` to read and write stores (`kc extract --from
  connectome`, the import step of `kc build`). The store format is theirs.
- It does **not** contain any code from `@animalabs/connectome-host`, which is
  published without a license. The host is an optional peer you install. One
  file, `src/connectome/host.ts`, imports it at runtime for two things: the
  warmup (so the memory is folded with exactly the strategy the host will run
  the kiosk with; a store opened under a different strategy re-chunks and redoes
  work) and the kiosk process itself (`connectome-host --headless`). The file
  explains why in more detail.
- Tested against connectome-host **0.21.0** exactly (chronicle 0.5.1,
  context-manager 0.24.2); `package.json` pins that version as an optional peer
  dependency. Other host versions may work but are untested; the adapter is the
  one place to change.

## Security

> **A core is memory. Review its contents before publishing a core.**

- `kc scrub` stage 1 replaces well-known secret shapes (private keys, JWTs,
  cloud/API/chat tokens, credentials in URLs and query strings, bearer tokens,
  `password=`-style values; emails and phones with `--pii`) with
  `[REDACTED:<rule>]`. Stage 2 (`--review`) has a model flag what is left for a
  human; it never edits.
- Not guaranteed: secrets without a known shape, personal data (beyond
  `--pii`), private remarks inside on-topic turns, paraphrases in the
  recollections. `--no-raw` does not remove the messages from the store, and
  `privacy.level` is a label, not access control.

Full list of rules, what is not covered and a pre-publish checklist:
[docs/security.md](docs/security.md).

## Limitations

- Kiosks and warmup need connectome-host 0.21.0, bun, GNU tar and zstd; Linux
  and macOS only in practice (Windows untested).
- A core is only useful once warmed up (`build.warmup.converged: true`); an
  unwarmed core makes every kiosk fold the history itself first.
- Two builds of the same input differ (the warmup samples a model); a given
  tarball is byte-reproducible from its build directory.
- One question at a time per kiosk; answers take ~5–60 s.
- Registry: local directory only; S3/HTTP are stubs. No signing of cores yet.
- `serve-http` is stateless JSON (no SSE streaming, no sessions).
- Lexical selection is only as good as its keywords; model selection costs a
  little and can be wrong at the edges (see `dropped.jsonl`).

## Documentation

- [`docs/FORMAT.md`](docs/FORMAT.md): the message format, the `kc/1` tarball,
  the registry layout.
- [`docs/manifest.md`](docs/manifest.md): the manifest, `schema_version` and
  versioning.
- [`docs/security.md`](docs/security.md): what scrub does and does not do.
- [`CHANGELOG.md`](CHANGELOG.md).
- [`docs/ADAPTERS.md`](docs/ADAPTERS.md): what each `--from` source reads and
  how it maps to messages.

## Development

```bash
bun test                                   # everything (one command); host-only e2e steps skip without KC_CONNECTOME_HOST
bun run ci                                 # typecheck + tests, what CI runs
KC_CONNECTOME_HOST=… bun test              # + build/kiosk/eval/serve-mcpl e2e (mock model, free)
KC_E2E_REAL=1 KC_CONNECTOME_HOST=… bun test tests/e2e.test.ts   # real API, haiku, a few cents
bun run typecheck
```

The e2e test runs a synthetic ~200-message history ("Acme widgets") through
every stage against a local mock of the model API, so it is free and offline;
real-model tests run only with `KC_E2E_REAL=1`. CI
(`.github/workflows/ci.yml`) needs no secrets. `tests/no-leaks.test.ts` fails if the repository contains private
names, workspace ids or credential-shaped strings: fixtures must be synthetic.

Next steps: S3/HTTP registry backends, signed manifests, an incremental
`kc build --append` for a growing history, SSE streaming in `serve-http`.

## License

MIT, see [LICENSE](LICENSE).
