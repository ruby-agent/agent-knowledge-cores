// Hermes agent: the per-profile SQLite state database (state.db), tables
// `sessions` and `messages`. We open a private copy read-only so a running
// agent (WAL mode) is never disturbed.
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '../format.ts';
import { removeTemp } from '../util.ts';

function toolCallsText(raw: string | null): string {
  if (!raw) return '';
  try {
    const calls = JSON.parse(raw);
    if (!Array.isArray(calls)) return '';
    return calls
      .map((c: any) => `[tool_use ${c.function?.name ?? c.name ?? 'tool'}] ${String(c.function?.arguments ?? JSON.stringify(c.input ?? {})).slice(0, 2000)}`)
      .join('\n');
  } catch {
    return '';
  }
}

export function extractHermes(path: string, opts: { session?: string } = {}): Message[] {
  const db0 = statSync(path).isDirectory() ? join(path, 'state.db') : path;
  if (!existsSync(db0)) throw new Error(`no hermes state db at ${db0}`);
  const tmp = mkdtempSync(join(tmpdir(), 'kc-hermes-'));
  const db = join(tmp, 'state.db');
  copyFileSync(db0, db);
  for (const ext of ['-wal', '-shm']) if (existsSync(db0 + ext)) copyFileSync(db0 + ext, db + ext);
  const conn = new Database(db); // the copy; WAL replay needs write access to it
  try {
    const cols = new Set((conn.query('PRAGMA table_info(messages)').all() as any[]).map((c) => c.name));
    const where = ["m.role IN ('user','assistant','tool')"];
    if (cols.has('_compressed_summary')) where.push('m._compressed_summary = 0');
    const params: any[] = [];
    if (opts.session) { where.push('m.session_id = ?'); params.push(opts.session); }
    const rows = conn.query(
      `SELECT m.id, m.session_id, m.role, m.content, m.tool_calls, m.tool_name, m.timestamp,
              s.source, s.chat_id, s.user_id, s.display_name, s.model
         FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
        WHERE ${where.join(' AND ')}
        ORDER BY m.timestamp, m.id`,
    ).all(...params) as any[];
    const out: Message[] = [];
    for (const r of rows) {
      const isTool = r.role === 'tool';
      let text = isTool ? `[result: ${r.tool_name ?? 'tool'}] ${r.content ?? ''}` : (r.content ?? '');
      if (r.role === 'assistant') text = [text, toolCallsText(r.tool_calls)].filter((t) => t.trim()).join('\n');
      if (!text.trim()) continue;
      out.push({
        id: `${r.session_id}:${r.id}`,
        ts: new Date(Number(r.timestamp) * 1000).toISOString(),
        role: r.role === 'assistant' ? 'assistant' : 'user',
        author: r.role === 'assistant' ? (r.model ?? 'assistant') : isTool ? 'tool' : (r.display_name ?? r.user_id ?? 'user'),
        channel: [r.source, r.chat_id].filter(Boolean).join(':') || `hermes:${r.session_id}`,
        text,
      });
    }
    return out;
  } finally {
    conn.close();
    removeTemp(tmp);
  }
}
