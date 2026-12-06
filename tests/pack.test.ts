import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from '../src/build.ts';
import { writeJsonl } from '../src/format.ts';
import { unpack, verifyUnpacked } from '../src/kiosk.ts';
import { manifestYaml, parseManifest, validateManifest } from '../src/manifest.ts';
import { pack } from '../src/pack.ts';
import { compareVersions, openRegistry, parseRef, readTarballManifest, resolveCore } from '../src/registry.ts';
import { sha256File } from '../src/util.ts';
import { acmeMessages } from './fixtures/acme.ts';

let dir: string;
let built: Awaited<ReturnType<typeof build>>;
const quiet = () => undefined;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'kc-pack-'));
  process.env.KC_HOME = join(dir, 'home');
  const input = join(dir, 'in', 'clean.jsonl');
  writeJsonl(input, acmeMessages({ count: 40 }));
  writeFileSync(join(dir, 'in', 'scrub_report.json'), JSON.stringify({ records: 40, records_changed: 1, stage1: { total: 1, by_rule: { slack_token: 1 }, examples: [] } }));
  built = await build({ input, name: 'acme-widgets', topic: 'Acme widgets', out: join(dir, 'b'), noWarmup: true, privacy: 'team', owners: ['widgets-team'], log: quiet });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('pack', () => {
  test('is deterministic: same build dir -> same tarball sha', () => {
    const a = built.packed.sha256;
    const b = pack(built.buildDir, { outDir: join(dir, 'again') });
    expect(b.sha256).toBe(a);
    expect(readFileSync(`${b.tarball}.sha256`, 'utf8')).toBe(`${a}  acme-widgets-0.1.0.tar.zst\n`);
    // and a third time into the same place
    expect(pack(built.buildDir).sha256).toBe(a);
  });
  test('tarball layout', () => {
    const r = spawnSync('tar', ['-I', 'zstd', '-tvf', built.packed.tarball], { encoding: 'utf8' });
    const names = r.stdout.split('\n').filter(Boolean).map((l) => l.split(/\s+/).at(-1));
    expect(names).toContain('acme-widgets/manifest.yaml');
    expect(names).toContain('acme-widgets/store.sha256');
    expect(names).toContain('acme-widgets/store/data/sessions.json');
    expect(names).toContain('acme-widgets/recipes/kiosk.json');
    expect(names).toContain('acme-widgets/raw/messages.jsonl');
    expect(names.some((n) => n?.endsWith('/LOCK'))).toBe(false);
    expect(r.stdout.split('\n').filter(Boolean).every((l) => l.includes('0/0'))).toBe(true); // owner normalized
  });
  test('--no-raw leaves the raw history out', () => {
    const r = pack(built.buildDir, { outDir: join(dir, 'noraw'), noRaw: true });
    const t = spawnSync('tar', ['-I', 'zstd', '-tf', r.tarball], { encoding: 'utf8' }).stdout;
    expect(t).not.toContain('raw/');
    expect(r.manifest.contents).not.toContain('raw/');
  });
});

describe('manifest', () => {
  test('packed manifest is valid kc/1 with privacy and scrub summary', () => {
    const m = readTarballManifest(built.packed.tarball);
    expect(validateManifest(m)).toEqual([]);
    expect(m.kc_format).toBe('kc/1');
    expect(m.schema_version).toBe(1);
    expect(readFileSync(built.packed.manifestPath, 'utf8')).toMatch(/^schema_version: 1$/m);
    expect(m.privacy).toEqual({ level: 'team', owners: ['widgets-team'], notes: '' });
    expect(m.scrub.stage1).toEqual({ total: 1, by_rule: { slack_token: 1 }, records_changed: 1 });
    expect(m.scrub.stage2).toBeNull();
    expect(m.build.warmup.skipped).toBe(true);
    expect(m.source.records).toBe(40);
    expect(m.time_window.from).toBe('2026-03-02T09:00:00.000Z');
    expect(parseManifest(manifestYaml(m))).toEqual(m);
  });
  test('schema rejects broken manifests', () => {
    const m: any = structuredClone(readTarballManifest(built.packed.tarball));
    expect(validateManifest({ ...m, kc_format: 'kc/2' })).toContain('kc_format must be kc/1');
    expect(validateManifest({ ...m, schema_version: undefined }).join()).toMatch(/schema_version/);
    expect(validateManifest({ ...m, schema_version: 2 }).join()).toMatch(/newer than this kc understands/);
    expect(validateManifest({ ...m, privacy: { level: 'world', owners: [], notes: '' } }).join()).toMatch(/privacy.level/);
    expect(validateManifest({ ...m, name: 'Bad Name' }).join()).toMatch(/name/);
    expect(validateManifest({ ...m, version: 'v1' }).join()).toMatch(/version/);
    const { store, ...noStore } = m;
    expect(validateManifest(noStore).join()).toMatch(/store/);
  });
});

