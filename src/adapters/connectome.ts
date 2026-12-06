// connectome: read the raw messages of a Chronicle store, read-only.
// A store is OS-locked by the process that has it open and a host writes to it
// just by starting, so we always open a private COPY (minus its LOCK file).
// Uses only the MIT packages @animalabs/chronicle and @animalabs/context-manager.
import { cpSync, existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { JsStore } from '@animalabs/chronicle';
import { ContextManager } from '@animalabs/context-manager';
import type { Message } from '../format.ts';
import { contentText } from './blocks.ts';
import { removeTemp } from '../util.ts';

export interface ConnectomeOpts {
  session?: string; // session id or name (data dir input)
  agent?: string; // participant name of the agent (assistant role)
}

/** Resolve <data-dir> (with sessions.json) or a store dir to {storeDir, sessionId, agent?}. */
export function resolveStore(path: string, opts: ConnectomeOpts = {}): { storeDir: string; sessionId: string; agent?: string } {
  const idx = join(path, 'sessions.json');
  if (existsSync(idx)) {
    const index = JSON.parse(readFileSync(idx, 'utf8'));
    const sessions = Object.values(index.sessions ?? {}) as any[];
    const want = opts.session;
    const s = want
      ? sessions.find((x) => x.id === want || x.name === want) ?? sessions.find((x) => x.id.startsWith(want))
      : index.sessions?.[index.activeSessionId];
    if (!s) throw new Error(`session ${want ?? '(active)'} not found in ${idx}`);
    const sidecar = join(path, 'sessions', `${s.id}.import-source.json`);
    const agent = existsSync(sidecar) ? JSON.parse(readFileSync(sidecar, 'utf8')).agentName : undefined;
    return { storeDir: join(path, 'sessions', s.id), sessionId: s.id, agent };
  }
  if (existsSync(join(path, 'records.log')) || existsSync(join(path, 'MANIFEST'))) {
    return { storeDir: path, sessionId: basename(path) };
  }
  throw new Error(`${path}: neither a connectome data dir (sessions.json) nor a Chronicle store dir`);
}

/** Open a copy of the store and return its raw messages (current branch). */
export async function readStoreMessages(storeDir: string): Promise<any[]> {
  const tmp = mkdtempSync(join(tmpdir(), 'kc-store-'));
  const copy = join(tmp, 'store');
  cpSync(storeDir, copy, { recursive: true, filter: (src) => basename(src) !== 'LOCK' });
  const store = JsStore.open({ path: copy });
  try {
    const cm = await ContextManager.open({ store } as any);
    try {
      return cm.getAllMessages();
    } finally {
      await (cm as any).close?.();
    }
  } finally {
    (store as any).close?.();
    removeTemp(tmp);
  }
}

function guessAgent(msgs: any[]): string | undefined {
  for (const m of msgs) if (m.content?.some?.((b: any) => b?.type === 'tool_use')) return m.participant;
  const counts = new Map<string, number>();
  for (const m of msgs) if (m.participant !== 'user') counts.set(m.participant, (counts.get(m.participant) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}

export async function extractConnectome(path: string, opts: ConnectomeOpts = {}): Promise<Message[]> {
  if (!statSync(path).isDirectory()) throw new Error(`${path}: expected a directory`);
  const { storeDir, sessionId, agent: sidecarAgent } = resolveStore(path, opts);
  const raw = await readStoreMessages(storeDir);
  const agent = opts.agent ?? sidecarAgent ?? guessAgent(raw);
  const toolNames = new Map<string, string>();
  const out: Message[] = [];
  for (const m of raw) {
    const text = contentText(m.content, toolNames);
    if (!text.trim()) continue;
    // stores built by `kc build` carry the source record in metadata.kc; the
    // claude.ai importer keeps the original time in metadata.exportSource
    const src = m.metadata?.kc ?? {};
    const ts = src.ts ?? m.metadata?.exportSource?.createdAt ?? m.timestamp ?? 0;
    out.push({
      id: String(src.id ?? m.id),
      ts: new Date(ts).toISOString(),
      role: m.participant === agent ? 'assistant' : 'user',
      author: src.author ?? m.participant,
      channel: src.channel ?? `connectome:${sessionId}`,
      text,
    });
  }
  return out;
}
