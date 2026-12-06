// kc scrub: remove secrets before a history becomes a Knowledge Core.
//
// Stage 1 (always): regex rules for well-known secret shapes. A match is
// replaced by [REDACTED:<rule>]; for key=value rules only the value goes.
// Stage 2 (--review): a model reads the stage-1 output and FLAGS residual
// secrets / personal data for a human. It never edits the text itself.
//
// Reports never contain a secret value: examples are taken from the already
// redacted text, and model descriptions are masked again before writing.
import type { Message } from './format.ts';
import { type CostMeter, type Llm, parseJsonReply } from './llm.ts';

export interface Rule {
  name: string;
  re: RegExp;
  /** capture group holding the secret (default: whole match) */
  group?: number;
  pii?: boolean;
}

// Order matters: specific shapes first, the generic key=value rule last.
export const RULES: Rule[] = [
  { name: 'pem_private_key', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
  { name: 'aws_access_key_id', re: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA)[0-9A-Z]{16}\b/g },
  { name: 'aws_secret_access_key', re: /\baws_secret_access_key\b["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})\b/gi, group: 1 },
  { name: 'anthropic_key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai_key', re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g },
  { name: 'github_token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})/g },
  { name: 'gitlab_token', re: /\bglpat-[A-Za-z0-9_-]{20,}/g },
  { name: 'slack_token', re: /\bxox[abposre]-[A-Za-z0-9-]{10,}/g },
  { name: 'slack_webhook', re: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g },
  { name: 'google_api_key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { name: 'stripe_key', re: /\b(?:sk|rk|pk)_(?:live|test)_[0-9A-Za-z]{16,}/g },
  { name: 'telegram_bot_token', re: /\b\d{8,10}:AA[A-Za-z0-9_-]{33}\b/g },
  { name: 'npm_token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: 'url_credentials', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:([^\s@/]{3,})@[^\s/]+/gi, group: 1 },
  {
    name: 'url_token_param',
    re: /[?&](?:access_token|refresh_token|id_token|token|t|sig|signature|api_key|apikey|key|X-Amz-Signature|X-Amz-Security-Token)=([^&\s"'#<>]{16,})/gi,
    group: 1,
  },
  { name: 'bearer_token', re: /\b(?:Authorization:\s*)?Bearer\s+([A-Za-z0-9._~+/=-]{20,})/gi, group: 1 },
  {
    name: 'key_value_secret',
    re: /\b(?:password|passwd|pwd|passphrase|secret|client_secret|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|token)\b["']?\s*[:=]\s*["']?([^\s"',;)}\]]{6,})/gi,
    group: 1,
  },
  // personal data, only with --pii
  { name: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, pii: true },
  { name: 'phone', re: /(?<![\w+])\+?\d[\d ()-]{8,}\d(?!\w)/g, pii: true },
];

const PLACEHOLDER = /\[REDACTED:[a-z_]+\]/;

/**
 * Values of key=value / URL rules that are not secrets: variables and
 * templates (${X}, $(cmd), <token>), masks and already-redacted markers
 * ([REDACTED], ***), ALLCAPS placeholders (USER:PASSWORD@HOST), paths, and
 * code literals (null/true/...).
 */
export function isPlaceholderValue(v: string): boolean {
  return (
    /^(?:\$|<|\{\{|%\(|\[(?:REDACTED|redacted|HIDDEN|MASKED|FILTERED)|\*{3,}|x{3,}$|•+)/i.test(v) ||
    /^[A-Z][A-Z_]{2,}$/.test(v) ||
    /^\/[\w.-]+\//.test(v) ||
    /^(?:null|none|nil|true|false|undefined|changeme|example|secret|password|token)$/i.test(v)
  );
}

export interface ScrubHit {
  id: string;
  rule: string;
  context: string; // from the redacted text: the secret itself is never shown
}

export function scrubText(text: string, opts: { pii?: boolean } = {}): { text: string; hits: { rule: string; index: number }[] } {
  const hits: { rule: string; index: number }[] = [];
  let out = text;
  for (const rule of RULES) {
    if (rule.pii && !opts.pii) continue;
    out = out.replace(rule.re, (...args) => {
      const match = args[0] as string;
      const offset = args.at(-2) as number;
      const g = rule.group ? (args[rule.group] as string | undefined) : undefined;
      if (rule.group && !g) return match;
      const secret = g ?? match;
      if (PLACEHOLDER.test(secret)) return match; // already redacted by an earlier rule
      if (rule.group && isPlaceholderValue(secret)) return match;
      hits.push({ rule: rule.name, index: offset });
      return g ? match.replace(g, `[REDACTED:${rule.name}]`) : `[REDACTED:${rule.name}]`;
    });
  }
  return { text: out, hits };
}

function context(text: string, rule: string): string {
  const tag = `[REDACTED:${rule}]`;
  const i = text.indexOf(tag);
  if (i < 0) return '';
  return text.slice(Math.max(0, i - 40), i + tag.length + 40).replace(/\s+/g, ' ');
}

export interface ScrubResult {
  clean: Message[];
  report: {
    records: number;
    records_changed: number;
    stage1: { total: number; by_rule: Record<string, number>; examples: ScrubHit[] };
    stage2?: { model: string; reviewed_records: number; flagged: Flag[]; cost?: unknown };
  };
}

export function scrubStage1(msgs: Message[], opts: { pii?: boolean; maxExamples?: number } = {}): ScrubResult {
  const byRule: Record<string, number> = {};
  const examples: ScrubHit[] = [];
  let changed = 0;
  let total = 0;
  const clean = msgs.map((m) => {
    const r = scrubText(m.text, opts);
    const author = scrubText(m.author, opts).text;
    if (!r.hits.length) return author === m.author ? m : { ...m, author };
    changed++;
    for (const h of r.hits) {
      total++;
      byRule[h.rule] = (byRule[h.rule] ?? 0) + 1;
      if (examples.length < (opts.maxExamples ?? 50)) examples.push({ id: m.id, rule: h.rule, context: context(r.text, h.rule) });
    }
    return { ...m, author, text: r.text };
  });
  return { clean, report: { records: msgs.length, records_changed: changed, stage1: { total, by_rule: byRule, examples } } };
}

// ---------------------------------------------------------------- stage 2

export interface Flag {
  id: string;
  kind: string; // secret | credential | pii | other
  note: string; // masked description; never the value itself
}

const REVIEW_SYSTEM = `You review chat records that will be shared as a knowledge base. Regex redaction
already ran ([REDACTED:...] marks removed values). Find what is LEFT that must not be shared:
secrets (passwords, API keys, tokens, private keys, connection strings with credentials, session
cookies), and personal data of private persons (home addresses, phone numbers, personal emails,
government ids, bank cards). Ordinary work content, product names, code, public URLs and names of
people in a work context are fine.
NEVER repeat a secret or personal value in your answer: describe where it is, e.g.
"DB password after 'psql -W' in the second paragraph".
Reply with ONLY a JSON array (empty if nothing): [{"id": "<record id>", "kind": "secret|credential|pii|other", "note": "<where/what, without the value>"}]`;

/** Mask anything token-like the model may have echoed despite instructions. */
export function maskNote(s: string): string {
  return scrubText(s, { pii: true }).text.replace(/[A-Za-z0-9_\-+/=]{24,}/g, (t) => `${t.slice(0, 3)}…(${t.length} chars)`);
}

export async function scrubStage2(
  msgs: Message[],
  o: { llm: Llm; model: string; batchChars?: number; recordChars?: number; concurrency?: number; meter?: CostMeter },
): Promise<Flag[]> {
  const recordChars = o.recordChars ?? 4000;
  const batchChars = o.batchChars ?? 40_000;
  const batches: Message[][] = [];
  let cur: Message[] = [];
  let size = 0;
  for (const m of msgs) {
    const n = Math.min(m.text.length, recordChars) + 40;
    if (cur.length && size + n > batchChars) {
      batches.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(m);
    size += n;
  }
  if (cur.length) batches.push(cur);
  const flags: Flag[] = [];
  const ids = new Set(msgs.map((m) => m.id));
  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const b = batches[next++]!;
      const user = b.map((m) => `--- record id=${m.id} ---\n${m.text.slice(0, recordChars)}`).join('\n');
      try {
        const r = await o.llm.complete({ model: o.model, system: REVIEW_SYSTEM, user, maxTokens: 8000 });
        for (const f of parseJsonReply<any[]>(r.text)) {
          if (!f || !ids.has(String(f.id))) continue;
          flags.push({ id: String(f.id), kind: String(f.kind ?? 'other').slice(0, 20), note: maskNote(String(f.note ?? '')).slice(0, 300) });
        }
      } catch (e) {
        flags.push({ id: b[0]!.id, kind: 'review-error', note: `batch of ${b.length} records not reviewed: ${(e as Error).message.slice(0, 120)}` });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 4, batches.length) }, worker));
  return flags;
}
