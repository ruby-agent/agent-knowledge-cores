// kc registry: where packed cores live, addressed as name@version.
//
// Backend interface + a local file backend:
//   <root>/<name>/<version>.tar.zst
//   <root>/<name>/<version>.manifest.yaml
//   <root>/index.json   {name: {version: {sha256, bytes, topic, privacy, published_at}}}
// root = $KC_REGISTRY or ~/.kc/registry. S3 and HTTP backends are stubs: the
// interface is what a future implementation has to provide.
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Manifest, parseManifest, validateName, validateVersion } from './manifest.ts';
import { KC_HOME, sha256File } from './util.ts';

export interface Entry {
  name: string;
  version: string;
  sha256: string;
  bytes: number;
  topic: string;
  privacy: string;
  published_at: string;
}

export interface RegistryBackend {
  readonly url: string;
  publish(tarball: string, manifest: Manifest): Promise<Entry>;
  list(name?: string): Promise<Entry[]>;
  /** Return a local path of the tarball (downloading/caching it if remote). */
  fetch(name: string, version: string): Promise<string>;
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  const pb = b.split(/[.+-]/).map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === undefined) return 1; // 1.0.0 > 1.0.0-rc (shorter = release)
    if (y === undefined) return -1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x) < String(y) ? -1 : 1;
  }
  return 0;
}

export function parseRef(ref: string): { name: string; version?: string } {
  const at = ref.lastIndexOf('@');
  if (at <= 0) return { name: ref };
  const v = ref.slice(at + 1);
  return { name: ref.slice(0, at), version: v === 'latest' || v === '' ? undefined : v };
}

/** Read manifest.yaml from inside a tarball without unpacking it. */
export function readTarballManifest(tarball: string): Manifest {
  const list = spawnSync('tar', ['-I', 'zstd', '-tf', tarball], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (list.status !== 0) throw new Error(`${tarball}: not a readable .tar.zst (${list.stderr.trim()})`);
  const entry = list.stdout.split('\n').find((l) => /^[^/]+\/manifest\.yaml$/.test(l));
  if (!entry) throw new Error(`${tarball}: no <name>/manifest.yaml inside`);
  const r = spawnSync('tar', ['-I', 'zstd', '-xOf', tarball, entry], { encoding: 'utf8', maxBuffer: 16 << 20 });
  if (r.status !== 0) throw new Error(`${tarball}: cannot read ${entry}`);
  return parseManifest(r.stdout);
}

export class FileRegistry implements RegistryBackend {
  constructor(readonly root: string) {}
  get url() { return `file://${this.root}`; }

  private indexPath() { return join(this.root, 'index.json'); }
  private load(): Record<string, Record<string, Entry>> {
    return existsSync(this.indexPath()) ? JSON.parse(readFileSync(this.indexPath(), 'utf8')) : {};
  }
  private save(idx: Record<string, Record<string, Entry>>) {
    mkdirSync(this.root, { recursive: true });
    writeFileSync(this.indexPath(), JSON.stringify(idx, null, 1) + '\n');
  }

  async publish(tarball: string, m: Manifest): Promise<Entry> {
    validateName(m.name);
    validateVersion(m.version);
    const idx = this.load();
    const sha = sha256File(tarball);
    const existing = idx[m.name]?.[m.version];
    if (existing && existing.sha256 !== sha) {
      throw new Error(`${m.name}@${m.version} is already published with different content; bump the version`);
    }
    const dir = join(this.root, m.name);
    mkdirSync(dir, { recursive: true });
    copyFileSync(tarball, join(dir, `${m.version}.tar.zst`));
    writeFileSync(join(dir, `${m.version}.manifest.yaml`), Bun.YAML.stringify(m, null, 2) + '\n');
    const e: Entry = {
      name: m.name, version: m.version, sha256: sha, bytes: statSync(tarball).size,
      topic: m.topic, privacy: m.privacy.level, published_at: existing?.published_at ?? new Date().toISOString(),
    };
    (idx[m.name] ??= {})[m.version] = e;
    this.save(idx);
    return e;
  }

  async list(name?: string): Promise<Entry[]> {
    const idx = this.load();
    return Object.values(idx)
      .flatMap((vs) => Object.values(vs))
      .filter((e) => !name || e.name === name)
      .sort((a, b) => a.name.localeCompare(b.name) || compareVersions(a.version, b.version));
  }

  async fetch(name: string, version: string): Promise<string> {
    const e = this.load()[name]?.[version];
    if (!e) throw new Error(`${name}@${version} not in registry ${this.url}`);
    const p = join(this.root, name, `${version}.tar.zst`);
    if (sha256File(p) !== e.sha256) throw new Error(`${p}: sha256 does not match the registry index (corrupted?)`);
    return p;
  }
}

class NotImplemented implements RegistryBackend {
  constructor(readonly url: string, private kind: string) {}
  private no(): Promise<never> {
    return Promise.reject(new Error(`${this.kind} registry backends are not implemented yet (${this.url}); use a local path or file:// registry`));
  }
  publish(): Promise<Entry> { return this.no(); }
  list(): Promise<Entry[]> { return this.no(); }
  fetch(): Promise<string> { return this.no(); }
}

/** Pick a backend by URL: a path or file://… (local), s3://… or http(s)://… (stubs). */
export function openRegistry(url?: string): RegistryBackend {
  const u = url || process.env.KC_REGISTRY || join(KC_HOME(), 'registry');
  if (u.startsWith('s3://')) return new NotImplemented(u, 'S3');
  if (/^https?:\/\//.test(u)) return new NotImplemented(u, 'HTTP');
  return new FileRegistry(u.replace(/^file:\/\//, ''));
}

/** A tarball path, or name[@version] resolved through the registry (latest when no version). */
export async function resolveCore(ref: string, registry?: RegistryBackend): Promise<string> {
  if (ref.endsWith('.tar.zst') || existsSync(ref)) {
    if (!existsSync(ref)) throw new Error(`no such tarball: ${ref}`);
    return ref;
  }
  const reg = registry ?? openRegistry();
  const { name, version } = parseRef(ref);
  let v = version;
  if (!v) {
    const all = await reg.list(name);
    if (!all.length) throw new Error(`${name}: not in registry ${reg.url}`);
    v = all.sort((a, b) => compareVersions(a.version, b.version)).at(-1)!.version;
  }
  return reg.fetch(name, v);
}
