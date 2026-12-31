import { parseBashCommand } from '../security/bash-parser.js';

/** Guidance only: never authorizes a command or changes an approval decision. */
export const NATIVE_GIT_TOOL_GUIDANCE = 'Use the native git tool for supported Git operations. ' +
  'For example: git({"operation":"add","args":{"files":["preuve.txt"]}}), then ' +
  'git({"operation":"commit","args":{"message":"your commit message"}}). ' +
  'Replace the example with the requested named workspace files and message. ' +
  'If the schema is missing, call tool_search({"query":"git"}). ' +
  'The bash sandbox keeps Git metadata read-only. Native operations still obey the permission policy; ' +
  'do not retry outside the sandbox or change hooks/config.';

export function gitCommandHint(command: string): string | undefined {
  const isGit = parseBashCommand(command).commands.some(segment =>
    /(?:^|[\\/])git(?:\.exe)?$/i.test(segment.command));
  return isGit ? NATIVE_GIT_TOOL_GUIDANCE : undefined;
}
