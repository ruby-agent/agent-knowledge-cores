// Client for connectome-host --headless JSONL IPC ($DATA_DIR/ipc.sock).
//   -> {"type":"text","content":..., "from":"console"}
//   <- inference:speech {content}       text of a round
//   <- tool:* traces                    tool calls (history--search, ...)
//   <- inference:usage {tokenUsage}     per round
//   <- lifecycle {phase:"idle", texts}  the turn is over
import { createConnection } from 'node:net';

export interface AskResult {
  answer: string | null;
  all_speech: string[];
  latency_s: number | null;
  rounds: number;
  tokens: { input: number; output: number; cacheCreation: number; cacheRead: number };
  tool_calls: Array<{ tool?: string; input?: unknown }>;
  process_cost_total_usd: number | null;
}

export function ask(sockPath: string, question: string, timeoutMs = 600_000): Promise<AskResult> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath);
    let buf = '';
    let sent = false;
    let t0 = 0;
    const speech: string[] = [];
    const tools: AskResult['tool_calls'] = [];
    const infer: any[] = [];
    let cost: number | null = null;
    let done = false;
    const finish = (err?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) return reject(err);
      const tok = { input: 0, output: 0, cacheCreation: 0, cacheRead: 0 };
      for (const u of infer) for (const k of Object.keys(tok) as (keyof typeof tok)[]) tok[k] += Number(u?.[k] ?? 0);
      resolve({
        answer: speech.at(-1) ?? null,
        all_speech: speech,
        latency_s: t0 ? Math.round((Date.now() - t0) / 10) / 100 : null,
        rounds: infer.length,
        tokens: tok,
        tool_calls: tools,
        process_cost_total_usd: cost,
      });
    };
    const timer = setTimeout(() => finish(new Error(`no answer within ${timeoutMs / 1000}s`)), timeoutMs);
    const send = () => {
      sent = true;
      t0 = Date.now();
      sock.write(JSON.stringify({ type: 'text', content: question, from: 'console' }) + '\n');
    };
    sock.on('error', (e) => finish(e));
    sock.on('close', () => finish(sent ? undefined : new Error('socket closed before the question was sent')));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let ev: any;
        try { ev = JSON.parse(line); } catch { continue; }
        const typ: string = ev.type ?? '';
        if (!sent) {
          if (typ === 'lifecycle' && ev.phase === 'ready' && !ev.replay) send();
          continue;
        }
        if (ev.replay) continue;
        if (typ === 'inference:speech') speech.push(ev.content);
        else if (typ === 'tool:started') tools.push({ tool: ev.tool ?? ev.toolName ?? ev.name, input: ev.input ?? ev.args });
        else if (typ === 'inference:usage') infer.push(ev.tokenUsage ?? {});
        else if (typ === 'usage:updated') cost = ev.totals?.estimatedCost?.total ?? cost;
        else if (typ === 'lifecycle' && ev.phase === 'idle' && (ev.texts ?? 0) >= 1) finish();
      }
    });
  });
}
