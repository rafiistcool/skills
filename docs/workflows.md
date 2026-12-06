# Rafi Stack workflow guide

Practical guide to choosing the right `rafistack` skill or command for each situation, with end-to-end example workflows covering all 81 skills in the plugin.

## Quick reference: Which command when

| Situation | Primary command or skill | Related skills pulled in |
| --- | --- | --- |
| Set up a repository for `rafistack` | `/setup` | `setup-pstack` (per-role model sheet) |
| Stress-test a feature idea, write a spec, and split tickets | `/grill-me` -> `/to-spec` -> `/to-tickets` | `grilling` |
| Scan a codebase for deep-module refactoring opportunities | `/improve-codebase-architecture` | `codebase-design`, `grilling` |
| Run autonomous ticket workers and serial merges | `/queue plan` -> `/queue start` -> `/queue brief` | `poteto-mode`, all 24 `principle-*` skills |
| Everyday multi-file feature, bug fix, or refactor in chat | Work directly in chat (`poteto-mode`) | `typescript-best-practices`, all 24 `principle-*` skills |
| Understand a subsystem or recover working context | `/how`, `/why`, `/teach`, `/recall` | `teach` runs `how` and `why` in parallel |
| Tackle a hard design, risky change, bug, or perf claim | `/architect`, `/arena`, `/interrogate`, `/tdd`, `/blast-radius`, `/benchmark-checklist` | `swarm` |
| Drive a large migration or multi-phase ambiguous effort | `/figure-it-out` | `show-me-your-work`, `swarm` |
| Polish, audit, and shepherd an open pull request | `/deslop`, `/no-comments`, `/thermos`, `/make-pr-easy-to-review`, `/babysit` | `thermo-nuclear-review`, `thermo-nuclear-code-quality-review`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments` |
| Build or audit project-local app or formal verification | `/create-verification-skill`, `/maintain-verification-skill`, `/create-formal-verification-skill`, `/maintain-formal-verification-skill`, `/statechart` | Runs against the target repo |
| Improve prose, technical docs, or agent instructions | `/unslop`, `/technical-writing`, `/writing-for-agents`, `/no-prose` | `unslop` applies to all prose |
| Learn from a finished spec or session | `/debrief` (or `/retro`, `/reflect`, `/correct`) | `no-prose`, `writing-for-agents` |
| Recaps, plain-language restatements, prompt sharpening, handoffs | `/handoff`, `/ketchup`, `/ketchup-video`, `/bro`, `/in-your-own-words`, `/reframe`, `/sharpen`, `/what-did-i-get-done` | Standalone chat helpers |
| Customize your own workflow or get `pstack` help | `/automate-me`, `/poteto-help` | Uses `writing-for-agents`, `unslop` |

## `unslop` vs `deslop` vs `no-comments`

These three cleanup skills target different artifacts:

- **`unslop` (prose):** Removes AI writing tells from replies, docs, READMEs, RFCs, PR descriptions, and commit messages. Applied automatically by `poteto-mode` (paired with `technical-writing` on docs and PRs).
- **`deslop` (code diff):** Scans your branch diff against its base branch and removes AI-generated code bloat (redundant guards, needless wrappers, style drift), then reruns your checks and reverts any edit that breaks them. Run before committing.
- **`no-comments` (code comments):** Dispatches `comment-sicko` to strip comments that restate code while keeping verified external constraints. Run before opening a PR for review.

## How the autonomous loop fits together

`tools/queue` is a deterministic Node.js runner that owns scheduling, concurrency limits, worktrees, retries, and serial merging. Each ticket worker it launches runs a fresh session (`agy`, `claude`, or `codex`) in `poteto-mode` to handle design, implementation, verification, and opening a ready pull request.

```mermaid
flowchart LR
    P["Human planning: /grill-me -> /to-spec -> /to-tickets"] --> L["Linear or .scratch/ (ready-for-agent)"]
    L --> Q["tools/queue (1 spec, up to 5 parallel tickets)"]
    Q --> W["Isolated worktree + poteto-mode worker (Merge Level A)"]
    W --> PR["Ready PR (never draft)"]
    PR --> M["Serial merge gate (Level B or C)"]
    M -->|Green| D["Merged + issue closed"]
    M -->|Failed after retries| H["needs-human + diagnosis"]
    D --> DB["/debrief -> repo checks, hooks, skill diffs"]
    H --> DB
