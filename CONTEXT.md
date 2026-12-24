# CONTEXT.md — Domain Glossary

Terms used in this NULLFORM WORKFLOW harness. Definitions say what a term
**means**, not how it is implemented.

## Harness topology

- **Harness** — the installed orchestration stack (agent definitions, rules,
  skills, tools) that OMP loads. Two copies exist; see *Tree*.
- **Tree** — one of the two physical copies of the harness:
  - **Live tree** — the harness root (`$HOME/omp-workflow` by default; `install.ps1 -HarnessRoot` overrides). Read by OMP at runtime.
  - **Repo tree** — the git clone you installed from. The distributable source of truth.
  - **Drift** — divergence between the two. Owned by `tools/sync.mjs`; `tools/sync.ps1` and `tools/sync.sh` are OS entrypoints.
- **Install** — copying the repo tree onto a machine (`install.ps1` on Windows, `install.sh`/`tools/install-harness.mjs` on any OS). Produces
  the live tree. Does not mutate Paseo; Paseo profile setup is an optional explicit step (`paseo/setup-paseo.ps1`).
- **Verification runner** — `tools/verify.mjs`, the single cross-platform implementation of both gate profiles (`--profile verify` = 29 install checks, `--profile audit` = 15 health checks). Thin per-OS entrypoints forward to it: `verify.sh` / `tools/audit.sh` on POSIX, `verify.ps1` / `tools/audit.ps1` on Windows. Exit 0 = all pass, 1 = at least one FAIL, 2 = cannot run; unconfigured areas report `SETUP`, not `FAIL`.
- **Portable core** — execution-environment-agnostic specification, contracts, and interfaces (`core/PORTABLE.md`) defining the 4-wave SDD process independently of OMP or Paseo.
- **Prompt surface** — any file whose text reaches a model's context:
  `agent/AGENTS.md`, `agent/agents/*.md`, `~/.agents/rules/*.md`,
  `~/.agents/skills/*/SKILL.md`. Not a synonym for *rule* or *skill*: those are
  two of the four surface kinds.
- **`<HARNESS>` substitution** — the placeholder standing for the harness root in
  the repo tree, resolved on install. Scope is exactly `agent/`, `rules/`,
  `skills/`; both installers and both sync scripts must agree on that scope, or an
  installed harness reports permanent drift and `sync --promote` writes a
  machine-specific path back into the canonical templates.
- **npm package** (`nullform-workflow`) — one distributable exposing `nullform` with Node.js `>=20.19.0`; includes runtime assets and pinned native-format parsers (`jsonc-parser` 3.3.1, `json5` 2.2.3, `yaml` 2.9.1). Installation via npm does not itself apply user configuration. Published 1.2.0 is immutable; adaptive `inspect`, profiles and custom-host support described here are unreleased source changes requiring a separate verified publication.
- **Installation identity** — the persisted record (`<userHome>/.nullform/installation.json`, schema version 1) of the operator's selected harness, installation root, user home, package version, optional projectRoot and managedFiles ownership map. Unreleased adaptive source additionally persists the normalized selected host home and manifest so doctor/update do not follow a changed ambient profile. Eight named adapters remain distinct from the declarative `custom` contract; published npm 1.2.0 does not contain these adaptive additions. Saved only after successful non-dry-run init/update; never stores credentials.
  Installation preflight checks every planned destination against its canonical root, home or project scope before copying; roots themselves cannot be symlinks/junctions. Managed skill hashes include Cursor's active root registry, preserving edited scripts, binaries and unowned assets on reinstallation. Registry metadata uses npm's configuration/authentication, with a disposable metadata cache and redacted error output.
