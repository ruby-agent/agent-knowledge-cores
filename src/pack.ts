// kc pack: build dir -> <name>-<version>.tar.zst (+ .sha256, + manifest copy).
//
// Deterministic: the same build dir always gives byte-identical tarballs
// (sorted entries, fixed mtime/owner/mode, single-threaded zstd, no pack-time
// timestamps anywhere in the content).
import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { KC_FORMAT, SCHEMA_VERSION, type Manifest, manifestYaml, validateManifest } from './manifest.ts';
import { duBytes, listFiles, moveToTrash, sha256, sha256File } from './util.ts';
import { priceFor } from './llm.ts';

export interface BuildState {
  name: string;
  version: string;
  topic: string;
  agent_name: string;
  model: string;
  budget: number;
  tz: string;
  adapter: string;
  privacy: Manifest['privacy'];
  input: { sha256: string; records: number; from: string | null; to: string | null };
  import?: { session_id: string; messages: number };
  warmup?: { skipped: boolean; converged: boolean; wall_seconds: number; calls: number; final?: Record<string, any> };
  connectome?: Record<string, string>;
}

export const readState = (dir: string): BuildState => JSON.parse(readFileSync(join(dir, 'build.json'), 'utf8'));
export const writeState = (dir: string, s: BuildState) => writeFileSync(join(dir, 'build.json'), JSON.stringify(s, null, 1) + '\n');

/** Usage per call from connectome-host llm-calls logs (no prompts, no completions). */
export function usageRows(logDir: string): any[] {
  if (!existsSync(logDir)) return [];
  const rows: any[] = [];
  for (const f of readdirSync(logDir).filter((x) => x.startsWith('llm-calls') && x.endsWith('.jsonl')).sort()) {
    for (const l of readFileSync(join(logDir, f), 'utf8').split('\n')) {
      if (!l.trim()) continue;
      let r: any;
      try { r = JSON.parse(l); } catch { continue; }
      if (r.type !== 'call') continue;
      rows.push({ ts: r.timestamp, kind: r.kind, durationMs: r.durationMs, model: r.rawResponse?.model ?? null, usage: r.rawResponse?.usage ?? null });
    }
  }
  return rows;
}

export function summarizeUsage(rows: any[], fallbackModel: string) {
  const t = { input: 0, output: 0, cache_write_1h: 0, cache_write_5m: 0, cache_read: 0 };
  let errors = 0;
  let usd = 0;
  for (const r of rows) {
    const u = r.usage;
    if (!u) { errors++; continue; }
    const cc = u.cache_creation ?? {};
    const w1 = cc.ephemeral_1h_input_tokens ?? (Object.keys(cc).length ? 0 : u.cache_creation_input_tokens ?? 0);
    const w5 = cc.ephemeral_5m_input_tokens ?? 0;
    const read = u.cache_read_input_tokens ?? 0;
    t.input += u.input_tokens ?? 0;
    t.output += u.output_tokens ?? 0;
    t.cache_write_1h += w1;
    t.cache_write_5m += w5;
    t.cache_read += read;
    const [pin, pout] = priceFor(r.model ?? fallbackModel, (u.input_tokens ?? 0) + w1 + w5 + read);
    usd += ((u.input_tokens ?? 0) * pin + (u.output_tokens ?? 0) * pout + w1 * pin * 2 + w5 * pin * 1.25 + read * pin * 0.1) / 1e6;
  }
  return { calls: rows.length, errors, tokens: t, est_cost_usd: Math.round(usd * 1000) / 1000 };
}

function readJsonIf(p: string): any {
  return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null;
}

export interface PackResult {
  tarball: string;
  sha256: string;
  manifest: Manifest;
  manifestPath: string;
}

