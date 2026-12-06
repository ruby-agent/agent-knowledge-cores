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

> **Privacy warning.** A KC contains the raw messages it was built from (unless
> packed with `--no-raw`) and model-written recollections of them. Anything that
> was said in the history can come back out of a kiosk. Run `kc scrub --review`,
> read the flagged items, set `--privacy`, and treat the tarball like the
> history itself. Scrubbing is best effort, not a guarantee.

## Install

Requirements: [bun](https://bun.sh) ≥ 1.2.21, GNU `tar`, `zstd`.

```bash
git clone <this repo> knowledge-core && cd knowledge-core && bun install
ln -s "$PWD/bin/kc" ~/.local/bin/kc          # or: bun src/cli.ts <command>
```

Building a warmed core and running kiosks needs
[`@animalabs/connectome-host`](#relationship-to-connectome) (tested with 0.21.x),
installed by you:

```bash
export KC_CONNECTOME_HOST=/path/to/node_modules/@animalabs/connectome-host
```

Model credentials: `ANTHROPIC_API_KEY`, or a subscription token in
`ANTHROPIC_AUTH_TOKEN`. `ANTHROPIC_BASE_URL` is honoured. No telemetry: the only
network traffic is the model API.

## Quick start

```bash
# 1. extract a history into the common format (see docs/ADAPTERS.md)
kc extract --from claude-code ~/.claude/projects/my-project/ -o work/messages.jsonl
# 2. keep the part about one topic (lexical rules, or --mode model --model haiku)
kc select --topic "gearbox v2 widget" --keywords widget,gearbox,'re:WID-\d+' \
          -i work/messages.jsonl -o work/kept.jsonl          # + dropped.jsonl, select_report.json
# 3. remove secrets; --review asks a model to flag what regexes missed
kc scrub --review -i work/kept.jsonl -o work/clean.jsonl       # + scrub_report.json
# 4. import into a store, warm it up to convergence, pack
kc build -i work/clean.jsonl --name acme-widgets --topic "gearbox v2 widget" \
         --model sonnet --budget 60000 --privacy team --owners widgets-team
#    -> kc-build/acme-widgets/dist/acme-widgets-0.1.0.tar.zst (+ .sha256, manifest.yaml)
# 5. ask it
kc kiosk kc-build/acme-widgets/dist/acme-widgets-0.1.0.tar.zst --id k1
kc ask k1 "Which gear ratio did we pick for gearbox v2, and why?"
kc kiosk clean k1
```

`kc build` is resumable: run it again after an interruption and the warmup
continues where it stopped. The warmup is the expensive step (one model call per
folded chunk, roughly proportional to the history size); its cost is in the
manifest.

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
- Tested against connectome-host 0.21.0 (chronicle 0.5.1, context-manager
  0.24.2). Store compatibility follows those packages.

## Documentation

- [`docs/FORMAT.md`](docs/FORMAT.md): the message format, the `kc/1` tarball
  and manifest, the registry layout.
- [`docs/ADAPTERS.md`](docs/ADAPTERS.md): what each `--from` source reads and
  how it maps to messages.

## Development

```bash
bun test                                   # unit tests + mock-model e2e
KC_CONNECTOME_HOST=… bun test              # + build/kiosk/eval/serve-mcpl e2e (mock model, free)
KC_E2E_REAL=1 KC_CONNECTOME_HOST=… bun test tests/e2e.test.ts   # real API, haiku, a few cents
bun run typecheck
```

The e2e test runs a synthetic ~200-message history ("Acme widgets") through
every stage. `tests/no-leaks.test.ts` fails if the repository contains private
names, workspace ids or credential-shaped strings: fixtures must be synthetic.

Next steps: S3/HTTP registry backends, signed manifests, an incremental
`kc build --append` for a growing history, SSE streaming in `serve-http`.

## License

MIT, see [LICENSE](LICENSE).
