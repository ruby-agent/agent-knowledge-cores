// kc eval: ask the same questions to
//   A  a baseline agent (same model, empty memory, no KC)
//   B  a kiosk with folded memory only
//   C  a kiosk with history tools
// By default every question gets a FRESH instance per mode, so answers are
// independent and kiosks are pristine. Modes run in parallel.
//
// questions.yaml: {smoke?: bool, questions: [{id, q, expect?}]}  (expect is
// for the human grader and is never sent)
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findHost } from './connectome/host.ts';
import { ask, type AskResult } from './ipc.ts';
import { cleanKiosk, startKiosk } from './kiosk.ts';
import { baselineRecipe } from './recipes.ts';
import { readTarballManifest, resolveCore } from './registry.ts';
import { KC_HOME, moveToTrash } from './util.ts';

export interface Question { id: string; q: string; expect?: string }

export function loadQuestions(path: string): { smoke: boolean; questions: Question[] } {
  const spec = Bun.YAML.parse(readFileSync(path, 'utf8')) as any;
  const qs = spec?.questions;
  if (!Array.isArray(qs) || !qs.length) throw new Error(`${path}: needs a non-empty "questions" list`);
  for (const q of qs) if (!q?.id || !q?.q) throw new Error(`${path}: every question needs id and q`);
  return { smoke: Boolean(spec.smoke), questions: qs.map((q: any) => ({ id: String(q.id), q: String(q.q), expect: q.expect })) };
}

interface Instance { sock: string; stop(): Promise<void> }

async function startBaseline(tag: string, model: string, budget: number, tz: string, env?: Record<string, string>): Promise<Instance> {
  const host = findHost();
  const dir = join(KC_HOME(), 'run', `baseline-${tag}`);
  if (existsSync(dir)) moveToTrash(dir);
  mkdirSync(join(dir, 'data'), { recursive: true });
  mkdirSync(join(dir, 'cwd'), { recursive: true });
  writeFileSync(join(dir, 'baseline.json'), JSON.stringify(baselineRecipe({ model, budget, tz }), null, 2));
  const out = openSync(join(dir, 'out.log'), 'a');
  const child = spawn(process.execPath, [host.entry, join(dir, 'baseline.json'), '--headless'], {
    cwd: join(dir, 'cwd'), env: { ...process.env, ...env, DATA_DIR: join(dir, 'data'), THINKING_BINDING_PROBE: 'off' },
    detached: true, stdio: ['ignore', out, out],
  });
  child.unref();
  const sock = join(dir, 'data', 'ipc.sock');
  for (let i = 0; i < 240 && !existsSync(sock); i++) await Bun.sleep(250);
  const stop = async () => {
    try { process.kill(-child.pid!, 'SIGTERM'); } catch { /* gone */ }
    await Bun.sleep(500);
    try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* gone */ }
    moveToTrash(dir);
  };
  if (!existsSync(sock)) { await stop(); throw new Error('baseline did not open its socket'); }
  return { sock, stop };
}

export interface EvalOpts {
  questions: string;
  core: string;
  modes?: string[];
  out?: string;
  shared?: boolean;
  limit?: number;
  timeoutMs?: number;
  env?: Record<string, string>;
}

