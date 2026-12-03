# skills

My agent skills, public. One repo serves every agent: Claude Code installs it as the
plugin `rafi` from the marketplace `rafi-skills` (through my claude.ai account, so
cloud sessions get it too); Antigravity gets each folder under `skills/` linked into
`~/.gemini/config/skills` by `~/claude-setup/update.sh`.

## Layout

- `skills/<name>/SKILL.md` is a skill. Frontmatter needs `name` (same as the folder,
  lowercase with hyphens) and `description` (what it does and when to use it).
  Longer material goes into files next to it that `SKILL.md` links to.
- Write skills so they work in every agent: no Claude-only tool names or plugin
  features without saying what to do elsewhere.
- A skill copied from someone else gets a `SOURCE.md` in its folder (repo, commit,
  license, what I changed), and the license text if theirs asks for it.

## Checks

- `claude plugin validate .`
- Try a skill before pushing: `claude --plugin-dir .` loads this checkout as the
  plugin. Antigravity reads the linked folders directly, so it sees edits at once.

## Releases

Claude Code only updates an installed plugin when `version` in
`.claude-plugin/plugin.json` changes. To release: bump it, commit, tag `vX.Y.Z`, push
with `--tags`.

## Gotchas

- Forgejo is the source; `github.com/rafiistcool/skills` is a push mirror and what
  other people and my claude.ai account install from. Never push to GitHub.
- A new folder under `skills/` only reaches Antigravity after `update.sh` ran.
