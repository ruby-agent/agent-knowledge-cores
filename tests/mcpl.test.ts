import { describe, expect, test } from 'bun:test';
import { createHandler, stubFor } from '../src/mcpl.ts';
import { createMcpHttpHandler } from '../src/http.ts';
import type { Manifest } from '../src/manifest.ts';

const M = {
  kc_format: 'kc/1', name: 'acme-widgets', version: '0.1.0', topic: 'Acme gearbox v2 widget',
  time_window: { from: '2026-03-02T09:00:00.000Z', to: '2026-03-03T08:00:00.000Z', timezone: 'UTC' },
} as unknown as Manifest;

const asked: string[] = [];
const asker = async (q: string) => { asked.push(q); return q.includes('unknown') ? null : `answer to: ${q}`; };

describe('MCPL handler', () => {
  const h = createHandler(M, asker);
  test('initialize advertises tools + system injection feature set', async () => {
    const r = await h({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    expect(r.result.capabilities.experimental.mcpl.featureSets.kc.uses).toEqual(['tools', 'contextHooks.beforeInference.inject.system']);
  });
  test('featureSets/update request is answered (else hooks stay off)', async () => {
    expect(await h({ jsonrpc: '2.0', id: 2, method: 'featureSets/update', params: {} })).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
  });
  test('notifications get no reply', async () => {
    expect(await h({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeUndefined();
  });
  test('beforeInference injects the stub at system position', async () => {
    const r = await h({ jsonrpc: '2.0', id: 3, method: 'context/beforeInference', params: {} });
    expect(r.result.contextInjections).toEqual([{ namespace: 'kc/acme-widgets', position: 'system', content: stubFor(M) }]);
    expect(stubFor(M).length).toBeLessThan(900);
  });
  test('kc_ask forwards one question', async () => {
    const r = await h({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'kc_ask', arguments: { question: 'gear ratio?' } } });
    expect(r.result).toEqual({ content: [{ type: 'text', text: 'answer to: gear ratio?' }], isError: false });
    const e = await h({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'kc_ask', arguments: { question: ' ' } } });
    expect(e.error.message).toMatch(/empty/);
    const n = await h({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'kc_ask', arguments: { question: 'unknown thing' } } });
    expect(n.result.isError).toBe(true);
    const u = await h({ jsonrpc: '2.0', id: 7, method: 'nope' });
    expect(u.error.code).toBe(-32601);
  });
});

describe('MCP over HTTP handler', () => {
  const h = createMcpHttpHandler(M, asker, 'tok');
  const post = (body: unknown, auth = 'Bearer tok') =>
    h(new Request('http://x/mcp', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  test('auth, initialize, tools/list, tools/call', async () => {
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'Bearer wrong')).status).toBe(401);
    const init = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })).json();
    expect(init.result.serverInfo.name).toBe('kc');
    expect(init.result.instructions).toContain('acme-widgets');
    const list = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    expect(list.result.tools[0].name).toBe('kc_ask');
    const call = await (await post({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'kc_ask', arguments: { question: 'release date?' } } })).json();
    expect(call.result.content[0].text).toBe('answer to: release date?');
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect((await h(new Request('http://x/mcp', { headers: { authorization: 'Bearer tok' } }))).status).toBe(405);
    expect((await h(new Request('http://x/other'))).status).toBe(404);
  });
});