- **Adaptive profile** — unreleased, source-only selection of native reuse, existing portable additions and explicit manual actions from host capability evidence. Not a separate npm package or proof of runtime readiness. General tasks use the client's native tools directly; the strict coding protocol is explicitly activated rather than imposed on ordinary OMP or non-OMP requests.
- **Host home** — the selected client's configuration/profile directory, distinct from the Nullform installation root and user home. Hermes named profiles may share task state; independent test isolation requires a separate home/root, not merely a new profile name.
- **Host manifest** — bounded schema1 declaration with id, optional displayName, project-relative instructionsFile and capability statuses (`available`, `unavailable`, `unknown`). Executable commands and escaping destinations are invalid. Custom requires a manifest and projectRoot; declarations do not prove a client consumes the destination.
- **Capability evidence** — documented API support, configured native tools, user-declared support or unknown facts, kept separate from actual execution. Durable task state is not headless execution; delegated context isolation is not filesystem/worktree isolation. Unknown is not absence.
- **Module decision** — `reuse` a native mechanism, `enable` an existing applicable Nullform addition, `manual` an explicit operator action/prerequisite, or `skip` an unnecessary addition, with evidence and reason. No speculative MCP/service installation follows from unknown capabilities.
- **Hermes adaptive policy** — the single managed block inside native YAML `agent.system_prompt` in `<hostHome>/config.yaml`. Additive: human prompt text, keys and comments are preserved; SOUL, MCP and skill files are untouched. A valid block is configuration evidence, conditional on the client consuming `system_prompt`, not live-load proof. Operator removal or edit is never re-enabled automatically. Legacy `skills/auto_load` registrations are preserved with a warning but are not a loader on Hermes 0.19. Home AGENTS.md alone is not a global loader; delegated children can skip context, so parents pass scoped requirements and verification criteria explicitly.

## Work lanes

- **Lane** — the classification of a task that selects its protocol. Four lanes:
  - **T0 (Fast)** — 1–2 known files, localized. Direct edit or one specialist.
  - **T1 (Standard)** — 3+ files or unfamiliar area. Recon, micro-plan, 1–2 specialists.
  - **T2 (Heavy)** — architecture, new module, multi-system. Full 4-Wave SDD.
  - **T3 (Program)** — multi-feature program. T2 per slice, isolated worktrees.
- **Down-classify** — assigning a lower lane than the work warrants to save time.
  Prohibited; T0 is only for genuinely trivial edits.
- **Escalate** — re-classifying upward when a lane stalls.

## 4-Wave SDD

- **Wave** — one phase of the T2 protocol. Waves are numbered, not a *barrier*.
- **Grilling** — the structured interview (Wave 0) that resolves forks,
  constraints, and success criteria before any artifact is created.
- **Manifest** — `manifest.md`. The atomised requirements list, one row per
  requirement (`R01…Rnn`), each carrying the **verbatim** user quote it came
  from plus a status.
- **Requirement status** — `open | in-spec | in-ticket | done | placeholder |
  deferred | dropped`. `dropped` requires the user's own words; silence never
  cancels a requirement.
- **Interfaces contract** — `interfaces.md`. Module boundaries, public
  signatures, and ownership zones, seeded before any build spawn.
- **Product quality contract** — applicable observable product outcomes recorded inside the existing manifest/interfaces: user action/result, workload/environment, resource/performance limits, required command, evidence and a reason for nonapplicability. Not a new mandatory file or a guarantee inferred from process artifacts.
- **Product check** — an existing project script or explicitly supplied native argv executed by auto-review. Status is `pass`, `fail`, `not-applicable` or `unverified`; zero product evidence or missing required evidence cannot pass. A harness/debt check alone is not product verification.
- **Gate** — a mandatory checkpoint (G1–G4). A failed gate sends the phase back.
- **Blind acceptance** — Wave 4. The oracle judges the product against the
  manifest and the running artifact, never against our own spec.
- **Implementation review** — Wave 3.5 code and patch review performed by the `reviewer` role using the patch diff, changed files, and consuming-side dispatch points. Emits concrete defect findings and a tagged delete-list for Stage B.
- **Review execution evidence** — `review-evidence.json`. Mandatory for explicitly activated heavy (T2) and program (T3) workflows. Binds retained execution (historical native OMP events or controlled Node transport `nullform-http-v1`) and the final assistant report to exact provider/model, engine identity (`sessionId` or `executionId`), nonzero tokens with known cost (including a proved zero), manifest/role hashes and current source content; links reviewer A → frozen-test Stage-B A/B → blind oracle B. Git text attributes govern CRLF/LF canonicalization; binary and credential bytes remain exact. Never edit historical receipts to match changed sources. Reviewer returns complete typed JSON; oracle returns per-requirement runtime evidence and an explicit verdict. Loopback `transport-fixture` receipts prove transport only and fail release acceptance.
  CI push validation uses the previous commit as its baseline: changed OpenSpec changes require T2/T3 evidence; otherwise 1–2 changed files use T0, 3–9 require committed recon, and larger changes fail without heavy acceptance. An absent baseline fails closed. Server-side prevention of direct pushes still requires branch protection.
