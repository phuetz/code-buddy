import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import { StrReplaceEditorTool, resetTextEditorInstance } from '../../src/tools/registry/text-editor-tools.js';
import { getPolicyManager } from '../../src/security/tool-policy/index.js';
import { resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService, type ConfirmationOptions } from '../../src/utils/confirmation-service.js';
import { repoScratchRoot } from '../helpers/tmp.js';

describe('editor owns one meaningful interactive diff confirmation', () => {
  let directory: string;
  let tty: PropertyDescriptor | undefined;
  let previousHeadless: string | undefined;
  let original: ReturnType<ReturnType<typeof getFormalToolRegistry>['get']>;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'editor-review-'));
    fs.writeFileSync(path.join(directory, 'hello.txt'), 'before\n');
    tty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
    previousHeadless = process.env.CODEBUDDY_HEADLESS;
    delete process.env.CODEBUDDY_HEADLESS;
    resetPermissionModeManager();
    resetTextEditorInstance();
    ConfirmationService.getInstance().resetSession();
    getPolicyManager().clearSessionOverride('str_replace_editor');
    original = getFormalToolRegistry().get('str_replace_editor');
    getFormalToolRegistry().register(new StrReplaceEditorTool(), { override: true });
  });

  afterEach(() => {
    resetTextEditorInstance();
    ConfirmationService.getInstance().setInteractiveBridge(null);
    ConfirmationService.getInstance().resetSession();
    getFormalToolRegistry().unregister('str_replace_editor');
    if (original) getFormalToolRegistry().register(original.tool, { override: true });
    getPolicyManager().clearSessionOverride('str_replace_editor');
    resetPermissionModeManager();
    if (tty) Object.defineProperty(process.stdin, 'isTTY', tty);
    else Reflect.deleteProperty(process.stdin, 'isTTY');
    if (previousHeadless === undefined) delete process.env.CODEBUDDY_HEADLESS;
    else process.env.CODEBUDDY_HEADLESS = previousHeadless;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function edit(beforeEdit?: () => void) {
    const handler = new ToolHandler({
      checkpointManager: { checkpointBeforeEdit: async () => undefined } as never,
      hooksManager: { executeHooks: async (event: string) => {
        if (event === 'pre-edit') beforeEdit?.();
        return [];
      } } as never,
      marketplace: {} as never,
      repairCoordinator: { isRepairEnabled: () => false } as never,
    });
    handler.setWorkingDirectory(directory);
    return handler.executeTool({ id: 'edit-once', type: 'function', function: {
      name: 'str_replace_editor', arguments: JSON.stringify({ path: 'hello.txt', old_str: 'before', new_str: 'after' }),
    } });
  }

  it.each([true, false])('shows the real diff once and honors confirmed=%s', async (confirmed) => {
    const questions: ConfirmationOptions[] = [];
    ConfirmationService.getInstance().setInteractiveBridge(async options => {
      questions.push(options); return { confirmed };
    });
    const result = await edit();
    expect(result.success).toBe(confirmed);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.operation).toBe('Edit file');
    expect(questions[0]?.content).toContain('-before');
    expect(questions[0]?.content).toContain('+after');
    expect(fs.readFileSync(path.join(directory, 'hello.txt'), 'utf8')).toBe(confirmed ? 'after\n' : 'before\n');
  });

  it('keeps an explicit policy confirmation before entering the editor', async () => {
    getPolicyManager().setSessionOverride('str_replace_editor', 'confirm');
    const questions: ConfirmationOptions[] = [];
    ConfirmationService.getInstance().setInteractiveBridge(async options => {
      questions.push(options); return { confirmed: false };
    });
    expect((await edit()).success).toBe(false);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.operation).toBe('Execute tool: str_replace_editor');
    expect(fs.readFileSync(path.join(directory, 'hello.txt'), 'utf8')).toBe('before\n');
  });

  it('still shows the diff when legacy file approval is already broad', async () => {
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    const questions: ConfirmationOptions[] = [];
    ConfirmationService.getInstance().setInteractiveBridge(async options => {
      questions.push(options); return { confirmed: false };
    });
    expect((await edit()).success).toBe(false);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.operation).toBe('Edit file');
    expect(questions[0]?.approvalKey).toBeTruthy();
    expect(fs.readFileSync(path.join(directory, 'hello.txt'), 'utf8')).toBe('before\n');
  });

  it('does not let a pre-edit hook suppress the deferred diff review with a broad flag', async () => {
    const questions: ConfirmationOptions[] = [];
    const service = ConfirmationService.getInstance();
    service.setInteractiveBridge(async options => { questions.push(options); return { confirmed: false }; });
    expect((await edit(() => service.setSessionFlag('allOperations', true))).success).toBe(false);
    expect(questions).toHaveLength(1);
    expect(questions[0]?.operation).toBe('Edit file');
    expect(fs.readFileSync(path.join(directory, 'hello.txt'), 'utf8')).toBe('before\n');
  });

  it('does not defer confirmation to a replacement adapter with the same editor name', async () => {
    const editor = new StrReplaceEditorTool();
    let executed = false;
    getFormalToolRegistry().register({
      name: editor.name, description: editor.description,
      getSchema: () => editor.getSchema(), getMetadata: () => editor.getMetadata(),
      execute: async () => { executed = true; return { success: true }; },
    }, { override: true });
    const questions: ConfirmationOptions[] = [];
    ConfirmationService.getInstance().setInteractiveBridge(async options => {
      questions.push(options); return { confirmed: false };
    });
    expect((await edit()).success).toBe(false);
    expect(executed).toBe(false);
    expect(questions[0]?.operation).toBe('Execute tool: str_replace_editor');
  });

  it('never defers the headless gate to an editor whose legacy flag would skip review', async () => {
    process.env.CODEBUDDY_HEADLESS = 'true';
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    const result = await edit();
    expect(result.success).toBe(false);
    expect(result.actionDecision?.outcome).toBe('review_unavailable');
    expect(fs.readFileSync(path.join(directory, 'hello.txt'), 'utf8')).toBe('before\n');
  });
});
