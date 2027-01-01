# System Tools Audit & `fleetSafe` Wiring

**Date:** 2026-05-07
This historical audit describes the initial `fleetSafe` design after
[the cross-host integration](#commit-913d1f6). Its tool lists are a snapshot.
For current peer access rules, see the [Fleet guide](../fleet-guide.md).

The design adds a boolean flag to tool metadata. It keeps schemas, execution
and permission checks separate. Both the A2A executor and the Fleet tool
bridge consult the flag. Additional policy and scope checks still apply.

## Architecture findings

### The "3 registries" are layered, not duplicated

| Registry | Purpose | File | Consumed by |
|---|---|---|---|
| `ToolRegistry` (legacy) | LLM function-calling schemas + RAG selection | `src/tools/registry.ts` | `getAllCodeBuddyTools()`, `ToolSelector`, `/api/tools` |
| `FormalToolRegistry` | Executable `ITool` instances + event emission | `src/tools/registry/tool-registry.ts` | `agent/tool-handler.ts` (execution path) |
| `ToolManager` | Permissions (`always`/`ask`/`never`) + lazy load + TOML | `src/tools/tool-manager.ts` | TOML config + confirmation gates |

The architecture note in `src/tools/registry.ts` explains this separation.
A peer should only see tools explicitly marked for remote use. For example,
the existing shell tool remains unavailable to peers. A separate shell
implementation would duplicate the local controls.

## The `fleetSafe` flag

### Type definitions

```ts
// src/tools/types.ts (legacy registry)
export interface ToolMetadata {
  name: string;
  category: ToolCategory;
  keywords: string[];
  priority: number;
  description: string;
  fleetSafe?: boolean;        // ← new, default false (opt-in)
}

// src/tools/registry/types.ts (formal registry — kept in lockstep)
export interface IToolMetadata {
  // … existing flags: requiresConfirmation, modifiesFiles, makesNetworkRequests
  fleetSafe?: boolean;
}
```

### Binding criteria (a tool gets `fleetSafe: true` iff ALL hold)

1. Read-only **or** strictly bounded side effects — no arbitrary code
   execution, no host-side mutation the local user hasn't authorized
2. Cannot exfiltrate secrets (`env`, `~/.ssh`, `~/.aws`, credential
   stores)
3. Cannot drive UI input (keyboard / mouse synthesis)
4. Bounded resource usage (no unbounded loops, sub-process forks, etc.)

### First-pass population (~22 tools marked `fleetSafe: true`)

| Tool | Why safe |
|---|---|
| `view_file`, `list_directory` | Pure filesystem reads (subject to path policy already in place) |
| `search`, `find_symbols`, `find_references`, `find_definition`, `search_multi` | Read-only code search |
| `web_search`, `web_fetch`, `firecrawl_search`, `firecrawl_scrape` | Outbound HTTP only — already public surface |
| `get_todo_list` | Read-only state |
| `codebase_map`, `code_graph`, `knowledge_graph` | Pure graph queries |
| `reason` | LLM thinking, no host effect |
| `docs_search` | Read-only docs query |
| `restore_context`, `knowledge_search`, `recall`, `lessons_search`, `lessons_list` | Read-only memory |
| `find_bugs` | Static analysis (regex) |
| `terminate` | Control-flow sentinel |
| `sessions_list`, `sessions_history` | Read-only multi-agent introspection |

### Tools deliberately left `fleetSafe = undefined` (i.e. `false`)

- **System / exec:** `bash`, `process`, `js_repl`, `docker`, `kubernetes`,
  `run_script`, `computer_control` (the audit's #1 risk class — safe to
  block at the peer boundary)
- **File mutation:** `create_file`, `str_replace_editor`, `edit_file`,
  `multi_edit`, `codebase_replace`
- **State mutation:** `create_todo_list`, `update_todo_list`,
  `knowledge_add`, `lessons_add`, `remember`, `forget`
- **Multi-agent control:** `spawn_subagent`, `spawn_parallel_agents`,
  `sessions_send`, `sessions_spawn` — peer should not be able to spawn
  more agents on our host
- **Repo mutation:** `git`, `auto_commit`, `resolve_conflicts`
- **Refactoring:** `lsp_rename`, `lsp_code_action`
- **Sensitive read:** `scan_secrets`, `scan_vulnerabilities` — read-only
  but expose secret material; default-deny is the safer call
- **UI / device:** `browser`, `audio`, `video`, `clipboard`, `screenshot`,
  `device_manage`
- **Local UX flow:** `ask_human`, `ask_user_question`, `exit_plan_mode`,
  `advisor` — these talk to the local user, not a peer
- **Output writers:** `diagram`, `export`, `qr`, `a2ui`, `canvas`,
  `deploy`, `task_verify`, `create_skill`, `skill_discover`

### Helpers (legacy registry)

```ts
// src/tools/registry.ts
public isFleetSafe(name: string): boolean;
public getFleetSafeTools(): CodeBuddyTool[];
```

Defaults to `false` if the metadata flag is absent — behaves as if the
tool were locally-restricted, which is the safe default.

## Where the check runs

- `src/protocols/a2a/codebuddy-executor.ts` calls `getFleetSafeTools()` and
  applies any configured allowlist before offering tools to the model.
- `src/fleet/peer-tool-bridge.ts` checks the allowlist, `isFleetSafe()` and
  scopes. A read still needs a configured workspace and a permitted path.
- Receiving Fleet events does not grant permission to invoke tools.

## Commit reference

- <a id="commit-913d1f6"></a>**`913d1f6`** — `feat(cowork): fleet listener
  + A2A task polling (multi-AI gaps 1+3)` — established the cross-host
  observability that makes the fleet-safety question concrete
