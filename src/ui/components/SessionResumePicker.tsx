/**
 * Sélecteur de `/resume` dans l'interface Ink : flèches pour choisir,
 * Entrée pour reprendre, Échap pour annuler. Les lignes viennent de
 * `listResumableSessions` et se mettent en forme par `formatResumeRow`.
 */
import React, { useState } from 'react';
import { Box, Text, useInput, useStdout } from 'ink';
import {
  formatResumeRow,
  type ResumableSessionRow,
} from '../../commands/handlers/resume-handler.js';

export interface SessionResumePickerProps {
  rows: ResumableSessionRow[];
  onSelect: (id: string) => void;
  onCancel: () => void;
  /** Largeur imposée (tests) ; sinon celle du terminal. */
  width?: number;
}

export function SessionResumePicker({
  rows,
  onSelect,
  onCancel,
  width,
}: SessionResumePickerProps): React.ReactElement {
  const [index, setIndex] = useState(0);
  const stdoutHook = typeof useStdout === 'function' ? useStdout() : undefined;
  const columns = width ?? stdoutHook?.stdout?.columns ?? process.stdout?.columns ?? 80;
  // Pointeur (2) et marge de la boîte (4) retirés de la largeur utile.
  const rowWidth = Math.max(20, columns - 6);

  useInput((input, key) => {
    if (key.escape) {
      onCancel();
      return;
    }
    if (key.return) {
      const row = rows[index];
      if (row) onSelect(row.id);
      return;
    }
    if (key.upArrow || (key.ctrl && input === 'p')) {
      setIndex((current) => (current <= 0 ? rows.length - 1 : current - 1));
      return;
    }
    if (key.downArrow || (key.ctrl && input === 'n')) {
      setIndex((current) => (current >= rows.length - 1 ? 0 : current + 1));
    }
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} marginTop={1}>
      <Text color="cyan">Reprendre une session — ↑/↓ choisir, Entrée reprendre, Échap annuler</Text>
      {rows.map((row, position) => {
        const selected = position === index;
        return (
          <Text key={row.id} {...(selected ? { color: 'cyan' as const, bold: true } : {})}>
            {selected ? '❯ ' : '  '}
            {formatResumeRow(row, rowWidth)}
          </Text>
        );
      })}
    </Box>
  );
}
