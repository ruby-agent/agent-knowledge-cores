// kc build: clean.jsonl -> connectome store (import, no model) -> warmup to
// convergence (resumable) -> kc pack.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { readMessages } from './format.ts';
import { importToDataDir } from './connectome/store.ts';
import { findHost, hostPackageVersions, warmup } from './connectome/host.ts';
import { validateName, validateVersion, type PrivacyLevel, PRIVACY_LEVELS } from './manifest.ts';
import { type BuildState, pack, type PackResult, readState, writeState } from './pack.ts';
import { kioskFoldedRecipe, kioskRecipe } from './recipes.ts';
import { resolveModel } from './llm.ts';
import { sha256File } from './util.ts';

/** Versions of the MIT store packages knowledge-core itself writes with. */
function ownVersions(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const n of ['chronicle', 'context-manager']) {
    try { out[n] = JSON.parse(readFileSync(Bun.resolveSync(`@animalabs/${n}/package.json`, import.meta.dir), 'utf8')).version; } catch { /* absent */ }
  }
  return out;
}

export interface BuildOpts {
  input: string;
  name: string;
  topic: string;
  version?: string;
  model?: string;
  budget?: number;
  out?: string;
  agentName?: string;
  tz?: string;
  privacy?: PrivacyLevel;
  owners?: string[];
  notes?: string;
  maxCalls?: number;
  noWarmup?: boolean;
  noRaw?: boolean;
  dist?: string;
  log?: (s: string) => void;
}

export async function build(o: BuildOpts): Promise<{ buildDir: string; state: BuildState; packed: PackResult }> {
  const log = o.log ?? ((s: string) => console.error(s));
  validateName(o.name);
  const version = o.version ?? '0.1.0';
  validateVersion(version);
  const privacy = o.privacy ?? 'private';
  if (!PRIVACY_LEVELS.includes(privacy)) throw new Error(`--privacy must be one of ${PRIVACY_LEVELS.join('|')}`);
  const buildDir = resolve(o.out ?? join('kc-build', o.name));
  const inputSha = sha256File(o.input);
  const msgs = readMessages(o.input);
  if (!msgs.length) throw new Error(`${o.input}: no messages`);

  let st: BuildState;
  if (existsSync(join(buildDir, 'build.json'))) {
    st = readState(buildDir);
    if (st.input.sha256 !== inputSha) throw new Error(`${buildDir} was built from a different input; use a new --out (or move it away)`);
    if (st.name !== o.name) throw new Error(`${buildDir} holds KC "${st.name}", not "${o.name}"`);
    st.version = version;
    st.privacy = { level: privacy, owners: o.owners ?? st.privacy.owners, notes: o.notes ?? st.privacy.notes };
    const model = o.model ? resolveModel(o.model) : st.model;
    const budget = o.budget ?? st.budget;
    if (model !== st.model || budget !== st.budget) {
      // the strategy is part of the store's identity once folding has begun
      if ((st.warmup?.calls ?? 0) > 0) throw new Error(`${buildDir} was warmed with ${st.model}/${st.budget}; use a new --out to change model or budget`);
      st.model = model;
      st.budget = budget;
    }
    log(`resuming build in ${buildDir}`);
  } else {
    const inDir = dirname(resolve(o.input));
    const extractReport = join(inDir, 'extract_report.json');
    st = {
      name: o.name,
      version,
      topic: o.topic,
      agent_name: o.agentName ?? 'KC',
      model: resolveModel(o.model, 'sonnet'),
      budget: o.budget ?? 60_000,
      tz: o.tz ?? 'UTC',
      adapter: existsSync(extractReport) ? JSON.parse(readFileSync(extractReport, 'utf8')).adapter : 'jsonl',
      privacy: { level: privacy, owners: o.owners ?? [], notes: o.notes ?? '' },
      input: { sha256: inputSha, records: msgs.length, from: msgs[0]!.ts, to: msgs.at(-1)!.ts },
    };
    mkdirSync(join(buildDir, 'input'), { recursive: true });
    copyFileSync(o.input, join(buildDir, 'input', 'messages.jsonl'));
    for (const r of ['select_report.json', 'scrub_report.json', 'extract_report.json']) {
      if (existsSync(join(inDir, r))) copyFileSync(join(inDir, r), join(buildDir, 'input', r));
    }
  }
  mkdirSync(join(buildDir, 'recipes'), { recursive: true });
  const ro = { name: st.name, topic: st.topic, agentName: st.agent_name, model: st.model, budget: st.budget, tz: st.tz, window: { from: st.input.from!, to: st.input.to! } };
  writeFileSync(join(buildDir, 'recipes', 'kiosk.json'), JSON.stringify(kioskRecipe(ro), null, 2) + '\n');
  writeFileSync(join(buildDir, 'recipes', 'kiosk-folded.json'), JSON.stringify(kioskFoldedRecipe(ro), null, 2) + '\n');
  writeState(buildDir, st);

  if (!st.import) {
    const t = Date.now();
    const r = await importToDataDir({ dataDir: join(buildDir, 'data'), name: st.name, topic: st.topic, agentName: st.agent_name, messages: msgs, tz: st.tz });
    st.import = { session_id: r.sessionId, messages: r.messages };
    writeState(buildDir, st);
    log(`imported ${r.records} records as ${r.messages} messages into session ${r.sessionId} (${Date.now() - t} ms, no model calls)`);
  }

  if (o.noWarmup) {
    st.warmup = st.warmup ?? { skipped: true, converged: false, wall_seconds: 0, calls: 0 };
    st.connectome ??= ownVersions();
    log('warmup skipped (--no-warmup): until it is warmed, every kiosk must fold the history itself before it can answer; run kc build again without --no-warmup before sharing');
  } else if (!st.warmup?.converged) {
    const host = findHost();
    st.connectome = hostPackageVersions(host);
    mkdirSync(join(buildDir, 'logs'), { recursive: true });
    const t0 = Date.now();
    const r = await warmup({
      recipePath: join(buildDir, 'recipes', 'kiosk.json'),
      dataDir: join(buildDir, 'data'),
      sessionId: st.import.session_id,
      logPath: join(buildDir, 'logs', `llm-calls.warmup.${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`),
      progressPath: join(buildDir, 'logs', 'warmup-progress.jsonl'),
      maxCalls: o.maxCalls,
      log,
    });
    const prev = st.warmup;
    st.warmup = {
      skipped: false,
      converged: r.converged,
      wall_seconds: (prev?.wall_seconds ?? 0) + Math.round((Date.now() - t0) / 1000),
      calls: (prev?.calls ?? 0) + r.calls,
      final: r.final,
    };
    writeState(buildDir, st);
    log(`warmup ${r.converged ? 'converged' : 'stopped early (run kc build again to resume)'}: ${r.calls} calls this run`);
  }
  writeState(buildDir, st);
  const packed = pack(buildDir, { noRaw: o.noRaw, outDir: o.dist });
  return { buildDir, state: st, packed };
}
