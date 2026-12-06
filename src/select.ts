// kc select: keep the part of a history that is about one topic.
//
// The stream is cut into turns: a turn starts at every incoming user message
// (not a tool result) and runs over the assistant replies, tool calls and tool
// results after it. Whole turns are kept or dropped, so a kept answer never
// loses the question it answered.
//
// Two modes:
//   lexical  weighted keyword rules (no model, free, deterministic)
//   model    a cheap model labels each turn relevant/irrelevant with a reason;
//            turns are batched and decisions cached by content hash
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import type { Message } from './format.ts';
import { type CostMeter, type Llm, parseJsonReply } from './llm.ts';
import { sha256 } from './util.ts';

export type Turn = Message[];

export interface SelectConfig {
  topic: string;
  strong: string[]; // weight 3; "re:<regex>" or a literal (case-insensitive)
  weak: string[]; // weight 1
  channels: string[]; // a turn triggered from one of these channels is always kept
  minScore: number; // whole-turn score needed (with >= 1 strong hit)
  noiseTrigger?: string; // regex: housekeeping triggers that need more evidence
  noiseMinStrong: number;
  dropSingle?: string; // regex: one-record turns matching this are dropped (e.g. clock ticks)
}

export const DEFAULT_TRIGGER_EXCLUDE = /^\[(result:|delivered)/;

const STOP = new Set('the and for with from that this into about over under what when where which while work on of in to a an by at or our their its is are was were be been local'.split(' '));

export function topicKeywords(topic: string): string[] {
  const words = topic.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}_#.-]{2,}/gu) ?? [];
  return [...new Set(words.filter((w) => !STOP.has(w) && w.length >= 4))];
}

export function compile(p: string): RegExp {
  if (p.startsWith('re:')) return new RegExp(p.slice(3), 'giu');
  return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
}

function count(res: RegExp[], text: string): number {
  let n = 0;
  for (const r of res) n += text.match(r)?.length ?? 0;
  return n;
}

export function isTrigger(m: Message): boolean {
  return m.role === 'user' && !DEFAULT_TRIGGER_EXCLUDE.test(m.text);
}

export function segmentTurns(msgs: Message[]): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn = [];
  for (const m of msgs) {
    if (isTrigger(m) && cur.length) {
      turns.push(cur);
      cur = [];
    }
    cur.push(m);
  }
  if (cur.length) turns.push(cur);
  return turns;
}

export interface Decision {
  keep: boolean;
  reason: string;
}

export function lexicalDecider(cfg: SelectConfig) {
  const strong = (cfg.strong.length ? cfg.strong : topicKeywords(cfg.topic)).map(compile);
  const weak = cfg.weak.map(compile);
  const channels = new Set(cfg.channels);
  const noise = cfg.noiseTrigger ? new RegExp(cfg.noiseTrigger) : undefined;
  const dropSingle = cfg.dropSingle ? new RegExp(cfg.dropSingle) : undefined;
  const score = (t: string) => {
    const s = count(strong, t);
    return s === 0 ? 0 : 3 * s + count(weak, t);
  };
  return (turn: Turn): Decision => {
    const trig = turn[0]!;
    const text = turn.map((m) => m.text).join('\n');
    if (turn.length === 1 && dropSingle?.test(trig.text)) return { keep: false, reason: 'single-noise' };
    if (channels.has(trig.channel)) return { keep: true, reason: 'topic-channel' };
    if (score(trig.text) >= 3) return { keep: true, reason: 'trigger-keyword' };
    const sc = score(text);
    if (sc < cfg.minScore) return { keep: false, reason: 'off-topic' };
    if (noise?.test(trig.text) && count(strong, text) < cfg.noiseMinStrong) return { keep: false, reason: 'noise-trigger' };
    return { keep: true, reason: 'keyword' };
  };
}

// ---------------------------------------------------------------- model mode

export function renderTurn(turn: Turn, maxChars: number): string {
  const body = turn.map((m) => `${m.role === 'user' ? 'U' : 'A'} ${m.author}: ${m.text}`).join('\n');
  if (body.length <= maxChars) return body;
  const half = Math.floor(maxChars / 2);
  return body.slice(0, half) + `\n…[${body.length - maxChars} chars omitted]…\n` + body.slice(-half);
}

const SELECT_SYSTEM = `You label parts of a chat history for a knowledge base about ONE topic.
For every turn you get, decide if it is relevant to the topic: it discusses, decides, reports on, or
gives facts needed to understand work on that topic. Greetings, unrelated work, small talk and
generic housekeeping are irrelevant. When in doubt about a short turn that continues on-topic work, mark it relevant.
Reply with ONLY a JSON array, one object per turn, in input order:
[{"turn": <number>, "relevant": true|false, "reason": "<at most 12 words>"}]`;

export interface ModelSelectOpts {
  llm: Llm;
  model: string;
  topic: string;
  cachePath?: string;
  batchChars?: number;
  turnChars?: number;
  concurrency?: number;
  meter?: CostMeter;
}

