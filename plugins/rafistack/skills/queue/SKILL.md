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
  Pass `--merge-level A|B|C`, `--max-specs <n>`, `--max-tickets <n>`, `--base-branch <branch>`, `--harness antigravity|claude|codex|t3`, `--model <model>`, `--effort low|medium|high|xhigh|max`, `--review-harness antigravity|claude|codex|t3|none`, or `--review-model <model>` when the user wants to switch providers, models, or review gates for this run without editing `.agents/toolkit.json`.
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
  node <queue-skill-dir>/scripts/cli.mjs resume --repo <repo-root> [--retry <ticket-id> | --fix <ticket-id>]
  ```
  `--retry` starts the ticket over with a fresh worker. `--fix` sends an escalated ticket's stored findings (from reviewers, CI or a rebase) back to its T3 worker thread for another set of fix rounds, and puts the ready label back in the tracker.

## Workers as T3 Code threads (`t3` harness)

With `--harness t3` (or `queue.harness: "t3"` in `.agents/toolkit.local.json`), the queue starts every worker with `t3 thread start --wait`. Each worker then shows up in the T3 Code sidebar, where the user can watch it and step in. The T3 Code app or `t3 serve` must be running, and the repository must be a T3 project.

- T3 creates the worker's worktree (under `~/.t3/worktrees/`) on the ticket branch. The queue records its path and the thread link on the ticket and runs the merge gate in that worktree.
- `--model` takes `<provider>/<model>`, for example `claudeAgent/claude-opus-5-5`. Leave it empty to use the project's default model in T3. `--effort` applies only together with a model.
- A worker reply without the `PR_URL=` line means the thread ended a turn mid-work, for example while tests still ran in the background. The ticket moves to `waiting` and the queue polls the thread until a reply carries `PR_URL=`. It never reviews or merges a branch the worker has not reported as pushed.
- When a worker thread asks a question, the ticket moves to `waiting`. `brief` lists it with the thread link. Once the user answers in T3 and the thread finishes, the next cycle picks up the PR from the thread's reply. No new worker starts.
- The `t3 thread start|send --wait` CLI can exit without its result while the thread works on, for example with code 130 when its stream to the T3 server is cut. The queue then reads the thread instead of trusting the exit code. A completed thread counts with its reply. A thread that is still open moves the ticket to `waiting` (`brief`: "the T3 CLI stopped waiting on it"), so no second attempt starts beside it and its branch stays. A reviewer follows its open thread until it ends. Only a failed or vanished thread, or one the queue cannot find, fails the attempt.
- A `t3` reviewer (`--review-harness t3`) runs in its own T3 worktree branched from the ticket branch. The queue removes that worktree after reading the verdict.

## Merge gate

Right after a push, GitHub has not attached the checks to the new head yet. The gate waits, without a review or a merge attempt, in these cases:

- The head has no check at all. After 10 minutes the gate goes on, so a repository without CI still merges.
- A check that the base branch requires (ruleset or branch protection) is not attached yet, even when other checks are green. This wait has no time limit.

When the base branch requires up-to-date PRs, every merge puts the other PRs behind. The gate then rebases one PR at a time:

- Only a reviewed PR is rebased. One that is up to date and waits for its checks or its merge has the turn. PRs that are only behind wait for it, for at most 45 minutes. A PR that conflicts does not wait, so its worker can resolve the conflict early.
- After a rebase the PR's own CI judges the new head. The queue runs no local checks and pushes with `--no-verify`, because the pre-push hook would test the same commit again.
- In a repository without CI (no check on the PR and none required) the queue runs the configured commands of the changed packages before it pushes. The loop goes on with other tickets meanwhile.

When GitHub refuses a merge, the gate reads the PR again. If checks are pending or missing by then, or the branch is behind, the ticket goes back to `pr_open` and costs no attempt. Only a refusal of a PR that still passes the gate counts as a failure.

## Merge train

With `queue.mergeTrain` in the configuration, for example `{ "branch": "chore/eng-9-merge-train", "reference": "Part of ENG-9", "maxPrs": 4 }`, the queue merges several PRs with one CI run:

1. As soon as two approved PRs with green CI are behind their base, it merges their heads, oldest first, into a new branch on top of the base and opens a PR for it. A PR that conflicts with the others stays out. Its own CI and review have to be green before; the train replaces neither.
2. While a train is on its way, no other PR merges or rebases. `brief` shows the train with its PR.
3. When its CI is green, the train merges with a merge commit, and all its tickets are merged.
4. When its CI fails, the queue re-runs the failed jobs once. If it fails again, the train is closed and its PRs try again in halves. A PR that is alone goes the normal way: rebase, CI, and back to its worker if that fails.
5. The queue also closes a train when the base moved, when one of its PRs changed, or when its checks take longer than 60 minutes. The PRs lose nothing by that.

A single ready PR takes the normal way too. Do not merge into the base branch by hand while a train is on its way.

## Review gate

A PR is reviewed as soon as its own CI is green, also while it is behind its base. Reviews hold no merge lock, so they run beside each other and beside merges. The approval belongs to that head. It moves to the new head only when the queue itself rebased the reviewed head and the PR's own diff, with its surrounding lines, stayed the same. Any other new head is reviewed again.

All reviewers in `queue.review.reviewers` start at the same time on the PR's head, and their verdicts are judged together: a question from any reviewer escalates, a failed reviewer fails the gate, and otherwise every finding goes into one fix round.

## Fix loop (`t3` harness)

When a reviewer requests changes, CI fails on the PR, or the queue's rebase onto the base branch conflicts, the ticket moves to `fixing` instead of costing a worker attempt:

1. The queue sends the findings to the worker thread that owns the ticket (`t3 thread send --wait`): each reviewer's findings, the failing CI checks with their job links, or the rebase conflict. The worker fixes them on the same branch and pushes. It opens no new PR.
2. The ticket returns to `pr_open`. Once CI is green again, only the reviewers that requested changes review the new head. A `t3` reviewer does it in its own thread, with its kept worktree moved to the new head. Reviewers that approved keep their approval.
3. Reviews, CI and rebases share one budget of `queue.review.maxFixRounds` rounds (default 3). When it is used up, or when the worker ends its reply with `REVIEW_FIX=DECLINED` because it disagrees with a finding, the ticket escalates to `needs-human` with its findings kept for `resume --fix`.
4. A worker also declines a CI failure that does not come from its PR, such as a network error or a flaky test. If it pushed nothing, the ticket returns to `pr_open` and the queue re-runs the failed jobs once for that head, after the CI run is complete. The ticket keeps this state, so a loop restart does not lose it. The ticket escalates as `review-fix-declined` when the head fails again after its re-run, when the failed check is not from GitHub Actions, or when GitHub refuses the re-run. The escalation names the reason.

`brief` shows the round as `fix round <n>/<max>`. Other worker harnesses keep the old behavior: a failure costs a worker attempt.

A `t3` reviewer settles its own thread when its verdict is written, so finished reviews leave the T3 sidebar. A re-review message brings the thread back until that review is done.

## How the loop runs

`start` without `--once` checks every `--poll-seconds` (default 30). Each cycle answers polled T3 threads, then dispatches merge gates, fix rounds and new workers as jobs and returns without waiting for them. A slow worker or reviewer therefore never holds up another ticket's merge. Merge gates still run one at a time. `start --once` keeps waiting for everything it started.

- Stop gracefully with `pause`: no new workers start, running ones finish, and their PRs still go through the merge gate. Then `resume`.
- An error in a cycle, such as a tracker that cannot be reached, does not end the loop. The loop logs `cycle failed` and tries again after `--poll-seconds`, then after twice as long each time, up to 5 minutes. A missing or rejected `LINEAR_API_KEY` at start ends it.
- Ctrl-C (or SIGTERM) stops the loop after the current cycle. Workers run in their own process group, so they keep running, and the loop waits for them before it exits.
- A loop that dies without that wait loses nothing on the `t3` harness. The queue stores each worker's thread id as soon as the thread exists, and the next `start` hands every started worker or fix round it does not run itself to the thread poller, which picks up the result when the thread finishes. Run one loop per repository at a time; `plan` and `brief` change no ticket, so they are safe beside a running loop.

## Operating rules

- Never merge PRs by hand during `/queue` — `scripts/cli.mjs` owns serial Merge-Level B/C integration behind its merge lock (including optional cross-provider review gates and the rebase order) while workers stay on Merge Level A.
- Before starting a continuous loop (`start` without `--once`), run `plan` first and report the active spec, selected frontier tickets, configured limits (`maxConcurrentSpecs` / `maxConcurrentTickets`), and merge level.
- When reporting `brief` or `status`, highlight merged PRs, any Level-A PRs waiting for manual merge, every `waiting` ticket with its T3 thread link, every `fixing` ticket with its fix round, and every `needs-human` ticket with its failed check, cause, PR URL, and log path.
