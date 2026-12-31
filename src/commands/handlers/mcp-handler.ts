import { getMCPDeferThreshold, getMCPManager } from '../../codebuddy/tools.js';
import { measureMCPPromptFootprint } from '../../mcp/prompt-footprint.js';
import type { CommandHandlerResult } from './branch-handlers.js';

/** Observe the connected catalogs only; /mcp does not start servers. */
export function handleMCP(): CommandHandlerResult {
  const manager = getMCPManager();
  const tools = manager.getTools();
  const servers = new Set([...manager.getServers(), ...tools.map(tool => tool.serverName)]);
  const total = measureMCPPromptFootprint(tools);
  const lines = [
    `MCP : ${servers.size} serveurs, ${tools.length} outils, ~${total.estimatedTokens.toLocaleString('en-US')} jetons de schémas complets avant RAG.`,
    'Estimation caractères/4 ; le coût envoyé dépend de la sélection et de l’hydratation.',
    `Chargement différé au-delà de ${getMCPDeferThreshold()} outils (CODEBUDDY_MCP_DEFER_THRESHOLD).`,
  ];
  for (const name of [...servers].sort()) {
    const footprint = measureMCPPromptFootprint(tools.filter(tool => tool.serverName === name));
    lines.push(`  ${name}: ${footprint.toolCount} outils, ~${footprint.estimatedTokens.toLocaleString('en-US')} jetons`);
  }
  if (servers.size === 0) lines.push('Aucun serveur connecté. Configuration : buddy mcp list ; mesure détaillée : buddy mcp audit.');
  return { handled: true, entry: { type: 'assistant', content: lines.join('\n'), timestamp: new Date() } };
}
