# Rafi Stack (`rafistack`)

Multi-harness agent plugin bundling the vendored [`pstack-claude`](https://github.com/michael-denyer/pstack-claude) execution stack, selected planning skills from [`mattpocock/skills`](https://github.com/mattpocock/skills), and autonomous orchestration tooling for **Antigravity**, **Claude Code**, and **Codex**.

See [docs/workflows.md](docs/workflows.md) for a guide on when to use each skill and end-to-end example workflows, [docs/runtime-notes.md](docs/runtime-notes.md) for verified Antigravity/Claude/Codex behavior, [SPEC.md](SPEC.md) for the full architecture and roadmap, and [sources.json](sources.json) for per-skill upstream provenance and modification status.

## Repository Layout

```text
rafistack/
├── plugins/rafistack/
│   ├── skills/                  # Flat Agent Skills tree (pstack + Matt Pocock + rafistack)
│   ├── agents/                  # Subagent definitions (Claude Code)
│   ├── hooks/                   # Harness SessionStart & guardrail hooks
│   ├── hooks.json               # Antigravity root hook config
│   ├── models.json              # Role-to-model mapping
│   ├── .antigravity-plugin/     # Antigravity plugin manifest
│   ├── .claude-plugin/          # Claude Code plugin manifest
│   └── .codex-plugin/           # Codex plugin manifest
├── .claude-plugin/              # Claude Code marketplace manifest
├── .agents/plugins/             # Codex marketplace manifest
├── installer/                   # Per-harness installer CLI (agy, claude, codex)
├── tools/                       # Build-check, skill link validator, upstream tools
├── sources.json                 # Upstream repo, pinned commit, modified flag per skill
└── LICENSE* / NOTICE*.md        # MIT licenses and upstream attributions
```

## Validate & Build Check

Requires Node.js >= 20 (zero external dependencies):

```bash
node tools/build-check.mjs
```

This validates:
- Version parity across `VERSION` and all harness/marketplace/installer manifests
- Required MIT license and attribution files
- All skill frontmatter contracts (`name`, `description`, `principle-*` policies)
- Local markdown links and prose path containment (`tools/validate-skills.mjs`)
- 1:1 provenance tracking between `plugins/rafistack/skills/` and `sources.json`
- Antigravity bundle staging and `agy plugin validate --strict` (when `agy` is on `PATH`)

## Install per Harness

Install individually per harness using the repository installer (dry-run supported):

```bash
# Inspect detected harnesses
node installer/bin/rafistack-install.mjs --list

# Antigravity (stages plugin excluding agents/ and non-agy hook files, runs agy plugin install, and links plugins into T3 Code isolated Antigravity profiles if present)
node installer/bin/rafistack-install.mjs --only agy

# Claude Code
node installer/bin/rafistack-install.mjs --only claude

# Codex
node installer/bin/rafistack-install.mjs --only codex
```

Pass `--dry-run` to preview the exact steps without changing anything on disk. Set `RAFISTACK_REPO=rafiistcool/skills` to point Claude Code or Codex at the remote repository instead of this local checkout.

## Licensing & Attribution

- Rafi Stack additions are MIT-licensed ([LICENSE](LICENSE), Copyright (c) 2026 Rafael Till).
- Upstream MIT licenses and copyright notices are preserved verbatim in [LICENSE-PSTACK](LICENSE-PSTACK), [LICENSE-PSTACK-CLAUDE](LICENSE-PSTACK-CLAUDE), [LICENSE-MATT-POCOCK](LICENSE-MATT-POCOCK), [LICENSE-cursor-team-kit](LICENSE-cursor-team-kit), [LICENSE-thermos](LICENSE-thermos), [NOTICE.md](NOTICE.md), and [NOTICE-skills.md](NOTICE-skills.md).
