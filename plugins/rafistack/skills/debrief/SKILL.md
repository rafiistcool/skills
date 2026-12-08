---
name: debrief
description: Run an evidence-based post-spec or post-session debrief and turn verified friction into repo checks, hooks, or targeted skill edits.
disable-model-invocation: true
---

# Debrief

Turn real friction from completed specs, queue batches, or coding sessions into durable improvements. Apply the **principle-encode-lessons-in-structure** skill throughout.

The evidence collector lives at `scripts/collect-evidence.mjs` next to this file. Resolve its absolute path from this skill's directory before running it.

## 1. Collect verifiable evidence

Run the collector against the target repository:

```bash
node <debrief-skill-dir>/scripts/collect-evidence.mjs --repo <repo-root>
```

Pass `--since "<timespec>"` when scoping to a specific batch or day. If the user is debriefing an interactive session rather than a queue batch, also read the current session transcript (or the specific session path the user names).

## 2. Enforce the evidence rule

Every finding must cite at least one concrete artifact:

- A ticket ID with `needs_human`, retries (`attempt > 1`), or a recorded `lastFailedCheck` and log excerpt
- A revert or repeated fix-loop commit SHA in git history
- A concrete missing guardrail from `repo.guardrailGaps` (missing test command, missing hooks and CI, bloated root agent doc)
- A specific operator correction or repeated tool failure in the session transcript

Discard generic advice and unsupported guesses. If `hasEvidence` is `false` and the session transcript shows no real friction, report a clean run and stop.

## 3. Escalate at the highest lever that works

For each verified friction class, pick the **highest** lever that prevents it from recurring:

1. **Repo mechanics (default first choice):** architecture, types, linters whose error message names the fix, regression tests, missing commands in `.agents/toolkit.json`, or portable Git hooks (`pre-push` can run slow/full local checks to catch failures locally before CI) / CI jobs.
2. **Runtime automation:** lifecycle hooks (`.agents/hooks.json` on Antigravity, `.claude/settings.json` on Claude Code, `.codex/hooks.json` on Codex, or `~/.config/rafistack/config.json`) when the active runtime supports that event. Explicitly consider **end-of-turn `Stop` hooks** for heavier/slower local checks (clippy, builds, full test suites scoped to changed paths) whenever CI caught a failure that the faster, free local workstation can catch before pushing — reserve CI-only checks strictly for things impossible locally. When proposing a `Stop` hook, set a generous `timeout` (e.g. `300`–`600`s; Antigravity defaults to `30`s), skip when no files changed, and guard against retry loops (`continuationActive` / `stop_hook_active`). Pair with Level 1 Git `pre-push` hooks when the gate must also cover manual pushes or other runtimes.
3. **`rafistack` skills and playbooks:** targeted diffs in `rafistack` skills, playbooks, or `tools/queue`. When editing a vendored skill, flip `"modified": true` in `sources.json`.
4. **Prose rules (last resort):** at most 1 to 2 lines, only for irreducible judgment calls no check can catch. When a root doc (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`) is bloated, recommend running `/no-prose` instead of adding more prose.

Follow the **writing-for-agents** skill whenever proposing a change to a skill or root agent doc.

## 4. Present proposals by target and wait for approval

Do not apply changes until the user selects what to keep. Group every proposal into three clean buckets, ordered by impact within each bucket:

1. **Target repository** (code, types, linters, tests, `.agents/toolkit.json`, Git hooks, CI)
2. **Runtime / machine-local config** (lifecycle hooks, `~/.config/rafistack/config.json`)
3. **`rafistack` plugin** (skills, playbooks, `tools/queue`, `sources.json`)

For each item state:
- **Evidence:** exact ticket ID, commit SHA, failed check, or transcript turn
- **Lever:** Level 1, 2, 3, or 4 (and why a higher lever does not fit if Level 3 or 4)
- **Concrete change:** the exact file and check or edit to make

After the user picks items to apply, implement them and prove every new check fails on the observed mistake or passes on the real artifact.
