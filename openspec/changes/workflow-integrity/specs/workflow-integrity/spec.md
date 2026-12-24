## ADDED Requirements

### Requirement: Mandatory execution evidence cannot be replaced with prose
T2/T3 local and CI admission SHALL fail when execution evidence is missing or malformed, including when a legacy marker gives a detailed explanation.

#### Scenario: Credential-less legacy marker
- **WHEN** a change has a prose legacy-acceptance.md but no genuine execution evidence
- **THEN** admission fails and identifies missing execution evidence rather than returning legacy success

### Requirement: Checked terminal task completion
The existing claim authority SHALL distinguish abandoned/released work from verified completed work and SHALL serialize completion with other claim transitions.

#### Scenario: Successful completion and replay
- **WHEN** the active token holder completes using unchanged pinned verification authority and every check exits zero
- **THEN** the task becomes completed, repeat completion does not rerun commands, and a new claim for that task is refused

#### Scenario: Failed or interrupted verification
- **WHEN** a check fails, times out, lacks a terminal result, or source/authority changes during verification
- **THEN** the task is not marked completed and no uncertain authority is silently stolen or replayed

### Requirement: Session-intent evidence uses existing review boundary
Explicit session-log input SHALL provide sanitized bounded chronology to independent review, bound to exact review/resume identity without adding a second model or automatic test-edit conviction.

#### Scenario: Suspicious test edit
- **WHEN** supplied supported session events show a failed check followed by edits to tests or check configuration
- **THEN** the reviewer receives an evidence-linked warning and original requirements for adjudication, not an automatic semantic verdict

#### Scenario: Invalid or changed log
- **WHEN** input is malformed, unsupported, oversized, escaping or differs during resume
- **THEN** it is refused or explicitly unverified and cannot silently preserve an earlier verified identity
