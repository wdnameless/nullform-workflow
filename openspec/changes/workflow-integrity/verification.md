# Executed verification

Environment: Windows, Node v24.17.0. Source integration is on feat/workflow-integrity-integration; this record is not a provider execution receipt or a release approval.

## Focused completed checks

- `node --test tools/tests/task-completion.test.mjs`: 12 tests, 12 pass, 0 fail; exit 0 after the final SIGKILL deadline correction. Includes failed/unknown results, bounded output/options, changed authority/source, stale tokens, exact retry and real killed-process/held-lock recovery.
- `node --test tools/tests/review-session-intent.test.mjs`: 22 tests, 22 pass, 0 fail; exit 0. Includes actual OMP/Claude envelopes, ordering, bounds, metadata redaction and real loopback runHttpReview -> immutable originalProvenance -> projectHttpRecord -> outer-field stripping rejection. Loopback remains transport-fixture, ineligible for release.
- `node --test --test-name-pattern='R02:' tools/tests/review-evidence.test.mjs tools/tests/review-integrity.test.mjs`: 2 tests, 2 pass, 0 fail; exit 0. Both direct and CI marker-only admission reject.
- `node --test tools/tests/lifecycle-evals.test.mjs tools/tests/sync-manifest-coverage.test.mjs`: 10 tests, 10 pass, 0 fail; exit 0. Existing lifecycle callers and installed runtime import closure checked.
- `node --test --test-name-pattern='CLI complete' tools/tests/task-claim-cli.test.mjs`: 2 tests, 2 pass, 0 fail; exit 0 after final source edit. Completion/retry/terminal ownership and secret-bearing failure paths exercised through CLI.
- `node --test --test-name-pattern='R04: review-run binds session-log context' tools/tests/review-evidence.test.mjs`: 1 test, 1 pass, 0 fail; exit 0. Explicit and absent session context are routed and recorded.
- `node --test --test-name-pattern='R04/R05: resume strictly binds session-log' tools/tests/review-integrity.test.mjs`: 1 test, 1 pass, 0 fail; exit 0. Publication failure retains execution; missing/different/altered input refuses; exact restored input resumes without another model run. Logs are deliberately inside .workflow so the assertion isolates session identity rather than unrelated product-source mutations.

These completed focused commands cover 50 test cases. This is not a full-suite total.

ESLint on all changed JavaScript paths: exit 0; targeted lint repeated after the last claims/test corrections: exit 0. `openspec validate workflow-integrity`: valid, exit 0.

Public bin smoke (`node .tmp/integrity-cli-smoke.mjs`): exit 0 after final source edit; output `PUBLIC_CLI_SMOKE_OK: claim -> checked completion -> repeat without execution -> reacquisition/release refused; token not disclosed`. It uses the real bin/nullform.mjs in an isolated temporary root, not a mocked command dispatcher. Throwaway smoke helper is removed after native acceptance; permanent CLI tests provide reproducible coverage.

## Failures corrected during integration

Initial 50-case run: 25 pass / 25 fail, predominantly import failures from missing braces. Later focused run: 32 pass / 2 fail; invalid wording/hand-built fixture assumptions corrected without weakening production gates. Real runtime inspection found missing session provenance forwarding before the HTTP request; fixed and tested using an actual loopback sender. Further CLI fixtures needed an existing report and explicit release before a second overlapping owner. Resume test no longer pins POSIX-specific filesystem error wording. Independent oracle identified POSIX SIGTERM trapping; completion now sends SIGKILL at the deadline and the finite timeout regression installs an ignoring handler.

## Incomplete broader checks and release prerequisites

The broad HTTP/native cohort exceeded 150 seconds; the native core/acceptance cohorts exceeded 60/30 seconds; the full existing caller cohort exceeded 45 seconds. These are incomplete checks, not successes and not established pre-existing product failures. They were replaced for changed behavior with the focused completed commands above; full CI is not claimed green.

OPENAI_API_KEY and NULLFORM_GATEWAY_API_KEY were absent at inspection. No authorized financial admission policy was supplied. No real provider review-run, controlled Stage-B receipt chain, publication, merge, push or live-harness deployment is claimed. Native independent implementation/acceptance reviews are recorded separately and cannot replace mandatory release receipts. Context request c3 is in context/ops/; never place credential values in that directory.

## Final local gate observation

`openspec validate workflow-integrity`: valid, exit 0 after final documentation. Native oracle artifact registration: 6/6 process artifacts present. `node tools/workflow.mjs check`: exit 1, `missing review execution evidence (static ACCEPT markdown alone is not accepted)`. The task is deliberately not force-closed: native acceptance text did not bypass the missing controlled release evidence.

## Commit-tool limitation

The shared plan is committed as 5f160992c2. Implementation remains in the feature working tree: the selective commit tool proposes an unintended tools/workflow.mjs mode change 100755 -> 100644 on Windows despite core.filemode=false and chmod. The issue was reported; no implementation commit with that regression was created. A temporary index metadata attempt was restored to the original HEAD entry without changing working-tree code. Five unrelated CODEMAP diffs remain excluded.
