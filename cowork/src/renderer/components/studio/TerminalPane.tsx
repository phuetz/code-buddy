import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { Trash2 } from 'lucide-react';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { navigate, pushCommand } from './terminal-input-model';

export interface TerminalPaneProps {
  output: string[];
  onInput?: (line: string) => void;
  onClear?: () => void;
  /**
   * Faux tant que le tiroir qui le contient est replié (le terminal reste monté : son historique
   * survit). Au passage à vrai, xterm est remis à la taille de son hôte.
   */
  visible?: boolean;
}

export function TerminalPane({ output, onInput, onClear, visible = true }: TerminalPaneProps) {
  const { t } = useTranslation();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const writtenLinesRef = useRef(0);
  const onInputRef = useRef(onInput);
  const historyRef = useRef<string[]>([]);
  const cursorRef = useRef(0);

  useEffect(() => {
    onInputRef.current = onInput;
  }, [onInput]);

  useEffect(() => {
    if (!hostRef.current) return undefined;

    const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const terminal = new Terminal({
      convertEol: true,
      cursorBlink: !prefersReducedMotion,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      fontSize: 12,
      theme: {
        background: '#111318',
        foreground: '#e5e7eb',
        cursor: '#f9fafb',
        selectionBackground: '#334155',
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(hostRef.current);
    fit.fit();

    let inputBuffer = '';
    const dataDisposable = terminal.onData((data) => {
      if (!onInputRef.current) return;
      // Arrow-key history (vague Codex B model): xterm delivers the escape
      // sequence in one data chunk — replace the visible line with the
      // recalled command.
      if (data === '\u001b[A' || data === '\u001b[B') {
        const nav = navigate(historyRef.current, cursorRef.current, data === '\u001b[A' ? 'up' : 'down');
        cursorRef.current = nav.cursor;
        while (inputBuffer.length > 0) {
          inputBuffer = inputBuffer.slice(0, -1);
          terminal.write('\b \b');
        }
        inputBuffer = nav.value;
        terminal.write(nav.value);
        return;
      }
      for (const char of data) {
        if (char === '\r') {
          const line = inputBuffer;
          inputBuffer = '';
          terminal.write('\r\n');
          if (line.trim()) {
            historyRef.current = pushCommand(historyRef.current, line);
            cursorRef.current = historyRef.current.length;
          }
          onInputRef.current(line);
        } else if (char === '\u007F') {
          if (inputBuffer.length > 0) {
            inputBuffer = inputBuffer.slice(0, -1);
            terminal.write('\b \b');
          }
        } else if (char >= ' ') {
          inputBuffer += char;
          terminal.write(char);
        }
      }
    });

    const host = hostRef.current;
    // Hôte masqué (tiroir replié) : aucune mesure, sinon xterm se réduirait à deux colonnes.
    const resizeObserver = new ResizeObserver(() => {
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
    });
    resizeObserver.observe(host);
    terminalRef.current = terminal;
    fitRef.current = fit;

    return () => {
      resizeObserver.disconnect();
      dataDisposable.dispose();
      terminal.dispose();
      terminalRef.current = null;
      fitRef.current = null;
    };
  }, []);

  // Tiroir déplié : remise à taille après la mise en page (l'hôte vient de retrouver ses dimensions).
  useEffect(() => {
    if (!visible) return undefined;
    const frame = window.requestAnimationFrame(() => {
      const host = hostRef.current;
      if (host && host.clientWidth > 0 && host.clientHeight > 0) fitRef.current?.fit();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [visible]);

  useEffect(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    if (output.length < writtenLinesRef.current) {
      terminal.clear();
      writtenLinesRef.current = 0;
    }
    for (const line of output.slice(writtenLinesRef.current)) {
      terminal.writeln(line);
    }
    writtenLinesRef.current = output.length;
  }, [output]);

  return (
    <section className="flex h-full min-h-0 flex-col overflow-hidden border border-border bg-surface">
      <header className="flex h-10 shrink-0 items-center justify-between border-b border-border bg-muted px-3">
        <span className="text-xs font-medium text-muted-foreground">{t('studio.terminal', 'Terminal')}</span>
        {onClear && (
          <button
            type="button"
            onClick={onClear}
            className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-border text-muted-foreground hover:bg-background hover:text-foreground"
            title={t('studio.terminalPane.clear', 'Clear')}
            aria-label={t('studio.terminalPane.clearLabel', 'Clear the terminal')}
          >
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </header>
      <div ref={hostRef} className="min-h-0 flex-1 bg-background p-2" />
    </section>
  );
}
