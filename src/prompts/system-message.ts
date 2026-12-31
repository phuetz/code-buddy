/** Context blocks are not the canonical instruction, even in legacy resumed histories.
 * Match the start only: a main prompt may itself describe these tags further down.
 */
export function isInterleavedContext(content: string): boolean {
  return /^(?:<(?:context(?:\s|>)|workspace_context>|runtime_settings\b|environment_context>|persistent_memory>|user_model_context>|interaction_context\b|companion_current_turn_context\b|location_context\b|code_exec_policy\b)|--- Discovered Context ---|\[Auto-Repair)/.test(content.trimStart());
}
