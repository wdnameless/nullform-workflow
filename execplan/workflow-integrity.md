# Integrate verified completion and session-aware review

This is a living ExecPlan. Keep Progress, Surprises & Discoveries, Decision Log and Outcomes & Retrospective current.

## Purpose / Big Picture

An operator can mark a claimed task completed only after its fixed checks actually succeed. A finished task cannot be inadvertently scheduled again. Independent review can receive a safe sequence of session actions rather than guessing from final changes. A text exemption cannot stand in for execution evidence.

## Progress

- [x] Initial inspection, user-approved scope and isolated feature branch established.
- [x] Requirements and disjoint implementation contracts recorded.
- [ ] Parallel implementation delivered.
- [ ] Focused runtime verification, independent implementation review and blind acceptance completed.
- [ ] Documentation and final delivery updated.

## Surprises & Discoveries

The current evidence validator accepts any legacy-marker explanation of at least five words; CI additionally skips oracle-artifact validation merely when that marker exists. Claims already use a locked atomic filesystem transition, so a new database is unnecessary. LSP reports no configured server. OPENAI_API_KEY and NULLFORM_GATEWAY_API_KEY are absent; never generate fixture receipts to hide this release prerequisite. Five existing CODEMAP edits belong outside this work.

## Decision Log

Decision: reuse current claims/review modules, no Verity install, SQLite migration, second scheduler, new provider call or prompt-file modification. Rationale: the behavior belongs at existing coordination and admission boundaries. Decision: completion is workspace-scoped coordination, not exactly-once external deployment; irreversible APIs still need their own idempotency keys and authorization. Decision: session warnings aid the existing independent reviewer, never automatically condemn a legitimate test-contract change. Decision: historical legacy files remain historical but grant no current admission.

## Outcomes & Retrospective

Implementation and verification pending. Do not describe code as installed into the live harness, released or merged before those actions have actually happened. Deterministic proof and native independent assessments are distinct from controlled release receipts.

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
