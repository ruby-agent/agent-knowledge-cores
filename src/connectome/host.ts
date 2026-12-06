// THE ONLY FILE THAT TOUCHES connectome-host INTERNALS.
//
// @animalabs/connectome-host ships without a license file, so knowledge-core
// never copies any of its code. It is an optional runtime peer the user
// installs; this adapter imports it at runtime from wherever it is installed
// (KC_CONNECTOME_HOST=<package dir>, or node resolution from this repo).
//
// Why we import host internals at all (instead of building the memory strategy
// from the MIT @animalabs/context-manager directly): a kiosk is a running
// connectome-host, and a Chronicle store opened under a different strategy
// configuration re-chunks its frontier, i.e. the kiosk would redo (and pay for)
// part of the warmup. The host resolves a recipe into a strategy with its own
// defaults (adaptive resolution, kv-unified folding with its cache policy,
// head/recent windows, message caps), and those defaults move between host
// releases. Calling the host's own buildFrameworkStrategy(recipe) is the only
// way to guarantee build == kiosk without copying that logic. The same goes
// for the host's provider stack (subscription auth, call logging, retry).
//
// Used for: `kc build` warmup, and locating the host entrypoint for kiosks.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface HostInfo {
  dir: string;
  version: string;
  entry: string; // src/index.ts (run with bun)
}

export function findHost(): HostInfo {
  let dir = process.env.KC_CONNECTOME_HOST;
  if (!dir) {
    try {
      dir = dirname(Bun.resolveSync('@animalabs/connectome-host/package.json', import.meta.dir));
    } catch {
      throw new Error(
        'connectome-host not found. Install @animalabs/connectome-host (it is an optional peer of knowledge-core) ' +
          'or set KC_CONNECTOME_HOST=<path to the installed package dir>.',
      );
    }
  }
  dir = resolve(dir);
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) throw new Error(`KC_CONNECTOME_HOST=${dir}: no package.json`);
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (pkg.name !== '@animalabs/connectome-host') throw new Error(`${dir} is ${pkg.name}, not @animalabs/connectome-host`);
  return { dir, version: pkg.version, entry: join(dir, 'src', 'index.ts') };
}

export function hostAvailable(): boolean {
  try {
    findHost();
    return true;
  } catch {
    return false;
  }
}

/** Import a package the way the host resolves it, so we share its module instances. */
async function hostDep(host: HostInfo, name: string): Promise<any> {
  return import(Bun.resolveSync(name, host.dir));
}

async function hostSrc(host: HostInfo, rel: string): Promise<any> {
  return import(join(host.dir, 'src', rel));
}

export function hostPackageVersions(host: HostInfo): Record<string, string> {
  const out: Record<string, string> = { 'connectome-host': host.version };
  for (const n of ['chronicle', 'context-manager', 'agent-framework', 'membrane']) {
    try {
      const p = Bun.resolveSync(`@animalabs/${n}/package.json`, host.dir);
      out[n] = JSON.parse(readFileSync(p, 'utf8')).version;
    } catch { /* not resolvable */ }
  }
  return out;
}

export interface WarmupOpts {
  recipePath: string;
  dataDir: string;
  sessionId: string;
  logPath: string; // llm call log (host format)
  progressPath: string;
  maxCalls?: number;
  log?: (s: string) => void;
}

export interface WarmupResult {
  calls: number;
  aborted: boolean;
  converged: boolean;
  final: Record<string, any>;
}

/**
 * Drive the session's memory strategy to convergence (no L1 / merge work left),
 * with the exact strategy the kiosk recipe will run. Resumable: progress lives
 * in the store, so a second run continues where the first stopped.
 */
