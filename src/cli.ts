#!/usr/bin/env bun
// kc: the Knowledge Core toolkit. One entrypoint; see `kc help`.
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { extract, SOURCES } from './adapters/index.ts';
import { inWindow, readMessages, sortByTs, writeJson, writeJsonl } from './format.ts';
import { assemble, lexicalDecider, modelDecisions, segmentTurns, type SelectConfig } from './select.ts';
import { scrubStage1, scrubStage2 } from './scrub.ts';
import { CostMeter, createLlm, resolveModel } from './llm.ts';
import { KcError } from './util.ts';

const HELP = `kc: build, package, share and query Knowledge Cores (connectome-compatible)

Pipeline
  kc extract --from <${SOURCES.join('|')}> <path> [--from-ts ISO] [--to-ts ISO]
             [--session ID] [--agent NAME] -o messages.jsonl
  kc select  --topic "<text>" -i messages.jsonl -o kept.jsonl
             [--mode lexical|model] [--keywords a,b] [--weak-keywords c,d] [--channels x,y]
             [--min-score 6] [--noise-trigger REGEX] [--drop-single REGEX] [--config select.yaml]
             [--model haiku|sonnet] [--cache FILE]
  kc scrub   -i kept.jsonl -o clean.jsonl [--pii] [--review] [--model haiku]
  kc build   -i clean.jsonl --name <n> --topic "<t>" [--version 0.1.0] [--model sonnet]
             [--budget 60000] [--out DIR] [--agent-name KC] [--tz UTC] [--max-calls N]
             [--no-warmup] [--no-raw] [--privacy private|team|public] [--owners a,b] [--notes TEXT]
  kc pack    <build-dir> [--out DIR] [--no-raw]

Sharing
  kc publish <tarball> [--registry URL]          kc ls [name] [--registry URL]
  kc get <name@version> [-o DIR] [--registry URL]
  kc kiosk <tarball|name@version> [--mode history|folded] [--id ID]
  kc kiosk stop|reset|clean|check <id>           kc kiosk ls
  kc ask <id> "<question>" [--json]
  kc serve-mcpl --core <tarball|name@version> [--id ID] [--fresh-per-ask]
  kc serve-http --core <tarball|name@version> [--port 8765] [--host 127.0.0.1]
  kc eval -q questions.yaml --core <ref> [--modes A,B,C] [--out DIR] [--shared] [--limit N]

Environment
  ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN   model credentials; ANTHROPIC_BASE_URL optional
  KC_CONNECTOME_HOST    path of an installed @animalabs/connectome-host (build warmup, kiosks)
  KC_HOME (~/.kc)       kiosks run in $KC_HOME/run, trash in $KC_HOME/trash
  KC_REGISTRY           default registry (path or file://, s3:// and http(s):// are stubs)
`;

type Args = { _: string[]; [k: string]: string | boolean | string[] };

const BOOL = new Set(['pii', 'review', 'no-warmup', 'no-raw', 'json', 'shared', 'fresh-per-ask', 'help']);

export function parseArgs(argv: string[]): Args {
  const a: Args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const x = argv[i]!;
    if (x === '-o') a.o = argv[++i]!;
    else if (x === '-i') a.i = argv[++i]!;
    else if (x === '-q') a.q = argv[++i]!;
    else if (x === '-h') a.help = true;
    else if (x.startsWith('--')) {
      const [k, v] = x.slice(2).split('=', 2) as [string, string | undefined];
      if (v !== undefined) a[k] = v;
      else if (BOOL.has(k)) a[k] = true;
      else {
        const nxt = argv[i + 1];
        if (nxt === undefined || nxt.startsWith('--')) throw new KcError(`--${k} needs a value`);
        a[k] = nxt;
        i++;
      }
    } else a._.push(x);
  }
  return a;
}

