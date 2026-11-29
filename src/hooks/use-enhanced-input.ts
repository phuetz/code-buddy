import { inkControlsEnabled } from '../ui/ink-audit.js';
import { useState, useCallback, useRef } from "react";
import {
  deleteCharBefore,
  deleteCharAfter,
  deleteWordBefore,
  deleteWordAfter,
  insertText,
  moveToLineStart,
  moveToLineEnd,
  moveToPreviousWord,
  moveToNextWord,
} from "../utils/text-utils.js";
import { useInputHistory } from "./use-input-history.js";
import { getHistoryManager } from "../utils/history-manager.js";

export interface Key {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  paste?: boolean;
  sequence?: string;
  upArrow?: boolean;
  downArrow?: boolean;
  leftArrow?: boolean;
  rightArrow?: boolean;
  return?: boolean;
  escape?: boolean;
  tab?: boolean;
  backspace?: boolean;
  delete?: boolean;
}

export interface EnhancedInputHook {
  input: string;
  cursorPosition: number;
  displayInput: string;
  displayCursor: number;
  isMultiline: boolean;
  isReverseSearchActive: boolean;
  reverseSearchPrompt: string;
  setInput: (text: string) => void;
  setCursorPosition: (position: number) => void;
  clearInput: () => void;
  insertAtCursor: (text: string) => void;
  resetHistory: () => void;
  handleInput: (inputChar: string, key: Key) => void;
}

interface UseEnhancedInputProps {
  onSubmit?: (text: string) => void;
  onEscape?: () => void;
  onPasteImage?: () => void;
  onSpecialKey?: (key: Key) => boolean; // Return true to prevent default handling
  disabled?: boolean;
  multiline?: boolean;
}

