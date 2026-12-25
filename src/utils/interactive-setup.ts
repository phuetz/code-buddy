/**
 * Interactive Setup - Inspired by Mistral Vibe CLI
 *
 * Interactive wizard for configuring Code Buddy:
 * - API key setup
 * - Model selection
 * - Base URL configuration
 * - Theme selection
 */

import { getStartupProviderModels } from '../config/provider-model-data.js';
import { fallbackData } from '../config/model-fallbacks.js';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { getCodeBuddyHome, ensureCodeBuddyHome } from './codebuddy-home.js';
import { DEFAULT_BASE_URL, normalizeBaseURL } from './base-url.js';
import { readSavedKey, saveProvider } from '../config/saved-key.js';
import { chooseSavedModel } from '../config/model-owner.js';
import { isSameDestination } from '../providers/key-destination.js';
import { getSettingsManager } from './settings-manager.js';

// ============================================================================
// Types
// ============================================================================

export interface SetupConfig {
  apiKey?: string;
  baseURL?: string;
  model?: string;
  theme?: string;
}

// ============================================================================
// Readline Utilities
// ============================================================================

function createInterface(): readline.Interface {
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
}

function question(rl: readline.Interface, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(new Error('Setup input closed. Run buddy --setup in a terminal.'));
    if (process.stdin.readableEnded) return onClose();
    rl.once('close', onClose);
    rl.question(prompt, (answer) => {
      rl.off('close', onClose);
      resolve(answer.trim());
    });
  });
}

async function questionHidden(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const rl = createInterface();
    const answer = await question(rl, prompt);
    rl.close();
    return answer;
  }

  // No readline here: it would echo the key.
  process.stdout.write(prompt);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let input = '';
    const cleanup = () => {
      process.stdin.off('data', onData);
      process.stdin.off('end', onClose);
      process.stdin.off('close', onClose);
      process.stdin.pause();
      if (!process.stdin.destroyed) process.stdin.setRawMode(false);
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Setup input closed. Run buddy --setup in a terminal.'));
    };
    // A pasted key comes in one piece, often with its end of line.
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\n' || char === '\r') {
          cleanup();
          console.log(); // New line after input
          resolve(input.trim());
          return;
        }
        if (char === '\u0003' || char === '\u0004') return onClose();
        if (char === '\u007F' || char === '\b') {
          if (input.length > 0) {
            input = input.slice(0, -1);
            process.stdout.write('\b \b');
          }
        } else {
          input += char;
          process.stdout.write('*');
        }
      }
    };
    if (process.stdin.readableEnded || process.stdin.destroyed) return onClose();
    process.stdin.once('end', onClose);
    process.stdin.once('close', onClose);
    process.stdin.on('data', onData);
  });
}

// ============================================================================
// Setup Wizard
// ============================================================================

/**
 * Run the interactive setup wizard
 */
export async function runSetup(): Promise<SetupConfig> {
  const config: SetupConfig = {};

  console.log('\n' + '='.repeat(60));
  console.log('  Code Buddy - Interactive Setup');
  console.log('='.repeat(60) + '\n');

  console.log('Welcome to Code Buddy! Let\'s configure your settings.\n');

  // Step 1: Base URL. The key comes after: it is the key of this address.
  const saved = readSavedKey();
  const currentURL = saved.baseURL || DEFAULT_BASE_URL;
  const rl = createInterface();
  console.log('Step 1/4: API Base URL');
  console.log('----------------------');
  // A program (Claude CLI, Antigravity) has no address: Enter keeps it, an address replaces it.
  const program = saved.baseURL ? undefined : getSettingsManager().getSavedProvider();
  if (program) console.log(`Current provider: ${program}, which has no address. Press Enter to keep it.`);
  else console.log(`Default: ${currentURL}`);
  console.log('For local models (LM Studio, Ollama), use: http://localhost:1234/v1\n');

  const baseURL = await question(rl, program ? 'Base URL (press Enter to keep it): ' : 'Base URL (press Enter for default): ');
  if (program && !baseURL) {
    console.log(`\nKeeping ${program}: no key to give. To choose its model: buddy provider use ${program} -m <model>`);
    config.theme = await askTheme(rl);
    rl.close();
    return finishSetup(config);
  }
  if (baseURL) {
    config.baseURL = baseURL;
  }

  // Step 2: API Key
  const address = normalizeBaseURL(baseURL || currentURL);
  console.log('\nStep 2/4: API Key Configuration');
  console.log('--------------------------------');
  console.log(`The key of ${address}. It is stored encrypted in ~/.codebuddy/credentials.enc\n`);

  const isSavedHere = isSameDestination(saved.keyBaseURL, address);
  if (saved.apiKey && !saved.keyBaseURL) {
    console.log('A key is already saved, without the address it is for: it is not sent anywhere. Type the key of this address to replace it.\n');
  } else if (saved.apiKey && !isSavedHere) {
    console.log(`A key is already saved for ${saved.keyBaseURL}. A key given here replaces it; leave it empty to keep it.\n`);
  }

  // A key of the environment needs no saving: it is only offered when nothing else would be replaced.
  const environmentKey = isSameDestination(process.env.GROK_BASE_URL || DEFAULT_BASE_URL, address) ? process.env.GROK_API_KEY : undefined;
  const existingKey = isSavedHere ? saved.apiKey : saved.apiKey ? undefined : environmentKey;
  if (existingKey) {
    const masked = existingKey.slice(0, 8) + '...' + existingKey.slice(-4);
    console.log(`Existing API key found: ${masked}`);
    const useExisting = await question(rl, 'Use existing key? (Y/n): ');
    if (useExisting.toLowerCase() !== 'n') {
      config.apiKey = existingKey;
    }
  }
  rl.close();

  if (!config.apiKey) {
    config.apiKey = await questionHidden('Enter the API key of this address: ');

    if (!config.apiKey) {
      console.log('No API key provided. You can set it later with:');
      console.log('  export GROK_API_KEY=your-key');
      console.log('  or buddy onboard\n');
    }
  }

  const rl3 = createInterface();

  // Step 3: Model
  console.log('\nStep 3/4: Default Model');
  console.log('-----------------------');
  const fastModel = getStartupProviderModels().grok.defaultModel;
  console.log('Available models:');
  console.log(`  1. ${fallbackData.offlineGrokDefault} (most capable)`);
  console.log(`  2. ${fallbackData.roles.reasoning.xai} (latest)`);
  console.log(`  3. ${fastModel} (fast code generation)`);
  console.log('  4. Custom model name\n');

  // At the same address, Enter keeps the model already chosen there.
  const settings = getSettingsManager().readUserSettingsIfPresent({ preserveMissingModelFields: true });
  const kept = baseURL ? undefined : chooseSavedModel(undefined, settings)?.model;
  const modelChoice = await question(rl3, `Select model (1-4, or press Enter ${kept ? `to keep ${kept}` : `for ${fallbackData.offlineGrokDefault}`}): `);

  switch (modelChoice) {
    case '':
      if (!kept) config.model = fallbackData.offlineGrokDefault;
      break;
    case '1':
      config.model = fallbackData.offlineGrokDefault;
      break;
    case '2':
      config.model = fallbackData.roles.reasoning.xai;
      break;
    case '3':
      config.model = fastModel;
      break;
    case '4':
      config.model = await question(rl3, 'Enter custom model name: ');
      break;
    default:
      if (modelChoice) {
        config.model = modelChoice;
      } else {
        config.model = fallbackData.offlineGrokDefault;
      }
  }

  config.theme = await askTheme(rl3);
  rl3.close();
  return finishSetup(config);
}

