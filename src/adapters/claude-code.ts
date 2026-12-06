// Claude Code transcripts: ~/.claude/projects/<project>/<session>.jsonl
// Rows form a tree (uuid/parentUuid): we walk back from the last conversational
// row to get the active branch, drop harness rows, and merge the rows that one
// streamed assistant message was split into.
import { readFileSync, statSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Message } from '../format.ts';
import { contentText } from './blocks.ts';

const HARNESS_TEXT = /^<(command-name|local-command-stdout|command-message|local-command-caveat)>/;

function rowText(r: any, toolNames: Map<string, string>): string {
  const c = r.message?.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  const kept = r.type === 'user'
    ? c.filter((b: any) => !(b?.type === 'text' && (HARNESS_TEXT.test(String(b.text).trim()) || String(b.text).startsWith('[Request interrupted'))))
    : c;
  return contentText(kept, toolNames);
}

export function extractClaudeCodeFile(path: string): Message[] {
  const rows = readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean) as any[];
  const byId = new Map(rows.filter((r) => r.uuid).map((r) => [r.uuid, r]));
  let cur = [...rows].reverse().find((r) => r.type === 'user' || r.type === 'assistant');
  const chain: any[] = [];
  const seen = new Set<string>();
  while (cur && !seen.has(cur.uuid)) {
    seen.add(cur.uuid);
    chain.push(cur);
    cur = cur.parentUuid ? byId.get(cur.parentUuid) : undefined;
  }
  chain.reverse();

  const session = chain.find((r) => r.sessionId)?.sessionId ?? basename(path, '.jsonl');
  const toolNames = new Map<string, string>();
  const out: Message[] = [];
  for (const r of chain) {
    if (r.type !== 'user' && r.type !== 'assistant') continue;
    if (r.isMeta) continue;
    const text = rowText(r, toolNames);
    if (!text.trim()) continue;
    const role = r.type as 'user' | 'assistant';
    const last = out.at(-1);
    // merge consecutive same-role rows: the streamed blocks of one API message
    // share message.id and arrive as separate rows
    if (last && last.role === role) {
      last.text += '\n' + text;
      continue;
    }
    out.push({
      id: r.uuid,
      ts: new Date(r.timestamp ?? 0).toISOString(),
      role,
      author: role === 'assistant' ? (r.message?.model ?? 'assistant') : (r.userType ?? 'user'),
      channel: `claude-code:${session}`,
      text,
    });
  }
  return out;
}

/** A transcript file, or a directory of them (all sessions, sorted by time). */
export function extractClaudeCode(path: string): Message[] {
  if (statSync(path).isDirectory()) {
    return readdirSync(path)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .flatMap((f) => extractClaudeCodeFile(join(path, f)));
  }
  return extractClaudeCodeFile(path);
}
