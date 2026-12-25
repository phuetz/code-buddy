/**
 * Route LLM de la session en cours : clé, modèle et adresse réellement utilisés.
 *
 * Les fonctions annexes (leçons, mémoire, sous-agents, `/think`…) ne doivent pas
 * redécouvrir un fournisseur « connecté » différent de celui de la session.
 *
 * Un processus peut porter plusieurs sessions (serveur, tâches planifiées,
 * agents secondaires). Chaque agent est le propriétaire de sa route, reconnu par
 * référence. Pendant un tour, la route est celle de l'agent qui l'exécute
 * (`AsyncLocalStorage`). Hors d'un tour, elle est celle du premier agent encore
 * vivant du processus : la CLI n'a qu'une session, et ses agents secondaires ne
 * l'écrasent ni ne l'effacent. Une session créée par un serveur ne sert jamais
 * de route hors de ses tours. Aucune clé n'est journalisée.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface SessionLlmRoute {
  apiKey: string;
  model: string;
  baseURL: string;
  /** Identifiant catalogue éventuel (`openrouter`, `grok`, `ollama`…). */
  provider?: string;
}

/** Agent dont le tour s'exécute, ou `null` dans une session de serveur hors d'un tour. */
const scope = new AsyncLocalStorage<object | null>();
const routes = new WeakMap<object, () => SessionLlmRoute | null>();
let processOwner: object | null = null;

/** Déclare la route d'un agent, lue au moment où elle sert : elle suit ses changements de modèle. */
export function publishSessionLlmRoute(owner: object, read: () => SessionLlmRoute | null): void {
  routes.set(owner, read);
  // Créé pendant le tour d'un autre agent ou par un serveur : un agent secondaire.
  if (scope.getStore() === undefined) processOwner ??= owner;
}

/** L'agent s'arrête : seule sa propre route disparaît. */
export function releaseSessionLlmRoute(owner: object): void {
  routes.delete(owner);
  const releases = cleanups.get(owner);
  cleanups.delete(owner);
  releases?.forEach(release => release());
  if (processOwner === owner) processOwner = null;
}

const outsideSession = {};
const cleanups = new WeakMap<object, Set<() => void>>();

/** Lazy state per owner, also released explicitly when its agent closes. */
export function sessionResource<T extends object>(create: () => T, dispose?: (value: T) => void): () => T {
  const values = new WeakMap<object, T>();
  return () => {
    const owner = sessionOwner() ?? outsideSession;
    const existing = values.get(owner);
    if (existing) return existing;
    const value = create();
    values.set(owner, value);
    const releases = cleanups.get(owner) ?? new Set<() => void>();
    releases.add(() => {
      values.delete(owner);
      dispose?.(value);
    });
    cleanups.set(owner, releases);
    return value;
  };
}

export function sessionOwner(): object | null {
  const current = scope.getStore();
  return current === undefined ? processOwner : current;
}

export function getSessionLlmRoute(): SessionLlmRoute | null {
  const owner = sessionOwner();
  return owner ? normalized(routes.get(owner)?.() ?? null) : null;
}

/** Exécute un tour de cet agent : tout ce qui en découle voit sa route. */
export function runInSession<T>(owner: object, run: () => T): T {
  return scope.run(owner, run);
}

/** Comme {@link runInSession}, pour un tour diffusé morceau par morceau. */
export async function* streamInSession<T>(owner: object, stream: AsyncGenerator<T, void, unknown>): AsyncGenerator<T, void, unknown> {
  try {
    for (;;) {
      const step = await scope.run(owner, () => stream.next());
      if (step.done) return;
      yield step.value;
    }
  } finally {
    await scope.run(owner, () => stream.return());
  }
}

/** Crée une session de serveur : sa route ne vaut que pendant ses propres tours. */
export function runDetached<T>(create: () => T): T {
  return scope.run(null, create);
}

const FIXED_OWNER = {};

/** Route fixe du processus, pour un hôte sans agent (et les essais). `null` la retire. */
export function setSessionLlmRoute(route: SessionLlmRoute | null): void {
  releaseSessionLlmRoute(FIXED_OWNER);
  if (!normalized(route)) return;
  routes.set(FIXED_OWNER, () => route);
  processOwner = FIXED_OWNER;
}

function normalized(route: SessionLlmRoute | null): SessionLlmRoute | null {
  const apiKey = route?.apiKey?.trim();
  const model = route?.model?.trim();
  const baseURL = route?.baseURL?.trim().replace(/\/+$/, '');
  if (!apiKey || !model || !baseURL) return null;
  const provider = route?.provider?.trim();
  return { apiKey, model, baseURL, ...(provider ? { provider } : {}) };
}