/** Step 4: theme. */
async function askTheme(rl: readline.Interface): Promise<string> {
  console.log('\nStep 4/4: UI Theme');
  console.log('------------------');
  console.log('Available themes:');
  console.log('  1. default (balanced colors)');
  console.log('  2. dark (dark background)');
  console.log('  3. neon (vibrant colors)');
  console.log('  4. minimal (clean, simple)');
  console.log('  5. high-contrast (accessibility)\n');

  const themeChoice = await question(rl, 'Select theme (1-5, or press Enter for default): ');

  switch (themeChoice) {
    case '1':
    case '':
      return 'default';
    case '2':
      return 'dark';
    case '3':
      return 'neon';
    case '4':
      return 'minimal';
    case '5':
      return 'high-contrast';
    default:
      return themeChoice || 'default';
  }
}

function finishSetup(config: SetupConfig): SetupConfig {
  // Save configuration
  console.log('\n' + '-'.repeat(60));
  console.log('Saving configuration...');

  saveConfig(config);

  console.log('\nSetup complete! Your settings have been saved to:');
  console.log(`  ${path.join(getCodeBuddyHome(), 'user-settings.json')}\n`);

  console.log('You can now run codebuddy to start using the CLI.\n');
  console.log('Quick start:');
  console.log('  codebuddy "Hello, Code Buddy!"');
  console.log('  codebuddy --help');
  console.log('  codebuddy --list-models\n');

  return config;
}

/**
 * Save configuration to user settings: all of it, or nothing and an error.
 */
export function saveConfig(config: SetupConfig): void {
  const { apiKey, ...choice } = config;
  ensureCodeBuddyHome();
  saveProvider(Object.fromEntries(Object.entries(choice).filter(([, value]) => value)), apiKey || undefined);
  console.log('  API Key: ' + (apiKey ? 'Saved' : 'Not set'));
  console.log('  Base URL: ' + (config.baseURL || 'unchanged'));
  console.log('  Model: ' + (config.model || 'unchanged'));
  console.log('  Theme: ' + (config.theme || 'default'));
}

/**
 * Get log file path
 */
export function getLogPath(): string {
  return path.join(getCodeBuddyHome(), 'codebuddy.log');
}

/**
 * Format log file info
 */
export function formatLogInfo(): string {
  const logPath = getLogPath();
  const lines: string[] = [];

  lines.push('Log File Information');
  lines.push('='.repeat(50));
  lines.push(`Path: ${logPath}`);

  if (fs.existsSync(logPath)) {
    const stats = fs.statSync(logPath);
    lines.push(`Size: ${formatBytes(stats.size)}`);
    lines.push(`Modified: ${stats.mtime.toLocaleString()}`);
  } else {
    lines.push('Status: No log file exists yet');
  }

  lines.push('\nTo view logs:');
  lines.push(`  tail -f ${logPath}`);
  lines.push(`  less ${logPath}`);

  return lines.join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes + ' bytes';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
