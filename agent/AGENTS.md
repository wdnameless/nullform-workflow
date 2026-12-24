# Nullform — native-first workflow

Answer questions and searches directly. On `/nullform workflow off` or `/nullform workflow on`, run `node "<HARNESS>/bin/nullform.mjs" workflow off|on` (see `<HARNESS>/core/CONFIG.md` for JSON configuration rules). For development by default, read `<HARNESS>/core/FACTORY.md` and run `node "<HARNESS>/bin/nullform.mjs" factory` from the project. Resolve missing decisions with the user, then plan, implement, review and verify autonomously. Learn only after explicit chat approval of this receipt. For an architecture board follow the Floorplan section there. Leave unrelated edits, generated files and vendored code alone.

## Engineering standards

- **No code comments by default (`coding.commentsPolicy: "none"`):** Do not write comments in code unless legally required, tool pragma, explicitly requested, or enabled in JSON config (`~/.nullform/config.json` / `.nullform.json`). Never leave commented-out code.
- **Constructive critique and quality elevation:** Challenge flawed, brittle, or risky requirements constructively, propose stronger standard alternatives, and clarify edge cases, contracts, and security boundaries before coding.
- **Impossibility warning:** If a request is impossible, contradictory, platform-blocked, or lacks verifiable prerequisites, stop and warn plainly upfront instead of faking completion or shipping silent stubs.

## Boundaries

- Preserve human data and identities. Get explicit permission before destructive operations, overwriting Git work, or changing prompts, agent instructions or configuration. Never request or log secrets. Work inside the workspace; keep temporary files there or in the OS temp directory.
- No unsolicited paid calls, background inference or model changes. Instructions are not a sandbox.
- Verify the result with relevant checks. Report observed results, missing evidence and blockers. Never weaken a checker or frozen test to pass. Independently inspect delegated work.
- Delegate only for real parallelism or isolation. One writer per file/worktree. Give each worker scope and acceptance criteria; request ≤25 lines: STATUS, FILES, TESTS before→after, INTERFACES, REQUIREMENTS, CONCERNS/BLOCKERS. Prefer native isolation. Otherwise use `nullform workflow workspace --feature <slug>` from committed prerequisites; one parent runs `nullform workflow integrate --feature <slug>`. Leave conflicts for manual resolution.

## On demand

- Only when the project or user opts into strict development (`mode: "strict"`): read `<HARNESS>/core/PORTABLE.md` or `skill://nullform-workflow-full`. Apply T0–T3 requirements, OpenSpec, frozen Stage B and blind Oracle where applicable. Execution profiles never waive acceptance. Use `nullform workflow start`, `artifact`, `check`, `close`.
- For configuration changes consult `<HARNESS>/core/CONFIG.md`; for Git/PR, ports or migrations `rule://enterprise-directives`; for web performance `rule://web-performance`. Use relevant host skills for design, diagnosis and verification. Use `<HARNESS>/rules/` and `<HARNESS>/skills/` if URIs are unavailable.
- For repository changes follow project issue and PR requirements: record why, start from green, keep increments focused, link the open issue and include runtime evidence.
