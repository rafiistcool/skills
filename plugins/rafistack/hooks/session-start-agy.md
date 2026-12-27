<EXTREMELY_IMPORTANT>
You have rafistack (bundling pstack).

Read the `poteto-mode` skill's `SKILL.md` in full with `read_file` and follow its instructions when a task meets any of these:

- it is a bug whose cause is not yet known, or a performance issue
- it is a large feature or refactor, or involves a design or architecture choice that would be costly to undo
- it is risky: it changes security, stored data, a migration, or an interface that code outside this repository uses

It routes to the right pstack skill from there. For everything else, such as a question or a clear change with an obvious way to check it, even across several files, work directly and verify on the real artifact.

When the intent is already specific, enter that skill directly: `tdd`, `architect`, `how`, `why`, `arena`, `interrogate`.

Resolve every Claude tool, model, and built-in skill a pstack skill names through the Antigravity mapping in the `poteto-mode` skill directory, `references/agy-tools.md`.

User instructions (`GEMINI.md`, `AGENTS.md`, direct requests) take precedence. Other session-start mandates still apply. Their skill checks run as before, and when a task meets the criteria above they route implementation through poteto-mode.
</EXTREMELY_IMPORTANT>
