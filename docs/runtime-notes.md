# Runtime notes

Verified behavior for Antigravity (`agy`), Claude Code (`claude`), and Codex (`codex`) under T3 Code. Each entry records commands and paths observed on this machine and feeds the design of `/setup` and `tools/queue`.

## Plugin discovery and T3 Code isolation

| Runtime | Install path | T3 Code isolation | Notes |
| --- | --- | --- | --- |
| Antigravity (`agy`) | `~/.gemini/config/plugins/rafistack` | Uses a per-provider `GEMINI_HOME` under `~/.t3/userdata/providers/antigravity/<hash>` | T3 Code symlinks `config/skills` and `config/mcp_config.json` into `~/.gemini/config`, not `config/plugins`. `installer/bin/rafistack-install.mjs --only agy` symlinks `<isolated>/config/plugins` to `~/.gemini/config/plugins` (or `plugins/rafistack` when `plugins/` already exists as a directory). |
| Claude Code (`claude`) | `~/.claude` (`rafistack@rafistack`, scope `user`) | None | Local checkout installs load in place from `plugins/rafistack`. Remote installs use `RAFISTACK_REPO=rafiistcool/skills` or `claude plugin marketplace add rafiistcool/skills`. |
| Codex (`codex`) | `$CODEX_HOME` (`rafistack@rafistack`) | None | Installs via `codex plugin marketplace add` and `codex plugin add rafistack@rafistack`. |

## Skill inventory and context loading

Measured with `node tools/build-check.mjs` and verified inside a live T3 Code Antigravity subagent:

- Total skills before adding `setup`, `queue`, and `debrief`: 77.
- Public model-invoked skills: 47 (9,824 description characters excluding principles, 14,187 total).
- Principle skills (`user-invocable: false`): 24.
- Manual-only skills (`disable-model-invocation: true`): 6 (`grill-me`, `handoff`, `improve-codebase-architecture`, `retro`, `to-spec`, `to-tickets`). Antigravity excludes all 6 from the model `<skills>` catalog until explicitly invoked.
- `grill-me/SKILL.md` delegates directly to `grilling`, so `grilling` remains required.

## Lifecycle hooks

- **Antigravity:** Reads `hooks.json` at the plugin root (or `.agents/hooks.json` in a workspace). Supports `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, and `Stop`. Only synchronous `type: "command"` handlers exist, with a default `timeout` of `30`s (set `"timeout": 300`–`600` for slow end-of-turn `Stop` checks). Hooks fail open on error; a `PreToolUse` hook blocks a tool call by exiting 0 and printing `{"decision": "deny", "reason": "..."}`, and a `Stop` hook blocks stop with `{"decision": "continue", "reason": "..."}` (check `continuationActive` to avoid loops). Verified `SessionStart` (`rafistack-routing`) fires in T3 Code once `config/plugins` is linked.
- **Claude Code:** Reads `hooks/hooks.json` from the plugin and user or project settings (`.claude/settings.json`). Supports `SessionStart`, `PreToolUse`, `PostToolUse`, and `Stop` (default timeout `600`s; blocks stop with `{"decision": "block", "reason": "..."}`; check `stop_hook_active`).
- **Codex:** Ships `SessionStart` in `hooks/codex-hooks.json` and supports project-level `Stop` hooks in `.codex/hooks.json` (blocks stop with `{"decision": "block", "reason": "..."}`; check `stop_hook_active`).
- **Local-first hooks rule for `/setup` and `/debrief`:** Slow locally runnable checks (clippy, builds, full tests) belong in end-of-turn `Stop` hooks and Git `pre-push` hooks so local hardware catches failures before CI; reserve `ciOnly` strictly for checks that cannot run locally. Keep `.agents/toolkit.json` commands and Git `pre-push` hooks as the portable baseline across all three runtimes.

## Worktrees under T3 Code, `pstack`, and `tools/queue`

`pstack` playbooks (`feature.md`, `opening-a-pr.md`) assume a worker can run `git worktree add` for child agents. T3 Code forbids shell-created worktrees for children because they do not bind to T3 Code threads or delegates. Follow these rules instead:

1. **Interactive T3 Code sessions (native Antigravity subagents):** Pass `Workspace: "share"` or `Workspace: "branch"` to `invoke_subagent` when a writing subagent needs isolation. Do not run `git worktree add` for it.
2. **Interactive T3 Code sessions (cross-provider or worktree delegates):** Call `delegate_task` with `isolation: "worktree"`.
3. **Interactive T3 Code top-level threads:** Set `workspaceStrategy` on thread launch rather than creating a worktree in the shell.
4. **Autonomous `tools/queue` runs:** `tools/queue` runs outside interactive T3 Code threads. It creates and removes one dedicated Git worktree and branch per Linear issue, starts one fresh headless worker in that directory at Merge Level A (ready PR, no nested worktrees), and merges ready PRs serially at Merge Level B or C.

## Headless CLI invocation for `tools/queue`

Verified from `agy --help`, `claude --help`, and `codex exec --help`:

- **Antigravity:** `agy -p <prompt> --mode auto --output-format json --dangerously-skip-permissions` (optional: `--model <model>`, `--effort <level>`, `--print-timeout <duration>`).
- **Claude Code:** `claude -p <prompt> --output-format json --no-session-persistence --dangerously-skip-permissions` (optional: `--model <model>`, `--effort <level>`, `--permission-mode`).
- **Codex:** `codex exec -C <workdir> --json --ephemeral --sandbox workspace-write --approve-for-me` (optional: `-m <model>`, `-c model_reasoning_effort=<level>`, `-o <output-file>`).

## Cross-provider reviews and monorepo verification

- **Machine-local model and review routing (`~/.config/rafistack/config.json`):** Stores `defaultHarness`, `defaultModel`, `defaultEffort`, `roles`, and `reviews` (`interrogate`, `thermos`, `arena`, and `queueGate`). Committed `.agents/toolkit.json` keeps `queue.harness` empty by default so developers can freely switch providers and models per thread or per queue run (`--harness`, `--model`, `--effort`, `--review-harness`, `--review-model`). Running `setup-repo.mjs apply-global` or `setup-repo.mjs sync-pstack` automatically generates native `pstack-models.md` sheets for Claude Code, Antigravity, and Codex and wires the `@`-include into `~/.claude/CLAUDE.md`, so users do not need a separate `/setup-pstack` run.
- **Interactive T3 Code sessions:** `/interrogate`, `/thermos`, and `/arena` read `~/.config/rafistack/config.json` and dispatch cross-provider seats via `delegate_task` (`orchestrator_capabilities` once first) when a seat targets another provider.
- **Monorepo packages and `baseBranch`:** `.agents/toolkit.json` supports `queue.baseBranch` (for non-`main` integration lines) and path-scoped `packages` with `ciOnly` and `skip`, so workers and `merger.mjs` run only locally runnable checks for modified subfolders.
