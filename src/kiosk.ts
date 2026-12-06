// kc kiosk: run a Knowledge Core as a private, disposable connectome-host.
//
// A Chronicle store is OS-locked while open and a host writes to it just by
// starting, so every kiosk gets its OWN unpacked copy:
//   $KC_HOME/run/kiosk-<id>/{manifest.yaml, store/, recipes/, ...}
// Starting an id that exists = reset (stop, move the used copy to the trash,
// unpack a pristine one). Unpack is verified against store.sha256 and the
// manifest's tree hash before the host may touch it.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findHost } from './connectome/host.ts';
import { parseManifest, type Manifest } from './manifest.ts';
import { resolveCore } from './registry.ts';
import { KC_HOME, listFiles, moveToTrash, sha256, sha256File } from './util.ts';

export type KioskMode = 'history' | 'folded';

export const runDir = () => join(KC_HOME(), 'run');
export const kioskDir = (id: string) => join(runDir(), `kiosk-${id}`);
export const kioskSock = (id: string) => join(kioskDir(id), 'store', 'data', 'ipc.sock');

const STRIP_ENV = ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'DISCORD_TOKEN'];

export function validateId(id: string) {
  if (!/^[A-Za-z0-9._-]{1,40}$/.test(id)) throw new Error(`invalid kiosk id "${id}"`);
}

export interface KioskInfo {
  id: string;
  dir: string;
  sock: string;
  tarball: string;
  mode: KioskMode;
  pid?: number;
  manifest: Manifest;
}

/** Verify an unpacked core against its store.sha256 and the manifest tree hash. */
export function verifyUnpacked(dir: string, m: Manifest): string[] {
  const problems: string[] = [];
  const sumsText = readFileSync(join(dir, 'store.sha256'), 'utf8');
  if (sha256(sumsText) !== m.store.tree_sha256) problems.push('store.sha256 does not match manifest store.tree_sha256');
  const listed = new Set<string>();
  for (const line of sumsText.split('\n')) {
    if (!line.trim()) continue;
    const [sum, path] = [line.slice(0, 64), line.slice(66)];
    listed.add(path);
    const p = join(dir, path);
    if (!existsSync(p)) problems.push(`missing ${path}`);
    else if (sha256File(p) !== sum) problems.push(`changed ${path}`);
  }
  for (const f of listFiles(join(dir, 'store')).map((x) => join('store', x))) {
    if (!listed.has(f) && !f.endsWith('/LOCK')) problems.push(`extra ${f}`);
  }
  return problems;
}