export async function runEval(o: EvalOpts): Promise<{ out: string; rows: any[] }> {
  const { smoke, questions } = loadQuestions(o.questions);
  const qs = o.limit ? questions.slice(0, o.limit) : questions;
  const tarball = resolve(await resolveCore(o.core));
  const m = readTarballManifest(tarball);
  const modes = o.modes ?? ['A', 'B', 'C'];
  const tag = `${Date.now().toString(36)}`;
  const out = resolve(o.out ?? join('kc-eval', `${smoke ? 'smoke-' : ''}${m.name}-${tag}`));
  mkdirSync(out, { recursive: true });
  const rows: any[] = [];

  const make = async (mode: string, i: number): Promise<Instance> => {
    if (mode === 'A') return startBaseline(`${tag}-${i}`, m.build.model, m.build.context_budget_tokens, m.time_window.timezone, o.env);
    const id = `ev-${tag}-${mode}-${i}`;
    const k = await startKiosk(tarball, { id, mode: mode === 'B' ? 'folded' : 'history', env: o.env });
    return { sock: k.sock, stop: async () => { await cleanKiosk(id); } };
  };

  const runMode = async (mode: string) => {
    let inst: Instance | undefined;
    try {
      for (let i = 0; i < qs.length; i++) {
        const q = qs[i]!;
        let startup = 0;
        if (!inst || !o.shared) {
          await inst?.stop();
          const t = Date.now();
          inst = await make(mode, i);
          startup = (Date.now() - t) / 1000;
        }
        let r: Partial<AskResult> = {};
        let error: string | null = null;
        try { r = await ask(inst.sock, q.q, o.timeoutMs ?? 600_000); } catch (e) { error = String(e); }
        const row = {
          id: q.id, mode, question: q.q, expect: q.expect ?? null, answer: r.answer ?? null,
          latency_s: r.latency_s ?? null, startup_s: Math.round(startup * 100) / 100, rounds: r.rounds ?? 0,
          tokens: r.tokens ?? null, tool_calls: r.tool_calls ?? [], cost_usd_est: o.shared ? null : r.process_cost_total_usd ?? null,
          error, ts: new Date().toISOString(),
        };
        rows.push(row);
        appendFileSync(join(out, 'results.jsonl'), JSON.stringify(row) + '\n');
        console.error(`[${mode}] ${q.id} ${row.latency_s}s tools=${row.tool_calls.length} ${error ? 'ERROR ' + error : ''} :: ${JSON.stringify((row.answer ?? '').slice(0, 100))}`);
      }
    } finally {
      await inst?.stop();
    }
  };
  await Promise.all(modes.map(runMode));
  writeFileSync(join(out, 'results.md'), renderMarkdown(rows, qs, modes, smoke, `${m.name}@${m.version}`));
  return { out, rows };
}

export function renderMarkdown(rows: any[], qs: Question[], modes: string[], smoke: boolean, core: string): string {
  const by = new Map(rows.map((r) => [`${r.id}/${r.mode}`, r]));
  const L = [`# KC eval: ${core}${smoke ? ' (SMOKE)' : ''}`, '', 'A = baseline (no KC), B = kiosk folded memory only, C = kiosk + history tools.', ''];
  const tot: Record<string, { n: number; lat: number; inp: number; out: number; cr: number; cw: number; usd: number }> = {};
  for (const m of modes) tot[m] = { n: 0, lat: 0, inp: 0, out: 0, cr: 0, cw: 0, usd: 0 };
  for (const q of qs) {
    L.push(`## ${q.id}: ${q.q}`, '');
    if (q.expect) L.push(`*expected:* ${q.expect}`, '');
    for (const m of modes) {
      const r = by.get(`${q.id}/${m}`);
      if (!r) continue;
      const tk = r.tokens ?? {};
      const t = tot[m]!;
      t.n++; t.lat += r.latency_s ?? 0; t.inp += tk.input ?? 0; t.out += tk.output ?? 0; t.cr += tk.cacheRead ?? 0; t.cw += tk.cacheCreation ?? 0; t.usd += r.cost_usd_est ?? 0;
      const tools = r.tool_calls.map((c: any) => `${c.tool}(${JSON.stringify(c.input ?? {}).slice(0, 60)})`).join(', ') || '-';
      L.push(`**${m}**: ${r.latency_s}s, in ${tk.input ?? '?'} / out ${tk.output ?? '?'} / cache r ${tk.cacheRead ?? '?'} w ${tk.cacheCreation ?? '?'}, tools: ${tools}`, '');
      L.push('> ' + String(r.answer ?? `(no answer; error ${r.error})`).replace(/\n/g, '\n> '), '');
    }
  }
  L.push('## Totals', '', '| mode | n | mean latency s | input | output | cache read | cache write | est. USD |', '|---|---|---|---|---|---|---|---|');
  for (const m of modes) {
    const t = tot[m]!;
    if (t.n) L.push(`| ${m} | ${t.n} | ${(t.lat / t.n).toFixed(1)} | ${t.inp} | ${t.out} | ${t.cr} | ${t.cw} | ${t.usd.toFixed(3)} |`);
  }
  return L.join('\n') + '\n';
}