const str = (a: Args, k: string): string | undefined => (typeof a[k] === 'string' ? (a[k] as string) : undefined);
const need = (a: Args, k: string, label = `--${k}`): string => str(a, k) ?? (() => { throw new KcError(`${label} is required`); })();
const list = (a: Args, k: string): string[] => (str(a, k) ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const num = (a: Args, k: string): number | undefined => (str(a, k) !== undefined ? Number(str(a, k)) : undefined);
const sibling = (out: string, name: string) => join(dirname(resolve(out)), name);

async function cmdExtract(a: Args) {
  const from = need(a, 'from');
  const path = a._[1] ?? (() => { throw new KcError('kc extract: <path> is required'); })();
  const out = need(a, 'o', '-o');
  let msgs = await extract(from, path, { session: str(a, 'session'), agent: str(a, 'agent') });
  msgs = inWindow(sortByTs(msgs), str(a, 'from-ts'), str(a, 'to-ts'));
  writeJsonl(out, msgs);
  const rep = { adapter: from, source: basename(path), records: msgs.length, first_ts: msgs[0]?.ts ?? null, last_ts: msgs.at(-1)?.ts ?? null, window: { from: str(a, 'from-ts') ?? null, to: str(a, 'to-ts') ?? null } };
  writeJson(sibling(out, 'extract_report.json'), rep);
  console.log(JSON.stringify(rep));
}

function selectConfig(a: Args): SelectConfig {
  const file = str(a, 'config') ? (Bun.YAML.parse(readFileSync(str(a, 'config')!, 'utf8')) as any) : {};
  return {
    topic: need(a, 'topic'),
    strong: list(a, 'keywords').length ? list(a, 'keywords') : file.keywords?.strong ?? file.keywords ?? [],
    weak: list(a, 'weak-keywords').length ? list(a, 'weak-keywords') : file.keywords?.weak ?? [],
    channels: list(a, 'channels').length ? list(a, 'channels') : file.channels ?? [],
    minScore: num(a, 'min-score') ?? file.min_score ?? 6,
    noiseTrigger: str(a, 'noise-trigger') ?? file.noise_trigger,
    noiseMinStrong: num(a, 'noise-min-strong') ?? file.noise_min_strong ?? 2,
    dropSingle: str(a, 'drop-single') ?? file.drop_single,
  };
}

async function cmdSelect(a: Args) {
  const input = need(a, 'i', '-i');
  const out = need(a, 'o', '-o');
  const cfg = selectConfig(a);
  const mode = str(a, 'mode') ?? (str(a, 'model') ? 'model' : 'lexical');
  const msgs = readMessages(input);
  const turns = segmentTurns(msgs);
  let decisions;
  let meta: Record<string, unknown> = { mode, topic: cfg.topic };
  if (mode === 'lexical') {
    const d = lexicalDecider(cfg);
    decisions = turns.map(d);
    meta.rules = { strong_w3: cfg.strong, weak_w1: cfg.weak, channels: cfg.channels, min_score: cfg.minScore, noise_trigger: cfg.noiseTrigger ?? null, noise_min_strong: cfg.noiseMinStrong, drop_single: cfg.dropSingle ?? null };
  } else if (mode === 'model') {
    const model = resolveModel(str(a, 'model'), 'haiku');
    const meter = new CostMeter();
    const llm = createLlm({ meter, logPath: sibling(out, 'select_llm_calls.jsonl') });
    decisions = await modelDecisions(turns, { llm, model, topic: cfg.topic, meter, cachePath: str(a, 'cache') ?? sibling(out, 'select_cache.jsonl') });
    meta = { ...meta, model, cost: meter.toJSON() };
  } else throw new KcError('--mode must be lexical|model');
  const r = assemble(turns, decisions, meta);
  writeJsonl(out, r.kept);
  writeJsonl(sibling(out, 'dropped.jsonl'), r.dropped);
  writeJson(sibling(out, 'select_report.json'), r.report);
  const { records_by_reason, dropped_records_by_trigger_channel, rules, ...short } = r.report as any;
  console.log(JSON.stringify(short));
  if (short.unlabeled_turns) console.error(`select: ${short.unlabeled_turns} turns were kept unlabeled because their model batch failed; rerun to retry them (labels are cached)`);
}

async function cmdScrub(a: Args) {
  const input = need(a, 'i', '-i');
  const out = need(a, 'o', '-o');
  const msgs = readMessages(input);
  const r = scrubStage1(msgs, { pii: Boolean(a.pii) });
  if (a.review) {
    const model = resolveModel(str(a, 'model'), 'haiku');
    const meter = new CostMeter();
    const llm = createLlm({ meter, logPath: sibling(out, 'scrub_llm_calls.jsonl') });
    const flagged = await scrubStage2(r.clean, { llm, model, meter });
    r.report.stage2 = { model, reviewed_records: r.clean.length, flagged, cost: meter.toJSON() };
  }
  writeJsonl(out, r.clean);
  writeJson(sibling(out, 'scrub_report.json'), r.report);
  console.log(JSON.stringify({ records: r.report.records, records_changed: r.report.records_changed, redacted: r.report.stage1.total, by_rule: r.report.stage1.by_rule, flagged_for_review: r.report.stage2?.flagged.length ?? null }));
  if (r.report.stage2?.flagged.length) console.error(`scrub: ${r.report.stage2.flagged.length} records flagged for human review, see scrub_report.json (stage2.flagged)`);
}

async function cmdBuild(a: Args) {
  const { build } = await import('./build.ts');
  const r = await build({
    input: need(a, 'i', '-i'), name: need(a, 'name'), topic: need(a, 'topic'), version: str(a, 'version'),
    model: str(a, 'model'), budget: num(a, 'budget'), out: str(a, 'out'), agentName: str(a, 'agent-name'), tz: str(a, 'tz'),
    privacy: str(a, 'privacy') as any, owners: str(a, 'owners') !== undefined ? list(a, 'owners') : undefined, notes: str(a, 'notes'),
    maxCalls: num(a, 'max-calls'), noWarmup: Boolean(a['no-warmup']), noRaw: Boolean(a['no-raw']), dist: str(a, 'dist'),
  });
  console.log(JSON.stringify({ build_dir: r.buildDir, tarball: r.packed.tarball, sha256: r.packed.sha256, converged: r.packed.manifest.build.warmup.converged, llm_calls: r.packed.manifest.build.warmup.llm_calls, est_cost_usd: r.packed.manifest.build.warmup.est_cost_usd }));
}

async function cmdPack(a: Args) {
  const { pack } = await import('./pack.ts');
  const dir = a._[1] ?? (() => { throw new KcError('kc pack <build-dir>'); })();
  const r = pack(dir, { outDir: str(a, 'out'), noRaw: Boolean(a['no-raw']) });
  console.log(JSON.stringify({ tarball: r.tarball, sha256: r.sha256, manifest: r.manifestPath }));
}

async function cmdRegistry(cmd: string, a: Args) {
  const { openRegistry, readTarballManifest, resolveCore } = await import('./registry.ts');
  const reg = openRegistry(str(a, 'registry'));
  if (cmd === 'publish') {
    const t = a._[1] ?? (() => { throw new KcError('kc publish <tarball>'); })();
    const e = await reg.publish(t, readTarballManifest(t));
    console.log(JSON.stringify({ published: `${e.name}@${e.version}`, registry: reg.url, sha256: e.sha256 }));
  } else if (cmd === 'ls') {
    const es = await reg.list(a._[1]);
    for (const e of es) console.log(`${e.name}@${e.version}\t${e.privacy}\t${(e.bytes / 1e6).toFixed(1)} MB\t${e.sha256.slice(0, 12)}\t${e.topic.slice(0, 70)}`);
    if (!es.length) console.error(`(registry ${reg.url} is empty)`);
  } else if (cmd === 'get') {
    const ref = a._[1] ?? (() => { throw new KcError('kc get <name@version>'); })();
    const p = await resolveCore(ref, reg);
    const outDir = str(a, 'o');
    if (outDir) {
      const { copyFileSync, mkdirSync } = await import('node:fs');
      mkdirSync(outDir, { recursive: true });
      const m = readTarballManifest(p);
      const dst = join(outDir, `${m.name}-${m.version}.tar.zst`);
      copyFileSync(p, dst);
      console.log(dst);
    } else console.log(p);
  }
}

async function cmdKiosk(a: Args) {
  const k = await import('./kiosk.ts');
  const sub = a._[1];
  if (!sub) throw new KcError('kc kiosk <tarball|name@version> | stop|reset|clean|check <id> | ls');
  if (sub === 'ls') {
    for (const x of k.listKiosks()) console.log(`${x.id}\t${x.running ? 'running' : 'stopped'}\t${x.mode}\t${x.tarball}`);
    return;
  }
  if (['stop', 'reset', 'clean', 'check'].includes(sub)) {
    const id = a._[2] ?? (() => { throw new KcError(`kc kiosk ${sub} <id>`); })();
    if (sub === 'stop') { await k.stopKiosk(id); console.log(`kiosk ${id} stopped`); }
    if (sub === 'clean') { const t = await k.cleanKiosk(id); console.log(`kiosk ${id} cleaned${t ? ` (moved to ${t})` : ''}`); }
    if (sub === 'reset') { const i = await k.resetKiosk(id); console.log(i.sock); }
    if (sub === 'check') {
      const r = k.checkKiosk(id);
      console.log(r.pristine ? `kiosk ${id}: PRISTINE` : `kiosk ${id}: CHANGED\n  ${r.problems.join('\n  ')}`);
      if (!r.pristine) process.exitCode = 1;
    }
    return;
  }
  const i = await k.startKiosk(sub, { id: str(a, 'id'), mode: (str(a, 'mode') as any) ?? 'history' });
  console.error(`kiosk ${i.id} up: ${i.manifest.name}@${i.manifest.version} (${i.mode}), ask with: kc ask ${i.id} "question"`);
  console.log(i.sock);
}

async function cmdAsk(a: Args) {
  const { ask } = await import('./ipc.ts');
  const { kioskSock } = await import('./kiosk.ts');
  const id = a._[1];
  const q = a._.slice(2).join(' ');
  if (!id || !q) throw new KcError('kc ask <id> "<question>"');
  const sock = id.includes('/') ? id : kioskSock(id);
  if (!existsSync(sock)) throw new KcError(`no kiosk socket ${sock} (is kiosk "${id}" running?)`);
  const r = await ask(sock, q);
  if (a.json) console.log(JSON.stringify(r, null, 1));
  else {
    console.log(r.answer ?? '(no answer)');
    console.error(`[${r.latency_s}s, ${r.rounds} rounds, tools: ${r.tool_calls.map((t) => t.tool).join(', ') || '-'}]`);
  }
}

async function cmdEval(a: Args) {
  const { runEval } = await import('./eval.ts');
  const r = await runEval({
    questions: need(a, 'q', '-q'), core: need(a, 'core'), modes: str(a, 'modes') ? list(a, 'modes') : undefined,
    out: str(a, 'out'), shared: Boolean(a.shared), limit: num(a, 'limit'),
  });
  console.log(join(r.out, 'results.md'));
}

export async function main(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  const cmd = a._[0];
  if (!cmd || a.help || cmd === 'help') { console.log(HELP); return 0; }
  switch (cmd) {
    case 'extract': await cmdExtract(a); break;
    case 'select': await cmdSelect(a); break;
    case 'scrub': await cmdScrub(a); break;
    case 'build': await cmdBuild(a); break;
    case 'pack': await cmdPack(a); break;
    case 'publish': case 'ls': case 'get': await cmdRegistry(cmd, a); break;
    case 'registry': await cmdRegistry(a._[1] ?? 'ls', { ...a, _: a._.slice(1) }); break;
    case 'kiosk': await cmdKiosk(a); break;
    case 'ask': await cmdAsk(a); break;
    case 'serve-mcpl': { const { serveMcpl } = await import('./mcpl.ts'); await serveMcpl({ core: need(a, 'core'), id: str(a, 'id'), freshPerAsk: Boolean(a['fresh-per-ask']) }); break; }
    case 'serve-http': { const { serveHttp } = await import('./http.ts'); await serveHttp({ core: need(a, 'core'), port: num(a, 'port'), host: str(a, 'host'), id: str(a, 'id') }); break; }
    case 'eval': await cmdEval(a); break;
    default: throw new KcError(`unknown command "${cmd}"; see kc help`);
  }
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (e) => {
      console.error(e instanceof KcError ? `kc: ${e.message}` : e);
      process.exitCode = e instanceof KcError ? 2 : 1;
    },
  );
}
