import { modelFetch } from '../../providers/model-egress.js';
/**
 * Fleet CLI diagnostics.
 *
 * These commands expose the same dispatch profile policy decisions used by
 * Cowork/Fleet so an operator can inspect a route before running it.
 */

import type { Command } from 'commander';
import { registerFleetMissionCommands } from './fleet-mission-commands.js';
import { registerFleetCollaborationCommands } from './fleet-collaboration-commands.js';
import { registerFleetRoomsCommands } from './fleet-rooms-commands.js';
import { createTokenCommand, registerFleetTokenCommand } from '../token.js';

import {
  DEFAULT_DISPATCH_POLICY_PREVIEW_TOOLS,
  FLEET_DISPATCH_PROFILES,
  FLEET_DISPATCH_PROFILE_GUIDANCE,
  buildHermesToolsetDescriptor,
  getDispatchToolPolicy,
  normalizeDispatchProfile,
  previewDispatchToolDecisions,
} from '../../fleet/dispatch-profile.js';

interface PolicyCommandOptions {
  json?: boolean;
}

interface FleetServerCommandOptions extends PolicyCommandOptions {
  serverUrl?: string;
  token?: string;
}

function resolveFleetServerUrl(serverUrl?: string): string {
  const configured = serverUrl ?? process.env.CODEBUDDY_SERVER_URL;
  if (configured?.trim()) return configured.trim().replace(/\/+$/, '');

  const host = process.env.CODEBUDDY_SERVER_HOST ?? '127.0.0.1';
  const port = process.env.CODEBUDDY_SERVER_PORT ?? process.env.PORT ?? '3000';
  return `http://${host}:${port}`;
}