export function pack(buildDir: string, o: { outDir?: string; noRaw?: boolean } = {}): PackResult {
  const st = readState(buildDir);
  if (!st.import) throw new Error(`${buildDir}: nothing imported yet (run kc build first)`);
  const data = join(buildDir, 'data');
  if (existsSync(join(data, 'sessions', st.import.session_id, 'LOCK'))) {
    // an empty LOCK file is left behind on close; an open store holds an OS lock on it
    const r = spawnSync('fuser', [join(data, 'sessions', st.import.session_id, 'LOCK')], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) throw new Error('the store is open in another process (warmup still running?); refusing to pack');
  }
  const pkgRoot = join(buildDir, 'pkg');
  moveToTrash(pkgRoot);
  const stage = join(pkgRoot, st.name);
  mkdirSync(join(stage, 'store', 'data'), { recursive: true });

  // store: only what a host needs
  copyFileSync(join(data, 'sessions.json'), join(stage, 'store', 'data', 'sessions.json'));
  cpSync(join(data, 'sessions'), join(stage, 'store', 'data', 'sessions'), {
    recursive: true,
    filter: (src) => basename(src) !== 'LOCK',
  });
  const storeFiles = listFiles(join(stage, 'store')).map((f) => join('store', f));
  const sums = storeFiles.map((f) => `${sha256File(join(stage, f))}  ${f}`).join('\n') + '\n';
  writeFileSync(join(stage, 'store.sha256'), sums);

  mkdirSync(join(stage, 'recipes'));
  for (const f of readdirSync(join(buildDir, 'recipes')).sort()) copyFileSync(join(buildDir, 'recipes', f), join(stage, 'recipes', f));

  const selectReport = readJsonIf(join(buildDir, 'input', 'select_report.json'));
  const scrubReport = readJsonIf(join(buildDir, 'input', 'scrub_report.json'));
  if (!o.noRaw) {
    mkdirSync(join(stage, 'raw'));
    copyFileSync(join(buildDir, 'input', 'messages.jsonl'), join(stage, 'raw', 'messages.jsonl'));
    if (selectReport) copyFileSync(join(buildDir, 'input', 'select_report.json'), join(stage, 'raw', 'select_report.json'));
    if (scrubReport) copyFileSync(join(buildDir, 'input', 'scrub_report.json'), join(stage, 'raw', 'scrub_report.json'));
  }

  const rows = usageRows(join(buildDir, 'logs'));
  const usage = summarizeUsage(rows, st.model);
  mkdirSync(join(stage, 'build'));
  writeFileSync(join(stage, 'build', 'llm-usage.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
  const prog = join(buildDir, 'logs', 'warmup-progress.jsonl');
  if (existsSync(prog)) copyFileSync(prog, join(stage, 'build', 'warmup-progress.jsonl'));

  const f = st.warmup?.final ?? {};
  const contents = ['manifest.yaml', 'store.sha256', 'store/', 'recipes/', 'build/', ...(o.noRaw ? [] : ['raw/'])];
  const m: Manifest = {
    schema_version: SCHEMA_VERSION,
    kc_format: KC_FORMAT,
    name: st.name,
    version: st.version,
    topic: st.topic,
    time_window: { from: st.input.from, to: st.input.to, timezone: st.tz },
    privacy: st.privacy,
    source: {
      adapter: st.adapter,
      input_sha256: st.input.sha256,
      records: st.input.records,
      select: selectReport
        ? Object.fromEntries(Object.entries(selectReport).filter(([k]) => !['dropped_records_by_trigger_channel', 'rules'].includes(k)))
        : null,
    },
    scrub: {
      stage1: scrubReport?.stage1 ? { total: scrubReport.stage1.total, by_rule: scrubReport.stage1.by_rule, records_changed: scrubReport.records_changed } : null,
      stage2: scrubReport?.stage2 ? { model: scrubReport.stage2.model, reviewed_records: scrubReport.stage2.reviewed_records, flagged: scrubReport.stage2.flagged.length } : null,
    },
    build: {
      tool: 'knowledge-core kc',
      connectome: st.connectome ?? {},
      model: st.model,
      agent_name: st.agent_name,
      context_budget_tokens: st.budget,
      warmup: {
        skipped: st.warmup?.skipped ?? true,
        converged: st.warmup?.converged ?? false,
        wall_seconds: st.warmup?.wall_seconds ?? 0,
        llm_calls: usage.calls,
        llm_errors: usage.errors,
        tokens: usage.tokens,
        est_cost_usd: usage.est_cost_usd,
        ...(f.totalChunks !== undefined ? { chunks: f.totalChunks, chunks_compressed: f.chunksCompressed, summaries: f.summaryCounts } : {}),
      },
    },
    store: {
      session_id: st.import.session_id,
      namespace: `agents/${st.agent_name}`,
      messages: st.import.messages,
      bytes: duBytes(join(stage, 'store')),
      tree_sha256: sha256(sums),
    },
    contents,
    how_to_ask: {
      kiosk: `kc kiosk ${st.name}-${st.version}.tar.zst --id k1   # or: kc kiosk ${st.name}@${st.version}`,
      ask: 'kc ask k1 "question"',
      attach: `kc serve-mcpl --core ${st.name}@${st.version}   # as an MCPL server in a connectome recipe`,
      contract: 'answers only from the core, cites timestamp + record id, says "not in this core" when absent',
    },
  };
  const errs = validateManifest(m);
  if (errs.length) throw new Error(`internal: manifest invalid: ${errs.join('; ')}`);
  const yaml = manifestYaml(m);
  writeFileSync(join(stage, 'manifest.yaml'), yaml);

  const outDir = o.outDir ?? join(buildDir, 'dist');
  mkdirSync(outDir, { recursive: true });
  const base = `${st.name}-${st.version}`;
  const tarball = join(outDir, `${base}.tar.zst`);
  const mtime = st.input.to ? `@${Math.floor(Date.parse(st.input.to) / 1000)}` : '@0';
  const r = spawnSync('tar', [
    '--sort=name', `--mtime=${mtime}`, '--owner=0', '--group=0', '--numeric-owner',
    '--mode=u+rwX,go-rwx', '--format=gnu', '-C', pkgRoot,
    '-I', 'zstd -q -19 -T1', '-cf', tarball, st.name,
  ], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
  const sha = sha256File(tarball);
  writeFileSync(`${tarball}.sha256`, `${sha}  ${basename(tarball)}\n`);
  const manifestPath = join(outDir, `${base}.manifest.yaml`);
  writeFileSync(manifestPath, yaml);
  return { tarball, sha256: sha, manifest: m, manifestPath };
}
