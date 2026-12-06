// End to end: a ~200 message synthetic history ("Acme widgets") through every
// stage: extract -> select -> scrub -> build (import + warmup) -> pack ->
// publish -> kiosk -> ask -> reset -> eval -> serve-mcpl.
//
// Default: a local mock of the Anthropic API (tests/mock-anthropic.ts), no
// network, no cost. The build/kiosk half needs connectome-host
// (KC_CONNECTOME_HOST=<package dir>) and is skipped without it.
//
// KC_E2E_REAL=1: the same pipeline against the real API with haiku
// (ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN). Costs cents; see README.
import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hostAvailable } from '../src/connectome/host.ts';
import { readJsonl, writeJsonl } from '../src/format.ts';
import { ACME_TOPIC, acmeMessages, FAKE } from './fixtures/acme.ts';
import { startMockAnthropic, type MockServer } from './mock-anthropic.ts';

const REAL = process.env.KC_E2E_REAL === '1';
const HOST = hostAvailable();
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const T = 600_000;

let dir: string;
let mock: MockServer | undefined;
let env: Record<string, string>;
const log: string[] = [];

async function kc(args: string[], o: { input?: string; ok?: boolean } = {}): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([process.execPath, CLI, ...args], { env, stdout: 'pipe', stderr: 'pipe', stdin: o.input ? 'pipe' : 'ignore' });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  log.push(`$ kc ${args.join(' ')}\n${out}${err}`);
  if (o.ok !== false && code !== 0) throw new Error(`kc ${args.join(' ')} failed (${code}):\n${err.slice(-2000)}`);
  return { code, out, err };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kc-e2e-'));
  env = Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== undefined)) as Record<string, string>;
  env.KC_HOME = join(dir, 'h');
  env.KC_REGISTRY = join(dir, 'registry');
  if (!REAL) {
    mock = startMockAnthropic();
    env.ANTHROPIC_BASE_URL = mock.url;
    env.ANTHROPIC_API_KEY = 'mock-key';
    delete env.ANTHROPIC_AUTH_TOKEN;
  }
  mkdirSync(join(dir, 'w'), { recursive: true });
  writeJsonl(join(dir, 'raw.jsonl'), acmeMessages());
  writeFileSync(join(dir, 'questions.yaml'), Bun.YAML.stringify({
    questions: [
      { id: 'q1', q: 'Which supplier ships the gearbox v2 widget bearings?', expect: 'Northwind Bearings, NB-6203' },
      { id: 'q2', q: 'What did the team order for the office party cake?', expect: 'not in this core' },
    ],
  }));
});

afterAll(async () => {
  // a failed assertion must not leave kiosks running
  for (const id of ['e2e', 'mcpl']) await kc(['kiosk', 'clean', id], { ok: false }).catch(() => undefined);
  mock?.stop();
  if (process.env.KC_E2E_LOG) writeFileSync(process.env.KC_E2E_LOG, log.join('\n'));
  if (process.env.KC_E2E_KEEP !== '1') rmSync(dir, { recursive: true, force: true });
});

