# Agents and Orchestration

## Multi-Agent Thread API

The thread manager defines five operations.

| Tool | Purpose |
|:-----|:--------|
| `spawn_agent` | Create sub-agent with role, depth limit (max 3), nickname |
| `send_input` | Send message to agent (with optional interrupt) |
| `wait_agent` | Wait for agents to complete (with timeout) |
| `close_agent` | Shutdown agent, release slot |
| `resume_agent` | Resurrect closed agent |

- Max 10 concurrent agents
- Completion watchers auto-notify parents
- Nickname pool (24 names) with generation suffixes
- `yield: true` on `spawn_agent` suspends the parent until the sub-agent completes (`YIELD_SIGNAL`)
- `memory` option enables persistent agent memory across sessions

The thread manager requires Git to create the requested worktree before it registers an agent with `isolation: 'worktree'`. If Git fails, the caller receives an error and the parent keeps its turn.

The CLI's conversational tools `spawn_subagent` and `spawn_parallel_agents` accept `isolation: 'worktree'`. For a parallel call, put it on the call to isolate every task, or on individual tasks. Git prepares every requested checkout before any child starts. If one checkout fails, the whole call is refused.

Each checkout starts from the committed `HEAD` and uses the parent's relative directory inside that checkout. Code Buddy stores it under the profile's `worktrees/` directory, which must be outside the parent checkout. The child uses the active provider and the file tools allowed by its role and the session. A shared task in the same batch uses those tools in the parent directory. This delegation surface exposes file tools. It reports when the shell is unavailable and refuses a `test-runner` task that needs the shell to run tests.

A clean checkout is removed. If it contains local work, the result gives its path and, for a batch, the task ID. The CLI reports retained paths on the terminal or stderr after cancellation or when the cost limit ends the turn. Child model requests contribute to the session cost, and the next request is refused once the limit has been reached.

## Agent Roles

Three built-in roles control what tools an agent can access:

| Role | Access | Spawning |
|:-----|:-------|:---------|
| **explorer** | Read-only (search/read tools only), fast codebase Q&A | No |
| **worker** | All tools except spawn, file ownership | Sequential |
| **default** | Full capabilities | Yes |

Custom roles can be defined in `.codebuddy/roles/<name>.json`. Roles are checked via `isToolAllowedForRole()`.

TOML config layering is supported for role configuration.

## Specialized Agents (8 Built-in)

| Agent | Purpose |
|:------|:--------|
| **PDF** | PDF document processing |
| **Excel** | Spreadsheet analysis |
| **DataAnalysis** | Statistical and data processing |
| **SQL** | Schema analysis, query optimization |
| **Archive** | ZIP/TAR archive extraction and analysis |
| **Code Guardian** | Architecture review, refactoring suggestions, patch planning |
| **Security Review** | Vulnerability detection, compliance checks |
| **SWE** | OpenManus-compatible code editing/debugging with think-act loop |

Managed by `AgentRegistry` (`src/agent/specialized/agent-registry.ts`). Per-agent parameter overrides (temperature, maxTokens, model) configurable via `agent_defaults.agents.<id>` in TOML.

## Built-in Custom Agent Profiles

The custom-agent loader also ships native profiles that are available
without creating files in `~/.codebuddy/agents/`.

| Agent | Use |
|:------|:----|
| **hermes** | Hermes-inspired Code Buddy profile for toolset-aware Fleet work, skills, memory, session search, scheduled tasks and delegation |

Use it directly:

```bash
buddy --agent hermes
buddy hermes profile
buddy hermes agent safe
buddy hermes doctor
buddy hermes tools --json
```

`hermes` is not a vendored Hermes runtime. It is a Code Buddy system
prompt plus native metadata that maps Hermes patterns onto existing
Code Buddy surfaces: `fleet.hermes.<profile>` toolsets, SKILL.md
packages, project memory, saved-session search, Cowork scheduled Fleet
dispatches and peer delegation.

