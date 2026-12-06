import { describe, expect, test, beforeAll, afterAll } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extract } from '../src/adapters/index.ts';
import { importToDataDir } from '../src/connectome/store.ts';
import { readMessages, validateMessage, writeJsonl, inWindow } from '../src/format.ts';
import { acmeMessages } from './fixtures/acme.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'kc-adapters-')); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('jsonl', () => {
  test('passthrough normalizes and validates', async () => {
    const p = join(dir, 'in.jsonl');
    writeFileSync(p, JSON.stringify({ id: 7, ts: '2026-03-02T09:00:00Z', role: 'user', author: 'a', channel: 'c', text: 'hi' }) + '\n\n');
    const m = await extract('jsonl', p);
    expect(m).toEqual([{ id: '7', ts: '2026-03-02T09:00:00.000Z', role: 'user', author: 'a', channel: 'c', text: 'hi' }]);
  });
  test('rejects bad records with a location', () => {
    const p = join(dir, 'bad.jsonl');
    writeFileSync(p, JSON.stringify({ id: 1, ts: 'yesterday', role: 'user', text: 'x' }) + '\n');
    expect(() => readMessages(p)).toThrow(/bad.jsonl:1.*ts/);
    expect(() => validateMessage({ id: 1, ts: '2026-01-01T00:00:00Z', role: 'system', text: 'x' })).toThrow(/role/);
  });
  test('time window', () => {
    const m = acmeMessages({ count: 20 });
    const w = inWindow(m, m[5]!.ts, m[9]!.ts);
    expect(w.map((x) => x.id)).toEqual(m.slice(5, 10).map((x) => x.id));
  });
});

describe('claude-code', () => {
  test('active branch, meta/harness rows dropped, streamed rows merged', async () => {
    const rows = [
      { type: 'summary', summary: 'x' },
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: 's1', timestamp: '2026-03-02T09:00:00Z', message: { role: 'user', content: 'Plan the widget test' } },
      { type: 'user', uuid: 'm1', parentUuid: 'u1', isMeta: true, timestamp: '2026-03-02T09:00:01Z', message: { role: 'user', content: 'skill dump' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'm1', timestamp: '2026-03-02T09:00:02Z', message: { id: 'msg1', role: 'assistant', model: 'claude-x', content: [{ type: 'thinking', thinking: 'secret thoughts', signature: 'sig' }] } },
      { type: 'assistant', uuid: 'a2', parentUuid: 'a1', timestamp: '2026-03-02T09:00:03Z', message: { id: 'msg1', role: 'assistant', model: 'claude-x', content: [{ type: 'text', text: 'Running it.' }] } },
      { type: 'assistant', uuid: 'a3', parentUuid: 'a2', timestamp: '2026-03-02T09:00:04Z', message: { id: 'msg1', role: 'assistant', model: 'claude-x', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make test' } }] } },
      { type: 'user', uuid: 'r1', parentUuid: 'a3', timestamp: '2026-03-02T09:00:05Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok 12 tests' }] } },
      // dead branch (rewound)
      { type: 'user', uuid: 'dead', parentUuid: 'r1', timestamp: '2026-03-02T09:00:06Z', message: { role: 'user', content: 'abandoned question' } },
      { type: 'user', uuid: 'c1', parentUuid: 'r1', timestamp: '2026-03-02T09:00:07Z', message: { role: 'user', content: [{ type: 'text', text: '<command-name>/model</command-name>' }] } },
      { type: 'user', uuid: 'u2', parentUuid: 'c1', timestamp: '2026-03-02T09:00:08Z', message: { role: 'user', content: 'Thanks, ship it' } },
      { type: 'system', uuid: 'sys', parentUuid: 'u2', timestamp: '2026-03-02T09:00:09Z' },
    ];
    const p = join(dir, 's1.jsonl');
    writeFileSync(p, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const m = await extract('claude-code', p);
    expect(m.map((x) => x.role)).toEqual(['user', 'assistant', 'user']);
    expect(m[0]!.text).toBe('Plan the widget test');
    expect(m[1]!.text).toBe('Running it.\n[tool_use Bash] {"command":"make test"}');
    expect(m[1]!.author).toBe('claude-x');
    expect(m[2]!.text).toBe('[result: Bash] ok 12 tests\nThanks, ship it');
    expect(m.some((x) => x.text.includes('abandoned') || x.text.includes('secret thoughts') || x.text.includes('skill dump'))).toBe(false);
    expect(m[0]!.channel).toBe('claude-code:s1');
  });
});

