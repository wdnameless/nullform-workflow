# Integrate verified completion and session-aware review

This is a living ExecPlan. Keep Progress, Surprises & Discoveries, Decision Log and Outcomes & Retrospective current.

## Purpose / Big Picture

An operator can mark a claimed task completed only after its fixed checks actually succeed. A finished task cannot be inadvertently scheduled again. Independent review can receive a safe sequence of session actions rather than guessing from final changes. A text exemption cannot stand in for execution evidence.

## Progress

- [x] (2026-11-28 23:17 +08:00 checkpoint) Initial inspection, approved scope, isolated feature branch and implementation contracts established.
- [x] (2026-11-28 23:17 +08:00 checkpoint) Parallel implementation and corrective integration completed; no new dependencies or host-wide configuration.
- [x] (2026-11-28 23:17 +08:00) Fifty focused cases passed across the commands recorded in verification.md; CLI smoke, changed-file lint and OpenSpec validation passed.
- [x] (2026-11-28 23:17 +08:00) Independent implementation review and two native blind oracle re-acceptances completed; all R01–R06 accepted.
- [x] (2026-11-28 23:17 +08:00) Usage, bounds, migration and authority limits documented.
- [ ] Release admission remains blocked pending operator financial policy and genuine controlled execution receipts; not a completed publication or live installation.

## Surprises & Discoveries

Before this change, the evidence validator accepted any legacy-marker explanation of at least five words, and CI skipped oracle-artifact validation when that marker existed. Both exemptions are removed. Claims already had a locked atomic filesystem transition, so a new database was unnecessary. LSP reports no configured server. Standard provider credential env vars were absent. Five pre-existing CODEMAP changes remain outside this integration.

Reconciliation found missing function closers, invalid CLI fixtures, platform-specific wording assertions, synthetic-envelope assumptions and missing session fields at the actual HTTP child capture. These were corrected without weakening production validators. The real sender regression now covers capture, re-projection and outer-field stripping. Oracle identified the POSIX SIGTERM trap; completion now sends SIGKILL and has a bounded regression. Initial failures and broader cohort timeouts are recorded in verification.md rather than hidden as green checks.

## Decision Log

Decision: reuse current claims/review modules, no Verity install, SQLite migration, second scheduler, new provider call or prompt-file modification. Rationale: the behavior belongs at existing coordination and admission boundaries. Decision: completion is workspace-scoped coordination, not exactly-once external deployment; irreversible APIs still need their own idempotency keys and authorization. Decision: session warnings aid the existing independent reviewer, never automatically condemn a legitimate test-contract change. Decision: historical legacy files remain historical but grant no current admission.

Integration decision: the parent applied bounded fixture corrections and the one-option deadline guard identified by oracle; no module redesign or prompt-file edit was performed. This deviated from strict T2 writer-only implementation ownership to honor the no-delegation-of-mechanical-fixes rule. The final source was rechecked and independently accepted twice.

Throughput tradeoff: reuse the existing workspace-wide claim-transition lock, held during bounded verification; unrelated transitions can return ECLAIMBUSY during that interval. A future per-task-lock redesign requires measured contention, not a speculative queue/database migration.

## Outcomes & Retrospective

Source integration is implemented and independently accepted. Fifty focused test cases passed; public CLI behavior, runtime import closure, lint and specification validation passed. Larger existing cohorts exceeded the selected deadlines and are not reported as successful full CI. Native reviews returned ACCEPT only after genuine failures were fixed. No review-evidence.json or legacy exemption was fabricated. Release admission, merge, push, npm publication and live-tree installation remain explicitly unperformed pending authorized release execution.

## Context and Orientation

Work from D:/ohmypi/workflow-repo on feat/workflow-integrity-integration. tools/workflow/claims.mjs pins manifest requirements and task scope, grants random generation tokens and locks atomic transitions. Release ends ownership but does not run checks. tools/workflow.mjs dispatches portable CLI commands and tools/installation/capabilities.mjs prints core help. tools/review/evidence.mjs constructs review requests and verifies retained execution; tools/workflow-ci.mjs invokes it for CI. tools/review/cross-model.mjs and http-runtime.mjs validate and route review flags. A receipt means a retained record of an actual checked execution, not an assistant assertion. The manifest and file ownership contract live in openspec/changes/workflow-integrity/.

## Plan of Work

Milestone one extends claims with bounded completeTask and the complete CLI while preserving release semantics and refusing completed-task reacquisition. Reuse the current state lock, canonical path checks, token fencing and atomic publication. Include tests for repeated, stale, failed, concurrent and interrupted transitions. Milestone two removes marker exemptions from evidence and CI and adds tools/review/session-intent.mjs: a bounded local session reader feeding sanitized chronology to the existing reviewer with exact request identity. Both milestones run in parallel with disjoint ownership described in interfaces.md. Then parent updates README, glossary and sync manifest. Independent reviewer checks actual source/callers; any remediation precedes the final focused verification. Blind oracle evaluates the manifest and running commands without our proposal/spec.

## Concrete Steps

From repository root, implementations use Node stdlib and installed dependencies only. After all edits, execute the targeted test files for task claims, completion, lifecycle, review evidence, review integrity and review-session-intent. Invoke node tools/workflow.mjs --help to observe the new command; use a temporary isolated root in tests to exercise complete and repeated claim refusal. Run the installed eslint entrypoint only on changed JavaScript files and openspec validate workflow-integrity. Record exact executed commands and counts in the acceptance record. Do not execute entire slow npm distribution smoke or provider benchmarks.

## Validation and Acceptance

A completed-task test must prove commands run once and subsequent claims fail; failed verification leaves no completed state. Suspicious-session fixtures must reach the consumer review request, with malformed/secret-bearing input safely refused or sanitized. Marker-only acceptance must fail through both direct validator and CI boundary. Existing caller tests must still pass. Scope and performance bounds are in manifest.md. For release, genuinely admitted review-run evidence is still required; lack of credentials is not a reason to weaken that gate.

## Idempotence and Recovery

All state changes reuse canonical confinement and exclusive transitions. A repeat completed request returns retained evidence or refuses stale identity; it never silently reexecutes external work. Ambiguous publication or abandoned locks require operator reconciliation; do not automatically remove authority or reset state. Existing released tasks remain resumable, not completed. No live deployment, production data or host-wide configuration is touched.

## Artifacts and Notes

Sources: .tmp/recon-two-videos.md and the two local timestamped transcripts. These are research inputs, not runtime evidence. Product acceptance records must contain observed commands and outcomes; never fill them from intended behavior.

## Interfaces and Dependencies

Add completeTask(root, task, token) in the claims domain and optional sessionLog to runReviewRecord. Expose workflow complete --task SLUG --token TOKEN and review-run --session-log PROJECT_RELATIVE_JSONL. No new dependencies or paid side calls. Existing system/role prompt files and the live tree at D:/ohmypi remain untouched.

Revision: initial executable plan after explicit user approval to plan and integrate selected recommendations.

Revision: final implementation, observed verification, native double acceptance and unresolved release authority recorded; preserves failed attempts and avoids claiming a green full CI.
