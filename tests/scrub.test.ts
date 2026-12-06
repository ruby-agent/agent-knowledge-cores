import { describe, expect, test } from 'bun:test';
import type { Message } from '../src/format.ts';
import type { Llm } from '../src/llm.ts';
import { maskNote, scrubStage1, scrubStage2, scrubText } from '../src/scrub.ts';
import { FAKE } from './fixtures/acme.ts';

// Every fake secret is built from pieces so the repository holds no
// secret-shaped literal (see no-leaks.test.ts).
const j = (...p: string[]) => p.join('');
const SAMPLES: Record<string, string> = {
  pem_private_key: j('-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEow', 'IBAAKCAQEAx\n-----END RSA ', 'PRIVATE KEY-----'),
  jwt: j('ey', 'JhbGciOiJIUzI1NiJ9', '.ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0', '.abcdefghijKLMNOPQRST_-'),
  aws_access_key_id: FAKE.aws,
  aws_secret_access_key: j('aws_secret', '_access_key = ', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'),
  anthropic_key: j('sk-', 'ant-', 'api03-', 'abcdefghijklmnopqrstuvwxyz012345'),
  openai_key: j('sk-', 'proj-', 'abcdefghijklmnopqrstuvwxyz0123456789ABCD'),
  github_token: j('gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'),
  gitlab_token: j('gl', 'pat-', 'abcdefghijklmnopqrst'),
  slack_token: FAKE.slack,
  slack_webhook: j('https://hooks.', 'slack.com/services/', 'T000/B000/XXXXXXXXXXXXXXXXXXXXXXXX'),
  google_api_key: j('AI', 'za', 'SyA-abcdefghijklmnopqrstuvwxyz01234'),
  stripe_key: j('sk', '_live_', 'abcdefghijklmnop1234'),
  telegram_bot_token: j('123456789', ':AA', 'abcdefghijklmnopqrstuvwxyz0123456'),
  npm_token: j('npm', '_', 'abcdefghijklmnopqrstuvwxyz0123456789'),
  url_credentials: FAKE.pgUrl,
  url_token_param: j('https://files.example.test/rec.mp4?id=7&', 't=', 'eyJ0eXAiOi', 'Abc123xyz789QQ'),
  bearer_token: j('Authorization: Bearer ', 'abcdefghij0123456789xyz'),
  key_value_secret: j('pass', 'word=', FAKE.password),
};

describe('stage 1 rules', () => {
  for (const [rule, sample] of Object.entries(SAMPLES)) {
    test(rule, () => {
      const r = scrubText(`before ${sample} after`);
      expect(r.hits.map((h) => h.rule)).toContain(rule);
      expect(r.text).toContain(`[REDACTED:${rule}]`);
      expect(r.text.startsWith('before ')).toBe(true);
      expect(r.text.endsWith(' after')).toBe(true);
    });
  }
  test('key=value keeps the key, URL keeps user and host', () => {
    expect(scrubText(j('db pass', 'word=', FAKE.password)).text).toBe('db password=[REDACTED:key_value_secret]');
    expect(scrubText(FAKE.pgUrl).text).toBe('postgres://acme:[REDACTED:url_credentials]@db.acme.test/widgets');
  });
  test('placeholders and ordinary prose are left alone', () => {
    const ok = [
      'password: ${DB_PASSWORD}', 'token = <your token>', 'set password=*****', 'the token is null',
      'We picked a 7:3 gear ratio, see PR #42 and https://example.com/docs?page=2',
      'commit 41d88b66d vs 9b51d20f1', 'call me at the office',
      'curl -H "X-Vault-Token: [REDACTED]" $VAULT_ADDR', 'token=$(cat ~/.vault-token)', 'export API_KEY=${API_KEY}',
      'postgresql://USER:PASSWORD@HOST:5432/DBNAME', 'https://video.example.test/watch?v=abc&t=30s', 'sudo: PWD=/home/someone/project ; USER=root', 'password: {{ db_password }}',
    ];
    for (const t of ok) expect(scrubText(t).hits).toEqual([]);
  });
  test('PII only with --pii', () => {
    const t = 'mail alice@example.org or +1 (555) 123-4567';
    expect(scrubText(t).hits).toEqual([]);
    expect(scrubText(t, { pii: true }).text).toBe('mail [REDACTED:email] or [REDACTED:phone]');
  });
});

describe('stage 1 report', () => {
  const msgs: Message[] = Object.values(SAMPLES).map((s, i) => ({ id: String(i), ts: '2026-03-02T09:00:00.000Z', role: 'user', author: 'a', channel: 'c', text: `note ${s} end` }));
  test('counts per rule and never shows a secret value', () => {
    const r = scrubStage1(msgs);
    expect(r.report.records_changed).toBe(msgs.length);
    expect(r.report.stage1.total).toBeGreaterThanOrEqual(Object.keys(SAMPLES).length);
    const report = JSON.stringify(r.report);
    const clean = JSON.stringify(r.clean);
    for (const s of [FAKE.slack, FAKE.aws, FAKE.password, 'S3cr3tPass', SAMPLES.github_token!, SAMPLES.anthropic_key!]) {
      expect(report.includes(s)).toBe(false);
      expect(clean.includes(s)).toBe(false);
    }
    expect(r.report.stage1.examples[0]!.context).toContain('[REDACTED:');
  });
});

describe('stage 2 review', () => {
  test('flags come back masked, never with the value', async () => {
    const leaked = j('zz', 'Q9x8w7v6u5t4s3r2q1p0o9n8m7');
    const llm: Llm = {
      async complete() {
        return { text: JSON.stringify([{ id: '1', kind: 'secret', note: `custom token ${leaked} in line 2` }, { id: 'nope', kind: 'pii', note: 'unknown id' }]), usage: { input_tokens: 1, output_tokens: 1 } };
      },
    };
    const flags = await scrubStage2([{ id: '1', ts: '2026-03-02T09:00:00.000Z', role: 'user', author: 'a', channel: 'c', text: `x ${leaked}` }], { llm, model: 'm' });
    expect(flags.length).toBe(1);
    expect(flags[0]!.note.includes(leaked)).toBe(false);
    expect(flags[0]!.note).toMatch(/zzQ…\(\d+ chars\)/);
    expect(maskNote(`see ${FAKE.slack}`)).not.toContain(FAKE.slack);
  });
});
