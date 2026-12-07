---
name: queue
description: Start, plan, inspect, pause, resume, or summarize the autonomous rafistack ticket queue.
disable-model-invocation: true
---

# Queue

Control the deterministic `rafistack` queue runner for the current repository.

The CLI lives at `scripts/cli.mjs` next to this file. Resolve its absolute path from this skill's directory before running it.

## Prerequisites

1. Verify `.agents/toolkit.json` exists in the repository root. If missing, tell the user to run `/setup` first.
2. When `tracker.provider` is `"linear"`, confirm `LINEAR_API_KEY` is available in the shell environment before calling `plan` or `start` (never print or echo the key value).

## Commands

Map the user's request to one of these CLI subcommands:

- **Plan (dry-run frontier):**
  ```bash
  node <queue-skill-dir>/scripts/cli.mjs plan --repo <repo-root>
  ```
- **Start one cycle (safe default for interactive checks):**
  ```bash
  node <queue-skill-dir>/scripts/cli.mjs start --once --repo <repo-root>
  ```
- **Start continuous autonomous loop (background task):**
  ```bash
  node <queue-skill-dir>/scripts/cli.mjs start --repo <repo-root>
  ```
  Pass `--merge-level A|B|C`, `--max-specs <n>`, `--max-tickets <n>`, `--base-branch <branch>`, `--harness antigravity|claude|codex`, `--model <model>`, `--effort low|medium|high|xhigh|max`, `--review-harness antigravity|claude|codex|none`, or `--review-model <model>` when the user wants to switch providers, models, or review gates for this run without editing `.agents/toolkit.json`.
- **Status or morning briefing:**
  ```bash
  node <queue-skill-dir>/scripts/cli.mjs brief --repo <repo-root>
  ```
- **Pause new dispatches:**
  ```bash
  node <queue-skill-dir>/scripts/cli.mjs pause --repo <repo-root>
  ```
- **Resume (and optionally retry a `needs-human` ticket):**
  ```bash
  node <queue-skill-dir>/scripts/cli.mjs resume --repo <repo-root> [--retry <ticket-id>]
  ```

## Operating rules

- Never merge PRs by hand during `/queue` — `scripts/cli.mjs` owns serial Merge-Level B/C integration behind its merge lock (including optional cross-provider review gates and path-scoped monorepo rebase verification) while workers stay on Merge Level A.
- Before starting a continuous loop (`start` without `--once`), run `plan` first and report the active spec, selected frontier tickets, configured limits (`maxConcurrentSpecs` / `maxConcurrentTickets`), and merge level.
- When reporting `brief` or `status`, highlight merged PRs, any Level-A PRs waiting for manual merge, and every `needs-human` ticket with its failed check, cause, PR URL, and log path.
