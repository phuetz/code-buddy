/** A file read lost ownership to a newer registry generation. */
export class StaleSkillReadError extends DOMException {
  constructor() {
    super('Stale skill read', 'AbortError');
  }
}

/** Only an intentional stop cancels every caller sharing a registry load. */
export class SkillRegistryShutdownError extends DOMException {
  constructor() {
    super('Skill registry shut down', 'AbortError');
  }
}
