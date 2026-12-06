import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const DEFAULT_REPO = "rafiistcool/skills";

const run = (...argv) => ({ kind: "run", argv });

const marketplaceTarget = (ctx) => ctx.env.RAFISTACK_REPO || ctx.repoDir || DEFAULT_REPO;

// T3 Code isolates Antigravity with a per-provider GEMINI_HOME whose config/
// symlinks skills and mcp_config.json to ~/.gemini/config, but not plugins/.
// Find every isolated Antigravity config/ dir so `agy plugin install` takes
// effect inside T3 Code without manual symlinking.
export function findIsolatedAgyConfigDirs({ home, env }) {
  const canonicalConfig = resolve(home, ".gemini", "config");
  const found = new Set();
  const addIfIsolated = (configDir) => {
    const resolved = resolve(configDir);
    if (resolved !== canonicalConfig && existsSync(resolved)) {
      found.add(resolved);
    }
  };

  if (env.GEMINI_HOME) {
    addIfIsolated(join(env.GEMINI_HOME, "config"));
  }

  const t3AgyProviders = join(home, ".t3", "userdata", "providers", "antigravity");
  if (existsSync(t3AgyProviders)) {
    try {
      for (const entry of readdirSync(t3AgyProviders, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          addIfIsolated(join(t3AgyProviders, entry.name, "config"));
        }
      }
    } catch {
      // Unreadable directory: skip silently rather than breaking standard agy installs.
    }
  }

  return [...found].sort();
}

// Target harnesses for rafistack: Antigravity, Claude Code, and Codex.
export const HARNESSES = [
  {
    id: "agy",
    name: "Antigravity (agy)",
    bin: "agy",
    needsBundle: true,
    steps: (ctx) => {
      const agyDir = `${ctx.pluginDir}-agy`;
      const globalPluginsDir = join(ctx.home, ".gemini", "config", "plugins");
      const linkSteps = findIsolatedAgyConfigDirs(ctx).map((targetDir) => ({
        kind: "link-agy-plugins",
        source: globalPluginsDir,
        targetDir,
        pluginName: "rafistack",
      }));
      return [
        {
          kind: "stage",
          from: ctx.pluginDir,
          to: agyDir,
          exclude: ["agents", "hooks/hooks.json", "hooks/codex-hooks.json"],
        },
        run("agy", "plugin", "install", agyDir),
        ...linkSteps,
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
