# rafistack

Multi-harness plugin repository (`rafistack` / **Rafi Stack**) targeting **Antigravity**, **Claude Code**, and **Codex**.

## Layout

- `plugins/rafistack/skills/<name>/SKILL.md` — flat skills directory (required because `pstack` skills cross-reference each other via relative paths).
- `plugins/rafistack/agents/` — subagent definitions for Claude Code (excluded from Antigravity installs by `installer/lib/harnesses.mjs` to avoid Antigravity's 4x quota rate on plugin agents).
- `plugins/rafistack/hooks/` and `plugins/rafistack/hooks.json` — `SessionStart` routing hooks for Antigravity, Claude Code, and Codex.
- `sources.json` — tracks every skill's upstream repository, pinned commit hash, and `modified` boolean (`false` while unmodified from upstream, `true` once customized).
- `tools/build-check.mjs` — zero-dependency Node (>= 20) validator for manifests, versions, licenses, `sources.json`, skill links, prose paths, and Antigravity strict validation.
- `installer/bin/rafistack-install.mjs` — per-harness installer (`--only agy`, `--only claude`, `--only codex`, `--dry-run`).

## Checks

Run before committing any change:

```bash
node tools/build-check.mjs
```

When bumping `VERSION`, sync all manifests with:

```bash
node tools/build-check.mjs --stamp-versions
```

## Rules

- Keep all skill texts, playbooks, scripts, and repository documentation in **English** (except `SPEC.md`, which is maintained in German as written).
- When modifying any vendored skill under `plugins/rafistack/skills/`, flip `"modified": true` for that skill in `sources.json`.
- Never remove or alter upstream MIT license/notice files (`LICENSE-PSTACK`, `LICENSE-PSTACK-CLAUDE`, `LICENSE-MATT-POCOCK`, `LICENSE-cursor-team-kit`, `LICENSE-thermos`, `NOTICE.md`, `NOTICE-skills.md`).
- Forgejo (`origin`) is the canonical source; `github.com/rafiistcool/skills` is a push mirror. Never push directly to GitHub.
