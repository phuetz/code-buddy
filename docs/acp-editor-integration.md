# ACP editor integration (`buddy acp`)

Code Buddy runs as an [Agent Client Protocol](https://agentclientprotocol.com)
agent: an editor (Zed, JetBrains AI Assistant, Neovim plugins speaking ACP)
spawns `buddy acp` and talks **newline-delimited JSON-RPC 2.0 over stdio**.
`stdout` carries only the protocol; logs go to `stderr`.

Behind it is the full Code Buddy engine (`CodeBuddyAgent`, the same turn loop
as the terminal UI): answers, thoughts and tool calls stream into the editor,
and every confirmation the engine needs becomes an editor permission prompt.

```bash
buddy acp                              # editors spawn this; you don't run it by hand
buddy acp --model qwen3.8:27b          # pin a model
buddy acp --model qwen3.8:27b --models qwen3.8:27b,phi4  # editor model selector
buddy acp --permission-mode plan       # start read-only (default: default = ask)
buddy acp --runner lite                # earlier bounded mini loop (client fs/* only)
```

The provider is resolved like other commands: `CODEBUDDY_PROVIDER=ollama` (local,
$0), a provider key (`GROK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …),
or `buddy login`. Pass them through the editor's `env` block if the editor does
not inherit your shell.

## Model selection

`--models <ids>` enables `session/set_model` and advertises the comma-separated
model ids in `session/new` and `session/load`. The initial `--model` (or resolved
provider default) is always included. Every listed model uses the **same
provider endpoint and credentials**; the list does not discover availability
or switch providers. Use only ids supported by that endpoint.

The selection belongs to one session, survives restarting the ACP process,
and preserves its conversation. A running prompt must finish or be cancelled
before the editor changes the model. If a saved model is no longer in the
configured list, the session uses the initial model shown by `session/load`.
Without `--models`, the existing fixed-model behavior remains unchanged.
`--runner lite` and a missing provider reject `--models` explicitly.

## Zed

Agent panel → *External Agents* → *Add Custom Agent*, or in `settings.json`:

```json
{
  "agent_servers": {
    "Code Buddy": {
      "type": "custom",
      "command": "buddy",
      "args": ["acp"],
      "env": { "CODEBUDDY_PROVIDER": "ollama", "OLLAMA_MODEL": "qwen3.8:27b" }
    }
  }
}
```

Protocol traffic: command palette → `dev: open acp logs`.

Validated on Zed 1.22.0 (17/10/2026, local Ollama): Code Buddy appears under
*External Agents*, the mode selector shows the permission modes, a write asks
*Autoriser / Toujours autoriser / Refuser*, and accepted edits land in the
editor buffer (*Edits · Keep All / Reject All*). Zed started with
`--user-data-dir` reads its settings from `<dir>/config/settings.json`.

## JetBrains (AI Assistant 2025.3+)

AI Chat → menu → *Add Custom Agent* creates `~/.jetbrains/acp.json`:

```json
{
  "agent_servers": {
    "Code Buddy": { "command": "/absolute/path/to/buddy", "args": ["acp"], "env": {} }
  }
}
```

Use an absolute path (`which buddy`); with Remote Development, the path on the
backend host. Restart the IDE after editing.

## Neovim

Plugins that speak ACP (e.g. CodeCompanion, avante.nvim) take the same
command: `buddy` with arguments `{ "acp" }`. Not tested here.

## Permissions

- The editor's mode selector maps to Code Buddy permission modes:
  **Demander** (`default`), **Accepter les modifications** (`acceptEdits`),
  **Plan** (`plan`, read-only). The mode applies from the next prompt.
- Confirmations follow Code Buddy's own chain (policy, mode, declarative rules,
  session grants); only what still needs a human reaches the editor, with
  *Autoriser* / *Toujours autoriser* / *Refuser*. A write gated twice by the
  engine is asked once.
- `CODEBUDDY_AUTO_CONFIRM` is ignored under `buddy acp`.
- Shell commands classified *sandbox* run confined to the workspace (kernel
  sandbox, landlock on this machine) without a prompt, as in the terminal; leaving the sandbox asks.
  Use **Plan** to forbid them.

## Protocol surface

| Method | Behavior |
|---|---|
| `initialize` | Answers with protocol version 1 (also when the client asks for another; the client decides). `loadSession`, `embeddedContext`, session list. |
| `session/new` | Absolute `cwd` required; returns `sessionId` and the modes. |
| `session/prompt` | `text`, `resource_link` (Zed's @-mentions) and embedded `resource` blocks. Streams `agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`; resolves `{ stopReason }`. |
| `session/cancel` | Aborts the engine turn, including an LLM call in flight → `cancelled`. |
| `session/set_mode` | Switches the permission mode. |
| `session/set_model` | With `--models`, selects a listed model for the next prompt; refuses unknown ids and active turns. |
| `session/load` / `session/list` | Sessions are stored under `~/.codebuddy/acp-sessions/`; loading replays the conversation and restores the engine context, also in a new process. |
| `fs/read_text_file`, `fs/write_text_file` | When advertised, the engine reads editor buffers (unsaved changes included) and its edits go to the editor instead of the disk. |
| `session/request_permission` | Every engine confirmation, correlated to its tool call. |

A brand-new buffer never saved to disk is not readable by the agent yet (the
editor tool checks the disk first). Sessions leave Code Buddy's usual
`.codebuddy/` (project memory, restorable tool results) in the workspace.

Not supported: image/audio prompt blocks, `terminal/*`, authentication methods.
The `mcpServers` sent by the editor are stored with the session but not
connected by the engine runner (it uses Code Buddy's own MCP configuration);
`--runner lite` tries to connect them (not verified).

Implementation: `src/protocols/acp/acp-stdio-server.ts` (transport),
`acp-engine-runner.ts` (engine), `acp-permission-bridge.ts` (permissions),
`src/commands/cli/acp-command.ts`. Tests: `tests/protocols/acp-stdio-server.test.ts`,
`tests/protocols/acp/` (including the spawned-binary test).