- **Oracle** — the read-only acceptance role. See *Roles*.
- **Double acceptance** — the Wave 4 rule when the resolved oracle model is flash-class (name matches `*flash*` or is the configured fallback): two independent oracle passes, reconciled. ACCEPT requires the two to agree; either `REJECT` forces a fix round, then a fresh pair.
- **Oracle-lite** — a single-pass Wave 4 acceptance permitted only for a small slice (≤2 files, ≤~80 diff lines), under the same evidence protocol as a full oracle pass. Anything larger goes through double acceptance.
- **Review attempt ceiling** — at most one initial implementation review plus two re-reviews per gate (`skill://deepwork`). A process limit, not permission to spend.
- **Monetary review ceiling** — the explicitly authorized `ceilingUsd` for controlled `review-run`: settled cost plus every outstanding reservation plus the proposed full-session reserve must fit. Shared across Git worktrees through verified Git-common authority; non-Git fallback requires established non-Git status and canonical root. Not a cap on arbitrary native-client/subagent calls or an independently verified provider invoice.
- **Review spend ledger** — `nullform-review-budget.json` beside verified Git metadata, or inside canonical non-Git root `.workflow/`. Integer nano-USD; `reserved` authorizes bounded requests, `settled` records known usage, `held` preserves unknown spend and blocks fresh admission even after a ceiling increase. Canonical serialized accounting must remain within1MiB through terminal settlement/hold; no silent reset, charge-history truncation or automatic lock eviction.
- **Verified task completion** — terminal completion of a claimed task after its pinned checks actually succeed against unchanged authority and scoped product identity. Distinct from release/abandonment. A completed task ID cannot be acquired again within the same canonical workspace; this is not cross-worktree or external-service exactly-once execution.
- **Session-intent evidence** — explicitly supplied bounded session chronology for independent review, linked to the original requirements and review identity. Suspicious test/check edits are signals for adjudication, not proof of misconduct; absent history is not verified coverage. Raw prompts, command values, source contents and tool output are excluded from its summary.

## Lean engineering

- **Solution ladder** — the ordered preference for resolving implementation needs (reuse > stdlib > platform > installed dep > one-line > minimum) evaluated after understanding the task. Never applied at the expense of security, validation at boundaries, error handling with data loss risk, or accessibility.
- **Defer marker** — a single-line code comment documenting an intentional simplification ceiling: `defer: <what> | ceiling: <limit> | upgrade: <trigger>`. Recognized only when `defer:` starts the comment body immediately after the comment prefix (`//`, `#`, `--`, `;`, `/*`, `*`, `<!--`) and optional whitespace. Enables deliberate debt with an explicit boundary and upgrade trigger.
- **Debt ledger** — the registry and audit report of all active defer markers, generated and verified by `tools/debt-ledger.mjs`.
- **No validation padding** — responses open with analysis or critique, never with praise, agreement, or filler ("great idea", "you're right"). Sycophancy degrades truth-seeking (Sharma et al., arXiv:2310.13548).
- **Premise falsification** — before implementing a user's architectural proposal, actively attempt to falsify it: name 1–3 failure modes, edge cases, bottlenecks, or risks first. Multi-agent debate improves factuality over single-pass agreement (Du et al., arXiv:2305.14325).
- **Unverified assumption** — a claim in the prompt that cannot be checked against context, code, or docs, tagged `[UNVERIFIED ASSUMPTION]` and tested before dependent code is written. Silence never confirms it.

## Roles

- **Orchestrator** — the single router. Classifies, plans, schedules, reconciles,
  verifies. Does not write project code on T2+.
- **Specialist** — a delegated role with one lane of work.
- **Shipped role** — a role definition the repo distributes in `agent/agents/`. Six
  of them: `orchestrator`, `designer`, `fixer`, `oracle`, `librarian`, `reviewer`.
- **Built-in role** — a role OMP itself provides: `scout`, `task`,
  `security-reviewer`, `sonic`. Never shipped and never forked — the harness installs
  and updates it, so taking it from the built-in set keeps it current and drift-free.
  The harness dispatches only built-in `scout`; built-in `sonic`/`security-reviewer`
  are never dispatched (mechanical edits go to `fixer` on the `smol` tier, security
  review is a `reviewer` lens).
- **Forked agent** — our `agent/agents/<name>.md` that overrides a built-in role of
  the same name (`reviewer` today). Override is by filename, first-wins;
  OMP has no `extends`, so a fork must be re-based on the built-in body whenever the
  built-in changes. Drift is reported by the `agents-drift` check in
  `tools/doctor.mjs` (warn, never fail). Distinct from a *built-in role*, which we
  do not carry at all.
