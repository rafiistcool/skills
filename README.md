# skills

My agent skills: my own, and ones picked from other people's collections. Each skill
is a folder `skills/<name>/` with a `SKILL.md`, the format Claude Code, Antigravity,
Codex and most other coding agents read.

## Install

**Claude Code**, as a plugin (skills are called `rafi:<name>`):

```
/plugin marketplace add rafiistcool/skills
/plugin install rafi@rafi-skills
```

**Any other agent**, with the [skills CLI](https://github.com/vercel-labs/skills),
which copies the skills into the folder your agent reads:

```
npx skills add rafiistcool/skills
```

**By hand**: clone the repo and link or copy the folders under `skills/` into your
agent's skills folder, e.g. `~/.gemini/config/skills/` for Antigravity.

## Releases

A release is a git tag `vX.Y.Z` that matches `version` in
`.claude-plugin/plugin.json`. Claude Code only updates an installed plugin when that
version changes.

## Skills from other people

A skill copied from someone else's collection keeps its license and names its source
in `skills/<name>/SOURCE.md`.