export function unpack(tarball: string, dest: string): Manifest {
  mkdirSync(dest, { recursive: true });
  const r = spawnSync('tar', ['-I', 'zstd', '-xf', tarball, '-C', dest, '--strip-components=1', '--no-same-owner'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`unpack failed: ${r.stderr}`);
  const m = parseManifest(readFileSync(join(dest, 'manifest.yaml'), 'utf8'));
  const problems = verifyUnpacked(dest, m);
  if (problems.length) throw new Error(`unpacked core failed verification: ${problems.slice(0, 5).join('; ')}`);
  return m;
}

function readInfo(id: string): any {
  const p = join(kioskDir(id), 'kiosk.json');
  if (!existsSync(p)) throw new Error(`no kiosk "${id}" (${p})`);
  return JSON.parse(readFileSync(p, 'utf8'));
}

function alive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export async function stopKiosk(id: string): Promise<void> {
  validateId(id);
  const dir = kioskDir(id);
  if (!existsSync(dir)) return;
  const pids = new Set<number>();
  const hp = join(dir, 'store', 'data', 'headless.pid');
  if (existsSync(hp)) pids.add(Number(readFileSync(hp, 'utf8').trim()));
  try { pids.add(Number(readInfo(id).pid)); } catch { /* no info */ }
  for (const pid of pids) {
    if (!alive(pid)) continue;
    // the host runs in its own process group (detached): signal the group
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    for (let i = 0; i < 50 && alive(pid); i++) await Bun.sleep(200);
    if (alive(pid)) { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
  }
}

export async function cleanKiosk(id: string): Promise<string | undefined> {
  await stopKiosk(id);
  return moveToTrash(kioskDir(id));
}

export async function startKiosk(ref: string, o: { id?: string; mode?: KioskMode; env?: Record<string, string> } = {}): Promise<KioskInfo> {
  const id = o.id ?? `k${process.pid}`;
  validateId(id);
  const mode: KioskMode = o.mode ?? 'history';
  if (mode !== 'history' && mode !== 'folded') throw new Error('--mode must be history|folded');
  const tarball = resolve(await resolveCore(ref));
  const host = findHost();
  const dir = kioskDir(id);
  if (existsSync(dir)) await cleanKiosk(id); // start == reset
  const manifest = unpack(tarball, dir);
  if (!manifest.build.warmup.converged) {
    console.error(`kc: warning: ${manifest.name}@${manifest.version} was not warmed up to convergence; this kiosk must fold the history itself before it can answer (slow, costs model calls, and is repeated on every reset)`);
  }
  writeFileSync(join(dir, 'unpacked.treehash'), sha256(readFileSync(join(dir, 'store.sha256'), 'utf8')) + '\n');
  mkdirSync(join(dir, 'cwd'), { recursive: true });
  const recipe = join(dir, 'recipes', mode === 'history' ? 'kiosk.json' : 'kiosk-folded.json');
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !STRIP_ENV.includes(k)) env[k] = v;
  Object.assign(env, { DATA_DIR: join(dir, 'store', 'data'), THINKING_BINDING_PROBE: 'off' }, o.env ?? {});
  const out = openSync(join(dir, 'kiosk.out'), 'a');
  const child = spawn(process.execPath, [host.entry, recipe, '--headless'], {
    cwd: join(dir, 'cwd'), env, detached: true, stdio: ['ignore', out, out],
  });
  child.unref();
  const info = { id, tarball, mode, pid: child.pid, started_at: new Date().toISOString(), host: host.version };
  writeFileSync(join(dir, 'kiosk.json'), JSON.stringify(info, null, 1) + '\n');
  const sock = kioskSock(id);
  for (let i = 0; i < 240 && !existsSync(sock); i++) {
    if (!alive(child.pid)) break;
    await Bun.sleep(250);
  }
  if (!existsSync(sock)) {
    const tail = readFileSync(join(dir, 'kiosk.out'), 'utf8').split('\n').slice(-15).join('\n');
    await stopKiosk(id);
    throw new Error(`kiosk ${id} did not open its socket:\n${tail}`);
  }
  return { id, dir, sock, tarball, mode, pid: child.pid, manifest };
}

export async function resetKiosk(id: string): Promise<KioskInfo> {
  const info = readInfo(id);
  return startKiosk(info.tarball, { id, mode: info.mode });
}

/** Is the kiosk's store still byte-identical to the tarball? */
export function checkKiosk(id: string): { pristine: boolean; problems: string[] } {
  const dir = kioskDir(id);
  const m = parseManifest(readFileSync(join(dir, 'manifest.yaml'), 'utf8'));
  const problems = verifyUnpacked(dir, m);
  return { pristine: problems.length === 0, problems };
}

export function listKiosks(): Array<{ id: string; running: boolean; tarball: string; mode: string }> {
  if (!existsSync(runDir())) return [];
  return readdirSync(runDir())
    .filter((d) => d.startsWith('kiosk-'))
    .map((d) => d.slice(6))
    .map((id) => {
      try {
        const i = readInfo(id);
        return { id, running: alive(i.pid), tarball: i.tarball, mode: i.mode };
      } catch {
        return { id, running: false, tarball: '?', mode: '?' };
      }
    });
}
