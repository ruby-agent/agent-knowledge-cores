import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, cpSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';

export const KC_HOME = () => process.env.KC_HOME || join(homedir(), '.kc');
export const KC_TRASH = () => process.env.KC_TRASH || join(KC_HOME(), 'trash');

export function sha256File(path: string): string {
  const h = createHash('sha256');
  h.update(readFileSync(path));
  return h.digest('hex');
}

export function sha256(s: string | Uint8Array): string {
  return createHash('sha256').update(s).digest('hex');
}

/** All regular files under dir, relative paths, byte-sorted (LC_ALL=C order). */
export function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(relative(dir, p));
    }
  };
  walk(dir);
  return out.sort((a, b) => (Buffer.from(a) < Buffer.from(b) ? -1 : Buffer.from(a) > Buffer.from(b) ? 1 : 0));
}

export function duBytes(dir: string): number {
  return listFiles(dir).reduce((n, f) => n + statSync(join(dir, f)).size, 0);
}

/** Never delete user-visible state: move it aside into the trash dir. */
export function moveToTrash(path: string): string | undefined {
  if (!existsSync(path)) return undefined;
  const dst = join(KC_TRASH(), `${basename(path)}-${Date.now()}`);
  mkdirSync(KC_TRASH(), { recursive: true });
  try {
    renameSync(path, dst);
  } catch {
    // cross-device: copy then remove the original
    cpSync(path, dst, { recursive: true });
    rmSync(path, { recursive: true, force: true });
  }
  return dst;
}

/** Remove a temporary directory this process created itself. */
export function removeTemp(path: string): void {
  rmSync(path, { recursive: true, force: true });
}

export function die(msg: string): never {
  throw new KcError(msg);
}

export class KcError extends Error {}

export function fmtUsd(x: number): string {
  return '$' + x.toFixed(x < 1 ? 4 : 2);
}