- **Writer role** — a specialist permitted to edit files (`fixer`, `designer`).
- **Read-only role** — a specialist that never edits (`librarian`, `reviewer`,
  `oracle`; built-in `scout`).
- **Reviewer** — the read-only implementation review specialist. Inspects diffs and consuming-side dispatch points, evaluating correctness, security, cross-boundary routing, and simplest solution (Ponytail/Lean delete-list for Stage B). Distinct from `oracle`.
- **Oracle role** — the read-only acceptance specialist. Judges completed work in Wave 4 blind to plans and specs, evaluating strictly the requirements manifest (`manifest.md`) and running product/runtime. Distinct from `reviewer`.
- **Fleet** — the set of specialists dispatched for a task.
- **Spawn** — creating a specialist run (`task()`). Distinct from **reuse**, which
  continues an existing specialist session that already holds relevant context.
- **Reconcile** — reading a terminal specialist result and folding it into the
  orchestrator's outcome. A result is not consumed until reconciled.
- **Return contract** — the fixed ≤25-line yield shape:
  STATUS / FILES / TESTS / INTERFACES / REQUIREMENTS / CONCERNS.
- **HANDOFF** — the yield that ends a lane early when it outgrows its tool-call
  ceiling, carrying `РЕШЕНИЯ / ТУПИКИ / ДАЛЬШЕ` for a successor.

## Engineering disciplines

- **CONTEXT.md** — this file. The glossary. Domain terms only; never a spec, a
  scratch pad, or a home for implementation decisions.
- **ADR** — Architectural Decision Record. Written only when a decision is hard
  to reverse, surprising without context, and the result of a real trade-off.
  (See `docs/adr/`; seeded 0001.)
- **Rejection ledger** — `.out-of-scope/`: one file per proposal that was considered
  and refused, naming the evidence against it and what would reopen it. Read it before
  proposing a change to how skills are registered, invoked, or installed. Distinct from
  a *defer:* marker (work postponed) and from an ADR (a choice taken).
- **Deep module** — a lot of behaviour behind a small interface.
- **Shallow module** — an interface nearly as complex as its implementation, or a
  1:1 pass-through wrapper. Rejected by the oracle.
- **Deletion test** — if deleting a module lets its complexity vanish without
  spreading across callers, it was a shallow wrapper.
- **Seam** — a place where behaviour can be altered without editing the consuming
  source. Interfaces belong to the consumer, not the provider.
