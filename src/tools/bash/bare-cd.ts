import { parseBashCommand, type ParseResult } from '../../security/bash-parser.js';

/** Only a standalone builtin may change the session's working directory. */
export function isBareChangeDirectory(command: string, parsed?: ParseResult): boolean {
  if (!/^cd(?:\s|$)/.test(command.trim())) return false;
  const result = parsed ?? parseBashCommand(command.trim());
  return result.commands.length === 1 && !result.hasRedirection && !result.commands[0]?.connector;
}
