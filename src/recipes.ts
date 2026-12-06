// connectome-host recipes generated for a Knowledge Core.
// kiosk.json        folded memory + history tools (search/extract the raw record)
// kiosk-folded.json folded memory only, no tools
// baseline.json     same model, empty memory (eval mode A)

export interface RecipeOpts {
  name: string;
  topic: string;
  agentName: string;
  model: string;
  budget: number;
  tz: string;
  window: { from: string; to: string };
}

function kioskPrompt(o: RecipeOpts, withTools: boolean): string {
  const lines = [
    `You are a Knowledge Core (KC) kiosk named "${o.name}": a read-only copy of an agent's memory about ONE topic: ${o.topic}.`,
    `The memory covers ${o.window.from} to ${o.window.to}.`,
    '',
    withTools
      ? 'Everything you know about this topic is in your own memory: the history in your context (your recollections and the raw messages) and, through your history tools, the uncompressed record behind it.'
      : 'Everything you know about this topic is in your own memory: the history in your context (your recollections and the raw messages still in view). You have NO tools.',
    'Every raw message starts with a provenance tag like ⟦2026-03-02 10:14:05 UTC · channel · author · id 123⟧.',
    'The record is a conversation between people (and tools) and the agent whose memory you are. The agent\'s own past replies are part of the record: what it said, reported or decided then is a fact about that work, so use and cite those messages like any other.',
    '',
    'Rules:',
    '1. Answer ONLY from your memory of this topic. Do not use general knowledge to fill gaps and do not guess.',
    withTools
      ? '2. Before you state any number, date, time, identifier, file/branch name or person\'s name, unfold the raw history (history--search / history--extract) and confirm it there.'
      : '2. When you state a number, date, identifier, file/branch name or person\'s name that you see verbatim in a raw message, cite it; if it comes only from a recollection, say so (it may be imprecise).',
    '3. Cite the timestamp (and the id when you have it) of the message that supports each concrete fact, e.g. [2026-03-02 10:14 UTC, id 123].',
    '4. If the answer is not in your memory, say exactly: "not in this core" and invent nothing.',
    '5. Be concise: answer first, then the citations. No greetings, no offers of follow-up.',
    withTools ? 'You cannot act in the world: no messages, no tools besides reading your own history.' : 'You cannot act in the world; do not try to call any tool.',
  ];
  return lines.join('\n');
}

function base(o: RecipeOpts, name: string, description: string, agentName: string, systemPrompt: string, history: boolean) {
  return {
    name,
    description,
    agent: {
      name: agentName,
      model: o.model,
      timezone: o.tz,
      clock: false,
      maxTokens: 4096,
      contextBudgetTokens: o.budget,
      cacheKeepalive: { enabled: false },
      systemPrompt,
    },
    mcpServers: {},
    modules: { history, workspace: false, subagents: false, lessons: false, retrieval: false },
  };
}

export function kioskRecipe(o: RecipeOpts) {
  return base(o, `KC kiosk ${o.name}`, `Knowledge Core kiosk: answers questions about "${o.topic}" from folded memory, with history tools.`, o.agentName, kioskPrompt(o, true), true);
}

export function kioskFoldedRecipe(o: RecipeOpts) {
  return base(o, `KC kiosk ${o.name} (folded only)`, `Knowledge Core kiosk: answers questions about "${o.topic}" from folded memory only.`, o.agentName, kioskPrompt(o, false), false);
}

export function baselineRecipe(o: Pick<RecipeOpts, 'model' | 'budget' | 'tz'>) {
  const prompt = 'You are an assistant at an engineering company. Answer the question as well as you can. If you do not know, say "I don\'t know" rather than guessing. Be concise.';
  return base({ ...o, name: 'baseline', topic: '', agentName: 'Baseline', window: { from: '', to: '' } }, 'Baseline (no KC)', 'Eval baseline: same model, no memory, no servers.', 'Baseline', prompt, false);
}
