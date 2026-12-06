import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '../src/format.ts';
import type { Llm } from '../src/llm.ts';
import { assemble, lexicalDecider, modelDecisions, segmentTurns, topicKeywords, type SelectConfig } from '../src/select.ts';
import { ACME_KEYWORDS, ACME_TOPIC, acmeMessages } from './fixtures/acme.ts';
import { mockReply } from './mock-anthropic.ts';

const msg = (id: number, role: 'user' | 'assistant', text: string, channel = '#c'): Message => ({
  id: String(id), ts: new Date(Date.UTC(2026, 2, 2, 9, id)).toISOString(), role, author: role === 'user' ? 'u' : 'bot', channel, text,
});

const cfg = (o: Partial<SelectConfig> = {}): SelectConfig => ({
  topic: ACME_TOPIC, strong: ACME_KEYWORDS, weak: [], channels: [], minScore: 6, noiseMinStrong: 2, ...o,
});

describe('turn segmentation', () => {
  test('a turn starts at each incoming user message, not at tool results', () => {
    const t = segmentTurns([
      msg(1, 'user', 'q1'), msg(2, 'assistant', 'call'), msg(3, 'user', '[result: x] r'), msg(4, 'assistant', 'a1'),
      msg(5, 'user', 'q2'), msg(6, 'user', '[delivered] receipt'), msg(7, 'assistant', 'a2'),
    ]);
    expect(t.map((x) => x.map((m) => m.id))).toEqual([['1', '2', '3', '4'], ['5', '6', '7']]);
  });
});

describe('lexical select', () => {
  test('keeps on-topic turns whole and drops chatter', () => {
    const msgs = acmeMessages();
    const turns = segmentTurns(msgs);
    const r = assemble(turns, turns.map(lexicalDecider(cfg())), { mode: 'lexical' });
    expect(r.kept.length + r.dropped.length).toBe(msgs.length);
    expect(r.kept.every((m) => m.channel === '#widgets')).toBe(true);
    expect(r.dropped.every((m) => m.channel === '#random')).toBe(true);
    expect(r.report.kept_turns).toBe(40);
    expect(r.dropped[0]!.reason).toBe('off-topic');
  });
  test('rules: trigger keyword, topic channel, min score, noise trigger, single-noise', () => {
    const d = lexicalDecider(cfg({ channels: ['#widgets-team'], noiseTrigger: '^\\[terminal\\]', dropSingle: '^Clock:' }));
    expect(d([msg(1, 'user', 'gearbox question')])).toEqual({ keep: true, reason: 'trigger-keyword' });
    expect(d([msg(1, 'user', 'hello', '#widgets-team')])).toEqual({ keep: true, reason: 'topic-channel' });
    expect(d([msg(1, 'user', 'hello'), msg(2, 'assistant', 'widget')])).toEqual({ keep: false, reason: 'off-topic' }); // score 3 < 6
    expect(d([msg(1, 'user', 'hello'), msg(2, 'assistant', 'widget widget')])).toEqual({ keep: true, reason: 'keyword' });
    expect(d([msg(1, 'user', '[terminal] exited'), msg(2, 'assistant', 'widget widget')]).keep).toBe(true); // 2 strong hits
    expect(d([msg(1, 'user', '[terminal] exited'), msg(2, 'assistant', 'WID-1 then more and more words widget')]).keep).toBe(true);
    const strict = lexicalDecider(cfg({ noiseTrigger: '^\\[terminal\\]', noiseMinStrong: 3 }));
    expect(strict([msg(1, 'user', '[terminal] exited'), msg(2, 'assistant', 'widget widget')])).toEqual({ keep: false, reason: 'noise-trigger' });
    expect(d([msg(1, 'user', 'Clock: 10:00')])).toEqual({ keep: false, reason: 'single-noise' });
  });
  test('keywords default to topic words; re: prefix is a regex', () => {
    expect(topicKeywords('Acme gearbox v2 widget: design and tests')).toEqual(['acme', 'gearbox', 'widget', 'design', 'tests']);
    const d = lexicalDecider(cfg({ strong: ['re:WID-\\d{3}'] }));
    expect(d([msg(1, 'user', 'see WID-101')]).keep).toBe(true);
    expect(d([msg(1, 'user', 'see WID-1')]).keep).toBe(false);
  });
});

describe('model select', () => {
  test('batches turns, labels with reasons, caches decisions', async () => {
    let calls = 0;
    const llm: Llm = {
      async complete(req) {
        calls++;
        return { text: mockReply({ system: req.system, messages: [{ role: 'user', content: req.user }] }), usage: { input_tokens: 10, output_tokens: 5 } };
      },
    };
    const turns = segmentTurns(acmeMessages());
    const tmp = mkdtempSync(join(tmpdir(), 'kc-sel-'));
    const cachePath = join(tmp, 'cache.jsonl');
    const d1 = await modelDecisions(turns, { llm, model: 'm', topic: ACME_TOPIC, cachePath, batchChars: 20_000 });
    expect(calls).toBeGreaterThan(1);
    const r = assemble(turns, d1, { mode: 'model' });
    expect(r.kept.every((m) => m.channel === '#widgets')).toBe(true);
    expect(r.report.kept_turns).toBe(40);
    expect(r.dropped[0]!.reason).toBe('unrelated chatter');
    const before = calls;
    const d2 = await modelDecisions(turns, { llm, model: 'm', topic: ACME_TOPIC, cachePath });
    expect(calls).toBe(before); // all from cache
    expect(d2).toEqual(d1);
    expect(readFileSync(cachePath, 'utf8').trim().split('\n').length).toBe(turns.length);
    rmSync(tmp, { recursive: true, force: true });
  });
  test('a failed batch keeps its turns (never drops silently)', async () => {
    const llm: Llm = { async complete() { throw new Error('boom'); } };
    const turns = segmentTurns(acmeMessages({ count: 12 }));
    const d = await modelDecisions(turns, { llm, model: 'm', topic: 't' });
    expect(d.every((x) => x.keep && x.reason.startsWith('unlabeled'))).toBe(true);
  });
});
