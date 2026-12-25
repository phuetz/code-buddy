/**
 * Canonical ↔ legacy tool-name map. Pure data: safe to import from the
 * Cowork renderer (Vite browser bundle). Keep Node-only code — logger,
 * ITool wrappers — in tool-aliases.ts.
 */

export const TOOL_ALIASES: Record<string, string> = {
  // Hermes core names — direct compatibility with NousResearch/hermes-agent
  terminal:     'bash',
  read_file:    'view_file',
  write_file:   'create_file',
  patch:        'str_replace_editor',
  search_files: 'search',
  web_extract:  'web_fetch',

  // shell_* — subprocess execution
  shell_exec:    'bash',
  shell_git:     'git',
  shell_docker:  'docker',
  shell_k8s:     'kubernetes',
  shell_process: 'process',

  // file_* — filesystem operations
  file_read:     'view_file',
  file_write:    'create_file',
  file_edit:     'str_replace_editor',

  // browser_* — web / browser
  browser_search: 'web_search',
  browser_fetch:  'web_fetch',
  browser_control:'browser',
  browser_screen: 'screenshot',

  // search_* — code intelligence
  search_code:        'search',
  search_symbol:      'find_symbols',
  search_refs:        'find_references',
  search_definition:  'find_definition',

  // agent_* — agent capabilities
  agent_reason:       'reason',
  agent_ask_human:    'ask_human',
  agent_create_skill: 'create_skill',
  agent_skill_search: 'skill_discover',
  agent_device:       'device_manage',

  // todo_* (already prefixed, kept for completeness)
  todo_attention:     'todo_update',
  context_restore:    'restore_context',
};

/** Reverse multi-map: legacy_name → all canonical/compat alias names in declaration order */
export const CANONICAL_NAME: Readonly<Record<string, readonly string[]>> = (() => {
  const grouped: Record<string, string[]> = {};
  for (const [alias, primary] of Object.entries(TOOL_ALIASES)) {
    const existing = grouped[primary];
    if (existing) {
      existing.push(alias);
    } else {
      grouped[primary] = [alias];
    }
  }
  const frozen: Record<string, readonly string[]> = {};
  for (const [primary, aliases] of Object.entries(grouped)) {
    frozen[primary] = Object.freeze([...aliases]);
  }
  return Object.freeze(frozen);
})();
