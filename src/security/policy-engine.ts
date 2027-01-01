import fs from 'node:fs';
import path from 'node:path';
import { validateWorkspacePath } from '../workspace/workspace-isolation.js';
import { isPlainReader, plainSegments } from './plain-command.js';
import { classifySecretPath } from './secret-files.js';

const SHOWS_FILES = new Set(['cat', 'head', 'tail', 'wc']);

/**
 * The words that count in a command. When it is nothing but plain reads, a file
 * that `view_file` shows as well is left out: `cat config/production.json`
 * deploys nothing. Any other command, and any other word, is judged in full.
 */
function withoutReadableFiles(command: string, cwd: string): string {
  const segments = cwd ? plainSegments(command) : null;
  if (!segments?.every(isPlainReader)) return command;
  return segments.map(([reader = '', ...words]) => [reader, ...words.filter((word) => {
    if (!SHOWS_FILES.has(reader)) return true;
    const file = path.resolve(cwd, word);
    try {
      return !(fs.statSync(file).isFile() && validateWorkspacePath(file, 'bash', 'read').valid);
    } catch {
      return true; // Absent or unreadable: its name counts.
    }
  })].join(' ')).join('\n');
}

/** Remove only the system component of an absolute macOS temporary path.
 * Never normalize a user path into an exemption, or hide the rest of the name. */
function withoutMacTempPrefix(file: string): string {
  if (process.platform !== 'darwin' || !/^\/private\/(?:var\/folders|tmp)\//.test(file)
    || path.posix.normalize(file) !== file) return file;
  return file.slice('/private'.length);
}

/** Check the original spelling before any reader, cwd or filename exception. */
function macTempCommand(command: string): string | null {
  if (/[^\w./+@ \t-]/.test(command) || /(?:^|[/ \t])\.{1,2}(?=$|[/ \t])/.test(command)) return null;
  const words = command.split(/[ \t]+/);
  for (const [index, word] of words.entries()) {
    const stripped = withoutMacTempPrefix(word);
    if (stripped === word) continue;
    // A link anywhere below the temporary root can point outside it.
    let prefix = '';
    try {
      for (const part of word.split('/').slice(1)) {
        prefix += '/' + part;
        const entry = fs.lstatSync(prefix, { throwIfNoEntry: false });
        if (!entry) break;
        if (entry.isSymbolicLink()) return null;
      }
    } catch { return null; }
    words[index] = stripped;
  }
  return words.join(' ');
}

export type Capability =
  | 'fs:read'
  | 'fs:write:scoped'
  | 'shell:safe'
  | 'net:listed'
  | 'fleet:listen'
  | 'peer:invoke'
  | 'self_improvement';

export type RiskLevel = 'low' | 'medium' | 'high';
export type PolicyDecision = 'allow' | 'deny' | 'needs_approval';

export interface PolicyRequest {
  capability: Capability;
  risk: RiskLevel;
  detail?: Record<string, unknown>;   // ex. { path, command, peerId }
}

export interface PolicyResult {
  decision: PolicyDecision;
  reason: string;
}

export const SECRET_OR_DEPLOYMENT_APPROVAL_REASON =
  'Operation accesses secrets or deployment configuration. Approval required.';

interface PolicyGlobalState {
  CODEBUDDY_KILL_SWITCH?: boolean;
  CODEBUDDY_KILL_SWITCH_REASON?: string;
}

function policyGlobalState(): typeof globalThis & PolicyGlobalState {
  return globalThis as typeof globalThis & PolicyGlobalState;
}

export class PolicyEngine {
  private static instance: PolicyEngine | null = null;

  static getInstance(): PolicyEngine {
    if (!PolicyEngine.instance) {
      PolicyEngine.instance = new PolicyEngine();
    }
    return PolicyEngine.instance;
  }

  /** Coupe-circuit global : tout passe en `deny`. */
  engageKillSwitch(reason: string): void {
    policyGlobalState().CODEBUDDY_KILL_SWITCH = true;
    policyGlobalState().CODEBUDDY_KILL_SWITCH_REASON = reason;
    process.env.CODEBUDDY_KILL_SWITCH = 'true';
    process.env.CODEBUDDY_KILL_SWITCH_REASON = reason;
  }

