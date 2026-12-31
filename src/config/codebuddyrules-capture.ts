/**
 * `# <instruction>` capture: adds one instruction to the project's
 * `.codebuddyrules` without ever replacing what the person wrote there.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isMap, isSeq, parseDocument } from 'yaml';

export async function captureInstruction(directory: string, instruction: string): Promise<string> {
  const file = path.join(directory, '.codebuddyrules');
  let content = '';
  try {
    content = await fs.readFile(file, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  const document = parseDocument(content);
  const list = isMap(document.contents) ? document.get('instructions', true) : undefined;
  const editable = document.errors.length === 0
    && (document.contents === null || isMap(document.contents))
    && (list === undefined || isSeq(list));
  if (!editable) {
    return '.codebuddyrules was left unchanged: it is not a YAML mapping with an `instructions` list.\n'
      + `Add the instruction to it yourself:\n  "${instruction}"`;
  }

  if (!isSeq(list)) {
    document.set('instructions', document.createNode([instruction]));
  } else if (!(list.toJSON() as unknown[]).includes(instruction)) {
    list.add(instruction);
  }
  await fs.writeFile(file, document.toString({ lineWidth: 0 }));
  return `Instruction saved to .codebuddyrules:\n  "${instruction}"`;
}
