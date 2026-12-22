---
name: setup
description: Configure a target repository, machine-local model/review preferences, and native pstack-models.md override sheets for rafistack (.agents/toolkit.json, .agents/toolkit.local.json, ~/.config/rafistack/config.json, .gitignore, and optional hooks).
disable-model-invocation: true
---

# Setup

Configure the current repository and your model, provider, and review preferences for `rafistack`. Keep every run idempotent: preserve existing manual edits, show detected defaults, and ask only for missing or requested choices.

The helper script lives at `scripts/setup-repo.mjs` next to this file. Resolve its absolute path from this skill's directory before running it.

## 1. Detect repository and machine state

Run the detector against the target repository root:

```bash
node <setup-skill-dir>/scripts/setup-repo.mjs detect --repo <repo-root>
```

Inspect the JSON output:

- `isMonorepo`, `stacks`, `packageManager`, `detectedCommands`, `detectedPackages` (each subfolder with its own `path`, `stacks`, `commands`, and `languageChecks`), and `detectedLanguageChecks`
- `git` (`currentBranch`, `defaultBranch`, `remoteBranches`)
- `installedHarnesses` (`antigravity`, `claude`, `codex`) and `pstackSheets`
- `pstackDefaults` (canonical `pstack` role tiers from `models.json` and cross-provider review recommendations annotated with each provider's `installed` status)
- `gitHooks` already configured in the repo
- `existingToolkit` (`.agents/toolkit.json`), `localOverrides` (`.agents/toolkit.local.json`), `gitignoreHasLocal`, and `globalConfig` (`~/.config/rafistack/config.json`)

If `existingToolkitError`, `localOverridesError`, or `globalConfigError` is non-null, report the JSON syntax error and fix it with the user before writing anything.

Also inspect the repository's `AGENTS.md` / `CLAUDE.md` / CI workflows if present so you catch custom scripts, non-`main` integration branches, or environment prerequisites (such as Docker, Postgres, Redis, or native libraries) that `detect` cannot infer from manifests alone.

## 2. Walk through all setup decisions

Present a compact summary of what `detect` found, then walk through both **project settings** (shared in Git) and **provider, model, and review settings** (machine-local by default so developers can freely switch providers and models in the same repo). Keep existing non-empty values as pre-selected defaults.

### A. Project settings (saved to `.agents/toolkit.json`)

1. **Issue tracker:** provider (`linear` default, `github`, or `local`), team key (required for `linear`), and triage labels (`ready-for-agent`, `needs-human`).
2. **Base branch (`queue.baseBranch`):** confirm the integration branch for worktrees, PRs, and rebases. Leave `""` to auto-detect `origin/HEAD`, or set explicitly (for example `"v0.17"`) when active development targets a release or dev branch instead of `main`.
3. **Branch names and PR reference (`queue.branch`, `queue.prReference`):** read the repository's branch and PR rules (AGENTS.md, CONTRIBUTING, CI checks on head refs) and match them. `queue.branch.template` takes `{type}`, `{id}` (lowercased ticket id) and `{slug}` (title words, at most 40 characters); the default `rafistack/{id}` fits repos without rules. `queue.branch.types` maps tracker labels to `{type}` in order, the first label the ticket carries wins, else `defaultType`. `queue.prReference` (for example `"Fixes {id}"`) is a line the worker must put in the PR description; leave `""` when nothing is required.
4. **Queue limits & merge level:**
   - `queue.maxConcurrentSpecs` (default `1`) and `queue.maxConcurrentTickets` (default `5`). Always show these defaults and let the user keep `1 / 5` or customize them.
   - `queue.mergeTrain` (off when absent): merges up to `maxPrs` (default 4) approved PRs together, with one CI run. Suggest it when the base branch requires up-to-date PRs, CI takes minutes, and the repository allows merge commits. `branch` is the start of the train branch's name and `reference` a line for its PR description; both must pass the repository's PR rules.
   - `queue.defaultMergeLevel` (`B` default: auto-merge after green CI + review gate + clean rebase; `A`: ready PR, manual merge; `C`: auto-merge after basic checks without review gate).
5. **Verification commands (single-repo vs. monorepo):**
   - Local workstations are typically faster than CI and free, so keep every locally runnable check — including slower checks like `cargo clippy`, full test suites, builds, or local Docker-backed tests when available — in local verification to catch failures before CI. Reserve `ciOnly` strictly for checks that genuinely cannot run locally (missing secrets, CI-only hardware, or unavailable external services); record per-machine differences in `.agents/toolkit.local.json`.
   - **Single-package repo:** confirm `commands` (`lint`, `typecheck`, `testFast`, `test`, `build`), `commands.ciOnly` (environment-impossible locally only), and `checks.languageChecks`.
   - **Monorepo (`detectedPackages` non-empty):** configure `packages.<name>` for each subfolder (`path`, `commands`, `languageChecks`). Ask for each subfolder:
     - Which commands run locally (including slow clippy/build/test checks) vs. are genuinely impossible locally and belong in `ciOnly` (e.g. backend integration tests needing services unavailable on this machine)?
     - Should any subfolder be marked with `skip: "<reason>"` (e.g. a desktop package needing prebuilt native libraries)?
     - Avoid duplicating `testFast` and `test` inside a single root `&&` command when `packages` can scope checks by changed path.
6. **Repo-level provider policy:** keep `queue.harness: ""` and `queue.model: ""` in `.agents/toolkit.json` by default so anyone working in the repo can switch freely between Antigravity (e.g. Neon), Claude Code (e.g. Opus/Fable), and Codex. Set them in `.agents/toolkit.json` only if the user explicitly wants a team-wide default.

### B. Provider, model, and review setup (machine-local or repo-local)

Ask the user for their full model and review setup. Pre-fill from `globalConfig` when it exists, and ask whether to save globally to `~/.config/rafistack/config.json`, locally for this repo in `.agents/toolkit.local.json`, or both.

- **Show `pstack` defaults first (`pstackDefaults`), regardless of installed CLIs.** Present the per-role tier split from `models.json` (worker, flagship, and strongest judgment) and the recommended cross-provider setup across `claude`, `antigravity`, and `codex`. Mark each provider `[installed]` or `[not installed]`, and include `pstackDefaults.recommendedCrossProvider.why` so users with only one CLI see why installing a second provider may be worthwhile for reviews and `/arena` cross-judging.
- **Save only available providers and models.** Never write an uninstalled provider or an unavailable model slug into `~/.config/rafistack/config.json` or `pstack-models.md`. When a recommended provider is not installed, offer the strongest fallback on the installed providers right now (for example, Claude-only `pstack` defaults with `sonnet` for `feature`, `opus` for `bugFix` and standard reviews, `fable` for `judgment`, and the multi-tier panel `opus, fable, sonnet, haiku`). Note that the user can rerun `/setup` after installing another CLI.

1. **Output language:** `en`, `de`, or another locale.
2. **Default worker provider, model, and effort:**
   - Which installed harness (`installedHarnesses`) should run by default (`claude`, `antigravity`, or `codex`)?
   - Default model and reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`, or runtime default), reminding the user that they can still override any queue run via `--harness`, `--model`, and `--effort` or switch freely per T3 Code thread.
   - When the user works in T3 Code and wants queue workers in the T3 sidebar, offer `queue.harness: "t3"` in `.agents/toolkit.local.json` with `queue.model` as `<provider>/<model>` (for example `claudeAgent/claude-opus-5-5`) or empty for the T3 project default. `t3` is valid only for the queue and its review gate, never for `defaultHarness` or `roles`.
3. **Per-role model assignments (`roles`):** start from `pstackDefaults` when `globalConfig.roles` has no saved values yet (mapped onto installed providers only), and ask which provider, model, and effort to use for each work class:
   - `feature` (standard feature and refactoring work, defaulting to the worker tier such as `sonnet`)
   - `bugFix` (debugging and root-cause fixes, defaulting to the flagship tier such as `opus`)
   - `judgment` (architecture, specs, and high-stakes judgment, defaulting to the strongest tier such as `fable`)
   - `quick` (small mechanical edits or fast iterations)
4. **Review strategy (`reviews`):** start from `pstackDefaults.recommendedCrossProvider` when `globalConfig.reviews` has no saved values yet, falling back to the installed providers when only one CLI is available.
   - Ask whether reviews should run on **one model**, a **cross-provider pair** (for example, Claude Opus and Antigravity Gemini 4 Neon), or a **multi-model panel** (for example, `opus, fable, sonnet, haiku` on Claude, or a cross-family panel when multiple providers are installed).
   - Confirm the concrete `{ harness, model, effort }` list for each review workflow:
     - **Queue PR review gate (`reviews.queueGate`):** enabled or disabled before Merge Level B, and which reviewers run on opened PRs (for example, Antigravity reviews Claude PRs or vice versa).
     - **Adversarial review (`/interrogate`):** single reviewer or multi-model panel.
     - **Double branch audit (`/thermos`):** bug and security plus code-quality reviewer models (same provider or cross-provider).
     - **Design bakeoff (`/arena`):** candidate models and cross-family judge.
5. **Session routing hook (`sessionHook`).** Ask whether to keep the `SessionStart` routing hook `on` (default) or turn it `off`. Explain that `apply-global` writes and wires the native `pstack-models.md` override sheets directly from the choices above, so no separate `/setup-pstack` run is needed. Claude Code writes `~/.claude/pstack-models.md` and appends `@~/.claude/pstack-models.md` to `~/.claude/CLAUDE.md`. Antigravity writes `~/.gemini/config/pstack-models.md`, and Codex writes `~/.codex/pstack-models.md`.

## 3. Apply configuration files atomically

Apply each confirmed layer with `setup-repo.mjs`:

1. **Project toolkit (`.agents/toolkit.json` + `.gitignore`):**
   ```bash
   node <setup-skill-dir>/scripts/setup-repo.mjs apply --repo <repo-root> --config-json '<project-patch>'
   ```
2. **Global user preferences (`~/.config/rafistack/config.json`) and native `pstack-models.md` sheets, when confirmed:**
   ```bash
   node <setup-skill-dir>/scripts/setup-repo.mjs apply-global --config-json '<global-patch>'
   ```
   `apply-global` syncs the native `pstack-models.md` override sheets and the Claude Code `@`-include automatically. Pass `--no-sync-pstack` to skip sheet syncing, or `--runtimes <csv>` to limit runtimes. If `config.json` already exists unchanged and only the sheets need syncing, run `sync-pstack`:
   ```bash
   node <setup-skill-dir>/scripts/setup-repo.mjs sync-pstack
   ```
   When a runtime result returns `status: "blocked"` (for example, Antigravity blocking writes to `~/.gemini/config/pstack-models.md`), print the exact `path` and generated `content` so the user can save the file directly.
3. **Repo-local overrides (`.agents/toolkit.local.json`), only when the user wants a per-repo override:**
   ```bash
   node <setup-skill-dir>/scripts/setup-repo.mjs apply-local --repo <repo-root> --config-json '<local-patch>'
   ```

## 4. Verify effective config and local checks

1. Run `effective` to confirm global, project, and local layers resolve cleanly without validation errors:

```bash
node <setup-skill-dir>/scripts/setup-repo.mjs effective --repo <repo-root>
```

2. Run safe, locally runnable verification commands (including slower checks such as clippy, builds, or full tests; skip only `ciOnly` commands and `skip` packages) and report the actual exit status.

## 5. Propose optional project hooks

Do not install Git hooks or runtime hooks without explicit user approval.

- Propose local hook gates that catch as many failures locally as possible before CI (keeping only genuine `ciOnly` checks in CI):
  - **End-of-turn `Stop` hooks** (`.agents/hooks.json` on Antigravity, `.claude/settings.json` on Claude Code, `.codex/hooks.json` on Codex): explicitly include heavier/slower local checks (clippy, typecheck, full tests, builds, scoped to changed files/packages). Set an explicit generous `timeout` (e.g. `300`–`600`s, because Antigravity defaults to `30`s), skip cleanly when no files changed, and guard against retry loops (`continuationActive` on Antigravity; `stop_hook_active` on Claude Code/Codex).
  - **Git hooks** (portable across all runtimes and human pushes, if `gitHooks` is empty or incomplete): keep `pre-commit` fast (format/quick lint) and let `pre-push` run the full local verification suite — including slower checks — before code reaches CI.

## Done criteria

Report:

- Path and summary of `.agents/toolkit.json` (including `baseBranch` and `packages` if configured)
- Whether `~/.config/rafistack/config.json` and/or `.agents/toolkit.local.json` were created or updated, with the active worker and review model mapping
- Synced `pstack-models.md` sheet paths and statuses, including whether `@~/.claude/pstack-models.md` was added to `~/.claude/CLAUDE.md` and any blocked protected path with its generated content
- Whether `.gitignore` was updated for `.agents/toolkit.local.json`
- Result of `effective` and every local verification command actually executed (plus which checks were marked `ciOnly` or `skip`)
- Optional hook proposals (end-of-turn `Stop` hooks and/or Git `pre-commit` / `pre-push` hooks), clearly waiting for approval