describe('unpack verification', () => {
  test('pristine unpack passes, tampering is caught', () => {
    const d = join(dir, 'unpacked');
    const m = unpack(built.packed.tarball, d);
    expect(verifyUnpacked(d, m)).toEqual([]);
    const sessions = join(d, 'store', 'data', 'sessions.json');
    appendFileSync(sessions, ' ');
    expect(verifyUnpacked(d, m)).toContain('changed store/data/sessions.json');
    writeFileSync(join(d, 'store', 'data', 'extra.bin'), 'x');
    expect(verifyUnpacked(d, m)).toContain('extra store/data/extra.bin');
  });
});

describe('registry', () => {
  test('publish, ls, get, resolve name@version and latest', async () => {
    const reg = openRegistry(join(dir, 'reg'));
    const m = readTarballManifest(built.packed.tarball);
    const e = await reg.publish(built.packed.tarball, m);
    expect(e.sha256).toBe(sha256File(built.packed.tarball));
    // republishing identical content is idempotent
    await reg.publish(built.packed.tarball, m);
    // a second version
    const b2 = await build({ input: join(built.buildDir, 'input', 'messages.jsonl'), name: 'acme-widgets', topic: 'Acme widgets', version: '0.2.0', out: built.buildDir, noWarmup: true, log: quiet });
    await reg.publish(b2.packed.tarball, readTarballManifest(b2.packed.tarball));
    expect((await reg.list()).map((x) => `${x.name}@${x.version}`)).toEqual(['acme-widgets@0.1.0', 'acme-widgets@0.2.0']);
    expect(await resolveCore('acme-widgets@0.1.0', reg)).toBe(join(dir, 'reg', 'acme-widgets', '0.1.0.tar.zst'));
    expect(await resolveCore('acme-widgets', reg)).toBe(join(dir, 'reg', 'acme-widgets', '0.2.0.tar.zst'));
    expect(await resolveCore(built.packed.tarball, reg)).toBe(built.packed.tarball);
    // same version, different bytes -> refused
    await expect(reg.publish(b2.packed.tarball, { ...readTarballManifest(b2.packed.tarball), version: '0.1.0' })).rejects.toThrow(/different content/);
  });
  test('s3 and http backends are stubs with a clear error', async () => {
    await expect(openRegistry('s3://bucket/kc').list()).rejects.toThrow(/S3 registry backends are not implemented/);
    await expect(openRegistry('https://kc.example.com').fetch('a', '1.0.0')).rejects.toThrow(/HTTP registry/);
  });
  test('refs and version order', () => {
    expect(parseRef('a@1.2.3')).toEqual({ name: 'a', version: '1.2.3' });
    expect(parseRef('a@latest')).toEqual({ name: 'a', version: undefined });
    expect(parseRef('a')).toEqual({ name: 'a' });
    expect(['0.10.0', '0.2.0', '1.0.0-rc.1', '1.0.0'].sort(compareVersions)).toEqual(['0.2.0', '0.10.0', '1.0.0-rc.1', '1.0.0']);
  });
});
