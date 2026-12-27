# Nullform Configuration Guide — Agent & Operator Contract

Nullform Workflow is configured via strict, validated JSON files with predictable layering:

1. **Built-in defaults**: `<HARNESS>/templates/nullform.config.json`
2. **Global user config**: `~/.nullform/config.json`
3. **Project override**: `<project>/.nullform.json` (highest priority; safe to commit for team standards)

Every field is validated against `<HARNESS>/templates/nullform.config.schema.json`. Unknown keys or invalid types fail closed — never silently ignored.

## Quick Commands

```bash
nullform workflow on [--global | --project]     # Enable workflow
nullform workflow off [--global | --project]    # Disable workflow (global switches harness adapter to minimal stub)
nullform config show [--json]                   # Inspect effective merged config and active file paths
nullform config init [--global | --project]     # Write a full editable JSON config template
nullform config get <dot.path>                  # Read a single effective setting (e.g. coding.commentsPolicy)
nullform config set <dot.path> <value> [--global | --project]
nullform config validate [--global | --project] # Validate config syntax and schema
nullform config reset [--global | --project]    # Restore clean defaults
nullform config ui [--global | --project]       # Open local browser setup (roles, models, standards, safety)
```

First-run install has two interactive surfaces: `nullform init` walks the terminal quick setup (harness, flow, mode/language/comments, role models), and `nullform setup --ui` or `nullform config ui` opens the local browser setup UI in the Floorplan visual style. The UI binds to `127.0.0.1` with a per-run token, validates every write, and never stores credentials.

## Chat Slash Commands

When the user writes any of these in chat:
- `/nullform workflow off` (or "выключи nullform") → run `node "<ROOT>/bin/nullform.mjs" workflow off` (use `--project` if the user asks for this repo only, otherwise `--global` when installed), confirm the new state, and immediately work directly without workflow gates.
- `/nullform workflow on` (or "включи nullform") → run `node "<ROOT>/bin/nullform.mjs" workflow on`, confirm the restored state, and follow `core/FACTORY.md`.
- `/nullform config ...` (or natural-language config request like "разреши why-only комментарии" / "включи строгий режим") → follow the Agent Configuration Rules below.

## Agent Configuration Rules

1. **Never edit config unasked.** Only modify `~/.nullform/config.json` or `.nullform.json` when the user explicitly requests a setting change or toggles `/nullform workflow on|off`.
2. **Inspect before editing.** Run `nullform config show --json` first to see which scope (global vs project) owns the current value.
3. **Choose the right scope.**
   - Team/repository rules (e.g. `coding.commentsPolicy`, `review.strictQualityGates`, `execution.checkTimeoutMs`) belong in `--project` (`.nullform.json`).
   - Personal preferences across all repos (e.g. `language`, `omp.profile`, global `enabled`) belong in `--global` (`~/.nullform/config.json`).
   - If the user did not specify scope and you are inside a project with `.nullform.json`, update `--project`; otherwise ask or explain which scope you are changing.
4. **Warn before weakening safety or verification.** If a requested change disables any `safety.*` flag, `execution.requireActualChange`, `learning.requireExplicitHumanApproval`, or `intake.warnOnImpossible`, explicitly explain the risk and confirm before applying.
5. **Always apply through CLI or validate after edit.** Prefer `nullform config set <key> <value>` (which validates atomically and rejects unknown keys or secrets). After any manual edit, run `nullform config validate`.
6. **Never store secrets in config.** API keys, tokens, passwords, and private credentials must never appear in `.nullform.json` or `~/.nullform/config.json`.
7. **Report exact diff.** After changing configuration, show: scope/file path, old value → new value, and whether a new client session is needed (only needed for global adapter stub/restore in hosts that cache startup instructions).

## Key Settings Reference

| Key | Default | Values & Effect |
|---|---|---|
| `enabled` | `true` | Master toggle. When `false`, `factory` refuses new runs, OMP extension goes dormant, and global toggle collapses adapter instructions to a 3-line stub. |
| `mode` | `"factory"` | `"factory"` (intake → plan → implement → review → human decision), `"strict"` (+ T0–T3 OpenSpec & Oracle), `"lite"` (verify + review without formal interview). |
| `language` | `"auto"` | `"auto"` (match user), `"ru"`, `"en"`. |
| `intake.proactiveCritique` | `true` | Challenge flawed/risky/anti-pattern requirements and propose stronger engineering alternatives before coding. |
| `intake.warnOnImpossible` | `true` | Stop and warn immediately when a request is impossible, contradictory, platform-blocked, or lacks verifiable prerequisites. |
| `intake.raiseToQualityStandard` | `true` | Elevate raw or underspecified requests to production standards (contracts, edge cases, security boundaries). |
| `coding.commentsPolicy` | `"none"` | `"none"` (do not write code comments; allow only license/pragma/explicitly requested), `"why-only"` (non-obvious invariants/workarounds only), `"standard"`. |
| `coding.allowDocstrings` | `false` | Whether to write JSDoc/docstrings on new functions when `commentsPolicy` is `"none"`. |
| `coding.forbidCommentedOutCode` | `true` | Never leave commented-out code blocks; rely on Git history. |
| `execution.maxReviewAttempts` | `3` | Maximum failed `factory review` rounds before marking the task `blocked` (1–10). |
| `execution.checkTimeoutMs` | `60000` | Total check timeout in milliseconds for `factory review` (5000–600000). |
| `learning.maxRecalledLessons` | `5` | Maximum verified project lessons recalled on `factory start` (0–20). |
| `agents.roles.<role>` | `""` | Portable model intent per role (`orchestrator`, `designer`, `fixer`, `reviewer`, `oracle`, `explorer`, `librarian`). Value is exact `provider/model[:effort]` or `""` for harness default; no commas, fallback lists, or secrets. Passed to the agent in `factory start` `policy.roles`. |
| `omp.adaptiveExtension` | `true` | Enable/disable OMP adaptive extension hooks (context projection, resource meter, stop verification). |
| `safety.*` | all `true` | Guardrails: destructive Git confirmation, secret redaction, no unsolicited paid calls, no silent test weakening. |

## Agent Role Models

Role assignments are portable intent stored in the same layered config, for example:

```bash
nullform config set agents.roles.oracle anthropic/claude-opus:high --global
nullform config set agents.roles.fixer openai/gpt-5-mini --project
nullform config get agents.roles.oracle
```

`nullform config ui` / `nullform setup --ui` exposes the same fields interactively. Nullform does not know which models a provider exposes and never validates credentials. Harnesses with native per-role model selection may use the assignments directly; others keep their default. Blank clears the override. Use the harness's own role editor when you need provider-catalog validation or native agent overrides (for OMP, `node tools/daily-roles.mjs` is documented in `docs/OMP-ADVANCED.md`).
