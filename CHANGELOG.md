# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/). Manifest schema changes are listed
with their `schema_version` (see `docs/manifest.md`).

## [Unreleased]

## [0.1.0] - 2026-12-06

First release.

### Added
- `kc extract` with adapters for connectome stores, Claude Code transcripts,
  claude.ai exports, Hermes `state.db` and plain JSONL, into one message format.
- `kc select`: turn segmentation with lexical rules or a cheap model
  (batched, cached, costed); always writes `dropped.jsonl` and a report.
- `kc scrub`: regex redaction of known secret shapes (placeholder-aware) and an
  optional model review that flags residual secrets and personal data.
- `kc build`: import into a fresh Chronicle store without model calls, warmup
  to convergence through connectome-host (resumable), then pack.
- `kc pack`: deterministic `.tar.zst` in format `kc/1` with `manifest.yaml`
  (**`schema_version: 1`**), `store.sha256` and a usage-only call log.
- Kiosks (`kc kiosk`, `kc ask`): private, hash-verified, disposable copies run
  by `connectome-host --headless`; start, stop, reset, clean, check.
- `kc serve-mcpl` (attach a core to a connectome agent: system stub + `kc_ask`)
  and `kc serve-http` (`kc_ask` as MCP over Streamable HTTP).
- Local file registry (`kc publish`, `kc ls`, `kc get`, `name@version`) behind a
  backend interface; S3/HTTP backends are stubs.
- `kc eval`: baseline vs folded kiosk vs kiosk with history tools.
- Docs: README, `docs/FORMAT.md`, `docs/manifest.md`, `docs/ADAPTERS.md`,
  `docs/security.md`. Synthetic example generator `examples/make-acme.ts`.
- Tests runnable with one command (`bun test`), including a no-leaks check and
  an end-to-end run against a mock model API; CI workflow without secrets.

### Compatibility
- connectome-host **0.21.0** (optional peer dependency, tested version),
  `@animalabs/chronicle` 0.5.1, `@animalabs/context-manager` 0.24.2.
