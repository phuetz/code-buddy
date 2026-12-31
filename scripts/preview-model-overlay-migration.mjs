// Translate the data fields shared by the two catalogue formats. Print a
// proposal for one file at a time; only the operator merges it into a profile.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const fallbackFile = 'fallbacks.json';
const providerFile = 'provider-models.json';
const maps = {
  'chatgpt-oauth-models.json': {
    defaultModel: [providerFile, 'chatgpt.defaultModel'],
    apiAlias: [fallbackFile, 'chatgptOAuth.apiAlias'],
    apiAliasTarget: [fallbackFile, 'chatgptOAuth.aliasTarget'],
    safeFallbackModel: [fallbackFile, 'chatgptOAuth.safeFallback'],
  },
  'plugin-provider-catalogs.json': {
    'ollama.defaultChatModel': [fallbackFile, 'ollamaPluginDefault'],
    'ollama.knownContextWindows': [providerFile, 'ollama.contextWindows'],
    'groq.defaultChatModel': [providerFile, 'groq.defaultModel'],
    'groq.knownModels': [providerFile, 'groq.knownModels'],
    'bedrock.defaultChatModel': [providerFile, 'bedrock.defaultModel'],
    'bedrock.preferredModelMatch': [providerFile, 'bedrock.preferredFamily'],
    'bedrock.knownModels': [providerFile, 'bedrock.foundationModels'],
  },
};

const fallbackKeys = {
  'tokenizerDefault': 'tokenizerModel',
  'fastMode.defaultModel': 'fastMode.default',
  'fastMode.byPrefix': 'fastMode.byPrefix',
  'docsCommand.gemini': 'docsGemini',
  'openAiCompat.toolCapableFamilies': 'functionCallingModels',
  'openAiCompat.openaiPrefixes': 'openaiModelPrefixes',
  'settingsDefaults.userModels': 'userSettingsModels',
  'settingsDefaults.validatorUserModels': 'recoverySettingsModels',
  'settingsDefaults.turboquantHeavy': 'turboQuantHeavy',
  'serverModels.ollamaDefault': 'serverModels.ollama',
  'operatingModes.qualityPreferred': 'operatingModes.quality.preferred',
  'operatingModes.qualityFallback': 'operatingModes.quality.fallback',
  'operatingModes.balancedPreferred': 'operatingModes.balanced.preferred',
  'operatingModes.balancedFallback': 'operatingModes.balanced.fallback',
  'operatingModes.fastPreferred': 'operatingModes.fast.preferred',
  'peerDefaults.chatgptOauth': 'peerChatDefaults.chatgpt-oauth',
  'peerDefaults.geminiCli': 'peerChatDefaults.gemini-cli',
};
for (const id of ['ollama', 'lemonade', 'grok', 'mistral', 'gemini', 'openai']) {
  fallbackKeys[`peerDefaults.${id}`] = `peerChatDefaults.${id}`;
}
for (const key of ['defaults', 'roles', 'roleModels', 'geminiFallbackChain', 'mixtureReferences',
  'oauthProfileModels', 'offlineGrokDefault', 'offlineProviderModels', 'onboarding']) {
  fallbackKeys[key] = key;
}
maps[fallbackFile] = Object.fromEntries(Object.entries(fallbackKeys).map(([key, dest]) => [key, [fallbackFile, dest]]));

function preview(file, source) {
  const routes = maps[file];
  const fields = Object.keys(routes);
  const overlays = {};
  const manual = [];
  function walk(section, prefix) {
    for (const [key, value] of Object.entries(section)) {
      const field = prefix + key;
      // A literal dot in a JSON key is not a nested catalogue field.
      if (key.includes('.')) {
        manual.push(JSON.stringify([...prefix.split('.').filter(Boolean), key]));
      } else if (Object.hasOwn(routes, field)) {
        const [dest, dotted] = routes[field];
        let sectionOut = overlays[dest] ??= {};
        const parts = dotted.split('.');
        for (const part of parts.slice(0, -1)) sectionOut = sectionOut[part] ??= {};
        sectionOut[parts.at(-1)] = value;
      } else if (fields.some(name => name.startsWith(field + '.')) && value &&
          typeof value === 'object' && !Array.isArray(value)) {
        walk(value, field + '.');
      } else if (field !== 'note') {
        manual.push(field);
      }
    }
  }
  walk(source, '');
  return { overlays, manual };
}

try {
  const [input, ...extra] = process.argv.slice(2);
  if (!input || extra.length || !Object.hasOwn(maps, basename(input))) {
    throw new Error('Expected one legacy chatgpt-oauth-models.json, plugin-provider-catalogs.json or fallbacks.json.');
  }
  const source = JSON.parse(readFileSync(input, 'utf8'));
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('Expected a JSON object.');
  const result = preview(basename(input), source);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.manual.length) process.exitCode = 2;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
