// kc serve-http: expose kc_ask as a plain MCP server over Streamable HTTP, for
// agents that are not connectome (any MCP client). Stateless JSON mode: every
// POST /mcp carries one JSON-RPC message and gets a JSON reply (no SSE stream).
//
// Binds 127.0.0.1 by default. Set KC_HTTP_TOKEN to require
// "Authorization: Bearer <token>" (do this before binding anything else).
import { ask } from './ipc.ts';
import { cleanKiosk, startKiosk, type KioskInfo } from './kiosk.ts';
import { readTarballManifest, resolveCore } from './registry.ts';
import { toolsFor, stubFor } from './mcpl.ts';
import type { Manifest } from './manifest.ts';

export function createMcpHttpHandler(m: Manifest, asker: (q: string) => Promise<string | null>, token?: string) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    if (url.pathname !== '/mcp') return new Response('not found', { status: 404 });
    if (token && req.headers.get('authorization') !== `Bearer ${token}`) return new Response('unauthorized', { status: 401 });
    if (req.method !== 'POST') return new Response('method not allowed', { status: 405, headers: { allow: 'POST' } });
    let msg: any;
    try { msg = await req.json(); } catch { return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }, { status: 400 }); }
    if (Array.isArray(msg)) return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'batches are not supported' } }, { status: 400 });
    if (msg.id === undefined || msg.id === null) return new Response(null, { status: 202 }); // notification
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: msg.id, result });
    const err = (code: number, message: string) => Response.json({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'initialize':
        return ok({
          protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'kc', version: '0.1.0' },
          instructions: stubFor(m),
        });
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: toolsFor(m) });
      case 'tools/call': {
        if (msg.params?.name !== 'kc_ask') return err(-32602, `unknown tool ${msg.params?.name}`);
        const q = String(msg.params?.arguments?.question ?? '').trim();
        if (!q) return err(-32602, 'question is empty');
        try {
          const a = await asker(q);
          return ok({ content: [{ type: 'text', text: a ?? '(the core gave no answer)' }], isError: a === null });
        } catch (e) {
          return ok({ content: [{ type: 'text', text: `kc_ask failed: ${(e as Error).message}` }], isError: true });
        }
      }
      default:
        return err(-32601, `method not found: ${msg.method}`);
    }
  };
}

export async function serveHttp(o: { core: string; port?: number; host?: string; id?: string }): Promise<void> {
  const tarball = await resolveCore(o.core);
  const m = readTarballManifest(tarball);
  const kid = o.id ?? `http-${process.pid}`;
  let kiosk: KioskInfo | undefined;
  let starting: Promise<KioskInfo> | undefined;
  let queue: Promise<unknown> = Promise.resolve(); // one question at a time per kiosk
  const asker = (q: string) => {
    const run = async () => {
      if (!kiosk) {
        starting ??= startKiosk(tarball, { id: kid, mode: 'history' });
        kiosk = await starting;
      }
      return (await ask(kiosk.sock, q)).answer;
    };
    const p = queue.then(run, run);
    queue = p.catch(() => undefined);
    return p;
  };
  const server = Bun.serve({
    hostname: o.host ?? '127.0.0.1',
    port: o.port ?? 8765,
    idleTimeout: 255,
    fetch: createMcpHttpHandler(m, asker, process.env.KC_HTTP_TOKEN),
  });
  console.error(`kc serve-http: ${m.name}@${m.version} at http://${server.hostname}:${server.port}/mcp`);
  const stop = async () => {
    server.stop(true);
    if (kiosk || starting) { await starting?.catch(() => undefined); await cleanKiosk(kid); }
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  await new Promise(() => undefined);
}
