# Security and privacy

> **A core is memory. Review its contents before publishing a core.**

A Knowledge Core contains the scrubbed messages it was built from (in
`raw/messages.jsonl` and inside the Chronicle store) and model-written
recollections of them. A kiosk will answer questions about anything in it. Treat
a core exactly like the history it came from.

## What `kc scrub` removes

### Stage 1: regex rules (always on)

A match is replaced by `[REDACTED:<rule>]`. For the rules marked *value*, only
the secret part is replaced and the key / user / host stay readable.

| rule | what it matches |
|---|---|
| `pem_private_key` | `-----BEGIN … PRIVATE KEY-----` blocks (to the END line, or end of text) |
| `jwt` | three base64url segments starting `eyJ…` |
| `aws_access_key_id` | `AKIA`/`ASIA`/`AGPA`/`AIDA`/`AROA` + 16 chars |
| `aws_secret_access_key` (value) | the 40-char value after `aws_secret_access_key =` |
| `anthropic_key` | `sk-ant-…` |
| `openai_key` | `sk-…`, `sk-proj-…`, `sk-svcacct-…` (32+ chars) |
| `github_token` | `ghp_/gho_/ghu_/ghs_/ghr_…`, `github_pat_…` |
| `gitlab_token` | `glpat-…` |
| `slack_token` | `xoxa-/xoxb-/xoxp-/xoxo-/xoxs-/xoxr-/xoxe-…` |
| `slack_webhook` | `https://hooks.slack.com/services/…` |
| `google_api_key` | `AIza` + 35 chars |
| `stripe_key` | `sk_/rk_/pk_` + `live_`/`test_` keys |
| `telegram_bot_token` | `<8-10 digits>:AA<33 chars>` |
| `npm_token` | `npm_` + 36 chars |
| `url_credentials` (value) | the password in `scheme://user:password@host` |
| `url_token_param` (value) | 16+ char values of `token`, `access_token`, `t`, `sig`, `signature`, `key`, `api_key`, `X-Amz-Signature`, … query parameters |
| `bearer_token` (value) | `Bearer <20+ chars>` |
| `key_value_secret` (value) | values of `password`, `passwd`, `pwd`, `passphrase`, `secret`, `client_secret`, `api_key`, `access_token`, `auth_token`, `refresh_token`, `private_key`, `token` followed by `=` or `:` (6+ chars) |
| `email`, `phone` | only with `--pii` |

Values that are clearly not secrets are left alone: variables and templates
(`$VAR`, `${VAR}`, `$(cmd)`, `<token>`, `{{ x }}`), masks and earlier
redactions (`***`, `[REDACTED]`), ALLCAPS placeholders (`USER:PASSWORD@HOST`),
paths and literals such as `null`/`true`. The author field is scrubbed too.

### Stage 2: model review (`--review`, optional)

A cheap model reads the stage-1 output in batches and **flags** records that
still hold secrets (passwords in prose, tokens after a keyword in another
language, signed links, meeting PINs) or personal data of private persons. It
does **not** edit the text: flags go to `scrub_report.json` (`stage2.flagged`:
record id, kind, a description without the value) for a human to act on. The
model is told never to repeat a value, and its notes are masked again before
they are written.

### Reports

`scrub_report.json` never contains a secret value: examples are cut from the
already redacted text. The manifest carries only the counts.

## What is NOT guaranteed

- **Regexes only catch known shapes.** A password typed as a plain word, a
  token without a recognizable prefix, a secret split across lines or messages,
  base64-encoded or inside an image is not caught by stage 1.
- **The review is a model.** It can miss things and it can be wrong; it flags,
  it does not fix. Someone has to read the flags and edit the input (then
  rebuild).
- **Personal data is not removed by default.** `--pii` covers emails and phone
  numbers only; names, addresses, account ids, opinions about people and
  anything else personal stay unless you remove them.
- **Selection is not privacy.** `kc select` keeps whole turns about the topic;
  an on-topic turn can still contain off-topic private remarks.
- **Recollections paraphrase.** Warmup summaries are written from the scrubbed
  text, but a paraphrase of sensitive content is still sensitive.
- **`--no-raw` is not anonymization.** It leaves `raw/` out of the tarball, but
  the same messages are inside the Chronicle store, which the kiosk needs.
- **`privacy.level` is a label**, not access control. Whoever has the file has
  the core.
- **Kiosks call a model.** Questions and the relevant parts of the core are sent
  to the model provider configured in the environment.

## Before publishing a core

1. Read `select_report.json` and skim `kept.jsonl`: is anything here that
   should not be?
2. Run `kc scrub --review`, read every `stage2.flagged` item, fix the input,
   scrub again.
3. Set `--privacy` and `--owners` honestly.
4. Ask the kiosk the questions an outsider would ask ("what passwords / people /
   customers do you know about?") and read the answers.
5. Only then `kc publish` or hand out the file.

Reporting a security problem in `kc` itself: open a private advisory on the
repository rather than a public issue.
