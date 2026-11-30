// Test-only instrumentation shared by A and B. The GUI remains the sole actor.
// Invoke through tsx; the dynamic import uses the chosen pilot's own singleton.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve, join } from 'node:path';
import { applyDesktopQaProfile } from './computer-use-model-profile.mjs';

const root = resolve(process.argv[2]);
const destination = process.env.CODEBUDDY_QA_INPUT_TRACE;
if (process.env.CODEBUDDY_QA_DESKTOP_MODEL_PROFILE === 'true') {
  if (process.env.CODEBUDDY_CONFIG) {
    const { activateCatalogue, parseCatalogueConfig } = await import(pathToFileURL(join(root, 'src/config/model-catalogue.ts')).href);
    activateCatalogue(parseCatalogueConfig(readFileSync(process.env.CODEBUDDY_CONFIG, 'utf8'), process.env.CODEBUDDY_CONFIG));
  }
  const { getModelToolConfig } = await import(pathToFileURL(join(root, 'src/config/model-tools.ts')).href);
  const model = process.env.GROK_MODEL;
  if (!model) throw new Error('The desktop QA model must be explicit.');
  // The selected pilot owns this process-local config object. No model store,
  // source tree, user profile, or security policy is modified.
  const profile = applyDesktopQaProfile(getModelToolConfig(model));
  if (process.env.CODEBUDDY_QA_MODEL_PROFILE_TRACE) {
    writeFileSync(process.env.CODEBUDDY_QA_MODEL_PROFILE_TRACE, JSON.stringify({ model, ...profile }, null, 2));
  }
}
const { getDesktopAutomation } = await import(pathToFileURL(join(root, 'src/desktop-automation/automation-manager.ts')).href);
const automation = getDesktopAutomation();
let seq = 0;
for (const method of ['click', 'doubleClick', 'rightClick', 'moveMouse', 'drag', 'scroll', 'type', 'keyPress', 'keyDown', 'keyUp', 'hotkey']) {
  const original = automation[method].bind(automation);
  automation[method] = async (...args) => {
    const id = ++seq;
    const started = Date.now();
    if (destination) appendFileSync(destination, JSON.stringify({ id, phase: 'input', method, args, at: started }) + '\n');
    try {
      const result = await original(...args);
      if (destination) appendFileSync(destination, JSON.stringify({ id, phase: 'result', success: true, durationMs: Date.now() - started }) + '\n');
      return result;
    } catch (error) {
      if (destination) appendFileSync(destination, JSON.stringify({ id, phase: 'result', success: false, error: String(error), durationMs: Date.now() - started }) + '\n');
      throw error;
    }
  };
}
const entry = join(root, 'src/index.ts');
process.argv = [process.argv[0], entry, ...process.argv.slice(3)];
await import(pathToFileURL(entry).href);
