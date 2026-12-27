# Rafi Stack workflow guide

Use this guide to pick the right `rafistack` skill or command for any task. Every one of the 81 bundled skills maps to a concrete workflow below.

## Contents

1. [Decision table](#decision-table)
2. [How the system runs](#how-the-system-runs)
3. [Stage 1: Setup](#stage-1-setup)
4. [Stage 2: Plan](#stage-2-plan)
5. [Stage 3: Build](#stage-3-build)
6. [Stage 4: Ship and verify](#stage-4-ship-and-verify)
7. [Stage 5: Learn and maintain](#stage-5-learn-and-maintain)
8. [Internal principles](#internal-principles)
9. [Reference](#reference)

## Decision table

Find your current situation in the left column and run the matching workflow.

| Goal | Start with | Workflow |
| --- | --- | --- |
| Configure a new repository | `/setup` | [Workflow 1: Setup](#workflow-1-setup) |
| Plan a new feature from scratch | `/grill-me` | [Workflow 2: Plan](#workflow-2-plan) |
| Find deep-module refactoring targets | `/improve-codebase-architecture` | [Workflow 2: Plan](#workflow-2-plan) |
| Run a batch of Linear tickets overnight | `/queue plan`, then `/queue start` | [Workflow 3: Autonomous queue](#workflow-3-autonomous-queue) |
| Check merged PRs and blockers | `/queue brief` | [Workflow 3: Autonomous queue](#workflow-3-autonomous-queue) |
| Understand an unfamiliar subsystem | `/how`, `/why`, or `/teach` | [Workflow 4: Codebase onboarding](#workflow-4-codebase-onboarding) |
| Recover context after stepping away | `/recall` | [Workflow 4: Codebase onboarding](#workflow-4-codebase-onboarding) |
| Build a single feature, bug fix, or migration in chat | Describe the task (`poteto-mode` activates for unclear bugs, performance, large, or risky work) | [Workflow 5: Interactive engineering](#workflow-5-interactive-engineering) |
| Clean a branch, audit security, and land a PR | `/deslop`, `/no-comments`, `/thermos`, `/babysit` | [Workflow 6: PR polishing and CI](#workflow-6-pr-polishing-and-ci) |
| Build an app test driver or formal model | `/create-verification-skill` or `/create-formal-verification-skill` | [Workflow 7: Verification and formal models](#workflow-7-verification-and-formal-models) |
| Turn failed runs into permanent repo checks | `/debrief` | [Workflow 8: Debrief and documentation](#workflow-8-debrief-and-documentation) |
| Cut bloat from `AGENTS.md`, `CLAUDE.md`, or skills | `/no-prose` | [Workflow 8: Debrief and documentation](#workflow-8-debrief-and-documentation) |
| Clarify a prompt, recap a chat, or hand off | `/reframe`, `/sharpen`, `/ketchup`, `/handoff` | [Workflow 9: Chat clarity and handoffs](#workflow-9-chat-clarity-and-handoffs) |

## How the system runs

Two layers divide the work cleanly.

- `tools/queue` is a deterministic Node.js script. It reads Linear or local `.scratch/` tickets, enforces concurrency limits, creates isolated Git worktrees, retries failures, merges pull requests one at a time, and escalates unresolved failures to `needs-human`.
- `poteto-mode` runs inside each ticket worker and inside normal interactive chats. It handles architecture, implementation, verification, code cleanup, and opening ready pull requests.

```mermaid
flowchart LR
    P["Plan: /grill-me, /to-spec, /to-tickets"] --> L["Tracker: ready-for-agent"]
    L --> Q["tools/queue: enforce spec and ticket limits"]
    Q --> W["Isolated worktree + poteto-mode worker"]
    W --> PR["Ready PR (Merge Level A)"]
    PR --> M["Serial merge gate (Level B or C)"]
    M -->|Checks pass| D["Merged and closed"]
    M -->|Retries exhausted| H["needs-human with diagnosis"]
    D --> DB["/debrief: checks, hooks, skill diffs"]
    H --> DB
```

### Cleanup skills compared

Each cleanup skill operates on one specific target.

| Skill | Target | When it runs |
| --- | --- | --- |
| `unslop` | Prose in replies, docs, commit messages, and PR bodies | Automatically during `poteto-mode` and on `/unslop` |
| `deslop` | Code diff on the current branch against its base | Before committing and on `/deslop` |
| `no-comments` | Redundant code comments in changed files | Before PR review and on `/no-comments` |
| `no-prose` | Always-on agent docs such as `AGENTS.md` and `CLAUDE.md` | Manually on `/no-prose` |

## Stage 1: Setup

### Workflow 1: Setup

**When to use.** Run once in each repository and once on each machine where you install `rafistack`.

**Skills.** `setup`, `setup-pstack`, `poteto-help`, `automate-me`

**Steps.**

1. Run `/setup` in the target repository. Confirm or adjust the tracker, concurrency limits (`1` spec and `5` tickets by default), merge level (`B` by default), runtime, and verification commands.
2. Commit the generated `.agents/toolkit.json`. Keep `.agents/toolkit.local.json` untracked in `.gitignore` for local overrides.
3. Run `/setup-pstack` if you want per-role model overrides or want to disable the `SessionStart` routing hook.
4. Run `/poteto-help` when you want help picking a `pstack` playbook, or `/automate-me` when you want to capture personal preferences from past transcripts into a custom skill.

**Output.** A validated `.agents/toolkit.json` in the repository and optional machine-local configuration under `~/.config/rafistack/config.json`.

## Stage 2: Plan

### Workflow 2: Plan

**When to use.** Run before starting any multi-ticket feature or codebase-wide refactor.

**Skills.** `grill-me`, `grilling`, `to-spec`, `to-tickets`, `improve-codebase-architecture`, `codebase-design`

**Steps for a new feature.**

1. Run `/grill-me` with your feature description. Answer every design question until the scope and edge cases are clear. Internally, `grill-me` invokes `grilling`.
2. Run `/to-spec` in the same session to synthesize the spec and verify the testing seams.
3. Run `/to-tickets` to split the spec into vertical slices with explicit blocking edges. Approve the list so the skill publishes each issue with the `ready-for-agent` label.

**Steps for an architecture refactor.**

1. Run `/improve-codebase-architecture`. It applies `codebase-design` to locate shallow modules and misplaced seams, generates an HTML report, and runs `grilling` on the candidate you pick.
2. Follow up with `/to-spec` and `/to-tickets` if the refactor needs multiple tickets.

**Output.** A published spec and a dependency graph of vertical issues labeled `ready-for-agent`.

## Stage 3: Build

### Workflow 3: Autonomous queue

**When to use.** Run after `/to-tickets` when you want agents to execute a spec autonomously.

**Skills.** `queue`, `poteto-mode`, `typescript-best-practices`, and all 24 `principle-*` skills

**Steps.**

1. Export `LINEAR_API_KEY` when using Linear.
2. Run `/queue plan` to inspect which spec and unblocked tickets will start next.
3. Run `/queue start --once` for one test cycle, or `/queue start` for the continuous loop. Each worker runs in an isolated Git worktree with `poteto-mode`, applies `typescript-best-practices` on `.ts` and `.tsx` files, loads relevant `principle-*` skills, and opens a ready PR at Merge Level A.
4. Let `tools/queue` rebase and merge ready PRs serially at Merge Level B or C.
5. Run `/queue brief` to review merged PRs, Level-A PRs waiting on your click, and any `needs-human` escalations.
6. Run `/queue pause` to stop new dispatches. After fixing a blocked ticket, run `/queue resume --retry <ticket-id>`.

Override limits or merge level for a single shell run without editing `.agents/toolkit.json`:

```bash
./tools/queue start --repo /path/to/project --merge-level A --max-specs 1 --max-tickets 3
```

**Output.** Merged PRs on the default branch, closed tracker issues, and diagnostic logs for any `needs-human` ticket.

### Workflow 4: Codebase onboarding

**When to use.** Run before editing unfamiliar code or when resuming work after a break.

**Skills.** `how`, `why`, `teach`, `recall`

**Steps.**

1. Run `/how` to trace runtime execution, package ownership, and layering.
2. Run `/why` to uncover the design rationale, past regressions, or thresholds behind an existing choice.
3. Run `/teach` when you want both `how` and `why` combined into one plain explanation.
4. Run `/recall` when you need a brief of your recent chats, branches, and open state on a topic.

**Output.** A cited mental model of the subsystem or a current-state brief before you write code.

### Workflow 5: Interactive engineering

**When to use.** Run for single features, bug fixes, refactors, performance work, or migrations handled directly in chat.

**Skills.** `poteto-mode`, `architect`, `arena`, `interrogate`, `swarm`, `figure-it-out`, `show-me-your-work`, `tdd`, `blast-radius`, `benchmark-checklist`, `typescript-best-practices`

**Steps.**

1. Start directly in chat. The `SessionStart` hook activates `poteto-mode` whenever a task touches multiple files, changes a shared signature, requires design work, or investigates an unknown bug.
2. Enter a specialist skill directly when the problem shape is already known:
   - Run `/architect` before coding across module boundaries so types and interfaces come first.
   - Run `/arena` when two or three distinct designs compete and you want to compare prototypes before committing.
   - Run `/interrogate` when you want adversaries to prove flaws in a design or diff by running real code.
   - Run `/swarm` when independent edits or investigations fan out across many files.
   - Run `/figure-it-out` for large migrations or multi-phase work with no narrower playbook, paired with `/show-me-your-work` to maintain a TSV decision trail.
   - Run `/tdd` for a bug with a fast local test target so you prove the test fails before writing the fix.
   - Run `/blast-radius` before a risky edit to verify hidden callers by running code.
   - Run `/benchmark-checklist` before trusting or reporting any measured speedup or regression.

**Output.** Verified code changes tested against real commands and artifacts.

## Stage 4: Ship and verify

### Workflow 6: PR polishing and CI

**When to use.** Run between finishing code and merging a pull request.

**Skills.** `deslop`, `no-comments`, `thermos`, `thermo-nuclear-review`, `thermo-nuclear-code-quality-review`, `make-pr-easy-to-review`, `babysit`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments`

**Steps.**

1. Run `/deslop` to strip AI code bloat from your branch diff and re-verify tests.
2. Run `/no-comments` to remove redundant comments while keeping verified external constraints.
3. Run `/thermos` to execute `thermo-nuclear-review` and `thermo-nuclear-code-quality-review` in parallel for a combined security, bug, and maintainability audit. Invoke either sub-review alone if you only need one angle.
4. Run `/make-pr-easy-to-review` to clean noisy commits and write a concise PR description.
5. Run `/babysit` after opening the PR to drive it to a mergeable state. Invoke `/fix-ci`, `/fix-merge-conflicts`, or `/get-pr-comments` directly when you want only one of those actions.

**Output.** A clean, audited, green pull request ready to merge.

### Workflow 7: Verification and formal models

**When to use.** Run when a repository lacks an automated user-level driver or when high-stakes concurrency needs more than unit tests.

**Skills.** `create-verification-skill`, `maintain-verification-skill`, `create-formal-verification-skill`, `maintain-formal-verification-skill`, `statechart`

**Steps for app verification.**

1. Run `/create-verification-skill` to generate a project-local driver skill under `.agents/skills/verify/` or `.claude/skills/verify/`.
2. Run `/maintain-verification-skill` periodically after feature changes to keep the driver honest against the live codebase.

**Steps for formal verification.**

1. Run `/create-formal-verification-skill` for races, retries, parsers, or state machines where a bug is costly.
2. Run `/statechart` to model-check a TLA+ specification and draw the shortest counterexample path as a Mermaid statechart.
3. Run `/maintain-formal-verification-skill` after merges or refactors that touched verified code.

**Output.** Executable verification skills or checked formal models committed in the target repository.

## Stage 5: Learn and maintain

### Workflow 8: Debrief and documentation

**When to use.** Run after a finished spec, a failed queue batch, or whenever agent docs grow noisy.

**Skills.** `debrief`, `no-prose`, `unslop`, `technical-writing`, `writing-for-agents`, `retro`, `reflect`, `correct`

**Steps.**

1. Run `/debrief` after a spec or session. It runs `collect-evidence.mjs` over queue logs, failed checks, git reverts, and repo guardrails, then groups approved proposals into three targets: target repository, machine-local hooks, and `rafistack` skills.
2. Escalate fixes from highest lever to lowest: repo checks first, runtime hooks second, skill diffs third, and short prose last.
3. Run `/no-prose` when `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` exceeds 4 KB or repeats rules that code already enforces.
4. Use `/technical-writing` with `/unslop` for human-facing docs, and `/writing-for-agents` when editing any skill or root agent file.
5. Keep `/correct`, `/reflect`, and `/retro` available when you want one narrow retrospective tool instead of the unified `/debrief` flow.

**Output.** New deterministic checks, hooks, or leaner agent instructions backed by real run evidence.

### Workflow 9: Chat clarity and handoffs

**When to use.** Run on demand during interactive sessions to sharpen prompts, simplify explanations, catch up, or switch chats.

**Skills.** `reframe`, `sharpen`, `in-your-own-words`, `bro`, `ketchup`, `ketchup-video`, `handoff`, `what-did-i-get-done`

**Commands by need.**

- Before coding a vague request: run `/reframe` to adopt domain vocabulary, `/sharpen` to make the task deeper rather than wider, or `/in-your-own-words` to verify the agent understood your goal.
- During a complex thread: run `/bro` to restate the last message without jargon, `/ketchup` to summarize changes and pending decisions since your last reply, or `/ketchup-video` for a subtitled slide recap.
- Switching sessions or reporting progress: run `/handoff` to pack the session for a fresh chat, or `/what-did-i-get-done` to summarize your recent commits.

**Output.** Clearer prompts, plain summaries, or a clean session handoff document.

## Internal principles

All 24 `principle-*` skills set `user-invocable: false`. You do not run them as slash commands. `poteto-mode` and its playbooks load them automatically when their trigger applies.

| Group | Skills |
| --- | --- |
| Core (10) | `principle-laziness-protocol`, `principle-foundational-thinking`, `principle-redesign-from-first-principles`, `principle-attack-the-premise`, `principle-subtract-before-you-add`, `principle-minimize-reader-load`, `principle-outcome-oriented-execution`, `principle-experience-first`, `principle-exhaust-the-design-space`, `principle-build-the-lever` |
| Architecture (6) | `principle-model-the-domain`, `principle-boundary-discipline`, `principle-type-system-discipline`, `principle-make-operations-idempotent`, `principle-migrate-callers-then-delete-legacy-apis`, `principle-separate-before-serializing-shared-state` |
| Verification (5) | `principle-prove-it-works`, `principle-fix-root-causes`, `principle-sequence-verifiable-units`, `principle-test-behavior-not-implementation`, `principle-explain-the-number` |
| Delegation and meta (3) | `principle-guard-the-context-window`, `principle-never-block-on-the-human`, `principle-encode-lessons-in-structure` |

## Reference

### Merge levels

| Level | Worker behavior | Queue behavior | Best for |
| --- | --- | --- | --- |
| `A` | Opens verified ready PR | Marks `ready_for_human` so a human clicks merge | Risky migrations and sensitive security changes |
| `B` (default) | Opens verified ready PR | Rebases serially, requires green CI and review gate, merges with `--match-head-commit` | Standard autonomous feature batches |
| `C` | Opens verified ready PR | Rebases serially, requires green CI only, merges serially | Explicitly approved low-risk routine batches |

### Configuration precedence

Settings merge in this order, where later entries override earlier ones.

1. Built-in defaults (`maxConcurrentSpecs: 1`, `maxConcurrentTickets: 5`, `defaultMergeLevel: "B"`, `harness: "antigravity"`)
2. Machine-local user config at `~/.config/rafistack/config.json`
3. Committed repository config at `.agents/toolkit.json`
4. Gitignored local repo override at `.agents/toolkit.local.json`
5. CLI flags passed to `tools/queue` (`--merge-level`, `--max-specs`, `--max-tickets`, `--harness`)
