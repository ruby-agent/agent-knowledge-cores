// Write a history into a fresh connectome data dir, with no model calls.
// Uses only the MIT packages @animalabs/chronicle and @animalabs/context-manager.
//
// Layout produced (what connectome-host 0.21 reads):
//   <data>/sessions.json                    {version:1, activeSessionId, sessions{id→meta}}
//   <data>/sessions/<id>/                   the Chronicle store
//   <data>/sessions/<id>.import-source.json sidecar (agentName, counts)
//
// Every stored message starts with a provenance tag so the kiosk can cite it:
//   ⟦2026-03-02 10:14:05 UTC · #widgets · alice · id 123⟧ text
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import type { Message } from '../format.ts';
import { sha256 } from '../util.ts';

export const MERGE_MAX = 12_000;

export function formatTs(iso: string, tz: string): string {
  const d = new Date(iso);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(d);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${tz === 'UTC' ? 'UTC' : tz}`;
}

export function provenance(m: Message, tz: string): string {
  const meta = [formatTs(m.ts, tz)];
  if (m.channel) meta.push(m.channel);
  if (m.author) meta.push(m.author);
  meta.push(`id ${m.id}`);
  return `⟦${meta.join(' · ')}⟧ ${m.text}`;
}

export interface StoredTurn {
  participant: string;
  text: string;
  first: Message;
  ids: string[];
}

/** Tag every record and merge consecutive same-role records (up to MERGE_MAX chars). */
export function toStoredMessages(msgs: Message[], agentName: string, tz: string): StoredTurn[] {
  const out: StoredTurn[] = [];
  for (const m of msgs) {
    const participant = m.role === 'assistant' ? agentName : 'user';
    const text = provenance(m, tz);
    const last = out.at(-1);
    if (last && last.participant === participant && last.text.length + text.length < MERGE_MAX) {
      last.text += '\n\n' + text;
      last.ids.push(m.id);
      continue;
    }
    out.push({ participant, text, first: m, ids: [m.id] });
  }
  return out;
}

export function sessionIdFor(name: string): string {
  return sha256(`kc-session:${name}`).slice(0, 8);
}

export interface ImportResult {
  sessionId: string;
  storeDir: string;
  records: number;
  messages: number;
}

export async function importToDataDir(o: {
  dataDir: string;
  name: string;
  topic: string;
  agentName: string;
  messages: Message[];
  tz?: string;
}): Promise<ImportResult> {
  const tz = o.tz ?? 'UTC';
  const id = sessionIdFor(o.name);
  const sessionsDir = join(o.dataDir, 'sessions');
  const storeDir = join(sessionsDir, id);
  if (existsSync(storeDir)) throw new Error(`${storeDir} already exists; refusing to import twice`);
  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 });
  const stored = toStoredMessages(o.messages, o.agentName, tz);
  const store = JsStore.openOrCreate({ path: storeDir });
  try {
    const cm = await ContextManager.open({ store } as any);
    try {
      for (const s of stored) {
        cm.addMessage(s.participant, [{ type: 'text', text: s.text }], {
          kc: { id: s.first.id, ts: s.first.ts, channel: s.first.channel, author: s.first.author, records: s.ids.length },
        } as any);
      }
    } finally {
      await (cm as any).close?.();
    }
  } finally {
    (store as any).close?.();
  }
  const first = o.messages[0]?.ts ?? new Date(0).toISOString();
  const last = o.messages.at(-1)?.ts ?? first;
  writeFileSync(
    join(sessionsDir, `${id}.import-source.json`),
    JSON.stringify({
      name: o.name, summary: `Knowledge Core source: ${o.topic}`, createdAt: first, updatedAt: last,
      agentName: o.agentName, originalMessageCount: o.messages.length, importedMessageCount: stored.length,
      branched: false, importedAt: last, importer: 'knowledge-core kc build',
    }, null, 2) + '\n',
  );
  writeFileSync(
    join(o.dataDir, 'sessions.json'),
    JSON.stringify({
      version: 1, activeSessionId: id,
      sessions: { [id]: { id, name: o.name, manuallyNamed: true, createdAt: first, lastAccessedAt: last, messageCount: stored.length } },
    }, null, 2) + '\n',
  );
  return { sessionId: id, storeDir, records: o.messages.length, messages: stored.length };
}