describe(`e2e (${REAL ? 'REAL model' : 'mock model'})`, () => {
  const w = (f: string) => join(dir, 'w', f);

  test('extract (jsonl adapter, window)', async () => {
    await kc(['extract', '--from', 'jsonl', join(dir, 'raw.jsonl'), '--to-ts', '2026-12-31T00:00:00Z', '-o', w('messages.jsonl')]);
    expect(readJsonl(w('messages.jsonl')).length).toBe(200);
    expect(JSON.parse(readFileSync(w('extract_report.json'), 'utf8')).adapter).toBe('jsonl');
  }, T);

  test('select --mode model (haiku) keeps the widget turns', async () => {
    await kc(['select', '--topic', ACME_TOPIC, '--mode', 'model', '--model', 'haiku', '-i', w('messages.jsonl'), '-o', w('kept.jsonl')]);
    const rep = JSON.parse(readFileSync(w('select_report.json'), 'utf8'));
    expect(rep.mode).toBe('model');
    expect(rep.cost.calls).toBeGreaterThan(0);
    expect(rep.unlabeled_turns).toBe(0);
    const kept = readJsonl<any>(w('kept.jsonl'));
    // the widget turns survive; most chatter goes (a real model may keep a borderline turn)
    expect(kept.filter((m) => m.channel === '#widgets').length).toBe(160);
    expect(kept.filter((m) => m.channel === '#random').length).toBeLessThanOrEqual(8);
    expect(existsSync(w('dropped.jsonl'))).toBe(true);
    // second run is served from the cache
    await kc(['select', '--topic', ACME_TOPIC, '--mode', 'model', '--model', 'haiku', '-i', w('messages.jsonl'), '-o', w('kept.jsonl')]);
    expect(JSON.parse(readFileSync(w('select_report.json'), 'utf8')).cost.calls).toBe(0);
  }, T);

  test('scrub --review removes the planted secrets', async () => {
    await kc(['scrub', '--review', '--model', 'haiku', '-i', w('kept.jsonl'), '-o', w('clean.jsonl')]);
    const clean = readFileSync(w('clean.jsonl'), 'utf8');
    const report = readFileSync(w('scrub_report.json'), 'utf8');
    for (const s of [FAKE.slack, FAKE.aws, FAKE.password, 'S3cr3tPass']) {
      expect(clean.includes(s)).toBe(false);
      expect(report.includes(s)).toBe(false);
    }
    const rep = JSON.parse(report);
    expect(rep.stage1.total).toBe(4);
    expect(rep.stage2.reviewed_records).toBeGreaterThan(0);
  }, T);

  test.skipIf(!HOST)('build: import + warmup to convergence, then pack', async () => {
    const r = await kc(['build', '-i', w('clean.jsonl'), '--name', 'acme-widgets', '--topic', ACME_TOPIC, '--model', 'haiku',
      '--budget', '32000', '--out', join(dir, 'build'), '--privacy', 'team', '--owners', 'widgets-team']);
    const res = JSON.parse(r.out.trim().split('\n').at(-1)!);
    expect(res.converged).toBe(true);
    expect(res.llm_calls).toBeGreaterThan(0);
    // resume is a no-op on a converged build and gives the same tarball
    const again = await kc(['build', '-i', w('clean.jsonl'), '--name', 'acme-widgets', '--topic', ACME_TOPIC, '--out', join(dir, 'build'), '--privacy', 'team', '--owners', 'widgets-team']);
    expect(JSON.parse(again.out.trim().split('\n').at(-1)!).sha256).toBe(res.sha256);
  }, T);

  test.skipIf(HOST)('build --no-warmup (no connectome-host installed)', async () => {
    await kc(['build', '-i', w('clean.jsonl'), '--name', 'acme-widgets', '--topic', ACME_TOPIC, '--out', join(dir, 'build'), '--no-warmup']);
  }, T);

  test('publish + ls + get', async () => {
    const tar = join(dir, 'build', 'dist', 'acme-widgets-0.1.0.tar.zst');
    await kc(['publish', tar]);
    expect((await kc(['ls'])).out).toContain('acme-widgets@0.1.0');
    expect((await kc(['get', 'acme-widgets@0.1.0', '-o', join(dir, 'got')])).out.trim()).toBe(join(dir, 'got', 'acme-widgets-0.1.0.tar.zst'));
  }, T);

  test.skipIf(!HOST)('kiosk from the registry answers from the core; reset restores it', async () => {
    await kc(['kiosk', 'acme-widgets@0.1.0', '--id', 'e2e']);
    const a = await kc(['ask', 'e2e', 'Which supplier ships the gearbox v2 widget bearings?']);
    expect(a.out).toMatch(/Northwind/i);
    expect(a.out.trim().toLowerCase().startsWith('not in this core')).toBe(false);
    expect((await kc(['kiosk', 'check', 'e2e'], { ok: false })).out).toContain('CHANGED'); // a host writes to its store
    await kc(['kiosk', 'reset', 'e2e']);
    const kdir = join(dir, 'h', 'run', 'kiosk-e2e');
    const m = Bun.YAML.parse(readFileSync(join(kdir, 'manifest.yaml'), 'utf8')) as any;
    expect(readFileSync(join(kdir, 'unpacked.treehash'), 'utf8').trim()).toBe(m.store.tree_sha256);
    const n = await kc(['ask', 'e2e', 'What did the team order for the office party cake?']);
    expect(n.out.toLowerCase()).toContain('not in this core');
    await kc(['kiosk', 'clean', 'e2e']);
    expect(existsSync(kdir)).toBe(false);
  }, T);

  test.skipIf(!HOST)('eval A,B,C', async () => {
    const r = await kc(['eval', '-q', join(dir, 'questions.yaml'), '--core', 'acme-widgets@0.1.0', '--modes', 'A,B,C', '--out', join(dir, 'eval')]);
    const rows = readJsonl<any>(join(dir, 'eval', 'results.jsonl'));
    expect(rows.length).toBe(6);
    expect(rows.every((x) => x.error === null)).toBe(true);
    const c1 = rows.find((x) => x.id === 'q1' && x.mode === 'C');
    expect(c1.answer).toMatch(/Northwind/i);
    expect(readFileSync(r.out.trim(), 'utf8')).toContain('## Totals');
  }, T);

  test.skipIf(!HOST)('serve-mcpl: stub + kc_ask over stdio, kiosk cleaned on exit', async () => {
    const p = Bun.spawn([process.execPath, CLI, 'serve-mcpl', '--core', 'acme-widgets@0.1.0', '--id', 'mcpl'], { env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
    const reader = p.stdout.getReader();
    let buf = '';
    const next = async (id: number) => {
      for (;;) {
        const i = buf.indexOf('\n');
        if (i >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          const msg = JSON.parse(line);
          if (msg.id === id) return msg;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('server closed');
        buf += new TextDecoder().decode(value);
      }
    };
    const send = (m: unknown) => { p.stdin.write(JSON.stringify(m) + '\n'); p.stdin.flush(); };
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect((await next(1)).result.serverInfo.name).toBe('kc');
    send({ jsonrpc: '2.0', id: 2, method: 'context/beforeInference', params: {} });
    expect((await next(2)).result.contextInjections[0].content).toContain('acme-widgets@0.1.0');
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'kc_ask', arguments: { question: 'Which supplier ships the gearbox v2 widget bearings?' } } });
    const r = await next(3);
    expect(r.result.content[0].text).toMatch(/Northwind/i);
    expect(existsSync(join(dir, 'h', 'run', 'kiosk-mcpl'))).toBe(true);
    p.kill('SIGTERM');
    await p.exited;
    expect(existsSync(join(dir, 'h', 'run', 'kiosk-mcpl'))).toBe(false); // detach leaves nothing running
  }, T);
});
