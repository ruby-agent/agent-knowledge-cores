// Fails if the repository contains private data: names of the people,
// clients, hosts and projects this toolkit was first built around, workspace
// ids, or anything shaped like a real credential. Fixtures must be synthetic.
//
// The private words are stored base64-encoded so this file does not trip
// itself (and does not spell them out for a casual reader either).
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { RULES } from '../src/scrub.ts';

const ROOT = join(import.meta.dir, '..');

const PRIVATE_WORDS = Buffer.from(
  'ZnVjaGlrb21hCm1ha3Mtdm0KY2hhcmdlYmFjawpkYXRhZm9yZXN0CnllaG9yCmx5b3NoYQpuaW1yYQphZGFtb3YKcm9tYW5pdWsK0ITQs9C+0YAK0JvRjNC+0YgK0JvRkdGICtCb0YMg0KfQvtC6CmRzZTJlCmJvc3VuOm1lZXRpbmcKQ0hBMS0KbWVsbnlrCm1ha3N5bQ==',
  'base64',
).toString('utf8').split('\n');

// The copyright line names the license owner; that is the only allowed place.
const ALLOW: Record<string, RegExp> = { LICENSE: /^Copyright \(c\) 2026 [^\n]+$/m };

const SLACK_ID = /\b[CDGUW]0[A-Z0-9]{8,10}\b/g;
const TOKEN_RULES = RULES.filter((r) =>
  ['pem_private_key', 'jwt', 'aws_access_key_id', 'anthropic_key', 'openai_key', 'github_token', 'gitlab_token', 'slack_token', 'slack_webhook', 'google_api_key', 'stripe_key', 'telegram_bot_token', 'npm_token'].includes(r.name),
);

function repoFiles(): string[] {
  const g = spawnSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  if (g.status === 0) return g.stdout.split('\n').filter(Boolean);
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d)) {
      if (e === 'node_modules' || e === '.git') continue;
      const p = join(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(ROOT, p));
    }
  };
  walk(ROOT);
  return out;
}

describe('no private data in the repository', () => {
  const files = repoFiles().filter((f) => !f.endsWith('bun.lock') && !/\.(png|jpg|gif|zst|db)$/.test(f));

  test('there is something to scan', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  test('no private names, hosts or ids', () => {
    const hits: string[] = [];
    for (const f of files) {
      let text = readFileSync(join(ROOT, f), 'utf8');
      if (ALLOW[f]) text = text.replace(ALLOW[f]!, '');
      const lower = text.toLowerCase();
      PRIVATE_WORDS.forEach((w, i) => {
        if (lower.includes(w.toLowerCase())) hits.push(`${f}: private word #${i}`);
      });
      for (const m of text.match(SLACK_ID) ?? []) hits.push(`${f}: workspace-id-shaped string ${m.slice(0, 3)}…`);
    }
    expect(hits).toEqual([]);
  });

  test('no credential-shaped strings', () => {
    const hits: string[] = [];
    for (const f of files) {
      const text = readFileSync(join(ROOT, f), 'utf8');
      for (const r of TOKEN_RULES) {
        r.re.lastIndex = 0;
        if (r.re.test(text)) hits.push(`${f}: ${r.name}`);
        r.re.lastIndex = 0;
      }
      for (const v of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY']) {
        const secret = process.env[v];
        if (secret && secret.length > 12 && text.includes(secret)) hits.push(`${f}: the value of $${v}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
