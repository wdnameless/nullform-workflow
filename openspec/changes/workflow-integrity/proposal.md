# Workflow integrity

## Why
Existing claims protect active ownership but release is not verified completion. A prose legacy marker currently bypasses mandatory native review evidence. Diff-only review lacks the sequence leading to a changed test or disabled check.

## What Changes
Extend the current claims state machine with checked terminal completion and refusal of completed-task replay. Remove the legacy evidence exemption from local and CI admission. Add explicit bounded session chronology to the existing independent review boundary, bound to request identity. Preserve current native host tools and role files.

## Capabilities
### New Capabilities
- workflow-integrity: fail-closed evidence, checked task completion and session-intent evidence.

## Impact
Tools/workflow claims and command dispatcher, review identity/flags/context and focused tests; CLI capability help, distribution manifest and user documentation. No database, SaaS, package dependency, daemon or host-specific hook installation. Existing incomplete/uncertain state is retained for explicit reconciliation, never reset to green.