async function fetchFleetEndpoint(
  endpoint: '/api/fleet/status' | '/api/fleet/describe',
  options: FleetServerCommandOptions,
): Promise<Record<string, unknown>> {
  const baseUrl = resolveFleetServerUrl(options.serverUrl);
  const token = options.token ?? process.env.CODEBUDDY_SERVER_TOKEN ?? process.env.CODEBUDDY_FLEET_TOKEN;

  try {
    const response = await modelFetch(`${baseUrl}${endpoint}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const body = await response.text();
    let payload: unknown;
    try {
      payload = body ? JSON.parse(body) : {};
    } catch {
      payload = { message: body };
    }
    if (!response.ok) {
      const message = typeof payload === 'object' && payload !== null && 'error' in payload
        ? String(payload.error)
        : `HTTP ${response.status}`;
      throw new Error(message);
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
      throw new Error('Réponse JSON Fleet invalide');
    }
    return payload as Record<string, unknown>;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    // Un 401/403 vient d'un serveur bien vivant : conseiller de le démarrer
    // envoie sur une fausse piste. La vraie action est de fournir un jeton.
    const isAuth = /HTTP 40[13]\b/.test(detail);
    throw new Error(
      isAuth
        ? `Fleet server reachable at ${baseUrl} but it refused the request (${detail}). ` +
            'It runs with authentication: pass a token with `--token`, ' +
            'minted with `JWT_SECRET=<the server secret> buddy fleet token --user <name>`.'
        : `Fleet server unavailable at ${baseUrl} (${detail}). ` +
            'Start it with `buddy server`, then try again.',
    );
  }
}

function printFleetServerError(error: unknown): void {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

function formatGroups(groups: string[]): string {
  return groups.length > 0 ? groups.join(', ') : 'none';
}

function formatTools(tools: string[]): string {
  return tools.length > 0 ? tools.join(', ') : 'none';
}

export function registerFleetCommands(program: Command): void {
  const fleet = program
    .command('fleet')
    .description('Inspect Fleet routing, toolsets, and dispatch policy decisions');

  registerFleetMissionCommands(fleet);
  registerFleetRoomsCommands(fleet);
  registerFleetCollaborationCommands(fleet);

  fleet.command('supervise <manifest> <operation>')
    .description('Run a fixed local fleet operation through the Code Buddy harness')
    .option('--json', 'Output the structured harness result')
    .action(async (manifest: string, operation: string, options: PolicyCommandOptions) => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        const { runSupervisor } = await import('../../harness/fleet-supervisor.js');
        const result = await runSupervisor(manifest, operation, { signal: controller.signal });
        console.log(options.json ? JSON.stringify({ kind: 'fleet_supervisor_result', operation, ...result }) : result.output ?? result.error ?? '');
        if (!result.success) process.exitCode = 1;
      } catch (error) { printFleetServerError(error); }
      finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    });

  fleet
    .command('status')
    .description('Show Fleet status from the configured Code Buddy server')
    .option('--server-url <url>', 'Code Buddy server URL', process.env.CODEBUDDY_SERVER_URL)
    .option('--token <token>', 'Bearer token for an authenticated server')
    .option('--json', 'output JSON')
    .action(async (options: FleetServerCommandOptions) => {
      try {
        const status = await fetchFleetEndpoint('/api/fleet/status', options);
        if (options.json) {
          console.log(JSON.stringify(status, null, 2));
          return;
        }
        const connections = (status.connections ?? {}) as Record<string, unknown>;
        console.log(`\nFleet server: ${String(status.status ?? 'unknown')}`);
        console.log(`  WebSocket connections: ${String(connections.total ?? 0)}`);
        console.log(`  Authenticated: ${String(connections.authenticated ?? 0)}`);
        console.log(`  Streaming: ${String(connections.streaming ?? 0)}`);
        console.log('');
      } catch (error) {
        printFleetServerError(error);
      }
    });

  fleet
    .command('describe')
    .description('Describe the Fleet peer exposed by the configured server')
    .option('--server-url <url>', 'Code Buddy server URL', process.env.CODEBUDDY_SERVER_URL)
    .option('--token <token>', 'Bearer token for an authenticated server')
    .option('--json', 'output JSON')
    .action(async (options: FleetServerCommandOptions) => {
      try {
        const description = await fetchFleetEndpoint('/api/fleet/describe', options);
        if (options.json) {
          console.log(JSON.stringify(description, null, 2));
          return;
        }
        console.log(`\nFleet peer: ${String(description.hostname ?? 'unknown')}`);
        console.log(`  API version: ${String(description.apiVersion ?? 'unknown')}`);
        console.log(`  Role: ${String(description.role ?? 'unknown')}`);
        const methods = Array.isArray(description.methods) ? description.methods.join(', ') : 'none';
        console.log(`  Methods: ${methods}`);
        console.log('');
      } catch (error) {
        printFleetServerError(error);
      }
    });

  fleet
    .command('profiles')
    .description('List available Fleet dispatch profiles')
    .option('--json', 'output JSON')
    .action((options: PolicyCommandOptions) => {
      const profiles = FLEET_DISPATCH_PROFILES.map((profile) => {
        const toolPolicy = getDispatchToolPolicy(profile);
        return {
          profile,
          policyProfile: toolPolicy.policyProfile,
          defaultAction: toolPolicy.defaultAction,
          summary: toolPolicy.summary,
          useWhen: FLEET_DISPATCH_PROFILE_GUIDANCE[profile].useWhen,
          allowGroups: toolPolicy.allowGroups,
          confirmGroups: toolPolicy.confirmGroups,
          denyGroups: toolPolicy.denyGroups,
        };
      });

      if (options.json) {
        console.log(JSON.stringify({ profiles }, null, 2));
        return;
      }

      console.log('\nFleet dispatch profiles:\n');
      for (const profile of profiles) {
        console.log(`  ${profile.profile}`);
        console.log(`    Policy: ${profile.policyProfile} / ${profile.defaultAction}`);
        console.log(`    Use when: ${profile.useWhen}`);
        console.log(`    ${profile.summary}`);
      }
      console.log('');
    });

  registerFleetTokenCommand(fleet);
  if (!program.commands.some((command) => command.name() === 'token')) {
    program.addCommand(createTokenCommand());
  }

  fleet
    .command('toolsets')
    .description('Inspect Hermes-style Fleet toolset descriptors')
    .argument('[profile]', `dispatch profile (${FLEET_DISPATCH_PROFILES.join(', ')})`)
    .argument('[tools...]', 'tool names to include in the descriptor')
    .option('--json', 'output JSON')
    .action((profileArg: string | undefined, tools: string[], options: PolicyCommandOptions) => {
      const toolNames = tools.length > 0
        ? tools
        : [...DEFAULT_DISPATCH_POLICY_PREVIEW_TOOLS];

      if (!profileArg) {
        const toolsets = FLEET_DISPATCH_PROFILES.map((profile) => (
          buildHermesToolsetDescriptor(profile, toolNames)
        ));

        if (options.json) {
          console.log(JSON.stringify({ toolsets }, null, 2));
          return;
        }

        console.log('\nHermes-style Fleet toolsets:\n');
        for (const toolset of toolsets) {
          console.log(`  ${toolset.toolsetId}`);
          console.log(`    Profile: ${toolset.profile}`);
          console.log(`    Policy: ${toolset.policyProfile} / ${toolset.defaultAction}`);
          console.log(`    ${toolset.summary}`);
        }
        console.log('');
        return;
      }

      const profile = normalizeDispatchProfile(profileArg);
      const toolset = buildHermesToolsetDescriptor(profile, toolNames);

      if (options.json) {
        console.log(JSON.stringify({
          requestedProfile: profileArg,
          toolset,
        }, null, 2));
        return;
      }

      console.log(`\nHermes-style Fleet toolset: ${toolset.toolsetId}`);
      if (profileArg !== profile) {
        console.log(`  Requested: ${profileArg} (normalized to balanced)`);
      }
      console.log(`  Label: ${toolset.label}`);
      console.log(`  Intent: ${toolset.intent}`);
      console.log(`  Policy profile: ${toolset.policyProfile}`);
      console.log(`  Default action: ${toolset.defaultAction}`);
      console.log(`  Summary: ${toolset.summary}`);
      console.log(`  Allowed tools: ${formatTools(toolset.allowedTools)}`);
      console.log(`  Confirm tools: ${formatTools(toolset.confirmTools)}`);
      console.log(`  Denied tools: ${formatTools(toolset.deniedTools)}`);
      console.log('');
    });

  fleet
    .command('policy')
    .description('Preview tool policy decisions for a Fleet dispatch profile')
    .argument('[profile]', `dispatch profile (${FLEET_DISPATCH_PROFILES.join(', ')})`, 'balanced')
    .argument('[tools...]', 'tool names to evaluate')
    .option('--json', 'output JSON')
    .action((profileArg: string, tools: string[], options: PolicyCommandOptions) => {
      const profile = normalizeDispatchProfile(profileArg);
      const toolPolicy = getDispatchToolPolicy(profile);
      const toolNames = tools.length > 0
        ? tools
        : [...DEFAULT_DISPATCH_POLICY_PREVIEW_TOOLS];
      const decisions = previewDispatchToolDecisions(profile, toolNames);

      if (options.json) {
        console.log(JSON.stringify({
          requestedProfile: profileArg,
          profile,
          policyProfile: toolPolicy.policyProfile,
          defaultAction: toolPolicy.defaultAction,
          summary: toolPolicy.summary,
          allowGroups: toolPolicy.allowGroups,
          confirmGroups: toolPolicy.confirmGroups,
          denyGroups: toolPolicy.denyGroups,
          decisions,
        }, null, 2));
        return;
      }

      console.log(`\nFleet dispatch profile: ${profile}`);
      if (profileArg !== profile) {
        console.log(`  Requested: ${profileArg} (normalized to balanced)`);
      }
      console.log(`  Policy profile: ${toolPolicy.policyProfile}`);
      console.log(`  Default action: ${toolPolicy.defaultAction}`);
      console.log(`  Summary: ${toolPolicy.summary}`);
      console.log(`  Allow groups: ${formatGroups(toolPolicy.allowGroups)}`);
      console.log(`  Confirm groups: ${formatGroups(toolPolicy.confirmGroups)}`);
      console.log(`  Deny groups: ${formatGroups(toolPolicy.denyGroups)}`);
      console.log('\nTool decisions:\n');

      for (const decision of decisions) {
        console.log(`  ${decision.tool}: ${decision.action}`);
        console.log(`    Groups: ${formatGroups(decision.groups)}`);
        console.log(`    Source: ${decision.source}`);
        if (decision.matchedGroup) {
          console.log(`    Matched group: ${decision.matchedGroup}`);
        }
        console.log(`    Reason: ${decision.reason}`);
      }
      console.log('');
    });
}