export async function modelDecisions(turns: Turn[], o: ModelSelectOpts): Promise<Decision[]> {
  const turnChars = o.turnChars ?? 3000;
  const batchChars = o.batchChars ?? 40_000;
  const rendered = turns.map((t) => renderTurn(t, turnChars));
  const keys = rendered.map((r) => sha256(`${o.model}\n${o.topic}\n${r}`));
  const cache = new Map<string, Decision>();
  if (o.cachePath && existsSync(o.cachePath)) {
    for (const l of readFileSync(o.cachePath, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try {
        const r = JSON.parse(l);
        cache.set(r.key, { keep: r.keep, reason: r.reason });
      } catch { /* ignore a torn line */ }
    }
  }
  const todo = keys.map((k, i) => i).filter((i) => !cache.has(keys[i]!));
  const batches: number[][] = [];
  let cur: number[] = [];
  let size = 0;
  for (const i of todo) {
    if (cur.length && size + rendered[i]!.length > batchChars) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(i);
    size += rendered[i]!.length;
  }
  if (cur.length) batches.push(cur);

  const runBatch = async (b: number[]) => {
    const user = `TOPIC: ${o.topic}\n\n` + b.map((i, j) => `=== turn ${j + 1} ===\n${rendered[i]}`).join('\n\n');
    let labels: any[] = [];
    try {
      // generous: current models may think before answering, and that counts against max_tokens
      const r = await o.llm.complete({ model: o.model, system: SELECT_SYSTEM, user, maxTokens: Math.min(16_000, 2_000 + 80 * b.length) });
      labels = parseJsonReply<any[]>(r.text);
    } catch (e) {
      // keep going: unlabeled turns are kept with a reason, never silently dropped
      labels = [];
      console.error(`select: batch of ${b.length} turns failed (${(e as Error).message.slice(0, 120)}); keeping them`);
    }
    b.forEach((i, j) => {
      const l = labels.find((x) => Number(x?.turn) === j + 1);
      const d: Decision = l
        ? { keep: Boolean(l.relevant), reason: String(l.reason ?? '').slice(0, 120) || (l.relevant ? 'relevant' : 'irrelevant') }
        : { keep: true, reason: 'unlabeled (model error)' };
      cache.set(keys[i]!, d);
      if (o.cachePath && l) appendFileSync(o.cachePath, JSON.stringify({ key: keys[i], ...d }) + '\n');
    });
  };
  const conc = o.concurrency ?? 4;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(conc, batches.length) }, async () => {
      while (next < batches.length) await runBatch(batches[next++]!);
    }),
  );
  return keys.map((k) => cache.get(k)!);
}

// ---------------------------------------------------------------- report

export interface SelectResult {
  kept: Message[];
  dropped: Array<Pick<Message, 'id' | 'ts' | 'channel' | 'author'> & { head: string; reason: string }>;
  report: Record<string, unknown>;
}

export function assemble(turns: Turn[], decisions: Decision[], meta: Record<string, unknown>): SelectResult {
  const kept: Message[] = [];
  const dropped: SelectResult['dropped'] = [];
  const unlabeled = decisions.filter((d) => d.reason.startsWith('unlabeled')).length;
  const reasons: Record<string, number> = {};
  const droppedByChannel: Record<string, number> = {};
  let keptTurns = 0;
  turns.forEach((t, i) => {
    const d = decisions[i]!;
    const bucket = d.reason.split(' ')[0]!.replace(/[^\w-]/g, '') || 'other';
    reasons[(d.keep ? 'kept:' : 'dropped:') + bucket] = (reasons[(d.keep ? 'kept:' : 'dropped:') + bucket] ?? 0) + t.length;
    if (d.keep) {
      keptTurns++;
      kept.push(...t);
    } else {
      const ch = t[0]!.channel || '(none)';
      droppedByChannel[ch] = (droppedByChannel[ch] ?? 0) + t.length;
      for (const m of t) dropped.push({ id: m.id, ts: m.ts, channel: m.channel, author: m.author, head: m.text.slice(0, 160), reason: d.reason });
    }
  });
  const chars = (ms: { text?: string; head?: string }[]) => ms.reduce((n, m) => n + (m.text ?? '').length, 0);
  return {
    kept,
    dropped,
    report: {
      ...meta,
      records: turns.reduce((n, t) => n + t.length, 0),
      turns: turns.length,
      kept_turns: keptTurns,
      kept_records: kept.length,
      kept_text_chars: chars(kept),
      dropped_turns: turns.length - keptTurns,
      unlabeled_turns: unlabeled, // model mode: turns kept only because their batch failed
      dropped_records: dropped.length,
      records_by_reason: reasons,
      dropped_records_by_trigger_channel: Object.fromEntries(Object.entries(droppedByChannel).sort((a, b) => b[1] - a[1])),
      first_kept_ts: kept[0]?.ts ?? null,
      last_kept_ts: kept.at(-1)?.ts ?? null,
    },
  };
}