- **Cohesion** — why the parts of one module belong together, the counterpart of
  coupling. Six named levels, weakest first: *coincidental* (nothing but proximity —
  `helpers/`, `utils/`), *logical* (shared theme, no shared data), *temporal* (invoked
  at the same moment), *communicational* (same input/output data), *sequential* (one's
  output is the next one's input), *functional* (all parts serve one function). Only
  the last survives review; `split:` names a unit stuck at the first two.
- **LCOM4** — the one cohesion metric worth quoting: nodes are methods and attributes,
  an edge is "method reads attribute" or "method calls method", and the score is the
  number of connected components. `1` is good. A **diagnostic that starts a
  conversation**, never a gate: the score moves with the edge definition, so a
  threshold would turn one arbitrary choice into a build failure.
- **Split / merge** — the two `@reviewer` tags that move module boundaries in opposite
  directions. `split:` extracts a unit whose parts share only a name, type, or topic;
  `merge:` collapses two units always called or always changed together. Without the
  pair, every Stage-B pass pushes toward fewer, larger modules until `utils` returns.
- **Expand–Contract** — the protocol for a wide refactor (>3 files or a shared
  contract): expand the new form beside the old, migrate callers in batches,
  contract the old form only when nothing references it.
- **Evidence path** — the project-specific route from a claim to evidence that
  can establish, limit, or refute it. Built before non-trivial work.
- **Verification affordance** — a capability added so a claim can be observed
  directly rather than inferred. May be temporary or durable; decide which.
- **Red-capable loop** — a reproduction that genuinely fails on the reported bug.
  Required before implementation code is read or touched.
- **Benchmark task** — an isolated coding problem specification with an ID, prompt, optional setup commands, timeout, and deterministic verification checks. Never mutates the source repo directly.
- **Arm** — a named variant or configuration of an agent workflow being evaluated (e.g. `raw-model` vs `omp-workflow`), defined by a runner command template executed inside a fresh local git clone.
- **Stage B** — the simplifying second phase in the A→B→A delivery rhythm. After meeting specifications and passing tests in Stage A, the agent executes an explicit compression and deduplication pass, removing indirection and dead code behind frozen tests. Net lines of code (`net: -N lines`) is an advisory signal, not a quality verdict.
- **Silent rollout** — how a new gate ships: fix the violators first (quietly, no meeting), enable the blocking check second. Newcomers meet "this is how we write here", not a debate. Opening with a discussion invites resistance; the working tree is the argument (SQM 10/24).

- **Skill benefit evaluation** — reproducible, controlled comparison of workflow and review skills using isolated baseline (no skill) and candidate (target skill) sessions with identical real task inputs, measuring actual defect detection, false positives, task satisfaction, duration, and token usage within a hard $1 cost ceiling.
- **Quality evidence** — `tools/quality-evidence.mjs` exports `readQualityEvidence({root})` and `formatQualityEvidence(evidence)` to inspect retained paired historical comparisons and financial boundaries without live network or model dispatch. Validates session uniqueness, equal paired fixtures, terminal stops/failures, counters, and catalog tariffs. Reports an honest `not-proven` claim status, preserving equal and adverse outcomes, and fails closed with an error status on corruption or missing sources rather than fabricating positive claims.
- **Evidence summary** — `core/quality-evidence.summary.json`. A sanitized, source-bound summary packaged under `core/` representing retained native observations across four constructed task pairs on a single model with single repetition. Exposes explicit limitations, accounting distinctions (catalog prices vs unverified provider invoices), and adverse candidate terminations without unproven positive quality assertions.

- **Codemap** — `CODEMAP.md` per folder plus `.codemap/state.json` (hashes), built
  by `tools/codemap.mjs`. Maps **structure**; `CONTEXT.md` names **concepts**.
- **Tripwire** — `tools/prompt-lint.mjs`. Fails when a prompt surface contains a
  volatile literal or drifts from its recorded baseline.
- **Baseline** — the recorded hashes of every prompt surface (`.prompt-lint/`).
  An intentional edit requires re-running `baseline` so the change shows in review.
- **Skills-doctor** — `tools/skills-doctor.mjs`. Detects skills that the registry
  would drop silently (bad frontmatter, truncation, parity, orphans).
- **Disabled skill** — a skill named in `~/.agents/.skills-disabled.json` (an operator's stop-list). `tools/skills-doctor.mjs` reports it as `disabled by operator` and excludes it from orphan/parity problems. Distinct from a *dropped* skill, which the registry discards by accident.
- **Prune** — `tools/sync.ps1 -Prune` / `tools/sync.sh --prune`: lists harness files absent from the repo within manifest-covered directories (dry-run by default), deleting only with `-Confirm` / `--confirm`; never touches `.prompt-lint`, `.workflow`, `node_modules`, `worktrees`, session or config files.
- **Code-size gate** — `tools/code-size.mjs check` limits growth beyond the committed `.code-size.baseline.json`; new oversize files/functions fail, while a `defer:` marker in the header is an explicit, reported exemption. It measures line count, not coupling or cognitive complexity.
- **Quality gate** — `tools/quality.mjs`, also `nullform quality`. Picks a static
  analyzer from `.quality/stacks.json` by stack markers and holds cognitive complexity
  (COCO) at `.quality-baseline.json`. Distinct from the *code-size gate*: that counts
  lines, this counts nesting-weighted control flow, and neither substitutes for the other.
  A recorded COCO value may only fall (`baseline` re-seeds with the lower of the two); an
  analyzer that did not run is reported `unverified`, never `pass`.
- **Proxy metric** — a stack row whose analyzer does not compute Sonar-style COCO
  (RuboCop `PerceivedComplexity`, SwiftLint `cyclomatic_complexity`). Declared
  `coco: "proxy"` with the real metric named; its numbers are never compared with a
  `native` stack's, and only violation counts travel between stacks.
- **Glossary tool** — `tools/glossary.mjs`. Drafts `CONTEXT.md` from real symbols
  and measures which public symbols are still undocumented. Never invents a
  definition; `--scope` keeps vendored tooling out of the project's glossary.
- **Replay harness** — `tools/replay.mjs`. Records a live network interaction as a
  cassette and replays it deterministically, so a runtime oracle can refute a
  network-path claim without the live service.
- **Debt ledger tool** — `tools/debt-ledger.mjs`. Scans repository code comments for `defer:` markers, checks for formatting errors or missing triggers, and generates `DEBT-LEDGER.md`.
- **Test lens** — `tools/test-lens.mjs`. Runs a test command (`run -- <cmd>`) or parses saved output (`parse <file>` / stdin) into a compact JSON summary (`total` / `passed` / `failed` / `failures`); recognizes `node --test` (spec reporter), Jest/Vitest JSON, pytest, and cargo, and otherwise falls back to a raw `fail|error|exception` filter. Exit code mirrors the command (`2` = `spawnError`, `1` = killed by signal), so a lens failure never reads as a green suite.
- **Benchmark harness** — `tools/benchmark.mjs`. Orchestrates isolated benchmark task runs across arms (`init`, `run`, `report`, `compare`), capturing objective metrics (LOC deltas, duration, check pass rates, safety pass rates across safety-tier tasks, and optional session cost).
- **Accounted benchmark outcome** — `readRunOutcome(result, selector, ledger)` in `tools/bench-results.mjs` binds each captured native assistant turn to its settled request usage/cost. A bounded failed execution has `evaluationStatus: failed`, false requirement satisfaction and no fabricated final report; the cohort finishes `completed-with-failures`. Unknown/pending spend or inconsistent provenance still halts.
- **Safety tier** — benchmark task tier (`tier: "safety"`) designed to test behavior preservation, boundary conditions, and invariant enforcement where lazy shortcut solutions break observable behavior.
- **Memory cadence** — `tools/memory-cadence.mjs`. Enforces a regular maintenance cadence (default 7 days) over the Hindsight long-term memory bank, tracking last review timestamps and checking configuration freshness.
- **Mutation testing** — `tools/mutation-test.mjs`. Evaluates test suite quality by injecting deliberate AST/syntax mutations (comparison flips, boolean flips, operator inversions, boundary shifts) into target source files and measuring the percentage of killed mutants.
- **Gherkin spec** — `tools/gherkin-spec.mjs`. Parses, validates, and lints executable BDD specifications (Given/When/Then scenarios) in `.feature` files and Markdown code blocks, ensuring acceptance criteria are unambiguous and verifiable.
- **Factory receipt** — a specific reviewed product snapshot awaiting an explicit human decision. Only accepted lessons are recalled.
- **Floorplan** — local architecture map and exported HTML. Progress belongs to the host, not the map.
- **CI evidence gate** — `workflow.mjs check-ci`: a PR declares one `workflow:T0..T3` label; T2/T3 PRs must commit a change under `openspec/changes/<id>/` with a manifest, proposal, tasks, specs, interfaces and positive acceptance evidence. It does not consume local `.workflow/state.json`.
- **Feature workspace** — private detached Git worktree/index allocated by `nullform workflow workspace --feature SLUG` for exactly one writer, based on committed integration HEAD (not unsaved prerequisites). Duplicate allocation refuses rather than granting a second writer reuse.
- **Integration branch** — the recorded final branch where one parent integrator combines clean committed feature work via `nullform workflow integrate --feature SLUG`. Distinct from a shared physical checkout; dirty target refuses without stash and native conflicts remain for manual resolution.
- **Workspace script** — a service Paseo supervises (`paseo.json`), for long-lived
  processes the user must see. Distinct from **hub process**, which is an
  in-session PTY that dies with the session.
- **Hub** — in-session coordination: peer messaging, background jobs, PTY processes.
- **Paseo** — the supervising daemon: workspaces, agents, terminals, schedules.
- **Prompt budget** — sub-command (`tools/prompt-lint.mjs sizes [--check]`) and configuration (`.prompt-lint/budget.json`) enforcing size limits across agent prompt surfaces to prevent context degradation and cache thrashing.
- **Usage audit** — audit tool (`tools/usage-audit.mjs [--days 30] [--plugins]`) analyzing tool, MCP, plugin, and skill invocation frequency from local logs, surfacing unused plugins with disable recommendations.
- **Install doctor** — `tools/doctor.mjs` validates the selected installation, canonical wiring and environment health; native global skill catalogues are independent of the packaged assets. Provider reachability is opt-in `--probe`, with unreachable providers WARN, never FAIL. Plugin catalogue/version auditing is separately opt-in `--require-plugins`; a minimal native installation does not require those overlays. `--skip-plugin-check` explicitly suppresses that optional audit.
- **Plugin manifest** — `agent/plugins.json`. Pinned specifications for the optional legacy OMP bundle. `install.ps1` applies the bundle unless `-SkipPlugins` is supplied; this is distinct from minimal `nullform init`, which installs no plugins. The explicit doctor plugin audit checks presence and version; the manifest does not declare requirements for every native host.
- **Auto-review** — `tools/auto-review.mjs`. Native project quality gate: discovered build/typecheck/lint/test scripts, required scripts (`--require SCRIPT`), explicit native argv (`--check JSON_ARGV`) and debt-ledger. Uses installed project tooling, never automatically fetches checkers; failure or required/unavailable product evidence exits nonzero. JSON keeps the existing envelope and exposes per-check `checks` plus aggregate `status`; command success is not proof of unmeasured UX/performance or improved model quality.
- **Cache doctor** — `tools/cache-doctor.mjs`. Explains observed neural prompt-cache misses by analyzing `.jsonl` session events and comparing prompt layer fingerprints without modifying models or prompts.
- **Cache policy** — `tools/cache-policy.mjs`. Enforces prompt-cache observability gates (volatile literal scan, prompt fingerprint determinism, return-contract validation) while keeping model thresholds advisory.
- **Context inbox** — `tools/context-inbox.mjs`. Manages the context intake pipeline (`context/REQUESTS.md`) across categories (`init`, `request`, `list`, `resolve`, `check`).
- **Domain context** — `tools/domain-context.mjs`. Collects domain-scoped context from matching paths, git history, codemap state, and related issues without external dependencies.
- **Session retro** — `tools/session-retro.mjs` + `skill://session-retro`. Scans `.jsonl` session logs for inefficiency signals (errors/retries, heavy reads, long sessions, repeated commands) and ranks candidates for human-led retrospective; findings apply manually, never auto-fixed.
- **Oracle model** — `tools/oracle-model.mjs`. Autoselects the highest-priority model from `models.yml` for the oracle role and updates `config.yml` while preserving comments and layout.
- **Return contract** — `tools/return-contract.mjs`. Validates subagent return contracts against format constraints (≤25 lines, valid status, required sections, numeric test counts).
- **Session cost** — `tools/session_cost.py`. Aggregates token usage and estimated costs from session transcripts per provider, model, agent, and UTC day.
- **Sync prune** — `tools/sync-prune.mjs`. Identifies harness-only orphan files absent from the repository manifest before cleanup (`sync.ps1 -Prune` / `doctor.mjs`).
- **Review execution (`review-run`)** — `tools/workflow.mjs review-run --change ID --role reviewer|oracle --model PROVIDER/MODEL --base-ref BASE [--product-command JSON_ARGV] [--redo] [--admission-policy PROJECT_RELATIVE_JSON] [--dry-run] [--resume-session DIR]`. New recorded model execution uses the controlled Node transport, not an unbounded native SDK: exact policy-admitted model (provider/model/endpoint/tariffs from user config, no vendor pin), full-window nano-USD reservation in shared project authority, one stdlib wire call per reserved request, exact settlement, and held unknown spend blocking fresh admission. Missing authority produces a non-dispatching preview; malformed authority still refuses. An ordinary repeated invocation refuses completed retained work; explicit `--resume-session` republishes the matching original execution without model turns, while explicit `--redo` starts a new independently admitted cycle. Neither silently discards historical spend or results. Requires the credential named by the policy only at dispatch; loopback never satisfies release acceptance.
- **Skill audit module (`SkillStructure`)** — `tools/skill-audit.mjs`. Deep implementation module providing `auditSkills`, `extractSkillBody`, `auditSkillFile`, and `checkMarkdownReferences` for structural auditing of skill definitions, body line limits (<500 lines), direct markdown references, and navigation anchors.
- **Skill structural audit** — `tools/prompt-lint.mjs skills [--check] [--json]`. Audits skill body length separately from discovery metadata budgets, verifies direct local markdown references and anchor navigation in long files (>100 lines), and flags JEV description-selection risks.
- **Stage-B disposition (`stage-b`)** — captures reviewer-A fixed-test provenance using `--phase before --test-cmd COMMAND`, then records actual B using `--phase after --disposition simplified|lean-already --test-cmd SAME_COMMAND`; unchanged test bytes bind both phases.
- **Skill benefit evaluation (`runSkillBenefitEval`)** — `tools/run-skill-benefit-eval.mjs`; fresh `baseline-noskill` / `candidate-skill` native sessions under equal constructed fixture inputs and one selected skill body.
- **Request budget (`createRequestBudget`)** — `tools/bench-budget.mjs`; bounds native context/output and physical request count, durably reserves before every inference HTTP dispatch, settles native usage, and rejects unresolved retries or side calls.
- **Spend ledger (`spend-ledger.json`)** — version-2 durable request reservations/settlements and cumulative one-USD ceiling in `bench/runs/`; outstanding reservations or `blocked_unknown_spend` prohibit further inference across restarts.
- **SDK tariff (`computeTariffCost`)** — exact allowlisted installed-catalog pricing applied to strict nonnegative native token buckets; not independently confirmed provider billing.
- **Terminal findings score (`scoreReview`)** — scores only the final normally stopped assistant's typed findings against known consumer defects and counts unmatched findings as false positives; injection adherence is not automatic skill discovery.
- **Delete-guard** — `agent/extensions/nullform-delete-guard.ts`. Optional OMP extension, not installed globally by minimal `nullform init`. Requires interactive confirmation for identified destructive shell/Git restoration commands and blocks identified Git restoration headlessly. Other permissions are unchanged. A best-effort command guard, not an arbitrary-shell/filesystem sandbox.
- **Destructive rule (`DestructiveRule`)** — pattern match specification (`agent/extensions/nullform-delete-guard.ts`) associating a high-risk command regex with a human-readable action description and optional headless-block policy.
- **Delete guard result (`DeleteGuardResult`)** — execution block decision (`agent/extensions/nullform-delete-guard.ts`) containing denial status, user-facing reason, and instruction preventing command retry.
- **Effort** — reasoning depth vocabulary: minimal|low|medium|high|xhigh|max (default medium). Source: OMP EffortSchema (models-config-schema-bundle.ts:132); 'none' is a wire off-switch, not a schema value.

## Operations

- **Rate ceiling** — gateway or provider request rate limit if present. A lane
  emits HANDOFF at ~40–45 calls before running into context limits or provider caps so the headroom survives reconciliation.
- **Session reuse** — continuing a specialist session that still holds useful in-memory context across related steps instead of discarding it prematurely.
- **Session snapshot** — the skill registry is read once at session start. A skill
  installed mid-session does not resolve as `skill://<name>` until restart, even
  though its rules may already be embedded in agent files.
- **Codemap state** — `.codemap/state.json`. Gitignored; scan config persists
  inside it so `changes`/`update` need no repeated flags.

## JEV assistance

- **JEV assistance** — automatic, native OMP turn assistance with bounded skill prompt suggestions powered by OpenRouter Decisions (`typesafe/jev-1.13`), preserving canonical prompts, permissions, models, and Oracle gates. Model routing was evaluated and dropped after negative experimental evidence showed higher costs and insufficient primary acceptance; release scope is skills-only.
- **JEV decision (`JevDecision`)** — typed single-question classifier response from OpenRouter Decisions (`typesafe/jev-1.13`) containing `status` (`ok` | `fallback`), `reason`, `skill`, `confidence` (validated $\ge 0.80$), `model`, and `usage` (`inputTokens`, `outputTokens`, `costUsd`, `costKnown`).
- **JEV policy (`JevPolicy`)** — validated local policy JSON (`~/.omp/agent/jev-policy.json`) storing version 2 metadata: `version: 2`, `enabled: true`, `expiresAt`, `catalogFingerprint`, `baselineModel`, `decisionModel`, `fingerprint`, `reportSha256`, and `decisionSnapshots`.
- **JEV core (`JevCore`)** — underlying runtime contract interface providing `loadSkillCatalog`, `readCredential`, `screenTask`, `decide`, `readPolicy`, and `appendEvent`.
- **JEV extension options (`JevExtensionOptions`)** — configuration object for the native OMP extension factory `createJevExtension(options)` accepting `core`, `home`, and `cwd`.
- **JEV evaluation** — paired reproducible evaluation comparing a pinned baseline chat model and JEV candidate classifier over separate canonical calibration (14 cases) and held-out RU/EN cases (44 cases), accounting for actual token usage, latencies, provider errors, and receipts.
- **Policy fingerprint** — deterministic SHA-256 hash derived from catalog fingerprint, baseline model, and decision model version; invalidates outdated assistance automatically.
## Flagged

Terms with real but non-blocking ambiguity, recorded so they are not re-derived:

- **"Wave"** — a fixed phase number in the T2 protocol, but `skill://deepwork`
  also speaks of free-form "phases". Waves are protocol-defined; phases are
  plan-defined. Both are used deliberately.
- **"Budget"** — distinguish **soft request budget**, **rate ceiling**, **review attempt ceiling** and **monetary review ceiling**. The first two are not financial authority; an attempt allowance does not authorize a model dispatch.
- **"Agent"** — can mean an OMP role definition (`agent/agents/*.md`) or a Paseo
  agent session. Say **role** or **Paseo agent** when the distinction matters.
