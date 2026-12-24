---
name: gortex
description: On-demand local change impact in workflow-repo. Use for multi-hop callers, shared contracts, parallel edit overlap or independent Oracle checks, not routine edits.
---

Run from the trusted checkout root in OMP bash. Use the verified Windows v0.64.14 installation under `.workflow/gortex`; if absent, use LSP, native search and `ccc` instead. Never run `gortex init`, install hooks or change agent settings.

```bash
gx() {
  local root="$(pwd)/.workflow/gortex"
  USERPROFILE="$root" HOME="$root" DO_NOT_TRACK=1 "$root/bin/gortex.exe" "$@"
}
gx daemon status
```

If stopped, run `gx daemon start --detach --tools readonly`. The graph persists. Run `gx query stats --loading-wait 40s` before querying; check `gx daemon status` for this checkout. Only if the ready daemon lacks this repository, run `gx track . --wait`. Do not draw conclusions while relations are pending. Repeat the function definition if the shell changes. Stop with `gx daemon stop` after the last user of this pilot finishes.

- For parallel changes run `node tools/workflow.mjs route --input plan.json`. Plan entries in `tasks` have `id`, `files`, `symbols` (full IDs) and `blockedBy`. Dispatch only the first ready wave. Replan with `completed` IDs after verified completion.
- Resolve the symbol with LSP first where available. Use `gx query symbol NAME --limit 5` and select the exact ID, not a same-name export. Example: `workflow-repo/tools/verify-shared.mjs::testTierGate`.
- `gx query callers ID --depth 1` lists the seed and direct callers. `gx query dependents ID --depth 2 --limit 25` adds indirect impact. Compare shared consumers across proposed parallel edits; assign one owner per shared contract.
- `gx affected tools/verify-shared.mjs` lists candidate tests for a changed file. Substitute actual paths. Empty results, exit 3, truncated lists or missing tests in `explore` are not proof of no impact. Check references and run the relevant tests independently.
- Report only confirmed consumers, overlap, test paths and unresolved dynamic calls. For blind acceptance derive the impacted set independently from the change. Never treat graph output as a verdict.