describe('claudeai', () => {
  test('conversations.json, latest branch only', async () => {
    const conv = [{
      uuid: 'c-1', name: 'Widget chat',
      chat_messages: [
        { uuid: 'h1', sender: 'human', text: 'What ratio?', content: [{ type: 'text', text: 'What ratio?' }], created_at: '2026-03-02T09:00:00Z', parent_message_uuid: '00000000-0000-4000-8000-000000000000' },
        { uuid: 'a1', sender: 'assistant', text: 'old answer', content: [{ type: 'text', text: 'old answer' }], created_at: '2026-03-02T09:00:01Z', parent_message_uuid: 'h1' },
        { uuid: 'a2', sender: 'assistant', text: '', content: [{ type: 'text', text: '7:3' }, { type: 'tool_use', name: 'web', input: { q: 'gears' } }], created_at: '2026-03-02T09:00:05Z', parent_message_uuid: 'h1' },
      ],
    }];
    const p = join(dir, 'export');
    require('node:fs').mkdirSync(p, { recursive: true });
    writeFileSync(join(p, 'conversations.json'), JSON.stringify(conv));
    const m = await extract('claudeai', p);
    expect(m.map((x) => x.text)).toEqual(['What ratio?', '7:3\n[tool_use web] {"q":"gears"}']);
    expect(m[0]!.channel).toBe('claudeai:c-1');
  });
});

describe('hermes', () => {
  test('state.db sessions + messages, tool rows, summaries skipped', async () => {
    const p = join(dir, 'state.db');
    const db = new Database(p);
    db.run('CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, user_id TEXT, chat_id TEXT, display_name TEXT, model TEXT, started_at REAL NOT NULL)');
    db.run('CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_calls TEXT, tool_name TEXT, timestamp REAL NOT NULL, _compressed_summary INTEGER NOT NULL DEFAULT 0)');
    db.run("INSERT INTO sessions VALUES ('sA','telegram','u1','chat9','Alice','model-x',1772442000)");
    const ins = db.prepare('INSERT INTO messages (session_id, role, content, tool_calls, tool_name, timestamp, _compressed_summary) VALUES (?,?,?,?,?,?,?)');
    ins.run('sA', 'system', 'sys prompt', null, null, 1772442000, 0);
    ins.run('sA', 'user', 'check widget stock', null, null, 1772442001, 0);
    ins.run('sA', 'assistant', '', JSON.stringify([{ function: { name: 'stock', arguments: '{"sku":"W1"}' } }]), null, 1772442002, 0);
    ins.run('sA', 'tool', '42 units', null, 'stock', 1772442003, 0);
    ins.run('sA', 'assistant', '42 widgets in stock', null, null, 1772442004, 0);
    ins.run('sA', 'assistant', 'summary of earlier', null, null, 1772442005, 1);
    db.close();
    const m = await extract('hermes', p);
    expect(m.map((x) => [x.role, x.text])).toEqual([
      ['user', 'check widget stock'],
      ['assistant', '[tool_use stock] {"sku":"W1"}'],
      ['user', '[result: stock] 42 units'],
      ['assistant', '42 widgets in stock'],
    ]);
    expect(m[0]!.author).toBe('Alice');
    expect(m[0]!.channel).toBe('telegram:chat9');
    expect(m[0]!.ts).toBe(new Date(1772442001 * 1000).toISOString());
  });
});

describe('connectome', () => {
  test('round trip: import into a store, extract from a copy', async () => {
    const src = acmeMessages({ count: 30 });
    const data = join(dir, 'cdata');
    const r = await importToDataDir({ dataDir: data, name: 'rt', topic: 't', agentName: 'KC', messages: src });
    expect(r.records).toBe(30);
    const m = await extract('connectome', data);
    expect(m.length).toBe(r.messages);
    expect(m[0]!.id).toBe(src[0]!.id);
    expect(m[0]!.ts).toBe(src[0]!.ts);
    expect(m[0]!.text).toContain(src[0]!.text);
    expect(m[0]!.text).toMatch(/^⟦2026-03-02 09:00:00 UTC · #widgets · alice · id 1000⟧/);
    expect(m.find((x) => x.role === 'assistant')!.author).toBe('acme-bot');
    // the store itself is untouched by reading (opened as a copy)
    const again = await extract('connectome', join(data, 'sessions', r.sessionId));
    expect(again.length).toBe(m.length);
  });
});
