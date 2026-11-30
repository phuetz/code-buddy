import React, { useEffect, useState } from 'react';
import { Text } from 'ink';
import type { CodeBuddyAgent } from '../../agent/codebuddy-agent.js';

/** One in-memory snapshot; no extra startup I/O or recurring capability polling. */
export function SessionBanner({ agent }: { agent: CodeBuddyAgent }) {
  const [info, setInfo] = useState<Awaited<ReturnType<CodeBuddyAgent['getSessionBannerInfo']>>>();
  useEffect(() => {
    let active = true;
    void agent.getSessionBannerInfo?.().then(snapshot => { if (active) setInfo(snapshot); }).catch(() => {});
    return () => { active = false; };
  }, [agent]);
  return <>
    <Text bold>Code Buddy v{process.env.CODEBUDDY_CLI_VERSION ?? 'inconnue'}</Text>
    <Text wrap="truncate-middle">{agent.getClient().getProviderName()} · {agent.getCurrentModel()}</Text>
    <Text wrap="wrap">{info
      ? `${info.tools} outils · ${info.skills} skills · ${info.mcp} MCP · contexte ${info.contextWindow.toLocaleString('en-US')} jetons`
      : 'Chargement des outils, skills et MCP…'}</Text>
  </>;
}
