// claude.ai data export: conversations.json (an array of conversations, each
// with chat_messages). Branches (parent_message_uuid) are resolved by taking the
// path to the most recent message, like the web UI shows it.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Message } from '../format.ts';
import { contentText } from './blocks.ts';

interface ChatMessage {
  uuid: string;
  sender: 'human' | 'assistant';
  text?: string;
  content?: unknown[];
  created_at: string;
  parent_message_uuid?: string;
}

function activePath(msgs: ChatMessage[]): ChatMessage[] {
  if (!msgs.length) return [];
  const byId = new Map(msgs.map((m) => [m.uuid, m]));
  const hasParentLinks = msgs.some((m) => m.parent_message_uuid && byId.has(m.parent_message_uuid));
  if (!hasParentLinks) return [...msgs].sort((a, b) => a.created_at.localeCompare(b.created_at));
  let cur: ChatMessage | undefined = [...msgs].sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  const path: ChatMessage[] = [];
  const seen = new Set<string>();
  while (cur && !seen.has(cur.uuid)) {
    seen.add(cur.uuid);
    path.push(cur);
    cur = cur.parent_message_uuid ? byId.get(cur.parent_message_uuid) : undefined;
  }
  return path.reverse();
}

export function extractClaudeAi(path: string): Message[] {
  const file = statSync(path).isDirectory() ? join(path, 'conversations.json') : path;
  const convs = JSON.parse(readFileSync(file, 'utf8')) as any[];
  if (!Array.isArray(convs)) throw new Error(`${file}: expected an array of conversations`);
  const out: Message[] = [];
  for (const c of convs) {
    for (const m of activePath(c.chat_messages ?? [])) {
      const text = Array.isArray(m.content) && m.content.length ? contentText(m.content) : (m.text ?? '');
      if (!text.trim()) continue;
      out.push({
        id: m.uuid,
        ts: new Date(m.created_at).toISOString(),
        role: m.sender === 'assistant' ? 'assistant' : 'user',
        author: m.sender === 'assistant' ? 'assistant' : 'human',
        channel: `claudeai:${c.uuid}`,
        text,
      });
    }
  }
  return out;
}
