// kc serve-mcpl: attach a Knowledge Core to a connectome agent.
//
// A stdio MCP server with the MCPL extension (experimental.mcpl 0.5):
//   - on every inference it answers context/beforeInference with a short stub
//     at position `system` ("you have KC <name> about <topic>; use kc_ask");
//   - it offers one tool, kc_ask(question), which lazily starts a kiosk from
//     the core and forwards the question to it.
// Detach = remove the server from the consumer's recipe. A `system` injection
// is placed per compile and never stored, so stub and tool are gone at the
// next inference. The kiosk is stopped and moved to the trash on exit.
//
// Consumer recipe entry (system injection is deny-by-default, so grant it):
//   "mcpServers": { "kc": { "command": "kc", "args": ["serve-mcpl", "--core", "acme-widgets@0.1.0"],
//       "enabledCapabilities": ["tools", "contextHooks.beforeInference.inject.system"],
//       "requestTimeoutMs": 300000 } }
import { ask } from './ipc.ts';
import { cleanKiosk, startKiosk, type KioskInfo } from './kiosk.ts';
import { resolveCore, readTarballManifest } from './registry.ts';
import type { Manifest } from './manifest.ts';

export function stubFor(m: Manifest): string {
  return (
    `[Knowledge Core attached: ${m.name}@${m.version}] You have read access to a Knowledge Core: the frozen memory of ` +
    `earlier work about: ${m.topic}. Window: ${m.time_window.from} to ${m.time_window.to}. For any question about that work ` +
    '(decisions, who said what, numbers, dates, identifiers), call the tool kc_ask with one self-contained question; it ' +
    'answers from the core with timestamped citations, or says "not in this core". Do not guess these facts yourself; ' +
    'each call takes ~10-60 s.'
  );
}

export function toolsFor(m: Manifest) {
  return [{
    name: 'kc_ask',
    description: `Ask the attached Knowledge Core '${m.name}' (${m.topic.slice(0, 160)}). One self-contained question per call. ` +
      'Returns the answer with timestamps / record ids, or "not in this core".',
    inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
  }];
}

export const CAPABILITIES = {
  tools: {},
  experimental: {
    mcpl: {
      version: '0.5',
      contextHooks: { beforeInference: { inject: { system: true } } },
      featureSets: { kc: { description: 'Knowledge Core stub + kc_ask', uses: ['tools', 'contextHooks.beforeInference.inject.system'] } },
    },
  },
};

export interface McplOpts {
  core: string;
  id?: string;
  freshPerAsk?: boolean;
  askTimeoutMs?: number;
}

/** Protocol core, separated from stdio so tests can drive it. */
export function createHandler(m: Manifest, asker: (q: string) => Promise<string | null>) {
  return async (msg: any): Promise<any | undefined> => {
    const { id, method } = msg ?? {};
    const params = msg?.params ?? {};
    if (method === undefined || id === undefined || id === null) return undefined; // response or notification
    const ok = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    try {
      switch (method) {
        case 'initialize':
          return ok({ protocolVersion: '2024-11-05', capabilities: CAPABILITIES, serverInfo: { name: 'kc', version: '0.1.0' } });
        case 'ping':
        case 'featureSets/update': // must be answered as a request, or the hook surface stays off
          return ok({});
        case 'tools/list':
          return ok({ tools: toolsFor(m) });
        case 'tools/call': {
          if (params.name !== 'kc_ask') throw new Error(`unknown tool ${params.name}`);
          const q = String(params.arguments?.question ?? '').trim();
          if (!q) throw new Error('question is empty');
          const a = await asker(q);
          return ok({ content: [{ type: 'text', text: a ?? '(the core gave no answer)' }], isError: a === null });
        }
        case 'context/beforeInference':
          return ok({ featureSet: 'kc', contextInjections: [{ namespace: `kc/${m.name}`, position: 'system', content: stubFor(m) }] });
        default:
          return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } };
      }
    } catch (e) {
      return { jsonrpc: '2.0', id, error: { code: -32000, message: String((e as Error).message).slice(0, 500) } };
    }
  };
}

export async function serveMcpl(o: McplOpts): Promise<void> {
  const tarball = await resolveCore(o.core);
  const m = readTarballManifest(tarball);
  const kid = o.id ?? `attach-${process.pid}`;
  const log = (...a: unknown[]) => console.error('[kc mcpl]', ...a);
  let kiosk: KioskInfo | undefined;
  let starting: Promise<KioskInfo> | undefined;
  const getKiosk = async (fresh: boolean) => {
    if (!kiosk || fresh) {
      starting ??= startKiosk(tarball, { id: kid, mode: 'history' }).finally(() => { starting = undefined; });
      kiosk = await starting;
      log('kiosk up', kiosk.sock);
    }
    return kiosk;
  };
  const handler = createHandler(m, async (q) => {
    const k = await getKiosk(Boolean(o.freshPerAsk));
    const r = await ask(k.sock, q, o.askTimeoutMs ?? 600_000);
    log('kc_ask', JSON.stringify(q.slice(0, 120)), '->', r.latency_s, 's');
    return r.answer;
  });
  const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + '\n');
  let cleaning = false;
  const cleanup = async () => {
    if (cleaning) return;
    cleaning = true;
    if (kiosk || starting) {
      await starting?.catch(() => undefined);
      await cleanKiosk(kid);
      log('kiosk cleaned', kid);
    }
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  log('start', `${m.name}@${m.version}`, 'stub chars', stubFor(m).length);
  let buf = '';
  for await (const chunk of process.stdin) {
    buf += Buffer.from(chunk).toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      // tools/call can take a minute: don't block pings and hooks behind it
      handler(msg).then((res) => res && send(res));
    }
  }
  await cleanup();
}