`buddy hermes doctor [profile]` verifies the active Hermes custom-agent
source, the selected Fleet toolset, prompt boundary checks and the
effective tool filter (`disabledTools` included). It is the quickest CLI
sanity check after changing a local `~/.codebuddy/agents/hermes.toml`
override.
`buddy hermes tools [--json|--markdown]` is the short alias for the
official Hermes tool parity manifest when you want to see exact,
partial, and missing upstream tool coverage.

When `hermes` is active, Code Buddy also records the agent's default
Fleet dispatch profile in runtime context. `route_peer` and
`peer_delegate` use that context to carry a concrete `dispatchProfile`
into delegated calls even when the model omits the argument, so Hermes
delegation keeps its resolver-backed toolset posture end-to-end.
On the receiving peer, a custom `systemPrompt` is preserved but receives
the selected dispatch profile's policy hint, so a caller can customize
persona or task framing without silently dropping the Hermes toolset
posture.

## SWE Agent (OpenManus)

Think-act loop with 3 tools: `bash`, `str_replace_editor`, `terminate`. Features:
- Max-step limit with stuck detection (3 duplicate actions trigger perturbation)
- Output truncation for long results
- State machine: IDLE -> RUNNING -> THINKING -> ACTING -> FINISHED/ERROR
- `__AGENT_TERMINATE__` signal for explicit loop exit

## Planning Flow

Multi-agent plan-execute-synthesize pipeline:

```
Plan -> Parallel/Sequential Execute -> Synthesize
```

- Dependency-ordered execution with retry
- `PlanStepStatus` tracking (pending/running/completed/failed)
- CLI: `buddy flow "<goal>" [--max-retries N] [--verbose]`

## Batch Decomposition

`/batch <goal>` decomposes a goal into parallel execution units and **runs them**:
1. A numbered list (`1. … 2. …`) is split without an LLM; otherwise an LLM decomposes the goal
2. Units that name the same file are serialised; distinct files may run together
3. Each named-file unit spawns a full lightweight agent thread (`ThreadDelegation`, bounded context, tool execution up to 6 rounds by default) and writes that file — a write unit that reports success without changing any file is reported as `[FAIL] … No files changed` (GK12/TAUTFIX1 anti-tautology guard). A unit the planner (or the LLM decomposition) marks `verifyOnly: true` is a read/check unit, not a coding unit: it is expected to touch no file, so a zero-diff success is reported `[OK] … Verified — no write expected`, not a failure. Every unit that omits the flag keeps the strict write-unit guard.
4. Headless `buddy -p "/batch …"` dispatches the slash command; it does not send `/batch` to the LLM as a user message

## A2A Protocol (Google Agent-to-Agent)

Implementation of the Google A2A spec for inter-agent communication:

- **AgentCard** discovery: `GET /api/a2a/.well-known/agent.json`
- **Task lifecycle**: submit, cancel, status polling
- **Client/Server**: `A2AAgentServer` (executor callback) + `A2AAgentClient` (registry + skill discovery)
- HTTP endpoints: `POST /api/a2a/tasks/send`, `GET /api/a2a/tasks/:id`, `POST /api/a2a/tasks/:id/cancel`
- Registering, keeping alive or removing a remote agent (`/api/a2a/agents/*`) needs the `admin` scope

## Agent Teams (Tmux)

Tmux session management for coordinating multiple agents:
- `InProcessTeamSession` fallback when tmux is unavailable
- `/team start|add|status|stop|task|send|inbox` slash commands

## Agent Memory

Persistent filesystem memory for sub-agents:
- Scopes: `user` (`~/.codebuddy/`), `project` (`.codebuddy/`), `local`
- Auto-loaded on spawn, auto-saved on completion

## Supervisor Agent

Coordinates multiple agent instances with:
- **Strategies**: sequential, parallel, race, all
- **Shared context**: thread-safe key-value store with optimistic locking
- **Self-healing**: error pattern recognition (6 built-in patterns), auto-recovery with exponential backoff
- **Checkpoint rollback**: auto-checkpoint before risky ops, rollback to last good state
