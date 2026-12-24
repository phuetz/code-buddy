# Self-evolution notes

Code Buddy reads the `CHANGELOG.md` shipped with the running version, even when the working directory belongs to another project. It parses notes containing concise facts, environment variables, commands, and activation state. Reading the packaged notes requires only the distribution file.

## CLI

```bash
buddy changelog --self
buddy changelog --self --since 2026-09-02 --subject voice --limit 3
buddy self evolution --json
```

Both commands use the same Markdown presenter. JSON contains `kind: "self_evolution"`, the packaged changelog path in `source`, and the structured notes. With `--since`, the start date is inclusive and only dated notes are eligible. Without the filter, undated notes remain eligible and sort after dated notes.

## Lisa

Set both layers when the relational context and the self-evolution context are wanted:

```bash
CODEBUDDY_COMPANION_RELATIONAL=true \
CODEBUDDY_COMPANION_SELF_EVOLUTION=true buddy server
```

Lisa receives no more than three first-person lines such as what she learned about listening or checking an answer. They omit hashes, paths, variables, and repository vocabulary. She must not mention this context spontaneously; the intended invitation is: “qu’est-ce qui a changé chez toi ?”. The default remains silent and unchanged.

## Darwin-Gödel context

Set `CODEBUDDY_SELF_IMPROVE_EVOLUTION_SOURCE=true` to add the recent notes as `evolution-notes` experiences. Each experience explains “ce qui a été réparé et pourquoi”, and its archive entry carries `provenance: "changelog"`. The existing empirical engine still controls proposals and the reversible learning layer. This source never edits `src/`, even when a cycle runs.

The source is local and best-effort. It does not use paid APIs, network probes, services, or personal-data stores.

## Tool

The read-only `self_evolution` tool accepts `since`, `subject`, and `limit`. Its output identifies the packaged changelog. It is exposed to the model and dispatched in interactive chat and keeps its existing fleet policy.
