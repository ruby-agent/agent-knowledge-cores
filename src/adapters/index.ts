import { readMessages, type Message } from '../format.ts';
import { extractClaudeCode } from './claude-code.ts';
import { extractClaudeAi } from './claudeai.ts';
import { extractConnectome } from './connectome.ts';
import { extractHermes } from './hermes.ts';

export const SOURCES = ['connectome', 'claude-code', 'claudeai', 'hermes', 'jsonl'] as const;
export type Source = (typeof SOURCES)[number];

export interface ExtractOpts {
  session?: string;
  agent?: string;
}

export async function extract(from: string, path: string, opts: ExtractOpts = {}): Promise<Message[]> {
  switch (from as Source) {
    case 'connectome':
      return extractConnectome(path, opts);
    case 'claude-code':
      return extractClaudeCode(path);
    case 'claudeai':
      return extractClaudeAi(path);
    case 'hermes':
      return extractHermes(path, opts);
    case 'jsonl':
      return readMessages(path); // passthrough + validation
    default:
      throw new Error(`unknown source "${from}"; one of: ${SOURCES.join(', ')}`);
  }
}