export function useEnhancedInput({
  onSubmit,
  onEscape,
  onPasteImage,
  onSpecialKey,
  disabled = false,
  multiline = false,
}: UseEnhancedInputProps = {}): EnhancedInputHook {
  const [input, updateInput] = useState('');
  const inputRef = useRef('');
  const pasteNumber = useRef(0);
  const folds = useRef<{ start: number; end: number; label: string }[]>([]);
  const setInputState = useCallback((text: string, edit?: { start: number; end: number; label?: string }) => {
    if (edit) {
      const { start, end, label } = edit;
      const delta = text.length - inputRef.current.length;
      folds.current = folds.current.flatMap(fold => {
        if (fold.end <= start) return [fold];
        if (fold.start >= end) return [{ ...fold, start: fold.start + delta, end: fold.end + delta }];
        return [];
      });
      if (label) folds.current.push({ start, end: end + delta, label });
    } else if (inputRef.current !== text) {
      // A different draft or history entry has its own display state.
      folds.current = [];
    }
    inputRef.current = text;
    updateInput(text);
  }, []);
  const [cursorPosition, updateCursor] = useState(0);
  const cursorRef = useRef(0);
  const setCursorPositionState = useCallback((position: number) => {
    // Vertical motion and external cursor changes can land inside a UTF-16 pair.
    const previous = inputRef.current.codePointAt(position - 1) ?? 0;
    const boundary = previous > 0xffff ? position - 1 : position;
    cursorRef.current = boundary;
    updateCursor(boundary);
  }, []);
  const [isReverseSearchActive, setIsReverseSearchActive] = useState(false);
  const [reverseSearchPrompt, setReverseSearchPrompt] = useState("");
  const isMultilineRef = useRef(multiline);
  const historyManager = getHistoryManager();

  const {
    addToHistory,
    navigateHistory,
    resetHistory,
    setOriginalInput,
    isNavigatingHistory,
  } = useInputHistory();

  const setInput = useCallback((text: string) => {
    setInputState(text);
    setCursorPositionState(Math.min(text.length, cursorPosition));
    if (!isNavigatingHistory()) {
      setOriginalInput(text);
    }
  }, [cursorPosition, isNavigatingHistory, setOriginalInput]);

  const setCursorPosition = useCallback((position: number) => {
    setCursorPositionState(Math.max(0, Math.min(inputRef.current.length, position)));
  }, [input.length]);

  const clearInput = useCallback(() => {
    setInputState("");
    setCursorPositionState(0);
    setOriginalInput("");
  }, [setOriginalInput]);

  const insertAtCursor = useCallback((text: string, label?: string) => {
    const result = insertText(inputRef.current, cursorRef.current, text);
    setInputState(result.text, { start: cursorRef.current, end: cursorRef.current, label });
    setCursorPositionState(result.position);
    setOriginalInput(result.text);
  }, [input, cursorPosition, setOriginalInput]);

  const handleSubmit = useCallback(() => {
    const input = inputRef.current;
    if (input.trim()) {
      addToHistory(input);
      onSubmit?.(input);
      clearInput();
    }
  }, [input, addToHistory, onSubmit, clearInput]);

  const handleInput = useCallback((inputChar: string, key: Key) => {
    if (disabled) return;
    // Read synchronously updated refs: multiple events may arrive before React
    // commits a render (fast typing, Windows Terminal and pasted input).
    const input = inputRef.current;
    const cursorPosition = cursorRef.current;
    function handleSearch(): boolean {
      // Handle Ctrl+R: Reverse search (bash-like)
      if (key.ctrl && inputChar === "r") {
        if (isReverseSearchActive) {
          // Already in search mode - go to next match
          const nextMatch = historyManager.reverseSearchNext();
          if (nextMatch) {
            setInputState(nextMatch.text);
            setCursorPositionState(nextMatch.text.length);
          }
          setReverseSearchPrompt(historyManager.formatReverseSearchPrompt());
        } else {
          // Start reverse search mode
          historyManager.startReverseSearch(input);
          setIsReverseSearchActive(true);
          setReverseSearchPrompt(historyManager.formatReverseSearchPrompt());
        }
        return true;
      }

      // Handle Ctrl+S: Forward search (when in reverse search mode)
      if (key.ctrl && inputChar === "s" && isReverseSearchActive) {
        const prevMatch = historyManager.reverseSearchPrev();
        if (prevMatch) {
          setInputState(prevMatch.text);
          setCursorPositionState(prevMatch.text.length);
        }
        setReverseSearchPrompt(historyManager.formatReverseSearchPrompt());
        return true;
      }

      // Handle input during reverse search mode
      if (isReverseSearchActive) {
        // Escape cancels search
        if (key.escape) {
          const originalInput = historyManager.cancelReverseSearch();
          setInputState(originalInput);
          setCursorPositionState(originalInput.length);
          setIsReverseSearchActive(false);
          setReverseSearchPrompt("");
          return true;
        }

        // Enter accepts the match
        if (key.return) {
          const selectedText = historyManager.acceptReverseSearch();
          setInputState(selectedText);
          setCursorPositionState(selectedText.length);
          setIsReverseSearchActive(false);
          setReverseSearchPrompt("");
          return true;
        }

        // Backspace removes last char from search query
        const isBackspaceInSearch = key.backspace ||
                                    key.name === 'backspace' ||
                                    inputChar === '\b' ||
                                    inputChar === '\x7f' || (key.delete && !inputChar);
        const deletionCount = inkControlsEnabled() && /^[\b\x7f]+$/.test(inputChar)
          ? inputChar.length : Number(isBackspaceInSearch);
        if (deletionCount) {
          const state = historyManager.getReverseSearchState();
          if (state.query.length > 0) {
            const newQuery = Array.from(state.query).slice(0, -deletionCount).join('');
            const match = historyManager.updateReverseSearch(newQuery);
            if (match) {
              setInputState(match.text);
              setCursorPositionState(match.text.length);
            }
            setReverseSearchPrompt(historyManager.formatReverseSearchPrompt());
          }
          return true;
        }

        // Ink can group control bytes into a single unnamed key.
        if (inkControlsEnabled() && (key.ctrl || (inputChar && (
          key.sequence?.startsWith('\x1b') || Array.from(inputChar).some(char => {
            const code = char.charCodeAt(0);
            return code < 32 || (code >= 127 && code <= 159);
          })
        )))) return true;

        // Regular characters update the search query
        if (inputChar && !key.ctrl && !key.meta && (inkControlsEnabled() || inputChar.length === 1)) {
          const state = historyManager.getReverseSearchState();
          const newQuery = state.query + inputChar;
          const match = historyManager.updateReverseSearch(newQuery);
          if (match) {
            setInputState(match.text);
            setCursorPositionState(match.text.length);
          }
          setReverseSearchPrompt(historyManager.formatReverseSearchPrompt());
          return true;
        }

        // Any other key exits search mode but keeps the match
        if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
          const selectedText = historyManager.acceptReverseSearch();
          setInputState(selectedText);
          setCursorPositionState(selectedText.length);
          setIsReverseSearchActive(false);
          setReverseSearchPrompt("");
          // Continue to handle the key normally
        }
      }
      return false;
    }

    if (key.paste) {
      const text = inputChar.replace(/\r\n?/g, '\n');
      const lines = text.split('\n').length;
      const label = lines > 6 ? `[Pasted text #${++pasteNumber.current} +${lines} lines]` : undefined;
      insertAtCursor(text, label);
      return;
    }
    // Ink 4 parses CRLF as Ctrl+M, and LF (Ctrl+J) as literal text.
    // Normalize Enter without executing embedded newlines in pasted content.
    if (inputChar === '\r\n' || (key.ctrl && inputChar === 'm')) {
      key = { ...key, return: true };
    }
    if (inkControlsEnabled() && handleSearch()) return;
    const continuation = inkControlsEnabled() && multiline && key.return &&
      input.slice(0, cursorPosition).endsWith('\\');
    if (continuation || (inkControlsEnabled() && multiline && key.sequence === '\x1b[13;2u')) {
      const start = continuation ? cursorPosition - 1 : cursorPosition;
      const draft = input.slice(0, start) + '\n' + input.slice(cursorPosition);
      setInputState(draft, { start, end: cursorPosition });
      setCursorPositionState(start + 1);
      setOriginalInput(draft);
      return;
    }
    if (inputChar === '\n' || (key.ctrl && inputChar === 'j')) {
      const result = insertText(input, cursorPosition, '\n');
      setInputState(result.text, { start: cursorPosition, end: cursorPosition });
      setCursorPositionState(result.position);
      setOriginalInput(result.text);
      return;
    }
    if (inputChar.length > 1 && !key.ctrl && !key.meta) {
      // One line followed by a single Enter is typing that arrived in one
      // chunk (slow render): insert it, then submit. Text with an inner line
      // break stays a paste and is not executed.
      const typedLine = /^([^\r\n]+)\r\n?$/.exec(inputChar);
      if (typedLine?.[1]) {
        const result = insertText(input, cursorPosition, typedLine[1]);
        setInputState(result.text, { start: cursorPosition, end: cursorPosition });
        setCursorPositionState(result.position);
        setOriginalInput(result.text);
        if (inkControlsEnabled() && multiline && typedLine[1].endsWith('\\')) {
          const draft = result.text.slice(0, result.position - 1) + '\n' + result.text.slice(result.position);
          setInputState(draft, { start: result.position - 1, end: result.position });
          setOriginalInput(draft);
        } else {
          handleSubmit();
        }
        return;
      }
      inputChar = inputChar.replace(/\r\n?/g, '\n');
    }

    if (key.ctrl && inputChar === 'v' && onPasteImage) {
      onPasteImage();
      return;
    }

    // Handle Ctrl+C - check multiple ways it could be detected
    if ((key.ctrl && inputChar === "c") || inputChar === "\x03") {
      setInputState("");
      setCursorPositionState(0);
      setOriginalInput("");
      return;
    }

    // Allow special key handler to override default behavior
    if (onSpecialKey?.(key)) {
      return;
    }

    // Handle Escape
    if (key.escape) {
      onEscape?.();
      return;
    }

    // Handle Enter/Return
    if (key.return) {
      if (multiline && key.shift) {
        // Shift+Enter in multiline mode inserts newline
        const result = insertText(input, cursorPosition, "\n");
        setInputState(result.text, { start: cursorPosition, end: cursorPosition });
        setCursorPositionState(result.position);
        setOriginalInput(result.text);
      } else {
        handleSubmit();
      }
      return;
    }

    // In a multiline draft, arrows move within the draft instead of replacing
    // it with history. History remains available on a single-line prompt.
    if (input.includes('\n') && !isNavigatingHistory() && (key.upArrow || key.downArrow) && !key.ctrl && !key.meta) {
      const before = input.slice(0, cursorPosition).split('\n');
      const row = before.length - 1;
      const column = before[row]?.length ?? 0;
      const lines = input.split('\n');
      const target = row + (key.upArrow ? -1 : 1);
      if (target >= 0 && target < lines.length) {
        const offset = lines.slice(0, target).reduce((sum, line) => sum + line.length + 1, 0);
        setCursorPositionState(offset + Math.min(column, lines[target]?.length ?? 0));
      }
      return;
    }

    // Handle history navigation
    if ((key.upArrow || key.name === 'up') && !key.ctrl && !key.meta) {
      const historyInput = navigateHistory("up");
      if (historyInput !== null) {
        setInputState(historyInput);
        setCursorPositionState(historyInput.length);
      }
      return;
    }

    if ((key.downArrow || key.name === 'down') && !key.ctrl && !key.meta) {
      const historyInput = navigateHistory("down");
      if (historyInput !== null) {
        setInputState(historyInput);
        setCursorPositionState(historyInput.length);
      }
      return;
    }

    // Handle cursor movement - ignore meta flag for arrows as it's unreliable in terminals
    // Only do word movement if ctrl is pressed AND no arrow escape sequence is in inputChar
    if ((key.leftArrow || key.name === 'left') && key.ctrl && !inputChar.includes('[')) {
      const newPos = moveToPreviousWord(input, cursorPosition);
      setCursorPositionState(newPos);
      return;
    }

    if ((key.rightArrow || key.name === 'right') && key.ctrl && !inputChar.includes('[')) {
      const newPos = moveToNextWord(input, cursorPosition);
      setCursorPositionState(newPos);
      return;
    }

    // Handle regular cursor movement - single character (ignore meta flag)
    if (key.leftArrow || key.name === 'left') {
      const newPos = Math.max(0, cursorPosition - 1);
      setCursorPositionState(newPos);
      return;
    }

    if (key.rightArrow || key.name === 'right') {
      const width = (input.codePointAt(cursorPosition) ?? 0) > 0xffff ? 2 : 1;
      const newPos = Math.min(input.length, cursorPosition + width);
      setCursorPositionState(newPos);
      return;
    }

    // Handle Home/End keys or Ctrl+A/E
    if ((key.ctrl && inputChar === "a") || key.name === "home") {
      setCursorPositionState(0); // Simple start of input
      return;
    }

    if ((key.ctrl && inputChar === "e") || key.name === "end") {
      setCursorPositionState(input.length); // Simple end of input
      return;
    }

    // Handle deletion - check multiple ways backspace might be detected
    // Backspace can be detected in different ways depending on terminal
    // In some terminals, backspace shows up as delete:true with empty inputChar
    const isBackspace = key.backspace || 
                       key.name === 'backspace' || 
                       inputChar === '\b' || 
                       inputChar === '\x7f' ||
                       (key.delete && inputChar === '' && !key.shift);
                       
    if (isBackspace) {
      if (key.ctrl || key.meta) {
        // Ctrl/Cmd + Backspace: Delete word before cursor
        const result = deleteWordBefore(input, cursorPosition);
        setInputState(result.text, { start: result.position, end: cursorPosition });
        setCursorPositionState(result.position);
        setOriginalInput(result.text);
      } else {
        // Regular backspace
        const result = deleteCharBefore(input, cursorPosition);
        setInputState(result.text, { start: result.position, end: cursorPosition });
        setCursorPositionState(result.position);
        setOriginalInput(result.text);
      }
      return;
    }

    // Handle forward delete (Del key) - but not if it was already handled as backspace above
    if ((key.delete && inputChar !== '') || (key.ctrl && inputChar === "d")) {
      if (key.ctrl || key.meta) {
        // Ctrl/Cmd + Delete: Delete word after cursor
        const result = deleteWordAfter(input, cursorPosition);
        setInputState(result.text, { start: cursorPosition, end: cursorPosition + input.length - result.text.length });
        setCursorPositionState(result.position);
        setOriginalInput(result.text);
      } else {
        // Regular delete
        const result = deleteCharAfter(input, cursorPosition);
        setInputState(result.text, { start: cursorPosition, end: cursorPosition + input.length - result.text.length });
        setCursorPositionState(result.position);
        setOriginalInput(result.text);
      }
      return;
    }

    // Handle Ctrl+K: Delete from cursor to end of line
    if (key.ctrl && inputChar === "k") {
      const lineEnd = moveToLineEnd(input, cursorPosition);
      const newText = input.slice(0, cursorPosition) + input.slice(lineEnd);
      setInputState(newText, { start: cursorPosition, end: lineEnd });
      setOriginalInput(newText);
      return;
    }

    // Handle Ctrl+U: Delete from cursor to start of line
    if (key.ctrl && inputChar === "u") {
      const lineStart = moveToLineStart(input, cursorPosition);
      const newText = input.slice(0, lineStart) + input.slice(cursorPosition);
      setInputState(newText, { start: lineStart, end: cursorPosition });
      setCursorPositionState(lineStart);
      setOriginalInput(newText);
      return;
    }

    // Handle Ctrl+W: Delete word before cursor
    if (key.ctrl && inputChar === "w") {
      const result = deleteWordBefore(input, cursorPosition);
      setInputState(result.text, { start: result.position, end: cursorPosition });
      setCursorPositionState(result.position);
      setOriginalInput(result.text);
      return;
    }

    // Handle Ctrl+X: Clear entire input
    if (key.ctrl && inputChar === "x") {
      setInputState("");
      setCursorPositionState(0);
      setOriginalInput("");
      return;
    }

    if (!inkControlsEnabled() && handleSearch()) return;

    // Handle regular character input
    if (inputChar && !key.ctrl && !key.meta) {
      const result = insertText(input, cursorPosition, inputChar);
      setInputState(result.text, { start: cursorPosition, end: cursorPosition });
      setCursorPositionState(result.position);
      setOriginalInput(result.text);
    }
  }, [disabled, onSpecialKey, onPasteImage, input, cursorPosition, multiline, handleSubmit, navigateHistory, setOriginalInput, isReverseSearchActive, historyManager]);

  let displayInput = input;
  let displayCursor = cursorPosition;
  for (const fold of [...folds.current].sort((a, b) => b.start - a.start)) {
    if (cursorPosition > fold.start && cursorPosition < fold.end) continue;
    displayInput = displayInput.slice(0, fold.start) + fold.label + displayInput.slice(fold.end);
    if (cursorPosition >= fold.end) displayCursor += fold.label.length - (fold.end - fold.start);
  }
  return {
    input,
    displayInput,
    displayCursor,
    cursorPosition,
    isMultiline: isMultilineRef.current,
    isReverseSearchActive,
    reverseSearchPrompt,
    setInput,
    setCursorPosition,
    clearInput,
    insertAtCursor,
    resetHistory,
    handleInput,
  };
}