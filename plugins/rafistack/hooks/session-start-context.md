<EXTREMELY_IMPORTANT>
You have rafistack (bundling pstack).

Invoke the `rafistack:poteto-mode` skill and follow its instructions when a task meets any of these:

- it is a bug whose cause is not yet known, or a performance issue
- it is a large feature or refactor, or involves a design or architecture choice that would be costly to undo
- it is risky: it changes security, stored data, a migration, or an interface that code outside this repository uses

It routes to the right pstack skill from there. For everything else, such as a question or a clear change with an obvious way to check it, even across several files, work directly and verify on the real artifact.

When the intent is already specific, enter that skill directly: `rafistack:tdd`, `rafistack:architect`, `rafistack:how`, `rafistack:why`, `rafistack:arena`, `rafistack:interrogate`.

User instructions (CLAUDE.md, AGENTS.md, direct requests) take precedence. Other session-start mandates, such as superpowers, still apply. Their skill checks run as before, and when a task meets the criteria above they route implementation through poteto-mode.
</EXTREMELY_IMPORTANT>
