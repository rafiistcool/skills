---
name: setup
description: Configure a target repository for rafistack by generating or updating .agents/toolkit.json, checking .gitignore, and proposing optional project hooks.
disable-model-invocation: true
---

# Setup

Configure the current repository for `rafistack`. Keep the run idempotent: preserve existing manual edits in `.agents/toolkit.json` and ask only for missing values.

The helper script lives at `scripts/setup-repo.mjs` next to this file. Resolve its absolute path from this skill's directory before running it.

## 1. Detect repository state

Run the detector against the target repository root:

```bash
node <setup-skill-dir>/scripts/setup-repo.mjs detect --repo <repo-root>
```

Inspect the JSON output:

- `stacks`, `packageManager`, `detectedCommands`, and `detectedLanguageChecks`
- `gitHooks` already configured in the repo
- `existingToolkit` (if `.agents/toolkit.json` already exists)
- `gitignoreHasLocal` (whether `.agents/toolkit.local.json` is ignored)
- `globalConfig` at `~/.config/rafistack/config.json` (user language, default runtime, model overrides)

If `existingToolkitError` or `localOverridesError` is non-null, report the JSON syntax error and fix it with the user before writing anything.

## 2. Ask only for missing decisions

Present a short summary of what `detect` found (detected commands, existing config, existing hooks). Ask the user only for values that are missing or that they want to change:

1. **Issue tracker:** provider (`linear` default, `github`, or `local`), team key (required for `linear`, e.g. `ENG`), and triage labels (defaults: `ready-for-agent`, `needs-human`).
2. **Queue defaults:**
   - Concurrent specs (`queue.maxConcurrentSpecs`, default `1`) and concurrent tickets (`queue.maxConcurrentTickets`, default `5`). Always show these defaults and let the user keep `1 / 5` or set custom limits.
   - Merge level (`B` default, `A` merge-ready only, or `C` minimal gate).
   - Primary runtime (`antigravity`, `claude`, or `codex`, defaulting to `globalConfig.defaultHarness` when set).
3. **Verification commands:** confirm or override detected `test`, `testFast`, `lint`, `typecheck`, and `build` commands, plus `checks.languageChecks`.

Keep existing non-empty fields from `existingToolkit` unless the user explicitly asks to change them.

## 3. Apply `.agents/toolkit.json` and `.gitignore`

Run `apply` with only the confirmed fields so existing custom settings are preserved:

```bash
node <setup-skill-dir>/scripts/setup-repo.mjs apply --repo <repo-root> --config-json '<json-patch>'
```

The script validates the full config, writes `.agents/toolkit.json` atomically, and adds `.agents/toolkit.local.json` to `.gitignore` if it is not already ignored.

## 4. Verify the effective config and commands

1. Run `effective` to confirm `.agents/toolkit.json`, optional `.agents/toolkit.local.json`, and `~/.config/rafistack/config.json` resolve cleanly:

```bash
node <setup-skill-dir>/scripts/setup-repo.mjs effective --repo <repo-root>
```

2. Run the configured fast verification command (or `test` / `lint` if fast) once if safe and non-destructive, and report the actual exit status.

## 5. Propose optional project hooks and global config

Do not install Git hooks or runtime hooks without explicit user approval.

- If `gitHooks` is empty and verification commands exist, propose a concise pre-push or pre-commit check (using Git hooks for portability across Antigravity, Claude Code, and Codex, or `.agents/hooks.json` when the user wants Antigravity-native hooks). Wait for approval before writing hook files.
- If `globalConfig` is missing, mention `~/.config/rafistack/config.json` as the optional place for machine-local preferences (`language`, `defaultHarness`, `modelOverrides`) and leave it untouched unless the user asks to create it.

## Done criteria

Report:

- Path and diff summary of `.agents/toolkit.json` (created, updated, or unchanged)
- Whether `.gitignore` was updated for `.agents/toolkit.local.json`
- Result of the `effective` config check and any verification command run
- Optional hook proposal (if any), clearly waiting for approval
