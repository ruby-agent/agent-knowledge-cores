// A tiny stand-in for the Anthropic Messages API, for tests. Point a client at
// it with ANTHROPIC_BASE_URL. Supports POST /v1/messages (JSON and SSE stream)
// and /v1/messages/count_tokens. Replies are deterministic:
//   - select prompts  -> JSON labels (relevant iff the turn mentions "widget")
//   - review prompts  -> JSON flags for records containing "home address"
//   - anything else   -> if the last user text asks a question, the mock looks
//     for the best-matching line in the whole request and echoes it (so a
//     kiosk answer proves the core's content reached the model); otherwise a
//     short first-person "memory" summary (warmup compression calls).

function textOf(x: any): string {
  if (typeof x === 'string') return x;
  if (Array.isArray(x)) return x.map(textOf).join('\n');
  if (x && typeof x === 'object') {
    if (typeof x.text === 'string') return x.text;
    if (x.content !== undefined) return textOf(x.content);
  }
  return '';
}

const tokens = (s: string) => Math.max(1, Math.ceil(s.length / 4));

export function mockReply(body: any): string {
  const system = textOf(body.system);
  const msgs: any[] = body.messages ?? [];
  const last = textOf(msgs.at(-1)?.content);
  if (system.includes('You label parts of a chat history')) {
    const parts = last.split(/=== turn (\d+) ===/);
    const labels = [];
    for (let i = 1; i < parts.length; i += 2) {
      const relevant = /widget|gearbox/i.test(parts[i + 1] ?? '');
      labels.push({ turn: Number(parts[i]), relevant, reason: relevant ? 'mentions the widget work' : 'unrelated chatter' });
    }
    return JSON.stringify(labels);
  }
  if (system.includes('You review chat records')) {
    const flags = [];
    for (const m of last.matchAll(/--- record id=(\S+) ---\n([^]*?)(?=\n--- record id=|$)/g)) {
      if (/home address/i.test(m[2]!)) flags.push({ id: m[1], kind: 'pii', note: 'a home address in the record' });
    }
    return JSON.stringify(flags);
  }
  const q = last.match(/([^\n]*\?)\s*$/)?.[1];
  if (q) {
    const words = q.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
    const all = msgs.slice(0, -1).map((m) => textOf(m.content)).join('\n');
    const lines = all.split('\n').filter((l) => !l.includes('?')); // skip the questions themselves
    // rarer question words weigh more (idf), so "supplier" beats "widget"
    const df = new Map(words.map((w) => [w, lines.filter((l) => l.toLowerCase().includes(w)).length]));
    let best = '';
    let bestScore = 0;
    let bestHits = 0;
    for (const line of lines) {
      const l = line.toLowerCase();
      const hits = words.filter((w) => l.includes(w));
      const s = hits.reduce((n, w) => n + Math.log((lines.length + 1) / (df.get(w)! + 0.5)), 0);
      if (s > bestScore) { best = line; bestScore = s; bestHits = hits.length; }
    }
    bestScore = bestHits;
    return bestScore >= 2 ? `From the core: ${best.trim().slice(0, 400)}` : 'not in this core';
  }
  const ids = [...new Set(last.match(/id \d+/g) ?? [])].slice(0, 3).join(', ');
  return `I remember working through ${tokens(last)} tokens of history${ids ? ` (${ids})` : ''}; the widget work continued.`;
}

function sse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export interface MockServer {
  url: string;
  calls: Array<{ path: string; model?: string; stream?: boolean; system: string }>;
  stop(): void;
}

export function startMockAnthropic(port = 0): MockServer {
  const calls: MockServer['calls'] = [];
  const server = Bun.serve({
    port,
    hostname: '127.0.0.1',
    async fetch(req) {
      const url = new URL(req.url);
      const body: any = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
      calls.push({ path: url.pathname, model: body.model, stream: body.stream, system: textOf(body.system).slice(0, 200) });
      if (process.env.MOCK_DUMP) await Bun.write(`${process.env.MOCK_DUMP}/req-${calls.length}.json`, JSON.stringify(body, null, 1));
      if (url.pathname.endsWith('/count_tokens')) {
        return Response.json({ input_tokens: tokens(JSON.stringify(body.messages ?? []) + textOf(body.system)) });
      }
      if (!url.pathname.endsWith('/v1/messages')) return new Response('not found', { status: 404 });
      const text = mockReply(body);
      const id = `msg_mock_${calls.length}`;
      const usage = { input_tokens: tokens(JSON.stringify(body.messages ?? []) + textOf(body.system)), output_tokens: tokens(text), cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
      const message = { id, type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage };
      if (!body.stream) return Response.json(message);
      const chunks = [
        sse('message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } }),
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
        sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }),
        sse('content_block_stop', { type: 'content_block_stop', index: 0 }),
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }),
        sse('message_stop', { type: 'message_stop' }),
      ];
      return new Response(chunks.join(''), { headers: { 'content-type': 'text/event-stream', 'request-id': `req_mock_${calls.length}` } });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, calls, stop: () => server.stop(true) };
}

if (import.meta.main) {
  const s = startMockAnthropic(Number(process.argv[2] ?? 0));
  console.log(s.url);
}
