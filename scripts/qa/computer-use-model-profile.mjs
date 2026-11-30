// Test-only capability preference, identical in A and B. This changes neither
// CLI tool allowlists nor permission/confirmation policies.
export function applyDesktopQaProfile(config) {
  if (config.supportsVision !== true || config.supportsToolCalls !== true) {
    throw new Error('Desktop QA profile requires declared vision and tool support.');
  }
  if (config.enabledTools && !config.enabledTools.includes('computer_control')) {
    throw new Error('Desktop QA profile cannot override an explicit model allowlist.');
  }
  const beforeDisabledTools = [...(config.disabledTools ?? [])];
  config.disabledTools = beforeDisabledTools.filter(name => name !== 'computer_control');
  return { beforeDisabledTools, afterDisabledTools: [...config.disabledTools],
    supportsVision: config.supportsVision, supportsToolCalls: config.supportsToolCalls };
}
