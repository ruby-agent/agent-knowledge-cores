// manifest.yaml of a packed Knowledge Core, format kc/1. See docs/FORMAT.md.

export const KC_FORMAT = 'kc/1';
/** Bumped on any change to the manifest fields; see docs/manifest.md for the policy. */
export const SCHEMA_VERSION = 1;
export const PRIVACY_LEVELS = ['private', 'team', 'public'] as const;
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];

export interface Manifest {
  schema_version: number;
  kc_format: string;
  name: string;
  version: string;
  topic: string;
  time_window: { from: string | null; to: string | null; timezone: string };
  privacy: { level: PrivacyLevel; owners: string[]; notes: string };
  source: {
    adapter: string;
    input_sha256: string;
    records: number;
    select: Record<string, unknown> | null;
  };
  scrub: {
    stage1: { total: number; by_rule: Record<string, number>; records_changed: number } | null;
    stage2: { model: string; reviewed_records: number; flagged: number } | null;
  };
  build: {
    tool: string;
    connectome: Record<string, string>;
    model: string;
    agent_name: string;
    context_budget_tokens: number;
    warmup: {
      skipped: boolean;
      converged: boolean;
      wall_seconds: number;
      llm_calls: number;
      llm_errors: number;
      tokens: Record<string, number>;
      est_cost_usd: number;
      chunks?: number;
      chunks_compressed?: number;
      summaries?: Record<string, number>;
    };
  };
  store: {
    session_id: string;
    namespace: string;
    messages: number;
    bytes: number;
    tree_sha256: string;
  };
  contents: string[];
  how_to_ask: Record<string, string>;
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

export function validateName(n: string): void {
  if (!NAME_RE.test(n)) throw new Error(`invalid KC name "${n}": lowercase letters, digits, . _ - (max 64)`);
}

export function validateVersion(v: string): void {
  if (!VERSION_RE.test(v)) throw new Error(`invalid KC version "${v}": use semver, e.g. 0.1.0`);
}

/** Returns a list of problems; empty means valid. */
export function validateManifest(m: any): string[] {
  const errs: string[] = [];
  const need = (cond: boolean, msg: string) => { if (!cond) errs.push(msg); };
  const isObj = (x: unknown) => !!x && typeof x === 'object' && !Array.isArray(x);
  need(isObj(m), 'manifest is not a mapping');
  if (!isObj(m)) return errs;
  need(Number.isInteger(m.schema_version) && m.schema_version >= 1, 'schema_version: integer >= 1');
  if (Number.isInteger(m.schema_version) && m.schema_version > SCHEMA_VERSION) {
    errs.push(`schema_version ${m.schema_version} is newer than this kc understands (${SCHEMA_VERSION}); upgrade kc`);
  }
  need(m.kc_format === KC_FORMAT, `kc_format must be ${KC_FORMAT}`);
  need(typeof m.name === 'string' && NAME_RE.test(m.name), 'name: lowercase slug');
  need(typeof m.version === 'string' && VERSION_RE.test(m.version), 'version: semver');
  need(typeof m.topic === 'string' && m.topic.length > 0, 'topic: non-empty string');
  need(isObj(m.time_window) && typeof m.time_window.timezone === 'string', 'time_window.{from,to,timezone}');
  need(isObj(m.privacy), 'privacy: mapping');
  if (isObj(m.privacy)) {
    need(PRIVACY_LEVELS.includes(m.privacy.level), `privacy.level: one of ${PRIVACY_LEVELS.join('|')}`);
    need(Array.isArray(m.privacy.owners) && m.privacy.owners.every((x: unknown) => typeof x === 'string'), 'privacy.owners: list of strings');
    need(typeof m.privacy.notes === 'string', 'privacy.notes: string');
  }
  need(isObj(m.source) && typeof m.source.adapter === 'string' && typeof m.source.records === 'number' && /^[0-9a-f]{64}$/.test(m.source.input_sha256 ?? ''), 'source.{adapter,records,input_sha256}');
  need(isObj(m.scrub) && 'stage1' in m.scrub && 'stage2' in m.scrub, 'scrub.{stage1,stage2}');
  need(isObj(m.build) && typeof m.build.model === 'string' && typeof m.build.agent_name === 'string' && isObj(m.build.warmup), 'build.{model,agent_name,warmup}');
  if (isObj(m.build?.warmup)) need(typeof m.build.warmup.converged === 'boolean', 'build.warmup.converged: boolean');
  need(isObj(m.store) && typeof m.store.session_id === 'string' && typeof m.store.namespace === 'string' && /^[0-9a-f]{64}$/.test(m.store.tree_sha256 ?? ''), 'store.{session_id,namespace,tree_sha256}');
  need(Array.isArray(m.contents) && m.contents.includes('manifest.yaml') && m.contents.includes('store.sha256'), 'contents: lists manifest.yaml and store.sha256');
  return errs;
}

export function manifestYaml(m: Manifest): string {
  return '# Knowledge Core manifest (format kc/1, written by kc pack)\n' + Bun.YAML.stringify(m, null, 2) + '\n';
}

export function parseManifest(text: string): Manifest {
  const m = Bun.YAML.parse(text) as Manifest;
  const errs = validateManifest(m);
  if (errs.length) throw new Error(`invalid manifest: ${errs.join('; ')}`);
  return m;
}