```

---

## Workflow 1: One-time repository and machine setup

**Skills covered:** `setup`, `setup-pstack`, `poteto-help`, `automate-me`

1. Configure the target repository once:

```text
/setup
```

`/setup` detects the stack, package manager, scripts, and Git hooks, then asks only for missing values: issue tracker (`linear`, `github`, or `local`), team key, concurrency limits (`maxConcurrentSpecs` default `1`, `maxConcurrentTickets` default `5`), merge level (`B` default), primary runtime, and verification commands. It writes `.agents/toolkit.json` and adds `.agents/toolkit.local.json` to `.gitignore`.

2. Optional: configure per-role model tiers or toggle the `SessionStart` routing hook:

```text
/setup-pstack
```

3. Optional: ask how a `pstack` playbook works (`/poteto-help`), or capture personal working preferences from past transcripts into a custom skill (`/automate-me`).

---

## Workflow 2: Planning a feature or architecture refactor

**Skills covered:** `grill-me`, `grilling`, `to-spec`, `to-tickets`, `improve-codebase-architecture`, `codebase-design`

### New feature (one human-in-the-loop session)

1. Interview yourself relentlessly until edge cases and tradeoffs are settled:

```text
/grill-me We need per-tenant API rate limiting backed by Redis with clear 429 headers.
```

(`grill-me` delegates directly to `grilling`.)

2. Synthesize the spec and confirm test seams without another interview:

```text
/to-spec
```

3. Break the spec into vertical tracer-bullet tickets with blocking edges and publish them with `ready-for-agent`:

```text
/to-tickets
```

### Refactoring an existing codebase

When you want to deepen shallow modules instead of shipping a new feature:

```text
/improve-codebase-architecture
```

It uses `codebase-design` vocabulary to scan for shallow wrappers and misplaced seams, renders an HTML report of candidates, and runs `grilling` on the candidate you pick.

---

## Workflow 3: Autonomous ticket delivery with `/queue`

**Skills covered:** `queue`, `poteto-mode`, `typescript-best-practices`, plus all 24 `principle-*` skills

1. Export `LINEAR_API_KEY` (for Linear) and preview the unblocked frontier:

```text
/queue plan
```

2. Run one cycle to verify end to end, or start the continuous loop:

```text
/queue start --once
/queue start
```

Override defaults for a single run from the shell if needed:

```bash
./tools/queue start --repo /path/to/project --merge-level A --max-specs 1 --max-tickets 3
```

Each worker runs in an isolated worktree in `poteto-mode` (automatically applying `typescript-best-practices` on `.ts`/`.tsx` files and pulling in relevant `principle-*` leaf skills), opens a ready PR (Merge Level A), and hands off to `tools/queue` for serial Merge Level B or C integration.

3. Check results the next morning:

```text
/queue brief
```

4. Pause new dispatches or retry a resolved `needs-human` ticket:

```text
/queue pause
/queue resume --retry ENG-123
```

---

## Workflow 4: Onboarding and recovering context

**Skills covered:** `how`, `why`, `teach`, `recall`

- Trace runtime flow, module ownership, and where new code belongs:

```text
/how does session authentication flow from HTTP ingress to the database?
```

- Find why an existing design, threshold, or workaround exists:

```text
/why did we use serial merging in tools/queue instead of parallel auto-merge?
```

- Get a plain-language walkthrough combining both `how` and `why` in parallel:

```text
/teach explain the queue scheduler and merge gate to me
```

- Reconstruct where you left off across recent chats, branches, and records:

```text
/recall my work on rate limiting
```

---

## Workflow 5: Complex design, debugging, migrations, and performance

**Skills covered:** `architect`, `arena`, `interrogate`, `swarm`, `figure-it-out`, `show-me-your-work`, `tdd`, `blast-radius`, `benchmark-checklist`

- **Cross-boundary design:** Run `/architect` before coding to lock down types, signatures, and module seams first.
- **Competing prototypes:** When multiple architectures look plausible, run `/arena` to spawn parallel candidates, pick a base, and graft the strongest parts of the others.
- **Adversarial review:** Run `/interrogate` to have critics actively try to break a design or change with runnable proofs.
- **Wide parallel sweep:** Run `/swarm` when independent work fans out across many files, modules, or test cases.
- **Large migration or ambiguous multi-phase work:** Run `/figure-it-out` to build an auditable hypothesis loop, paired with `/show-me-your-work` to record a TSV decision trail (`what`, `why`, `evidence`, `result`).
- **Focused bug with a fast local test:** Run `/tdd` to write a failing regression test first and prove it fails for the predicted reason.
- **Risky edit with hidden callers:** Run `/blast-radius` before shipping (or before trusting an assumption in a brief) to prove safety by running real code.
- **Performance optimization:** Run `/benchmark-checklist` before reporting or acting on any measured speedup or latency number.

---

## Workflow 6: PR polishing, strict audits, and CI babysitting

**Skills covered:** `deslop`, `no-comments`, `thermos`, `thermo-nuclear-review`, `thermo-nuclear-code-quality-review`, `make-pr-easy-to-review`, `babysit`, `fix-ci`, `fix-merge-conflicts`, `get-pr-comments`

1. Clean the branch diff before opening or updating a PR:

```text
/deslop
/no-comments
```

2. Run a combined security/correctness and maintainability audit:

```text
/thermos
```

(`thermos` runs `thermo-nuclear-review` and `thermo-nuclear-code-quality-review` in parallel and synthesizes both reports. You can also invoke either sub-review directly.)

3. Tidy commit history, PR body, and reviewer notes without changing behavior:

```text
/make-pr-easy-to-review
```

4. Shepherd an open PR to a mergeable state:

```text
/babysit
```

Or invoke its building blocks individually when you want a single targeted action:
- `/fix-ci` — inspect failing PR checks and fix them
- `/fix-merge-conflicts` — resolve conflicts non-interactively and re-verify
- `/get-pr-comments` — fetch and summarize active PR review comments

---

## Workflow 7: Project verification drivers and formal verification

**Skills covered:** `create-verification-skill`, `maintain-verification-skill`, `create-formal-verification-skill`, `maintain-formal-verification-skill`, `statechart`

### End-to-end app verification (UI, CLI, or service)

1. Generate a project-local driver skill (saved under `.agents/skills/verify/` on Antigravity or `.claude/skills/verify/` on Claude Code):

```text
/create-verification-skill
```

2. After major feature changes, audit and resync the verification skill against the live codebase:

```text
/maintain-verification-skill
```

### Formal verification for high-stakes state machines and concurrency

1. Generate a project-local formal verification skill (for races, retries, parsers, or protocol invariants):

```text
/create-formal-verification-skill
```

2. Check a TLA+ state machine and render the shortest counterexample path as a Mermaid statechart:

```text
/statechart
```

3. Keep the formal model true to the code after merges or refactors:

```text
/maintain-formal-verification-skill
```

---

## Workflow 8: Documentation, debriefing, and keeping agent docs lean

**Skills covered:** `unslop`, `technical-writing`, `writing-for-agents`, `debrief`, `no-prose`, `retro`, `reflect`, `correct`

1. **Writing docs, RFCs, READMEs, or skills:**
   - `/technical-writing` (paired with `/unslop`) for human-facing docs, PR descriptions, and commit messages.
   - `/writing-for-agents` when authoring or editing `SKILL.md`, `AGENTS.md`, or `CLAUDE.md`.
2. **Post-spec or post-session learning:**
   - Default in `rafistack`: run `/debrief` to collect queue logs, failed checks, git reverts, and guardrail gaps, then choose approved fixes ordered from highest lever first (repo checks -> hooks -> skills -> prose).
   - Standalone originals still available if you want one narrow angle:
     - `/correct` — find repeated repo mistake classes and encode them directly as architecture/type/lint/test commits.
     - `/reflect` — mine the current transcript for targeted edits to existing skills.
     - `/retro` — run a session retrospective across navigation, checks, and coding standards.
3. **Pruning bloated instructions:**
   - Run `/no-prose` whenever `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` grows large (or `/debrief` flags a doc above 4 KB) to turn prose rules into checks and delete dead text.

---

## Workflow 9: Chat clarity, prompt sharpening, recaps, and handoffs

**Skills covered:** `handoff`, `ketchup`, `ketchup-video`, `bro`, `in-your-own-words`, `reframe`, `sharpen`, `what-did-i-get-done`

Use these on demand during interactive work:

- **Before starting a vague task:**
  - `/reframe` — learn the domain terms from neighboring fields and rewrite your prompt with them.
  - `/sharpen` — make a task deeper instead of wider and rewrite the prompt.
  - `/in-your-own-words` — verify the agent actually understood your goal before it writes code.
- **During or after a long chat:**
  - `/bro` — restate the last technical answer in plain human language with no jargon.
  - `/ketchup` — catch up on what changed while you stepped away, plus every decision waiting on you.
  - `/ketchup-video` — same catch-up rendered as a short subtitled slide video.
  - `/handoff` — compact a long session into a clean handoff document for a fresh chat.
- **Standup / status update:**
  - `/what-did-i-get-done` — summarize your authored commits over a time window into a concise update.

---

## Internal engineering principles (24 skills)

These 24 `principle-*` skills have `user-invocable: false`. You do not type them as slash commands; `poteto-mode` and its playbooks load them on demand whenever their trigger fires:

- **Core:** `principle-laziness-protocol`, `principle-foundational-thinking`, `principle-redesign-from-first-principles`, `principle-attack-the-premise`, `principle-subtract-before-you-add`, `principle-minimize-reader-load`, `principle-outcome-oriented-execution`, `principle-experience-first`, `principle-exhaust-the-design-space`, `principle-build-the-lever`
- **Architecture:** `principle-model-the-domain`, `principle-boundary-discipline`, `principle-type-system-discipline`, `principle-make-operations-idempotent`, `principle-migrate-callers-then-delete-legacy-apis`, `principle-separate-before-serializing-shared-state`
- **Verification:** `principle-prove-it-works`, `principle-fix-root-causes`, `principle-sequence-verifiable-units`, `principle-test-behavior-not-implementation`, `principle-explain-the-number`
- **Delegation & Meta:** `principle-guard-the-context-window`, `principle-never-block-on-the-human`, `principle-encode-lessons-in-structure`

---

## Merge levels and configuration precedence

| Level | Worker behavior | Queue behavior | Best for |
| --- | --- | --- | --- |
| `A` | Opens verified ready PR | Marks `ready_for_human`; human clicks merge | Risky migrations, sensitive security changes |
| `B` (default) | Opens verified ready PR | Rebases serially, requires green CI and review gate, merges with `--match-head-commit` | Standard autonomous feature batches |
| `C` | Opens verified ready PR | Rebases serially, requires green CI only (skips review gate), merges serially | Explicitly approved low-risk routine batches |

Settings merge in this order (later wins):

1. Built-in defaults (`maxConcurrentSpecs: 1`, `maxConcurrentTickets: 5`, `defaultMergeLevel: "B"`, `harness: "antigravity"`)
2. Machine-local user config: `~/.config/rafistack/config.json`
3. Committed repository config: `.agents/toolkit.json`
4. Gitignored local repo override: `.agents/toolkit.local.json`
5. Explicit CLI flags passed to `tools/queue` (`--merge-level`, `--max-specs`, `--max-tickets`, `--harness`)
