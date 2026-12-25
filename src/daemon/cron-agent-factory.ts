/**
 * Construction of the per-job cron agent.
 *
 * The bridge calls this factory instead of importing `codebuddy-agent`, which
 * closed a cycle through the tool registry. The agent module registers itself
 * when it loads (in-process tool runs). CLI, daemon and server register it
 * before any path that can execute a message, tool or agent task, including
 * the default mode where `CODEBUDDY_CRON_RELIABLE` is unset.
 */

/** Task types that instantiate the cron agent. Script, skill and watchdog do not. */
export const CRON_AGENT_TASK_TYPES = ['message', 'tool', 'agent'] as const;

export interface CronAgentTaskRef {
  id: string;
  then?: string;
  task: { type: string };
}

/**
 * True when `startId` or a job reached through `then` runs an agent task.
 * An ambiguous id prefix counts when any candidate does.
 */
export function cronChainNeedsAgent(jobs: readonly CronAgentTaskRef[], startId: string): boolean {
  const seen = new Set<string>();

  const walk = (key: string): boolean => {
    const exact = jobs.find(job => job.id === key);
    const candidates = exact
      ? [exact]
      : jobs.filter(job => key.length > 0 && job.id.startsWith(key));
    if (candidates.length === 0) return false;
    if (!exact && candidates.length > 1) {
      return candidates.some(job => walk(job.id));
    }
    const current = candidates[0];
    if (!current || seen.has(current.id)) return false;
    seen.add(current.id);
    if ((CRON_AGENT_TASK_TYPES as readonly string[]).includes(current.task.type)) return true;
    if (!current.then) return false;
    return walk(current.then);
  };

  return walk(startId);
}

export interface CronTurnAgent {
  abortCurrentOperation(): void;
  releaseInstanceResources(): void;
  processUserMessage(message: string): Promise<Array<{ type: string; content: string }>>;
}

export type CronAgentFactory = (
  apiKey: string,
  baseURL: string | undefined,
  model: string | undefined,
  maxToolRounds: number,
  useRag: boolean,
) => CronTurnAgent;

let cronAgentFactory: CronAgentFactory | undefined;

export function registerCronAgentFactory(factory: CronAgentFactory): void {
  cronAgentFactory = factory;
}

export function createCronTurnAgent(
  apiKey: string,
  baseURL: string | undefined,
  model: string | undefined,
  maxToolRounds: number,
  useRag: boolean,
): CronTurnAgent {
  if (!cronAgentFactory) {
    throw new Error('cron agent factory is not registered');
  }
  return cronAgentFactory(apiKey, baseURL, model, maxToolRounds, useRag);
}
