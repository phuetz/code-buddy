import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import {
  extractJson,
  generateEditProposal,
  generateEditProposalWithTrace,
} from '../../../src/agent/autonomous/edit-proposal-producer.js';
import type {
  AgenticCodingEditProposalProducerDispatch,
  AgenticCodingWorkflowReport,
} from '../../../src/agent/autonomous/agentic-coding-runner.js';
import type {
  CodeBuddyClient,
  CodeBuddyMessage,
  CodeBuddyTool,
} from '../../../src/codebuddy/client.js';

describe('extractJson', () => {
  it('extracts JSON code block', () => {
    const text = 'Here is the result:\n```json\n{"summary": "test", "edits": []}\n```\nHope it helps!';
    expect(extractJson(text)).toBe('{"summary": "test", "edits": []}');
  });

  it('extracts generic block if it parses as JSON', () => {
    const text = 'Here is the block:\n```\n{"summary": "test", "edits": []}\n```';
    expect(extractJson(text)).toBe('{"summary": "test", "edits": []}');
  });

  it('extracts using braces if no markdown block found', () => {
    const text = 'Some text {"summary": "test", "edits": []} more text';
    expect(extractJson(text)).toBe('{"summary": "test", "edits": []}');
  });

  it('falls back to full trimmed text', () => {
    const text = '  {"summary": "test", "edits": []}  ';
    expect(extractJson(text)).toBe('{"summary": "test", "edits": []}');
  });
});