  releaseKillSwitch(): void {
    policyGlobalState().CODEBUDDY_KILL_SWITCH = false;
    delete policyGlobalState().CODEBUDDY_KILL_SWITCH_REASON;
    delete process.env.CODEBUDDY_KILL_SWITCH;
    delete process.env.CODEBUDDY_KILL_SWITCH_REASON;
  }

  isKilled(): boolean {
    return policyGlobalState().CODEBUDDY_KILL_SWITCH === true || process.env.CODEBUDDY_KILL_SWITCH === 'true';
  }

  getKillReason(): string {
    return policyGlobalState().CODEBUDDY_KILL_SWITCH_REASON || process.env.CODEBUDDY_KILL_SWITCH_REASON || 'No reason provided';
  }

  /** Décision déclarative ; par défaut tout ce qui touche prod/réseau/secret = needs_approval. */
  evaluate(req: PolicyRequest): PolicyResult {
    if (this.isKilled()) {
      return {
        decision: 'deny',
        reason: `Kill switch engaged: ${this.getKillReason()}`,
      };
    }

    // Fail-safe check for unknown capability
    const validCapabilities = [
      'fs:read',
      'fs:write:scoped',
      'shell:safe',
      'net:listed',
      'fleet:listen',
      'peer:invoke',
      'self_improvement',
    ];
    if (!validCapabilities.includes(req.capability)) {
      return {
        decision: 'needs_approval',
        reason: `Unknown capability: ${req.capability}. Defaulting to needs_approval.`,
      };
    }

    const checkedPeerRead = req.capability === 'peer:invoke' && req.risk === 'low'
      && req.detail?.fleetSafe === true && req.detail.readOnly === true
      && req.detail.scopeAuthorized === true && req.detail.workspaceRestricted === true
      && req.detail.secretFileChecked === true
      && !classifySecretPath(String(req.detail.path ?? '')).secret;
    // A peer path has already passed the credential classifier and workspace
    // gates. Ignore path keywords only; command/deployment checks still apply.
    const sensitiveDetail = checkedPeerRead ? { ...req.detail, path: '' } : req.detail;
    if ((req.capability === 'peer:invoke' && classifySecretPath(String(req.detail?.path ?? '')).secret)
      || this.isSecretsOrDeployment(sensitiveDetail)) {
      return {
        decision: 'needs_approval',
        reason: SECRET_OR_DEPLOYMENT_APPROVAL_REASON,
      };
    }

    switch (req.capability) {
      case 'fs:read':
        return {
          decision: 'allow',
          reason: 'Read operations are allowed.',
        };

      case 'fs:write:scoped':
        if (req.risk === 'low') {
          return {
            decision: 'allow',
            reason: 'Low risk scoped write allowed.',
          };
        } else {
          return {
            decision: 'needs_approval',
            reason: `${req.risk} risk scoped write requires approval.`,
          };
        }

      case 'shell:safe':
        if (req.risk === 'low') {
          return {
            decision: 'allow',
            reason: 'Low-risk shell execution allowed.',
          };
        }
        return {
          decision: 'needs_approval',
          reason: `${req.risk} risk shell execution requires approval.`,
        };

      case 'peer:invoke':
        if (
          req.risk === 'low'
          && req.detail?.fleetSafe === true
          && req.detail.readOnly === true
          && req.detail.scopeAuthorized === true
          && req.detail.workspaceRestricted === true
        ) {
          return {
            decision: 'allow',
            reason: 'Workspace-restricted, scope-authorized read-only peer tool allowed.',
          };
        }
        return {
          decision: 'needs_approval',
          reason: 'peer:invoke operations require explicit approval.',
        };

      case 'net:listed':
      case 'fleet:listen':
      case 'self_improvement':
        return {
          decision: 'needs_approval',
          reason: `${req.capability} operations require explicit approval.`,
        };

      default:
        return {
          decision: 'needs_approval',
          reason: 'Fallthrough check: Approval required.',
        };
    }
  }

