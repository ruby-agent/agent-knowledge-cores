// The common message format every adapter produces and every later stage reads.
// One JSON object per line:
//   {id, ts, role: "user"|"assistant", author, channel, text}
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Role = 'user' | 'assistant';

export interface Message {
  id: string;
  ts: string; // ISO-8601 UTC, e.g. 2026-03-01T10:00:00.000Z
  role: Role;
  author: string;
  channel: string;
  text: string;
}

export function validateMessage(x: unknown, where = ''): Message {
  const fail = (why: string): never => {
    throw new Error(`invalid message${where ? ' at ' + where : ''}: ${why}`);
  };
  if (!x || typeof x !== 'object' || Array.isArray(x)) fail('not an object');
  const o = x as Record<string, unknown>;
  if (o.id === undefined || o.id === null || o.id === '') fail('missing id');
  if (typeof o.ts !== 'string' || Number.isNaN(Date.parse(o.ts))) fail('ts must be an ISO date string');
  if (o.role !== 'user' && o.role !== 'assistant') fail(`role must be user|assistant, got ${JSON.stringify(o.role)}`);
  if (typeof o.text !== 'string') fail('text must be a string');
  return {
    id: String(o.id),
    ts: new Date(o.ts as string).toISOString(),
    role: o.role as Role,
    author: typeof o.author === 'string' ? o.author : '',
    channel: typeof o.channel === 'string' ? o.channel : '',
    text: o.text as string,
  };
}

export function readJsonl<T = unknown>(path: string): T[] {
  const out: T[] = [];
  const lines = readFileSync(path, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!.trim();
    if (!l) continue;
    try {
      out.push(JSON.parse(l) as T);
    } catch {
      throw new Error(`${path}:${i + 1}: not valid JSON`);
    }
  }
  return out;
}

export function readMessages(path: string): Message[] {
  return readJsonl(path).map((r, i) => validateMessage(r, `${path}:${i + 1}`));
}

export function writeJsonl(path: string, rows: unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''));
}

export function writeJson(path: string, obj: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 1) + '\n');
}

/** Keep messages with from <= ts <= to (either bound optional). */
export function inWindow(msgs: Message[], from?: string, to?: string): Message[] {
  const f = from ? Date.parse(from) : -Infinity;
  const t = to ? Date.parse(to) : Infinity;
  if (Number.isNaN(f) || Number.isNaN(t)) throw new Error('--from-ts/--to-ts must be ISO dates');
  return msgs.filter((m) => {
    const x = Date.parse(m.ts);
    return x >= f && x <= t;
  });
}

/** Stable sort by time; ties keep input order. */
export function sortByTs(msgs: Message[]): Message[] {
  return msgs
    .map((m, i) => [m, i] as const)
    .sort((a, b) => Date.parse(a[0].ts) - Date.parse(b[0].ts) || a[1] - b[1])
    .map(([m]) => m);
}
