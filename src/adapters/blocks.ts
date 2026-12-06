// Flatten Anthropic-shaped content blocks into plain text for the common format.
// Thinking is dropped (it is not part of what was said); tool calls and results
// are kept as short bracketed lines so the history still shows what happened.

const MAX_TOOL_INPUT = 2000;
const MAX_TOOL_RESULT = 8000;

function clip(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + ` …[+${s.length - n} chars]` : s;
}

export function blockText(b: unknown, toolNames?: Map<string, string>): string {
  if (typeof b === 'string') return b;
  if (!b || typeof b !== 'object') return '';
  const o = b as Record<string, any>;
  switch (o.type) {
    case 'text':
      return typeof o.text === 'string' ? o.text : '';
    case 'thinking':
    case 'redacted_thinking':
      return '';
    case 'tool_use': {
      if (toolNames && o.id) toolNames.set(o.id, o.name);
      return `[tool_use ${o.name}] ${clip(JSON.stringify(o.input ?? {}), MAX_TOOL_INPUT)}`;
    }
    case 'tool_result': {
      const id = o.tool_use_id ?? o.toolUseId;
      const name = o.toolName ?? toolNames?.get(id) ?? 'tool';
      const body = Array.isArray(o.content) ? o.content.map((c: unknown) => blockText(c)).join('\n') : blockText(o.content);
      return `[result: ${name}${o.is_error || o.isError ? ' error' : ''}] ${clip(body, MAX_TOOL_RESULT)}`;
    }
    case 'image':
      return '[image]';
    case 'document':
      return `[document${o.title ? ' ' + o.title : ''}]`;
    default:
      return typeof o.text === 'string' ? o.text : '';
  }
}

export function contentText(content: unknown, toolNames?: Map<string, string>): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => blockText(b, toolNames))
    .filter((t) => t.trim() !== '')
    .join('\n');
}
