// Minimal Anthropic Messages client for the cheap helper calls (select --mode
// model, scrub --review). The heavy lifting (warmup, kiosk) runs inside
// connectome-host and its own provider stack.
//
// Auth: ANTHROPIC_API_KEY (x-api-key) or ANTHROPIC_AUTH_TOKEN (subscription
// OAuth bearer). Endpoint: ANTHROPIC_BASE_URL (default https://api.anthropic.com).
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const MODEL_ALIASES: Record<string, string> = {
  haiku: 'claude-haiku-5-5',
  sonnet: 'claude-sonnet-5-5',
  opus: 'claude-opus-5-5',
};

export function resolveModel(m: string | undefined, dflt = 'haiku'): string {
  const x = m || dflt;
  return MODEL_ALIASES[x] ?? x;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface CompleteRequest {
  model: string;
  system: string;
  user: string;
  maxTokens?: number;
}

export interface CompleteResult {
  text: string;
  usage: Usage;
}

export interface Llm {
  complete(req: CompleteRequest): Promise<CompleteResult>;
}

/** USD per million tokens: [input, output]. Cache reads 0.1x input, 5-minute writes 1.25x. */
export function priceFor(model: string, promptTokens = 0): [number, number] {
  if (model.startsWith('claude-opus-5-5')) return [4, 20];
  if (model.startsWith('claude-opus')) return [5, 25];
  if (model.startsWith('claude-sonnet')) return [2, 10];
  if (model.startsWith('claude-haiku-5-5')) return promptTokens > 100_000 ? [0.5, 2.5] : [0.1, 0.5];
  if (model.startsWith('claude-haiku')) return [1, 5];
  return [0, 0]; // unknown / mock
}

export function costUsd(model: string, u: Usage): number {
  const prompt = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
  const [pin, pout] = priceFor(model, prompt);
  return (
    (u.input_tokens * pin +
      u.output_tokens * pout +
      (u.cache_read_input_tokens ?? 0) * pin * 0.1 +
      (u.cache_creation_input_tokens ?? 0) * pin * 1.25) /
    1e6
  );
}

/** Running totals across calls, for reports. */
export class CostMeter {
  calls = 0;
  errors = 0;
  input = 0;
  output = 0;
  usd = 0;
  add(model: string, u: Usage) {
    this.calls++;
    this.input += u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    this.output += u.output_tokens;
    this.usd += costUsd(model, u);
  }
  toJSON() {
    return { calls: this.calls, errors: this.errors, input_tokens: this.input, output_tokens: this.output, est_cost_usd: Math.round(this.usd * 10000) / 10000 };
  }
}

// A subscription (OAuth) token is only accepted for requests whose system
// prompt opens with the Claude Code identity line.
const OAUTH_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

export function createLlm(opts: { logPath?: string; meter?: CostMeter } = {}): Llm {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const token = process.env.ANTHROPIC_AUTH_TOKEN;
  if (!apiKey && !token) throw new Error('no model credentials: set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN');
  const base = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/$/, '');
  const headers: Record<string, string> = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (apiKey) headers['x-api-key'] = apiKey;
  else {
    headers.authorization = `Bearer ${token}`;
    headers['anthropic-beta'] = 'oauth-2025-04-20';
  }
  return {
    async complete(req) {
      const system = [
        ...(apiKey ? [] : [{ type: 'text', text: OAUTH_IDENTITY }]),
        { type: 'text', text: req.system },
      ];
      const body = JSON.stringify({
        model: req.model,
        max_tokens: req.maxTokens ?? 2048,
        system,
        messages: [{ role: 'user', content: req.user }],
      });
      let lastErr = '';
      for (let attempt = 0; attempt < 4; attempt++) {
        const t0 = Date.now();
        let res: Response;
        try {
          res = await fetch(`${base}/v1/messages`, { method: 'POST', headers, body });
        } catch (e) {
          lastErr = String(e);
          await Bun.sleep(1000 * 2 ** attempt);
          continue;
        }
        const raw = await res.text();
        if (res.ok) {
          const j = JSON.parse(raw);
          const text = (j.content ?? []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('');
          const usage: Usage = j.usage ?? { input_tokens: 0, output_tokens: 0 };
          opts.meter?.add(req.model, usage);
          if (opts.logPath) {
            mkdirSync(dirname(opts.logPath), { recursive: true });
            appendFileSync(opts.logPath, JSON.stringify({ type: 'call', ts: new Date().toISOString(), model: req.model, durationMs: Date.now() - t0, usage, est_cost_usd: costUsd(req.model, usage) }) + '\n');
          }
          return { text, usage };
        }
        lastErr = `HTTP ${res.status}: ${raw.slice(0, 300)}`;
        if (res.status !== 429 && res.status < 500) break;
        await Bun.sleep(1500 * 2 ** attempt);
      }
      if (opts.meter) opts.meter.errors++;
      throw new Error(`model call failed: ${lastErr}`);
    },
  };
}

/** Pull the first JSON value (object or array) out of a model reply. */
export function parseJsonReply<T = unknown>(text: string): T {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const s = fence ? fence[1]! : text;
  const start = s.search(/[[{]/);
  if (start < 0) throw new Error('no JSON in model reply');
  const open = s[start]!;
  const close = open === '[' ? ']' : '}';
  const end = s.lastIndexOf(close);
  return JSON.parse(s.slice(start, end + 1)) as T;
}
