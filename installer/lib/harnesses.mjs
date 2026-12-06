const DEFAULT_REPO = "rafiistcool/skills";

const run = (...argv) => ({ kind: "run", argv });

const marketplaceTarget = (ctx) => ctx.env.RAFISTACK_REPO || ctx.repoDir || DEFAULT_REPO;

// Target harnesses for rafistack: Antigravity, Claude Code, and Codex.
export const HARNESSES = [
  {
    id: "agy",
    name: "Antigravity (agy)",
    bin: "agy",
    needsBundle: true,
    steps: ({ pluginDir }) => {
      const agyDir = `${pluginDir}-agy`;
      return [
        {
          kind: "stage",
          from: pluginDir,
          to: agyDir,
          exclude: ["agents", "hooks/hooks.json", "hooks/codex-hooks.json"],
        },
        run("agy", "plugin", "install", agyDir),
      ];
    },
  },
  {
    id: "claude",
    name: "Claude Code",
    bin: "claude",
    needsBundle: false,
    steps: (ctx) => [
      run("claude", "plugin", "marketplace", "add", marketplaceTarget(ctx)),
      run("claude", "plugin", "install", "rafistack@rafistack"),
    ],
  },
  {
    id: "codex",
    name: "Codex",
    bin: "codex",
    needsBundle: false,
    steps: (ctx) => [
      run("codex", "plugin", "marketplace", "add", marketplaceTarget(ctx)),
      run("codex", "plugin", "add", "rafistack@rafistack"),
    ],
  },
];