  private isSecretsOrDeployment(detail?: Record<string, unknown>): boolean {
    if (!detail) return false;
    const rawPath = String(detail.path || '');
    // `cwd` is the working directory of a shell command. It is not a file being
    // read: a directory named token-ws must not flag every command.
    const workspace = String(detail.cwd || '');
    const pathStr = withoutMacTempPrefix(rawPath).toLowerCase();
    const command = String(detail.command || '');
    const checked = process.platform === 'darwin' && /\/private\/(?:tmp|var\/folders)\//.test(command)
      ? macTempCommand(command) : withoutReadableFiles(command, workspace);
    if (checked === null) return true;
    const cmdStr = this.commandOutsideCwd(command, checked, withoutMacTempPrefix(workspace)).toLowerCase();
    const peerIdStr = String(detail.peerId || '').toLowerCase();

    const secretWords = ['secret', 'credential', 'token', 'key', 'password', 'private'];
    const deployWords = ['deploy', 'publish', 'release', 'prod', 'production', 'kube', 'docker'];
    const secretKeywords = ['.env', ...secretWords];
    // File paths keep the substring guard (`src/keys.ts`, `private-keys`, `.env`).
    // The command text does not: `Object.keys` and `reproduce` are ordinary words.
    const pathHasSecret = secretKeywords.some((keyword) => pathStr.includes(keyword));
    // A test file name such as token-counter.test.ts is not a credential.
    // The guarded Git prefix (GIT_SAFETY_ARGS) empties the credential helper:
    // `-c credential.helper=` with no value disables credentials, it reads none.
    const commandForSecrets = cmdStr
      // One whole file name only: never across a shell separator, never a .env file.
      .replace(/(?<![^\s;&|<>()="'])(?:[\w./@+-]*\/)?(?!\.env)[\w.@+-]+\.(?:test|spec)\.[a-z0-9]+(?![\w./@+-])/g, ' ')
      .replace(/(^|\s)-c\s+credential\.helper=(?=\s|$)/g, ' ');
    // `cargo build --release` is a build profile, not a deployment.
    const commandForDeploy = cmdStr.replace(/(^|\s)--release\b/g, ' ');

    const hasSecret = pathHasSecret
      || this.mentionsCredentialFile(commandForSecrets)
      || this.mentionsWord(commandForSecrets, secretWords)
      || secretKeywords.some((keyword) => peerIdStr.includes(keyword));
    const hasDeploy = this.mentionsWord(commandForDeploy, deployWords);

    return hasSecret || hasDeploy;
  }

  /** Ignore only complete cwd components at the start of literal path arguments.
   * Keep the separator so a file named --release cannot become a build flag. */
  private commandOutsideCwd(command: string, checked: string, cwd: string): string {
    const windows = /^[a-z]:[/\\]/i.test(cwd);
    if (!windows && !cwd.startsWith('/')) return checked;
    const literal = windows ? /^(?:[a-z]:[/\\][\w./\\+@-]*|[\w./+@-]+)$/i : /^[\w./+@-]+$/;
    const slash = (value: string) => windows ? value.replaceAll('\\', '/') : value;
    const simple = (word: string) => literal.test(word) && !/(?:^|\/)\.{1,2}(?:\/|$)/.test(slash(word));
    if (!simple(cwd) || command.split(/[ \t]+/).some(word => word && !simple(word))) return checked;
    const base = slash(cwd).replace(/\/$/, '');
    if (!base.includes('/') || this.mentionsWord(base.toLowerCase(), ['private'])) return checked;
    return checked.split(/[ \t]+/).map(word => {
      const file = slash(word);
      if (file === base) return '';
      return file.startsWith(base + '/') ? file.slice(base.length) : word;
    }).join(' ');
  }

  /** `.env` as its own file name, not a prefix of `.environment`. */
  private mentionsCredentialFile(text: string): boolean {
    return /(^|[^a-z0-9])\.env($|[^a-z0-9])/.test(text);
  }

  /**
   * Whole words only. `key` does not match `keys` (`Object.keys`) and `prod`
   * does not match `reproduce`. Other keywords also match a simple plural.
   */
  private mentionsWord(text: string, keywords: string[]): boolean {
    const words = new Set(text.split(/[^a-z0-9]+/).filter(Boolean));
    return keywords.some((keyword) => {
      if (words.has(keyword)) return true;
      if (keyword === 'key' || keyword === 'prod') return false;
      return words.has(`${keyword}s`);
    });
  }
}