export async function warmup(o: WarmupOpts): Promise<WarmupResult> {
  const host = findHost();
  const log = o.log ?? ((s: string) => console.error(s));
  const { JsStore } = await hostDep(host, '@animalabs/chronicle');
  const { ContextManager } = await hostDep(host, '@animalabs/context-manager');
  const { Membrane } = await hostDep(host, '@animalabs/membrane');
  const { loadRecipe, recipeModel } = await hostSrc(host, 'recipe.ts');
  const { buildFrameworkStrategy } = await hostSrc(host, 'framework-strategy.ts');
  const { LoggingAnthropicAdapter } = await hostSrc(host, 'logging-adapter.ts');
  const { hostMembraneRetry } = await hostSrc(host, 'membrane-retry.ts');
  const { recipeFormatter } = await hostSrc(host, 'recipe-formatter.ts');
  const { membraneCachingOverride } = await hostSrc(host, 'framework-agent-config.ts');

  const recipe = await loadRecipe(o.recipePath);
  const model = recipeModel(recipe, undefined);
  const agentName: string = recipe.agent.name;
  const tz: string = recipe.agent.timezone ?? 'UTC';
  const apiKey = process.env.ANTHROPIC_API_KEY;
  const token = process.env.ANTHROPIC_AUTH_TOKEN;
  if (!apiKey && !token) throw new Error('no model credentials: set ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN');

  let calls = 0;
  const adapter = new LoggingAnthropicAdapter(
    {
      ...(apiKey ? { apiKey } : { authToken: token }),
      ...(apiKey ? {} : { defaultHeaders: { 'anthropic-beta': ['oauth-2025-04-20', ...(recipe.agent.anthropicBetas ?? [])].join(',') } }),
      baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
      cacheKeepalive: { enabled: false },
    },
    o.logPath,
    undefined,
    () => { calls++; },
  );
  const membrane = new Membrane(adapter, {
    retry: hostMembraneRetry(recipe.agent.retry),
    formatter: recipeFormatter(recipe, recipe.agent.provider ?? 'anthropic', model),
    ...membraneCachingOverride(recipe, model),
    assistantParticipant: agentName,
  });
  const strategy = buildFrameworkStrategy(recipe, model, tz, undefined, agentName);
  const store = JsStore.openOrCreate({ path: join(o.dataDir, 'sessions', o.sessionId) });
  const cm = await ContextManager.open({ store, strategy, membrane, namespace: `agents/${agentName}` });

  const t0 = Date.now();
  const snap = () => strategy.getProgressSnapshot();
  const s0 = snap();
  log(`warmup: model ${model}, ${cm.getAllMessages().length} msgs, chunks ${s0.chunksCompressed}/${s0.totalChunks}, L1 queue ${s0.l1QueueLength}, merges ${s0.mergeQueueLength}`);
  let lastLine = 0;
  let idle = 0;
  let aborted = false;
  let final: Record<string, any> = {};
  try {
    for (;;) {
      const s = snap();
      const now = Date.now();
      if (now - lastLine > 30_000) {
        lastLine = now;
        appendFileSync(o.progressPath, JSON.stringify({ t: Math.round((now - t0) / 1000), calls, ...s }) + '\n');
        log(`[${Math.round((now - t0) / 1000)}s] calls ${calls} chunks ${s.chunksCompressed}/${s.totalChunks} L1q ${s.l1QueueLength} mergeq ${s.mergeQueueLength}`);
      }
      if (s.l1QueueLength === 0 && s.mergeQueueLength === 0 && !s.pending) break;
      if (o.maxCalls !== undefined && calls >= o.maxCalls) { aborted = true; break; }
      const before = calls;
      await cm.tick();
      if (calls === before && !snap().pending) {
        if (++idle > 200) { log('warmup: no progress for 200 ticks; stopping'); aborted = true; break; }
        await Bun.sleep(250);
      } else idle = 0;
    }
  } finally {
    final = { t: Math.round((Date.now() - t0) / 1000), calls, final: true, aborted, ...snap() };
    appendFileSync(o.progressPath, JSON.stringify(final) + '\n');
    await cm.close?.();
    store.close?.();
  }
  return { calls, aborted, converged: !aborted && final.l1QueueLength === 0 && final.mergeQueueLength === 0, final };
}
