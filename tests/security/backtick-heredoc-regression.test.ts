/**
 * Motif `backtick-dangerous` : aucune exemption heredoc (relectures du 17/10/2026).
 *
 * Une exemption pour le corps d'un heredoc à délimiteur entre guillemets a été
 * essayée (`83267dd0eb` puis `eab983f122`…`32896e4ccc`). La relecture a montré
 * qu'un texte qui RESSEMBLE à `cat << 'EOF'` dans une chaîne entre guillemets
 * doubles était pris pour un vrai heredoc, et que la substitution qu'il
 * contenait, réellement exécutée par bash, échappait au filtre.
 *
 * Décision : les trois copies du motif sont revenues octet pour octet à leur état
 * d'avant `83267dd0eb`, appliquées au texte brut. Un vrai heredoc littéral qui
 * contient le motif est donc refusé aussi ; le code littéral s'écrit avec les
 * outils de fichier. Ne rouvrir une exemption qu'avec une analyse complète du
 * contexte shell (guillemets, substitutions, commandes composées).
 */
import { bashExecutable, hasBash } from '../setup/platform-fixtures.js';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { DANGEROUS_BASH_PATTERNS } from '../../src/security/dangerous-patterns.js';
import { validateCommand as validateInputCommand } from '../../src/utils/input-validation/command-validator.js';
import { validateCommand as validateBashCommand } from '../../src/tools/bash/command-validator.js';

const SUBSTITUTION = "`sh -c 'printf QA_SUBSTITUTION_EXECUTED'`";
const QUOTED_LOOKALIKE = `printf "%s" "text; cat << 'EOF'\n${SUBSTITUTION}\nEOF\n"`;
const LITERAL_HEREDOC = `cat << 'EOF'\n${SUBSTITUTION}\nEOF`;

describe('relecture : faux heredoc et validation brute conservatrice', () => {
  const commands = [
    QUOTED_LOOKALIKE,
    QUOTED_LOOKALIKE.replace('; cat', '&& cat'),
    QUOTED_LOOKALIKE.replace('cat <<', 'tee <<'),
    LITERAL_HEREDOC,
  ];

  it.each(commands)('refuse dans les deux validateurs : %s', (command) => {
    expect(validateInputCommand(command).valid).toBe(false);
    expect(validateBashCommand(command).valid).toBe(false);
  });

  it.each(commands)('refuse aussi dans le catalogue : %s', (command) => {
    const pattern = DANGEROUS_BASH_PATTERNS.find((entry) => entry.name === 'backtick-dangerous');
    expect(pattern).toBeDefined();
    expect(pattern!.pattern.test(command)).toBe(true);
  });

  it.skipIf(process.platform === 'win32' && !hasBash())('prouve la substitution Bash et garde le vrai heredoc comme témoin littéral', () => {
    const run = (command: string) => execFileSync(bashExecutable(), ['--noprofile', '--norc', '-c', command], {
      encoding: 'utf8', timeout: 5000, env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME, TEMP: process.env.TEMP, TMP: process.env.TMP, SystemRoot: process.env.SystemRoot },
    });
    expect(run(QUOTED_LOOKALIKE)).toBe("text; cat << 'EOF'\nQA_SUBSTITUTION_EXECUTED\nEOF\n");
    expect(run(LITERAL_HEREDOC)).toBe(`${SUBSTITUTION}\n`);
  });
});
