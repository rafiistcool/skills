---
name: setup
description: Configure a target repository and machine-local model/review preferences for rafistack (.agents/toolkit.json, .agents/toolkit.local.json, ~/.config/rafistack/config.json, .gitignore, and optional hooks).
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
- `gitHooks` already configured in the repo
- `existingToolkit` (`.agents/toolkit.json`), `localOverrides` (`.agents/toolkit.local.json`), `gitignoreHasLocal`, and `globalConfig` (`~/.config/rafistack/config.json`)

If `existingToolkitError`, `localOverridesError`, or `globalConfigError` is non-null, report the JSON syntax error and fix it with the user before writing anything.

Also inspect the repository's `AGENTS.md` / `CLAUDE.md` / CI workflows if present so you catch custom scripts, non-`main` integration branches, or environment prerequisites (such as Docker, Postgres, Redis, or native libraries) that `detect` cannot infer from manifests alone.

## 2. Walk through all setup decisions

Present a compact summary of what `detect` found, then walk through both **project settings** (shared in Git) and **provider, model, and review settings** (machine-local by default so developers can freely switch providers and models in the same repo). Keep existing non-empty values as pre-selected defaults.

### A. Project settings (saved to `.agents/toolkit.json`)

1. **Issue tracker:** provider (`linear` default, `github`, or `local`), team key (required for `linear`), and triage labels (`ready-for-agent`, `needs-human`).
2. **Base branch (`queue.baseBranch`):** confirm the integration branch for worktrees, PRs, and rebases. Leave `""` to auto-detect `origin/HEAD`, or set explicitly (for example `"v0.17"`) when active development targets a release or dev branch instead of `main`.
3. **Queue limits & merge level:**
   - `queue.maxConcurrentSpecs` (default `1`) and `queue.maxConcurrentTickets` (default `5`). Always show these defaults and let the user keep `1 / 5` or customize them.
   - `queue.defaultMergeLevel` (`B` default: auto-merge after green CI + review gate + clean rebase; `A`: ready PR, manual merge; `C`: auto-merge after basic checks without review gate).
4. **Verification commands (single-repo vs. monorepo):**
   - **Single-package repo:** confirm `commands` (`lint`, `typecheck`, `testFast`, `test`, `build`), `commands.ciOnly` (keys that require CI-only services and must be skipped locally), and `checks.languageChecks`.
   - **Monorepo (`detectedPackages` non-empty):** configure `packages.<name>` for each subfolder (`path`, `commands`, `languageChecks`). Ask for each subfolder:
     - Which commands run locally vs. belong in `ciOnly` (e.g. backend integration tests needing Postgres/Redis/MinIO)?
     - Should any subfolder be marked with `skip: "<reason>"` (e.g. a desktop package needing prebuilt native libraries)?
     - Avoid duplicating `testFast` and `test` inside a single root `&&` command when `packages` can scope checks by changed path.
5. **Repo-level provider policy:** keep `queue.harness: ""` and `queue.model: ""` in `.agents/toolkit.json` by default so anyone working in the repo can switch freely between Antigravity (e.g. Neon), Claude Code (e.g. Opus/Fable), and Codex. Set them in `.agents/toolkit.json` only if the user explicitly wants a team-wide default.

### B. Provider, model, and review setup (machine-local or repo-local)

Ask the user for their full model and review setup (pre-filling from `globalConfig` if it already exists, and asking whether to save globally to `~/.config/rafistack/config.json`, locally for this repo in `.agents/toolkit.local.json`, or both):

1. **Output language:** `en`, `de`, or another locale.
2. **Default worker provider, model, and effort:**
   - Which installed harness (`installedHarnesses`) should run by default (`claude`, `antigravity`, or `codex`)?
   - Default model and reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`, or runtime default), reminding the user that they can still override any queue run via `--harness`, `--model`, and `--effort` or switch freely per T3 Code thread.
3. **Per-role model assignments (`roles`):** ask which provider/model/effort they want for each work class (or keep defaults):
   - `feature` (standard feature & refactoring work)
   - `bugFix` (debugging & root-cause fixes)
   - `judgment` (architecture, specs, high-stakes judgment)
   - `quick` (small mechanical edits or fast iterations)
4. **Review strategy — single model, cross-provider, or multi-model panel (`reviews`):**
   - Ask whether reviews should run on **one model**, a **cross-provider pair** (e.g. Claude Opus + Antigravity Gemini 4 Neon), or a **multi-model panel** (e.g. Opus + Fable + Neon).
   - Confirm the concrete `{ harness, model, effort }` list for each review workflow:
     - **Queue PR review gate (`reviews.queueGate`):** enabled or disabled before Merge Level B, and which reviewer(s) run on opened PRs (for example, Antigravity reviews Claude PRs or vice versa).
     - **Adversarial review (`/interrogate`):** single reviewer or multi-model panel.
     - **Double branch audit (`/thermos`):** bug/security + code-quality reviewer models (same provider or cross-provider).
     - **Design bakeoff (`/arena`):** candidate models and cross-family judge.
5. **Runtime `pstack-models.md` sheets (optional):** if the user also wants native per-role subagent overrides synced for Claude Code (`~/.claude/pstack-models.md`) or Antigravity (`~/.gemini/config/pstack-models.md`), offer to run or mirror `/setup-pstack` right after saving `config.json`.

## 3. Apply configuration files atomically

Apply each confirmed layer with `setup-repo.mjs`:

1. **Project toolkit (`.agents/toolkit.json` + `.gitignore`):**
   ```bash
   node <setup-skill-dir>/scripts/setup-repo.mjs apply --repo <repo-root> --config-json '<project-patch>'
   ```
2. **Global user preferences (`~/.config/rafistack/config.json`), when confirmed:**
   ```bash
   node <setup-skill-dir>/scripts/setup-repo.mjs apply-global --config-json '<global-patch>'
   ```
3. **Repo-local overrides (`.agents/toolkit.local.json`), only when the user wants a per-repo override:**
   ```bash
   node <setup-skill-dir>/scripts/setup-repo.mjs apply-local --repo <repo-root> --config-json '<local-patch>'
   ```

## 4. Verify effective config and local checks

1. Run `effective` to confirm global, project, and local layers resolve cleanly without validation errors:

```bash
node <setup-skill-dir>/scripts/setup-repo.mjs effective --repo <repo-root>
```

2. Run only safe, fast, locally runnable verification commands (skip `ciOnly` commands and `skip` packages) and report the actual exit status.

## 5. Propose optional project hooks

Do not install Git hooks or runtime hooks without explicit user approval.

- If `gitHooks` is empty and fast local checks exist, propose a concise pre-push or pre-commit hook (using Git hooks for portability across Antigravity, Claude Code, and Codex, or `.agents/hooks.json` when the user wants Antigravity-native hooks). Keep slow or `ciOnly` checks in CI.

## Done criteria

Report:

- Path and summary of `.agents/toolkit.json` (including `baseBranch` and `packages` if configured)
- Whether `~/.config/rafistack/config.json` and/or `.agents/toolkit.local.json` were created or updated, with the active worker and review model mapping
- Whether `.gitignore` was updated for `.agents/toolkit.local.json`
- Result of `effective` and every local verification command actually executed (plus which checks were marked `ciOnly` or `skip`)
- Optional hook proposal (if any), clearly waiting for approval