describe('generateEditProposal', () => {
  let repoPath: string;
  let dispatch: AgenticCodingEditProposalProducerDispatch;
  const allowedPaths = ['docs/example.md', 'src/hello.ts'];

  beforeEach(async () => {
    repoPath = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-edit-proposal-'));
    await fs.writeFile(
      path.join(repoPath, 'task.json'),
      JSON.stringify({ allowedPaths }),
      'utf8'
    );

    dispatch = {
      kind: 'agentic-coding-edit-proposal-producer-dispatch',
      generatedAt: new Date().toISOString(),
      allowedTools: ['file_read', 'rg', 'git_status'],
      disallowedActions: [],
      input: {
        repo: repoPath,
        taskFile: path.join(repoPath, 'task.json'),
        proposalPromptFile: path.join(repoPath, 'prompt.md'),
      },
      output: {
        editProposalFile: path.join(repoPath, 'edit-proposal.json'),
        reviewCommand: { executable: 'buddy', args: [] },
        schema: {},
      },
      currentState: {
        approvalState: 'draft',
        workflow: {
          nodeErrors: [],
          blockedNodeIds: [],
          nodes: [],
          edges: [],
        },
      },
      runPolicy: {
        cwd: repoPath,
        maxToolRounds: 5,
        mode: 'data_only_edit_proposal',
      },
      messages: [
        { role: 'user', content: 'Generate edits.' }
      ],
    };
  });

  afterEach(async () => {
    await fs.rm(repoPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('runs a tool loop and returns a valid edit proposal', async () => {
    // We will simulate 2 chat calls:
    // Call 1: requesting a file_read tool call
    // Call 2: returning the final valid JSON
    let callCount = 0;
    const mockClient = {
      chat: vi.fn().mockImplementation(async (_messages: CodeBuddyMessage[], _tools?: CodeBuddyTool[]) => {
        callCount++;
        if (callCount === 1) {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: {
                        name: 'file_read',
                        arguments: JSON.stringify({ path: 'docs/example.md' }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        } else {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '```json\n{\n  "summary": "Fix typos",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "typo",\n      "replace": "correct",\n      "expectedOccurrences": 1\n    }\n  ],\n  "risks": [],\n  "verificationNotes": []\n}\n```',
                },
              },
            ],
          };
        }
      }),
    } as unknown as CodeBuddyClient;

    // Create the allowed file
    const docPath = path.join(repoPath, 'docs/example.md');
    await fs.mkdir(path.dirname(docPath), { recursive: true });
    await fs.writeFile(docPath, 'This is a typo content.', 'utf8');

    const result = await generateEditProposal(dispatch, mockClient);

    expect(result.summary).toBe('Fix typos');
    expect(result.edits).toHaveLength(1);
    expect(result.edits[0].path).toBe('docs/example.md');
    expect(result.edits[0].find).toBe('typo');
    expect(result.edits[0].replace).toBe('correct');

    // Clean up
    await fs.rm(docPath, { force: true });
  });

  it('rejects file reads outside allowedPaths', async () => {
    let callCount = 0;
    const mockClient = {
      chat: vi.fn().mockImplementation(async (messages: CodeBuddyMessage[]) => {
        callCount++;
        if (callCount === 1) {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_secret',
                      type: 'function',
                      function: {
                        name: 'file_read',
                        arguments: JSON.stringify({ path: 'src/secret.ts' }), // Not allowed
                      },
                    },
                  ],
                },
              },
            ],
          };
        } else {
          // The last message in messages should be the tool response with the error
          const lastMsg = messages[messages.length - 1];
          expect(lastMsg.role).toBe('tool');
          expect(lastMsg.content).toContain('outside the allowed contract paths');

          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '```json\n{\n  "summary": "Fix secret",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "a",\n      "replace": "b"\n    }\n  ]\n}\n```',
                },
              },
            ],
          };
        }
      }),
    } as unknown as CodeBuddyClient;

    const result = await generateEditProposal(
      {
        ...dispatch,
        currentState: {
          ...dispatch.currentState,
          workflow: {
            ...dispatch.currentState.workflow,
            contract: {
              ...dispatch.currentState.workflow.contract,
              allowedPaths: ['docs/example.md'], // explicitly restrict
            } as AgenticCodingWorkflowReport & { contract: { allowedPaths: string[] } },
          },
        },
      },
      mockClient
    );

    expect(result.summary).toBe('Fix secret');
  });

  it.skipIf(process.platform === 'win32')('keeps reads and searches inside the contract paths, links included', async () => {
    const outsideRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'codebuddy-outside-'));
    try {
      await fs.mkdir(path.join(repoPath, 'docs/sub'), { recursive: true });
      await fs.mkdir(path.join(repoPath, 'src'));
      const write = (file: string) => fs.writeFile(path.join(repoPath, file), `needle in ${file}\n`);
      await Promise.all(['docs/a.md', 'docs/sub/b.md', 'docs/.hidden.md', 'src/other.ts', 'outside.txt', 'single.md'].map(write));
      await fs.writeFile(path.join(repoPath, 'docs/option.md'), 'a --hidden word\n');
      await fs.writeFile(path.join(outsideRepo, 'far.md'), 'needle far away\n');
      await fs.symlink('../outside.txt', path.join(repoPath, 'docs/link.md'));
      await fs.symlink(outsideRepo, path.join(repoPath, 'docs/linked'));
      await fs.symlink(outsideRepo, path.join(repoPath, 'elsewhere'));
      const call = (name: string, args: object, index: number) =>
        ({ id: String(index), type: 'function', function: { name, arguments: JSON.stringify(args) } });
      const tool_calls = [
        call('rg', { query: 'needle' }, 0), call('rg', { query: '--hidden' }, 1),
        call('file_read', { path: 'docs/link.md' }, 2), call('file_read', { path: 'docs/linked/far.md' }, 3),
        call('file_read', { path: 'docs/a.md' }, 4),
      ];
      const chat = vi.fn()
        .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls } }] })
        .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: JSON.stringify({
          summary: 'Test fixture', edits: [{ type: 'replace_text', path: 'docs/a.md', find: 'needle', replace: 'pin' }],
        }) } }] });
      // The scope given by the caller wins over the task file, which may be missing on resume.
      await generateEditProposal(
        { ...dispatch, input: { ...dispatch.input, taskFile: '' } },
        { chat } as unknown as CodeBuddyClient,
        ['docs/...', 'single.md', 'elsewhere/...', 'absent.md'],
      );
      const outputs: string[] = chat.mock.calls[1]?.[0]
        .filter((message: CodeBuddyMessage) => message.role === 'tool').map((message: CodeBuddyMessage) => message.content);
      const files = (output: string) => (JSON.parse(output) as Array<{ file: string }>).map(match => match.file).sort();
      expect(files(outputs[0]!)).toEqual(['docs/a.md', 'docs/sub/b.md', 'single.md']);
      expect(files(outputs[1]!)).toEqual(['docs/option.md']);
      expect(outputs[2]).toContain('outside the allowed paths');
      expect(outputs[3]).toContain('outside the allowed paths');
      expect(outputs[4]).toBe('needle in docs/a.md\n');
    } finally {
      await fs.rm(outsideRepo, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  it('accepts a canonical file under a ./ scope and refuses traversal', async () => {
    await fs.writeFile(dispatch.input.taskFile, JSON.stringify({ allowedPaths: ['./docs/...'] }));
    await fs.mkdir(path.join(repoPath, 'docs'));
    await fs.writeFile(path.join(repoPath, 'docs/example.md'), 'allowed fixture');
    await fs.writeFile(path.join(repoPath, 'outside.txt'), 'outside fixture');
    const tool_calls = ['docs/example.md', './docs/../outside.txt', 'docs/../outside.txt'].map((file, index) => ({
      id: String(index), type: 'function', function: { name: 'file_read', arguments: JSON.stringify({ path: file }) },
    }));
    const chat = vi.fn()
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', tool_calls } }] })
      .mockResolvedValueOnce({ choices: [{ message: { role: 'assistant', content: JSON.stringify({
        summary: 'Test fixture', edits: [{ type: 'replace_text', path: 'docs/example.md', find: 'allowed', replace: 'edited' }],
      }) } }] });
    await generateEditProposal(dispatch, { chat } as unknown as CodeBuddyClient);
    const outputs = chat.mock.calls[1]?.[0].filter((message: CodeBuddyMessage) => message.role === 'tool');
    expect(outputs.map((message: CodeBuddyMessage) => message.content)).toEqual([
      'allowed fixture', expect.stringContaining('outside the allowed contract paths'),
      expect.stringContaining('outside the allowed contract paths'),
    ]);
  });

  it('handles git_status and ripgrep mock tool calls', async () => {
    let callCount = 0;
    const mockClient = {
      chat: vi.fn().mockImplementation(async (messages: CodeBuddyMessage[]) => {
        callCount++;
        if (callCount === 1) {
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_status',
                      type: 'function',
                      function: {
                        name: 'git_status',
                        arguments: '{}',
                      },
                    },
                    {
                      id: 'call_rg',
                      type: 'function',
                      function: {
                        name: 'rg',
                        arguments: JSON.stringify({ query: 'hello' }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        } else {
          // Ensure both tools got responses
          const toolResponses = messages.filter((message) => message.role === 'tool');
          expect(toolResponses).toHaveLength(2);
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: '```json\n{\n  "summary": "Mocks complete",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "a",\n      "replace": "b"\n    }\n  ]\n}\n```',
                },
              },
            ],
          };
        }
      }),
    } as unknown as CodeBuddyClient;

    const result = await generateEditProposal(dispatch, mockClient);
    expect(result.summary).toBe('Mocks complete');
  });

  it('exposes advisory peer_chain only when the producer dispatch allows Fleet tools', async () => {
    let callCount = 0;
    const fleetDispatch: AgenticCodingEditProposalProducerDispatch = {
      ...dispatch,
      allowedTools: ['file_read', 'peer_chain'],
      fleet: {
        allowedTools: ['peer_chain'],
        chainRoles: ['research', 'review', 'safe'],
        invocation: {
          args: {
            chainRoles: ['research', 'review', 'safe'],
            privacyTag: 'sensitive',
            prompt: 'Review this bounded docs task.',
            stageTimeoutMs: 1000,
          },
          tool: 'peer_chain',
        },
        mode: 'read_only_help',
        policy: 'read-only-help',
        safety: ['Peers are advisory only.'],
      },
    };
    const mockClient = {
      chat: vi.fn().mockImplementation(async (messages: CodeBuddyMessage[], tools?: CodeBuddyTool[]) => {
        callCount++;
        if (callCount === 1) {
          const toolNames = (tools ?? []).map((tool) => tool.function.name);
          expect(toolNames).toEqual(['file_read', 'peer_chain']);
          return {
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'call_peer_chain',
                      type: 'function',
                      function: {
                        name: 'peer_chain',
                        arguments: JSON.stringify({
                          chainRoles: ['research', 'review', 'safe'],
                          prompt: 'Review this bounded docs task.',
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          };
        }

        const lastMsg = messages[messages.length - 1];
        expect(lastMsg.role).toBe('tool');
        expect(lastMsg.content).toContain('No fleet peers connected');
        return {
          choices: [
            {
              message: {
                role: 'assistant',
                content: '```json\n{\n  "summary": "Fleet unavailable; produce local proposal",\n  "edits": [\n    {\n      "type": "replace_text",\n      "path": "docs/example.md",\n      "find": "a",\n      "replace": "b"\n    }\n  ]\n}\n```',
              },
            },
          ],
        };
      }),
    } as unknown as CodeBuddyClient;

    const result = await generateEditProposalWithTrace(fleetDispatch, mockClient);
    expect(result.proposal.summary).toBe('Fleet unavailable; produce local proposal');
    expect(result.trace.fleet).toEqual(expect.objectContaining({
      attemptedPeerChainCalls: 1,
      completedPeerChainCalls: 0,
      expectedCollaboration: true,
      mode: 'read_only_help',
      policy: 'read-only-help',
      state: 'attempted',
    }));
    expect(result.trace.toolCalls).toEqual([
      expect.objectContaining({
        allowed: true,
        args: expect.objectContaining({
          chainRoles: ['research', 'review', 'safe'],
          promptLength: 'Review this bounded docs task.'.length,
        }),
        name: 'peer_chain',
        success: false,
      }),
    ]);
  });

  it('throws an error if final proposal schema is invalid', async () => {
    const mockClient = {
      chat: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: 'assistant',
              content: '```json\n{\n  "summary": "Missing edits",\n  "edits": []\n}\n```', // edits cannot be empty
            },
          },
        ],
      }),
    } as unknown as CodeBuddyClient;

    await expect(generateEditProposal(dispatch, mockClient)).rejects.toThrow('Edit proposal validation failed');
  });
});
