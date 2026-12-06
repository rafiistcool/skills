# Rafi Stack workflow guide

Practical guide to choosing the right `rafistack` skill or command for each situation, with end-to-end example workflows.

## Which command when

| Situation | Command or skill | Runs automatically? |
| --- | --- | --- |
| Set up a repository for `rafistack` | `/setup` | Manual only |
| Stress-test a feature idea before writing code | `/grill-me` | Manual only |
| Turn the finished discussion into a spec | `/to-spec` | Manual only |
| Split a spec into vertical tickets with blocking edges | `/to-tickets` | Manual only |
| Preview which tickets the queue will run next | `/queue plan` | Manual only |
| Run autonomous ticket workers and serial merges | `/queue start` | Manual only |
| Check morning results (merged PRs and blockers) | `/queue brief` | Manual only |
| Pause or resume autonomous runs (or retry one ticket) | `/queue pause`, `/queue resume --retry <id>` | Manual only |
| Everyday multi-file feature, bug fix, or refactor in chat | Work directly in chat (`poteto-mode`) | Activated by `SessionStart` hook |
| Jump straight into a specific engineering mode | `/tdd`, `/architect`, `/how`, `/why`, `/blast-radius` | Model or user |
| Deep security, bug, and code-quality audit on a branch | `/thermos` | Model or user |
| Clean AI slop from a branch diff before shipping | `/deslop` | Model or user |
| Turn queue failures or session friction into checks and hooks | `/debrief` | Manual only |
| Audit and trim bloated `AGENTS.md`, `CLAUDE.md`, or skills | `/no-prose` | Manual only |
| Hand off a long interactive session cleanly to a fresh chat | `/handoff` | Manual only |

## How the autonomous loop fits together

`tools/queue` is a deterministic Node.js runner that owns scheduling, concurrency limits, worktrees, retries, and serial merging. Each ticket worker it launches runs a fresh session (`agy`, `claude`, or `codex`) in `poteto-mode` to handle architecture, implementation, verification, and opening a ready pull request.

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

## Example 1: One-time repository setup

Run once in any repository where you want to use `rafistack`:

1. Open your agent in the target repository and run:

```text
/setup
```

2. `/setup` scans the repository (`package.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `Makefile`, and existing Git hooks) and shows what it detected.
3. Confirm or adjust only the missing values:
   - Issue tracker (`linear` default, `github`, or `local`) and team key (for example `ENG`)
   - Concurrency limits (`queue.maxConcurrentSpecs`, default `1`; `queue.maxConcurrentTickets`, default `5`)
   - Default merge level (`B` default, `A`, or `C`)
   - Primary runtime (`antigravity`, `claude`, or `codex`)
   - Verification commands (`test`, `testFast`, `lint`, `typecheck`, `build`)
4. `/setup` writes `.agents/toolkit.json` (commit this file) and adds `.agents/toolkit.local.json` to `.gitignore` for personal overrides.
5. Optional: create `~/.config/rafistack/config.json` on your machine for personal defaults such as output language (`"language": "de"`) or `"defaultHarness"`.

## Example 2: Autonomous feature delivery end to end

Use this flow when you want to plan a feature interactively and let agents execute the tickets autonomously.

### Step 1: Plan in one human-in-the-loop session

```text
/grill-me We need API rate limiting per tenant with Redis backing and clear 429 headers.
```

Answer the interview questions until every ambiguity is resolved. Then synthesize the spec and publish vertical slices in the same session:

```text
/to-spec
```

After confirming the test seams and spec, split it into vertical tickets with blocking edges:

```text
/to-tickets
```

Review the proposed slice granularity and blockers. Once approved, `/to-tickets` publishes the issues with the `ready-for-agent` label.

### Step 2: Check the frontier and start the queue

Make sure `LINEAR_API_KEY` is set in your environment when using Linear, then preview what will run:

```text
/queue plan
```

Or run the CLI directly from the shell:

```bash
./tools/queue plan --repo /path/to/project
```

Start one cycle first if you want to watch a single pass, or start the continuous loop:

```text
/queue start --once
```

```text
/queue start
```

Override defaults for a single batch without editing `.agents/toolkit.json`:

```bash
./tools/queue start --repo /path/to/project --merge-level A --max-specs 1 --max-tickets 3
```

### Step 3: Morning review and handling `needs-human`

Check the results in one view:

```text
/queue brief
```

This lists merged pull requests, any Level-A pull requests waiting for your manual merge, and every `needs-human` ticket with its failed check, cause, pull request URL, and log path.

To fix a blocked ticket and resume:

1. Inspect the log path or pull request noted in `/queue brief`.
2. Fix the underlying blocker (or clarify the requirement on the Linear issue).
3. Requeue the ticket:

```text
/queue resume --retry ENG-123
```

### Step 4: Turn friction into permanent checks

After the spec finishes, run:

```text
/debrief
```

`/debrief` reads the queue logs, failed checks, recent git reverts, and repo guardrails, then presents evidence-backed proposals grouped by target repository, runtime hooks, and `rafistack` skills. Pick only the items you want to apply.

## Example 3: Everyday interactive work (without `/queue`)

For a single bug fix, focused feature, or refactor, you do not need `/grill-me` or `/queue`. Just describe the task in chat. The `SessionStart` hook activates `poteto-mode` automatically whenever a task touches multiple files, changes a shared signature, involves design choices, or investigates an unknown bug.

Useful direct commands during interactive work:

- **Understand an unfamiliar subsystem first:** `/how does auth middleware resolve tenant sessions` or `/why did we pick SQLite over Postgres here`
- **Sketch interfaces before coding across module boundaries:** `/architect`
- **Fix a bug with a fast local test:** `/tdd`
- **Check what a risky change could break outside the diff:** `/blast-radius`
- **Run a strict security and code-quality audit before opening a PR:** `/thermos`
- **Strip AI slop from your branch diff before committing:** `/deslop`
- **Continue a long chat in a fresh context window:** `/handoff`

## Example 4: Trimming bloated agent docs

When `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md` grows large or `/debrief` flags a root doc above 4 KB, run:

```text
/no-prose
```

`/no-prose` classifies each instruction, deletes claims already enforced by code or linters, moves enforceable rules into real checks, and keeps only concise prose that earns its place.

## Merge levels

| Level | Worker behavior | Queue behavior | Best for |
| --- | --- | --- | --- |
| `A` | Opens verified ready PR | Marks `ready_for_human`; human clicks merge | Risky migrations, sensitive security changes |
| `B` (default) | Opens verified ready PR | Rebases serially, requires green CI and review gate, merges with `--match-head-commit` | Standard autonomous feature batches |
| `C` | Opens verified ready PR | Rebases serially, requires green CI only (skips review gate), merges serially | Explicitly approved low-risk routine batches |

## Configuration precedence

Settings merge in this order (later wins):

1. Built-in defaults (`maxConcurrentSpecs: 1`, `maxConcurrentTickets: 5`, `defaultMergeLevel: "B"`, `harness: "antigravity"`)
2. Machine-local user config: `~/.config/rafistack/config.json`
3. Committed repository config: `.agents/toolkit.json`
4. Gitignored local repo override: `.agents/toolkit.local.json`
5. Explicit CLI flags passed to `tools/queue` (`--merge-level`, `--max-specs`, `--max-tickets`, `--harness`)
