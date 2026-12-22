#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_PROVIDERS = new Set(["linear", "github", "local"]);
export const VALID_MERGE_LEVELS = new Set(["A", "B", "C"]);
export const VALID_HARNESSES = new Set(["antigravity", "claude", "codex"]);
// `t3` runs queue workers and reviewers as T3 Code threads. It is no pstack runtime,
// so it is valid only for the queue harness and the queue review gate.
export const QUEUE_HARNESSES = new Set([...VALID_HARNESSES, "t3"]);
export const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
export const VALID_REVIEW_MODES = new Set(["none", "single", "cross-provider", "panel"]);
export const VALID_SESSION_HOOKS = new Set(["on", "off"]);
export const COMMAND_KEYS = Object.freeze(["test", "testFast", "lint", "typecheck", "build"]);
export const PSTACK_ROLES = Object.freeze([
  "feature, refactoring",
  "bug-fix",
  "perf-issue",
  "hillclimb",
  "judgment and prose",
  "strongest judgment",
  "arena runners",
  "arena cross-judge pool",
  "swarm workers",
  "interrogate reviewers",
  "thermos reviewers",
  "no-comments reviewer",
]);

const IGNORED_SUBDIRS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  "vendor",
  ".claude",
  ".agents",
  ".gemini",
  ".codex",
  ".scratch",
  ".audit",
  "coverage",
  "docs",
  "doc",
  "scripts",
  "testdata",
  "fixtures",
]);

const WORKSPACE_CONTAINERS = new Set([
  "packages",
  "apps",
  "services",
  "libs",
  "crates",
  "modules",
  "clients",
  "workers",
]);

export const DEFAULT_TOOLKIT = Object.freeze({
  plugin: "rafistack",
  tracker: {
    provider: "linear",
    team: "",
    labels: {
      ready: "ready-for-agent",
      blocked: "needs-human",
    },
  },
  queue: {
    baseBranch: "",
    maxConcurrentSpecs: 1,
    maxConcurrentTickets: 5,
    defaultMergeLevel: "B",
    harness: "",
    model: "",
    effort: "",
    review: {
      mode: "none",
      reviewers: [],
      // Rounds in which the worker thread fixes review findings before the ticket escalates.
      maxFixRounds: 3,
    },
    branch: {
      template: "rafistack/{id}",
      types: {},
      defaultType: "feature",
    },
    prReference: "",
  },
  commands: {
    test: "",
    testFast: "",
    lint: "",
    typecheck: "",
    build: "",
    ciOnly: [],
  },
  packages: {},
  checks: {
    languageChecks: [],
  },
});

export const DEFAULT_GLOBAL_CONFIG = Object.freeze({
  language: "en",
  defaultHarness: "antigravity",
  defaultModel: "",
  defaultEffort: "",
  sessionHook: "on",
  roles: {},
  reviews: {
    mode: "none",
    default: [],
    interrogate: [],
    thermos: [],
    arena: [],
    queueGate: {
      enabled: false,
      reviewers: [],
    },
  },
  modelOverrides: {},
});

const LOCAL_OVERRIDE_REL = ".agents/toolkit.local.json";
const TOOLKIT_REL = ".agents/toolkit.json";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function validateBranchConfig(branch, errors) {
  if (!isPlainObject(branch)) {
    errors.push("queue.branch must be an object");
    return;
  }
  if (branch.template !== undefined) {
    if (typeof branch.template !== "string" || !branch.template.includes("{id}")) {
      errors.push("queue.branch.template must be a string containing {id}");
    }
  }
  if (branch.types !== undefined) {
    if (!isPlainObject(branch.types)) {
      errors.push("queue.branch.types must map label names to branch types");
    } else {
      for (const [label, type] of Object.entries(branch.types)) {
        if (typeof type !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(type)) {
          errors.push(`queue.branch.types.${label} must be a lowercase branch type`);
        }
      }
    }
  }
  if (branch.defaultType !== undefined && (typeof branch.defaultType !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(branch.defaultType))) {
    errors.push("queue.branch.defaultType must be a lowercase branch type");
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonIfExists(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: null, error: null };
  try {
    return { exists: true, data: JSON.parse(readFileSync(filePath, "utf8")), error: null };
  } catch (error) {
    return { exists: true, data: null, error: `${filePath}: invalid JSON (${error.message})` };
  }
}

const PSTACK_MODELS_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "models.json");

const DEFAULT_PSTACK_MODELS = Object.freeze({
  tiers: Object.freeze({
    default: "opus",
    strongest: "fable",
    worker: "sonnet",
    panel: Object.freeze(["opus", "fable", "sonnet", "haiku"]),
  }),
  efforts: Object.freeze(["low", "medium", "high", "xhigh", "max"]),
  defaultEffort: "session",
  roles: Object.freeze([
    Object.freeze({ role: "feature, refactoring", models: "worker" }),
    Object.freeze({ role: "bug-fix", models: "default" }),
    Object.freeze({ role: "perf-issue", models: "default" }),
    Object.freeze({ role: "hillclimb", models: "default" }),
    Object.freeze({ role: "judgment and prose", models: "default" }),
    Object.freeze({ role: "strongest judgment", models: "strongest" }),
    Object.freeze({ role: "arena runners", models: "panel" }),
    Object.freeze({ role: "arena cross-judge pool", models: "panel" }),
    Object.freeze({ role: "swarm workers", models: "default" }),
    Object.freeze({ role: "interrogate reviewers", models: "panel" }),
    Object.freeze({ role: "thermos reviewers", models: "default" }),
    Object.freeze({ role: "no-comments reviewer", models: "default" }),
  ]),
  codex: Object.freeze({
    default: "gpt-6.2-sol",
    strongest: "gpt-6.2-astra",
    worker: "gpt-6.2-sol",
    panel: Object.freeze(["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"]),
  }),
});

const ANTIGRAVITY_DEFAULTS = Object.freeze({
  defaultTier: "inherit",
  tiers: Object.freeze(["inherit", "pro", "flash", "flash_lite"]),
  recommendedCrossProviderModel: "gemini-4-neon",
});

const CROSS_PROVIDER_WHY =
  "Independent model families give /interrogate, /arena cross-judging, and reviews.queueGate real signal instead of one model grading itself.";

function resolveTierSet(rawTiers, fallbackTiers) {
  const source = isPlainObject(rawTiers) ? rawTiers : {};
  const pickString = (tierName) =>
    typeof source[tierName] === "string" && source[tierName].trim() ? source[tierName].trim() : fallbackTiers[tierName];
  const pickPanel = () =>
    Array.isArray(source.panel) &&
    source.panel.length > 0 &&
    source.panel.every((item) => typeof item === "string" && item.trim())
      ? source.panel.map((item) => item.trim())
      : [...fallbackTiers.panel];
  return {
    default: pickString("default"),
    strongest: pickString("strongest"),
    worker: pickString("worker"),
    panel: pickPanel(),
  };
}

function resolveRoleModel(tierRef, tiers) {
  if (Array.isArray(tierRef)) {
    const cleaned = tierRef.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
    if (cleaned.length > 0) return cleaned;
  }
  if (typeof tierRef === "string") {
    const trimmed = tierRef.trim();
    if (Object.hasOwn(tiers, trimmed)) {
      const value = tiers[trimmed];
      return Array.isArray(value) ? [...value] : value;
    }
    if (trimmed) return trimmed;
  }
  return tiers.default;
}

export function loadPstackDefaults({ installedHarnesses = [], modelsPath = PSTACK_MODELS_PATH } = {}) {
  const loaded = readJsonIfExists(modelsPath);
  const rawModels = loaded.exists && !loaded.error && isPlainObject(loaded.data) ? loaded.data : DEFAULT_PSTACK_MODELS;

  const claudeTiers = resolveTierSet(rawModels.tiers, DEFAULT_PSTACK_MODELS.tiers);
  const codexTiers = resolveTierSet(rawModels.codex, DEFAULT_PSTACK_MODELS.codex);

  const rawRoles = Array.isArray(rawModels.roles) ? rawModels.roles : DEFAULT_PSTACK_MODELS.roles;
  const roleRefs = new Map();
  for (const fallbackEntry of DEFAULT_PSTACK_MODELS.roles) {
    roleRefs.set(fallbackEntry.role, fallbackEntry.models);
  }
  for (const roleEntry of rawRoles) {
    if (isPlainObject(roleEntry) && typeof roleEntry.role === "string" && roleEntry.role.trim()) {
      roleRefs.set(roleEntry.role.trim(), roleEntry.models);
    }
  }

  const claudeRoles = {};
  for (const roleName of PSTACK_ROLES) {
    claudeRoles[roleName] = resolveRoleModel(roleRefs.get(roleName), claudeTiers);
  }

  const defaultEffort =
    typeof rawModels.defaultEffort === "string" && rawModels.defaultEffort.trim()
      ? rawModels.defaultEffort.trim()
      : DEFAULT_PSTACK_MODELS.defaultEffort;
  const efforts =
    Array.isArray(rawModels.efforts) &&
    rawModels.efforts.length > 0 &&
    rawModels.efforts.every((item) => typeof item === "string" && item.trim())
      ? rawModels.efforts.map((item) => item.trim())
      : [...DEFAULT_PSTACK_MODELS.efforts];

  const antigravity = {
    defaultTier: ANTIGRAVITY_DEFAULTS.defaultTier,
    tiers: [...ANTIGRAVITY_DEFAULTS.tiers],
    recommendedCrossProviderModel: ANTIGRAVITY_DEFAULTS.recommendedCrossProviderModel,
  };

  const installedSet = new Set(Array.isArray(installedHarnesses) ? installedHarnesses : []);

  return {
    defaultEffort,
    efforts,
    claude: {
      tiers: claudeTiers,
      roles: claudeRoles,
    },
    codex: codexTiers,
    antigravity,
    recommendedCrossProvider: {
      why: CROSS_PROVIDER_WHY,
      providers: [
        {
          harness: "claude",
          installed: installedSet.has("claude"),
          summary: `worker ${claudeTiers.worker}, flagship ${claudeTiers.default}, strongest ${claudeTiers.strongest}; panel ${claudeTiers.panel.join(", ")}`,
        },
        {
          harness: "antigravity",
          installed: installedSet.has("antigravity"),
          summary: `cross-provider reviewer and candidate ${antigravity.recommendedCrossProviderModel}; native subagent tier ${antigravity.defaultTier}`,
        },
        {
          harness: "codex",
          installed: installedSet.has("codex"),
          summary: `cross-provider reviewer and candidate ${codexTiers.default} / ${codexTiers.strongest}; panel ${codexTiers.panel.join(", ")}`,
        },
      ],
    },
  };
}

export function resolveGlobalConfigPath({ home = homedir(), env = process.env } = {}) {
  const base = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(base, "rafistack", "config.json");
}

export function resolveRepoRoot(cwd) {
  const start = resolve(cwd || process.cwd());
  try {
    const out = execFileSync("git", ["-C", start, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out) return resolve(out);
  } catch {
    // Fall back to the provided directory when outside a Git repo.
  }
  return start;
}

function detectNodePackageManager(dir, pkg, fallbackPm = null) {
  if (typeof pkg?.packageManager === "string") {
    const pm = pkg.packageManager.split("@")[0].trim();
    if (["pnpm", "bun", "yarn", "npm"].includes(pm)) return pm;
  }
  if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun";
  if (existsSync(join(dir, "yarn.lock"))) return "yarn";
  if (existsSync(join(dir, "package-lock.json"))) return "npm";
  return fallbackPm || "npm";
}

function formatRunScript(pm, scriptName, relPath = "") {
  const prefix = relPath ? relPath.replace(/\\/g, "/") : "";
  if (!prefix) {
    if (pm === "yarn") return `yarn ${scriptName}`;
    if (pm === "pnpm") return `pnpm ${scriptName}`;
    if (pm === "bun") return `bun run ${scriptName}`;
    return scriptName === "test" ? "npm test" : `npm run ${scriptName}`;
  }
  if (pm === "yarn") return `yarn --cwd ${prefix} ${scriptName}`;
  if (pm === "pnpm") return `pnpm --dir ${prefix} ${scriptName}`;
  if (pm === "bun") return `bun --cwd ${prefix} run ${scriptName}`;
  return scriptName === "test" ? `npm --prefix ${prefix} test` : `npm --prefix ${prefix} run ${scriptName}`;
}

function wrapInSubdir(relPath, cmd) {
  if (!relPath) return cmd;
  return `(cd ${relPath.replace(/\\/g, "/")} && ${cmd})`;
}

function pickScript(scripts, candidates) {
  if (!isPlainObject(scripts)) return null;
  for (const name of candidates) {
    if (typeof scripts[name] === "string" && scripts[name].trim()) {
      return name;
    }
  }
  return null;
}

function detectMakefileTargets(dir) {
  const makefile = join(dir, "Makefile");
  if (!existsSync(makefile)) return new Set();
  const content = readFileSync(makefile, "utf8");
  const targets = new Set();
  for (const line of content.split("\n")) {
    const match = /^([a-zA-Z0-9_.-]+)\s*:/.exec(line);
    if (match && !match[1].startsWith(".")) targets.add(match[1]);
  }
  return targets;
}

function detectDirectoryStack(dir, { relPath = "", inheritedNodePm = null } = {}) {
  const stacks = new Set();
  let packageManager = null;
  const commands = { test: "", testFast: "", lint: "", typecheck: "", build: "" };
  const languageChecks = new Set();

  // Node / TypeScript
  const pkgResult = readJsonIfExists(join(dir, "package.json"));
  if (pkgResult.exists && isPlainObject(pkgResult.data)) {
    const pkg = pkgResult.data;
    stacks.add("node");
    packageManager = detectNodePackageManager(dir, pkg, inheritedNodePm);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (existsSync(join(dir, "tsconfig.json")) || "typescript" in deps) {
      stacks.add("typescript");
      languageChecks.add("tsc");
    }
    if (
      "eslint" in deps ||
      existsSync(join(dir, "eslint.config.js")) ||
      existsSync(join(dir, "eslint.config.mjs")) ||
      existsSync(join(dir, "eslint.config.ts")) ||
      existsSync(join(dir, ".eslintrc.json")) ||
      existsSync(join(dir, ".eslintrc.cjs"))
    ) {
      languageChecks.add("eslint");
    }
    if ("@biomejs/biome" in deps || existsSync(join(dir, "biome.json")) || existsSync(join(dir, "biome.jsonc"))) {
      languageChecks.add("biome");
    }
    if ("oxlint" in deps) languageChecks.add("oxlint");
    if ("prettier" in deps) languageChecks.add("prettier");

    const scripts = pkg.scripts;
    const testScript = pickScript(scripts, ["test", "test:all", "check"]);
    const testFastScript = pickScript(scripts, ["test:unit", "test:fast", "test:quick"]);
    const lintScript = pickScript(scripts, ["lint", "lint:check"]);
    const typecheckScript = pickScript(scripts, ["typecheck", "type-check", "check-types", "tsc"]);
    const buildScript = pickScript(scripts, ["build", "compile"]);

    if (testScript && !/no test specified/i.test(scripts[testScript])) {
      commands.test = formatRunScript(packageManager, testScript, relPath);
    }
    if (testFastScript) commands.testFast = formatRunScript(packageManager, testFastScript, relPath);
    if (lintScript) commands.lint = formatRunScript(packageManager, lintScript, relPath);
    if (typecheckScript) {
      commands.typecheck = formatRunScript(packageManager, typecheckScript, relPath);
    } else if (stacks.has("typescript") && existsSync(join(dir, "tsconfig.json"))) {
      commands.typecheck = wrapInSubdir(relPath, "npx tsc --noEmit");
    }
    if (buildScript) commands.build = formatRunScript(packageManager, buildScript, relPath);
  } else if (!relPath && existsSync(join(dir, "tools", "build-check.mjs"))) {
    stacks.add("node");
    commands.test = "node tools/build-check.mjs";
    commands.build = "node tools/build-check.mjs";
  }

  // Python
  if (existsSync(join(dir, "pyproject.toml")) || existsSync(join(dir, "requirements.txt"))) {
    stacks.add("python");
    const pyproject = existsSync(join(dir, "pyproject.toml"))
      ? readFileSync(join(dir, "pyproject.toml"), "utf8")
      : "";
    if (!packageManager) {
      if (existsSync(join(dir, "uv.lock"))) packageManager = "uv";
      else if (existsSync(join(dir, "poetry.lock"))) packageManager = "poetry";
      else packageManager = "pip";
    }
    const runner = packageManager === "uv" ? "uv run " : packageManager === "poetry" ? "poetry run " : "";
    if (!commands.test && (/pytest/i.test(pyproject) || existsSync(join(dir, "tests")))) {
      commands.test = wrapInSubdir(relPath, `${runner}pytest`);
    }
    if (/ruff/i.test(pyproject) || existsSync(join(dir, "ruff.toml"))) {
      languageChecks.add("ruff");
      if (!commands.lint) commands.lint = wrapInSubdir(relPath, `${runner}ruff check .`);
    }
    if (/mypy/i.test(pyproject)) {
      languageChecks.add("mypy");
      if (!commands.typecheck) commands.typecheck = wrapInSubdir(relPath, `${runner}mypy .`);
    }
    if (/pyright/i.test(pyproject) || existsSync(join(dir, "pyrightconfig.json"))) {
      languageChecks.add("pyright");
      if (!commands.typecheck) commands.typecheck = wrapInSubdir(relPath, `${runner}pyright`);
    }
  }

  // Rust
  if (existsSync(join(dir, "Cargo.toml"))) {
    stacks.add("rust");
    if (!packageManager) packageManager = "cargo";
    languageChecks.add("clippy");
    languageChecks.add("rustfmt");
    if (!commands.test) commands.test = wrapInSubdir(relPath, "cargo test");
    if (!commands.lint) commands.lint = wrapInSubdir(relPath, "cargo clippy --all-targets");
    if (!commands.typecheck) commands.typecheck = wrapInSubdir(relPath, "cargo check --all-targets");
    if (!commands.build) commands.build = wrapInSubdir(relPath, "cargo build");
  }

  // Go
  if (existsSync(join(dir, "go.mod"))) {
    stacks.add("go");
    if (!packageManager) packageManager = "go";
    languageChecks.add("go-vet");
    languageChecks.add("gofmt");
    if (!commands.test) commands.test = wrapInSubdir(relPath, "go test ./...");
    if (!commands.lint) commands.lint = wrapInSubdir(relPath, "go vet ./...");
    if (!commands.build) commands.build = wrapInSubdir(relPath, "go build ./...");
  }

  // Makefile fallbacks
  const makeTargets = detectMakefileTargets(dir);
  const makePrefix = relPath ? `make -C ${relPath.replace(/\\/g, "/")} ` : "make ";
  if (!commands.test && makeTargets.has("test")) commands.test = `${makePrefix}test`;
  if (!commands.lint && makeTargets.has("lint")) commands.lint = `${makePrefix}lint`;
  if (!commands.typecheck && makeTargets.has("typecheck")) commands.typecheck = `${makePrefix}typecheck`;
  if (!commands.build && makeTargets.has("build")) commands.build = `${makePrefix}build`;

  return {
    stacks: [...stacks].sort(),
    packageManager,
    commands,
    languageChecks: [...languageChecks].sort(),
  };
}

function expandWorkspacePatterns(root, patterns) {
  const dirs = [];
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim().replace(/^\.\//, "").replace(/\/$/, "");
    if (!cleaned || cleaned.startsWith("!")) continue;
    if (cleaned.endsWith("/*")) {
      const parent = join(root, cleaned.slice(0, -2));
      if (!existsSync(parent) || !statSync(parent).isDirectory()) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_SUBDIRS.has(entry.name)) continue;
        dirs.push(join(parent, entry.name));
      }
    } else if (!cleaned.includes("*")) {
      const full = join(root, cleaned);
      if (existsSync(full) && statSync(full).isDirectory()) dirs.push(full);
    }
  }
  return dirs;
}

function collectDeclaredWorkspaces(root) {
  const patterns = [];

  const rootPkg = readJsonIfExists(join(root, "package.json"));
  if (rootPkg.exists && isPlainObject(rootPkg.data)) {
    const ws = rootPkg.data.workspaces;
    if (Array.isArray(ws)) patterns.push(...ws);
    else if (isPlainObject(ws) && Array.isArray(ws.packages)) patterns.push(...ws.packages);
  }

  const pnpmWsPath = join(root, "pnpm-workspace.yaml");
  if (existsSync(pnpmWsPath)) {
    const content = readFileSync(pnpmWsPath, "utf8");
    for (const line of content.split(/\r?\n/)) {
      const match = /^\s*-\s*['"]?([^'"#\s]+)['"]?/.exec(line);
      if (match) patterns.push(match[1]);
    }
  }

  const cargoPath = join(root, "Cargo.toml");
  if (existsSync(cargoPath)) {
    const content = readFileSync(cargoPath, "utf8");
    const wsMatch = /\[workspace\][\s\S]*?members\s*=\s*\[([\s\S]*?)\]/.exec(content);
    if (wsMatch) {
      for (const m of wsMatch[1].matchAll(/["']([^"']+)["']/g)) {
        patterns.push(m[1]);
      }
    }
  }

  return expandWorkspacePatterns(root, patterns);
}

function detectSubpackages(root, rootNodePm) {
  const candidateDirs = new Set();

  // 1. Declared workspaces (package.json, pnpm-workspace.yaml, Cargo.toml)
  for (const dir of collectDeclaredWorkspaces(root)) {
    candidateDirs.add(resolve(dir));
  }

  // 2. Depth-1 subdirectories and depth-2 children inside conventional monorepo containers
  let topEntries = [];
  try {
    topEntries = readdirSync(root, { withFileTypes: true });
  } catch {
    topEntries = [];
  }
  for (const entry of topEntries) {
    if (!entry.isDirectory() || entry.name.startsWith(".") || IGNORED_SUBDIRS.has(entry.name)) continue;
    const childDir = join(root, entry.name);
    candidateDirs.add(resolve(childDir));
    if (WORKSPACE_CONTAINERS.has(entry.name)) {
      try {
        for (const grand of readdirSync(childDir, { withFileTypes: true })) {
          if (!grand.isDirectory() || grand.name.startsWith(".") || IGNORED_SUBDIRS.has(grand.name)) continue;
          candidateDirs.add(resolve(join(childDir, grand.name)));
        }
      } catch {
        // Ignore unreadable nested directories.
      }
    }
  }

  const packages = [];
  const usedNames = new Set();

  for (const dir of [...candidateDirs].sort()) {
    const rel = relative(root, dir).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..")) continue;
    const info = detectDirectoryStack(dir, { relPath: rel, inheritedNodePm: rootNodePm });
    const hasAnyCommand = Object.values(info.commands).some((cmd) => cmd.length > 0);
    if (info.stacks.length === 0 && !hasAnyCommand) continue;

    let name = basename(rel);
    if (usedNames.has(name)) {
      name = rel.replace(/\//g, "-");
    }
    usedNames.add(name);

    packages.push({
      name,
      path: rel,
      stacks: info.stacks,
      packageManager: info.packageManager,
      commands: info.commands,
      languageChecks: info.languageChecks,
    });
  }

  return packages;
}

function detectGitInfo(repoRoot) {
  const result = {
    isGitRepo: false,
    currentBranch: null,
    defaultBranch: null,
    remoteBranches: [],
  };
  try {
    const head = execFileSync("git", ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    result.isGitRepo = true;
    result.currentBranch = head && head !== "HEAD" ? head : null;
  } catch {
    return result;
  }

  try {
    const sym = execFileSync("git", ["-C", repoRoot, "symbolic-ref", "refs/remotes/origin/HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sym.startsWith("refs/remotes/origin/")) {
      result.defaultBranch = sym.slice("refs/remotes/origin/".length);
    }
  } catch {
    for (const candidate of ["main", "master"]) {
      try {
        execFileSync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], {
          stdio: "ignore",
        });
        result.defaultBranch = candidate;
        break;
      } catch {
        // Try next candidate.
      }
    }
  }

  try {
    const out = execFileSync(
      "git",
      ["-C", repoRoot, "for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/remotes/origin"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    result.remoteBranches = out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && line !== "origin" && line !== "origin/HEAD")
      .map((line) => (line.startsWith("origin/") ? line.slice("origin/".length) : line))
      .slice(0, 20);
  } catch {
    // No remote configured.
  }

  return result;
}

function detectInstalledHarnesses({ home = homedir(), env = process.env } = {}) {
  const bins = { antigravity: "agy", claude: "claude", codex: "codex" };
  const installed = [];
  for (const [name, bin] of Object.entries(bins)) {
    const res = spawnSync("which", [bin], { encoding: "utf8" });
    if (res.status === 0 && res.stdout.trim()) installed.push(name);
  }
  const pstackSheets = {};
  for (const runtimeName of PSTACK_RUNTIME_ORDER) {
    const sheetPath = join(PSTACK_RUNTIMES[runtimeName].resolveConfigDir({ home, env }), "pstack-models.md");
    pstackSheets[runtimeName] = existsSync(sheetPath) ? sheetPath : null;
  }
  return { installed, pstackSheets };
}

function detectGitHooks(repoRoot) {
  const hooks = [];
  if (existsSync(join(repoRoot, ".husky"))) hooks.push(".husky/");
  for (const cfg of [".lefthook.yml", "lefthook.yml", ".pre-commit-config.yaml"]) {
    if (existsSync(join(repoRoot, cfg))) hooks.push(cfg);
  }
  try {
    const hooksPath = execFileSync("git", ["-C", repoRoot, "config", "--get", "core.hooksPath"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (hooksPath) hooks.push(`core.hooksPath=${hooksPath}`);
  } catch {
    // No custom core.hooksPath configured.
  }
  const dotGitHooks = join(repoRoot, ".git", "hooks");
  if (existsSync(dotGitHooks) && statSync(dotGitHooks).isDirectory()) {
    for (const entry of readdirSync(dotGitHooks)) {
      if (entry.endsWith(".sample")) continue;
      const full = join(dotGitHooks, entry);
      try {
        const st = statSync(full);
        if (st.isFile() && (st.mode & 0o111) !== 0) hooks.push(`.git/hooks/${entry}`);
      } catch {
        // Ignore unreadable hook entries.
      }
    }
  }
  return hooks;
}

function isLocalOverrideIgnored(repoRoot) {
  try {
    execFileSync("git", ["-C", repoRoot, "check-ignore", "-q", LOCAL_OVERRIDE_REL], {
      stdio: "ignore",
    });
    return true;
  } catch {
    // Not ignored by git (or not a git repo); fall back to inspecting .gitignore directly.
  }
  const gitignorePath = join(repoRoot, ".gitignore");
  if (!existsSync(gitignorePath)) return false;
  const lines = readFileSync(gitignorePath, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim());
  return lines.includes(LOCAL_OVERRIDE_REL) || lines.includes(`/${LOCAL_OVERRIDE_REL}`);
}

export function detectRepo(repoRoot, { home = homedir(), env = process.env } = {}) {
  const root = resolveRepoRoot(repoRoot);
  const rootInfo = detectDirectoryStack(root);
  const rootNodePm = rootInfo.stacks.includes("node") ? rootInfo.packageManager : null;
  const detectedPackages = detectSubpackages(root, rootNodePm);

  const stacks = new Set(rootInfo.stacks);
  const languageChecks = new Set(rootInfo.languageChecks);
  for (const pkg of detectedPackages) {
    for (const s of pkg.stacks) stacks.add(s);
    for (const c of pkg.languageChecks) languageChecks.add(c);
  }

  const toolkitPath = join(root, TOOLKIT_REL);
  const localPath = join(root, LOCAL_OVERRIDE_REL);
  const globalConfigPath = resolveGlobalConfigPath({ home, env });

  const existingToolkit = readJsonIfExists(toolkitPath);
  const localOverrides = readJsonIfExists(localPath);
  const globalConfig = readJsonIfExists(globalConfigPath);

  const missingRequired = [];
  const effectiveTracker = existingToolkit.data?.tracker ?? DEFAULT_TOOLKIT.tracker;
  if ((effectiveTracker.provider || "linear") === "linear" && !effectiveTracker.team) {
    missingRequired.push("tracker.team");
  }

  const git = detectGitInfo(root);
  const harnesses = detectInstalledHarnesses({ home, env });

  return {
    repoRoot: root,
    isMonorepo: detectedPackages.length > 0,
    stacks: [...stacks].sort(),
    packageManager: rootInfo.packageManager,
    detectedCommands: rootInfo.commands,
    detectedPackages,
    detectedLanguageChecks: [...languageChecks].sort(),
    git,
    installedHarnesses: harnesses.installed,
    pstackSheets: harnesses.pstackSheets,
    pstackDefaults: loadPstackDefaults({ installedHarnesses: harnesses.installed }),
    gitHooks: detectGitHooks(root),
    toolkitPath,
    existingToolkit: existingToolkit.data,
    existingToolkitError: existingToolkit.error,
    localOverridesPath: localPath,
    localOverrides: localOverrides.data,
    localOverridesError: localOverrides.error,
    gitignoreHasLocal: isLocalOverrideIgnored(root),
    globalConfigPath,
    globalConfig: globalConfig.data,
    globalConfigError: globalConfig.error,
    missingRequired,
  };
}

export function deepMerge(base, patch) {
  if (!isPlainObject(base)) return clone(patch);
  if (!isPlainObject(patch)) return clone(base);
  const out = clone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], value);
    } else {
      out[key] = clone(value);
    }
  }
  return out;
}

function validateModelTarget(target, path, errors, { requireHarness = false, harnesses = VALID_HARNESSES } = {}) {
  if (!isPlainObject(target)) {
    errors.push(`${path} must be an object`);
    return;
  }
  if (requireHarness) {
    if (!harnesses.has(target.harness)) {
      errors.push(`${path}.harness must be one of ${[...harnesses].join(", ")}`);
    }
  } else if (target.harness !== undefined && target.harness !== "" && !harnesses.has(target.harness)) {
    errors.push(`${path}.harness must be empty or one of ${[...harnesses].join(", ")}`);
  }
  if (target.model !== undefined && typeof target.model !== "string") {
    errors.push(`${path}.model must be a string`);
  } else if (target.harness === "t3") {
    validateT3Model(target.model, `${path}.model`, errors);
  }
  if (target.effort !== undefined && target.effort !== "" && !VALID_EFFORTS.has(target.effort)) {
    errors.push(`${path}.effort must be empty or one of ${[...VALID_EFFORTS].join(", ")}`);
  }
  if (target.role !== undefined && typeof target.role !== "string") {
    errors.push(`${path}.role must be a string`);
  }
}

function validateReviewerList(list, path, errors, { harnesses = VALID_HARNESSES } = {}) {
  if (!Array.isArray(list)) {
    errors.push(`${path} must be an array`);
    return;
  }
  list.forEach((entry, idx) => {
    validateModelTarget(entry, `${path}[${idx}]`, errors, { requireHarness: true, harnesses });
  });
}

function validateT3Model(model, path, errors) {
  if (model === undefined || model === "") return;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    errors.push(`${path} must be empty or <provider>/<model> for the t3 harness (e.g. claudeAgent/claude-opus-5-5)`);
  }
}

function validateCiOnlyList(list, path, errors) {
  if (!Array.isArray(list)) {
    errors.push(`${path} must be an array of command names`);
    return;
  }
  const validSet = new Set(COMMAND_KEYS);
  for (const item of list) {
    if (typeof item !== "string" || !validSet.has(item)) {
      errors.push(`${path} entries must be one of ${COMMAND_KEYS.join(", ")} (got ${JSON.stringify(item)})`);
    }
  }
}

export function validateToolkitConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) return ["config must be a JSON object"];

  if (config.plugin !== "rafistack") {
    errors.push(`plugin must be "rafistack" (got ${JSON.stringify(config.plugin)})`);
  }

  if (!isPlainObject(config.tracker)) {
    errors.push("tracker must be an object");
  } else {
    if (!VALID_PROVIDERS.has(config.tracker.provider)) {
      errors.push(`tracker.provider must be one of ${[...VALID_PROVIDERS].join(", ")}`);
    }
    if (typeof config.tracker.team !== "string") {
      errors.push("tracker.team must be a string");
    }
    if (!isPlainObject(config.tracker.labels)) {
      errors.push("tracker.labels must be an object");
    } else {
      if (typeof config.tracker.labels.ready !== "string" || !config.tracker.labels.ready.trim()) {
        errors.push("tracker.labels.ready must be a non-empty string");
      }
      if (typeof config.tracker.labels.blocked !== "string" || !config.tracker.labels.blocked.trim()) {
        errors.push("tracker.labels.blocked must be a non-empty string");
      }
    }
  }

  if (!isPlainObject(config.queue)) {
    errors.push("queue must be an object");
  } else {
    if (config.queue.baseBranch !== undefined && typeof config.queue.baseBranch !== "string") {
      errors.push("queue.baseBranch must be a string");
    }
    if (!Number.isInteger(config.queue.maxConcurrentSpecs) || config.queue.maxConcurrentSpecs < 1) {
      errors.push("queue.maxConcurrentSpecs must be an integer >= 1");
    }
    if (!Number.isInteger(config.queue.maxConcurrentTickets) || config.queue.maxConcurrentTickets < 1) {
      errors.push("queue.maxConcurrentTickets must be an integer >= 1");
    }
    if (!VALID_MERGE_LEVELS.has(config.queue.defaultMergeLevel)) {
      errors.push(`queue.defaultMergeLevel must be one of ${[...VALID_MERGE_LEVELS].join(", ")}`);
    }
    if (config.queue.harness !== "" && !QUEUE_HARNESSES.has(config.queue.harness)) {
      errors.push(`queue.harness must be empty or one of ${[...QUEUE_HARNESSES].join(", ")}`);
    }
    if (config.queue.model !== undefined && typeof config.queue.model !== "string") {
      errors.push("queue.model must be a string");
    } else if (config.queue.harness === "t3") {
      validateT3Model(config.queue.model, "queue.model", errors);
    }
    if (config.queue.effort !== undefined && config.queue.effort !== "" && !VALID_EFFORTS.has(config.queue.effort)) {
      errors.push(`queue.effort must be empty or one of ${[...VALID_EFFORTS].join(", ")}`);
    }
    if (config.queue.branch !== undefined) {
      validateBranchConfig(config.queue.branch, errors);
    }
    if (config.queue.prReference !== undefined && typeof config.queue.prReference !== "string") {
      errors.push("queue.prReference must be a string");
    }
    if (config.queue.mergeTrain !== undefined) {
      const { mergeTrain } = config.queue;
      if (!isPlainObject(mergeTrain)) {
        errors.push("queue.mergeTrain must be an object");
      } else {
        if (typeof mergeTrain.branch !== "string" || mergeTrain.branch === "") {
          errors.push("queue.mergeTrain.branch must be a branch name; the queue appends a suffix per train");
        }
        if (mergeTrain.maxPrs !== undefined && !(Number.isInteger(mergeTrain.maxPrs) && mergeTrain.maxPrs >= 2)) {
          errors.push("queue.mergeTrain.maxPrs must be an integer >= 2");
        }
        if (mergeTrain.reference !== undefined && typeof mergeTrain.reference !== "string") {
          errors.push("queue.mergeTrain.reference must be a string");
        }
      }
    }
    if (config.queue.review !== undefined) {
      if (!isPlainObject(config.queue.review)) {
        errors.push("queue.review must be an object");
      } else {
        if (config.queue.review.mode !== undefined && !VALID_REVIEW_MODES.has(config.queue.review.mode)) {
          errors.push(`queue.review.mode must be one of ${[...VALID_REVIEW_MODES].join(", ")}`);
        }
        if (config.queue.review.reviewers !== undefined) {
          validateReviewerList(config.queue.review.reviewers, "queue.review.reviewers", errors, {
            harnesses: QUEUE_HARNESSES,
          });
        }
        const rounds = config.queue.review.maxFixRounds;
        if (rounds !== undefined && !(Number.isInteger(rounds) && rounds >= 0)) {
          errors.push("queue.review.maxFixRounds must be a non-negative integer");
        }
      }
    }
  }

  if (!isPlainObject(config.commands)) {
    errors.push("commands must be an object");
  } else {
    for (const field of COMMAND_KEYS) {
      if (typeof config.commands[field] !== "string") {
        errors.push(`commands.${field} must be a string`);
      }
    }
    if (config.commands.ciOnly !== undefined) {
      validateCiOnlyList(config.commands.ciOnly, "commands.ciOnly", errors);
    }
  }

  if (config.packages !== undefined) {
    if (!isPlainObject(config.packages)) {
      errors.push("packages must be an object");
    } else {
      for (const [pkgName, pkgCfg] of Object.entries(config.packages)) {
        const prefix = `packages.${pkgName}`;
        if (!isPlainObject(pkgCfg)) {
          errors.push(`${prefix} must be an object`);
          continue;
        }
        if (typeof pkgCfg.path !== "string" || !pkgCfg.path.trim()) {
          errors.push(`${prefix}.path must be a non-empty string`);
        }
        if (pkgCfg.skip !== undefined && typeof pkgCfg.skip !== "string") {
          errors.push(`${prefix}.skip must be a string`);
        }
        if (pkgCfg.commands !== undefined) {
          if (!isPlainObject(pkgCfg.commands)) {
            errors.push(`${prefix}.commands must be an object`);
          } else {
            for (const [cmdKey, cmdVal] of Object.entries(pkgCfg.commands)) {
              if (!COMMAND_KEYS.includes(cmdKey)) {
                errors.push(`${prefix}.commands.${cmdKey} is not a recognized command key (${COMMAND_KEYS.join(", ")})`);
              } else if (typeof cmdVal !== "string") {
                errors.push(`${prefix}.commands.${cmdKey} must be a string`);
              }
            }
          }
        }
        if (pkgCfg.ciOnly !== undefined) {
          validateCiOnlyList(pkgCfg.ciOnly, `${prefix}.ciOnly`, errors);
        }
        if (pkgCfg.languageChecks !== undefined) {
          if (
            !Array.isArray(pkgCfg.languageChecks) ||
            !pkgCfg.languageChecks.every((item) => typeof item === "string" && item.trim().length > 0)
          ) {
            errors.push(`${prefix}.languageChecks must be an array of non-empty strings`);
          }
        }
      }
    }
  }

  if (!isPlainObject(config.checks)) {
    errors.push("checks must be an object");
  } else if (
    !Array.isArray(config.checks.languageChecks) ||
    !config.checks.languageChecks.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    errors.push("checks.languageChecks must be an array of non-empty strings");
  }

  return errors;
}

export function validateGlobalConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) return ["global config must be a JSON object"];

  if (config.language !== undefined && (typeof config.language !== "string" || !config.language.trim())) {
    errors.push("language must be a non-empty string");
  }
  if (
    config.defaultHarness !== undefined &&
    config.defaultHarness !== "" &&
    !VALID_HARNESSES.has(config.defaultHarness)
  ) {
    errors.push(`defaultHarness must be empty or one of ${[...VALID_HARNESSES].join(", ")}`);
  }
  if (config.defaultModel !== undefined && typeof config.defaultModel !== "string") {
    errors.push("defaultModel must be a string");
  }
  if (
    config.defaultEffort !== undefined &&
    config.defaultEffort !== "" &&
    !VALID_EFFORTS.has(config.defaultEffort)
  ) {
    errors.push(`defaultEffort must be empty or one of ${[...VALID_EFFORTS].join(", ")}`);
  }
  if (config.sessionHook !== undefined && !VALID_SESSION_HOOKS.has(config.sessionHook)) {
    errors.push(`sessionHook must be one of ${[...VALID_SESSION_HOOKS].join(", ")}`);
  }
  if (config.roles !== undefined) {
    if (!isPlainObject(config.roles)) {
      errors.push("roles must be an object");
    } else {
      for (const [roleName, target] of Object.entries(config.roles)) {
        validateModelTarget(target, `roles.${roleName}`, errors, { requireHarness: false });
      }
    }
  }
  if (config.reviews !== undefined) {
    if (!isPlainObject(config.reviews)) {
      errors.push("reviews must be an object");
    } else {
      if (config.reviews.mode !== undefined && !VALID_REVIEW_MODES.has(config.reviews.mode)) {
        errors.push(`reviews.mode must be one of ${[...VALID_REVIEW_MODES].join(", ")}`);
      }
      for (const panel of ["default", "interrogate", "thermos", "arena"]) {
        if (config.reviews[panel] !== undefined) {
          validateReviewerList(config.reviews[panel], `reviews.${panel}`, errors);
        }
      }
      if (config.reviews.queueGate !== undefined) {
        if (!isPlainObject(config.reviews.queueGate)) {
          errors.push("reviews.queueGate must be an object");
        } else {
          if (config.reviews.queueGate.enabled !== undefined && typeof config.reviews.queueGate.enabled !== "boolean") {
            errors.push("reviews.queueGate.enabled must be a boolean");
          }
          if (config.reviews.queueGate.reviewers !== undefined) {
            validateReviewerList(config.reviews.queueGate.reviewers, "reviews.queueGate.reviewers", errors, {
              harnesses: QUEUE_HARNESSES,
            });
          }
        }
      }
    }
  }
  if (config.modelOverrides !== undefined && !isPlainObject(config.modelOverrides)) {
    errors.push("modelOverrides must be an object");
  }

  return errors;
}

function resolveSymlinkStep(baseDir, rawTarget) {
  const root = isAbsolute(rawTarget) ? parse(rawTarget).root : "";
  let curr = root || baseDir;
  const parts = rawTarget.slice(root.length).split(/[\\/]+/);
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      curr = dirname(realpathSync(curr));
    } else {
      curr = join(curr, part);
    }
  }
  return curr;
}

function resolveAtomicTarget(filePath) {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (error) {
    if (error?.code === "ENOENT") return filePath;
    throw error;
  }
  if (!stat.isSymbolicLink()) return filePath;

  try {
    return realpathSync(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  let current = filePath;
  for (let hops = 0; hops <= 40; hops += 1) {
    let linkStat;
    try {
      linkStat = lstatSync(current);
    } catch (error) {
      if (error?.code === "ENOENT") return current;
      throw error;
    }
    if (!linkStat.isSymbolicLink()) return current;
    if (hops === 40) break;
    const parentDir = dirname(current);
    let baseDir = parentDir;
    try {
      baseDir = realpathSync(parentDir);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    current = resolveSymlinkStep(baseDir, readlinkSync(current));
  }
  const error = new Error(`Too many levels of symbolic links: ${filePath}`);
  error.code = "ELOOP";
  throw error;
}

function writeFileAtomic(filePath, content) {
  const targetPath = resolveAtomicTarget(filePath);
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tempDir = mkdtempSync(join(dir, ".rafistack-tmp-"));
  const tempFile = join(tempDir, "file");
  try {
    writeFileSync(tempFile, content, "utf8");
    renameSync(tempFile, targetPath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const CLAUDE_REAL_SLUGS = new Set(["opus", "fable", "sonnet", "haiku"]);
const CLAUDE_VALID_SLUGS = new Set([...CLAUDE_REAL_SLUGS, "inherit-parent", "auto"]);
const CLAUDE_DEFAULT_CROSS_JUDGE_POOL = Object.freeze(["opus", "fable", "sonnet", "haiku"]);

const AGY_REAL_TIERS = new Set(["pro", "flash", "flash_lite"]);
const AGY_VALID_MODELS = new Set(["inherit", "inherit-parent", "auto", ...AGY_REAL_TIERS]);

const CODEX_SLUG_RE = /^[a-z0-9][a-z0-9.-]*$/;
const PSTACK_ALIASES = new Set(["inherit", "inherit-parent", "auto"]);
const PSTACK_RUNTIME_ORDER = Object.freeze(["claude", "antigravity", "codex"]);

const SINGLE_ROLE_SOURCES = Object.freeze({
  "feature, refactoring": "feature",
  "bug-fix": "bugFix",
  "perf-issue": "bugFix",
  hillclimb: "bugFix",
  "judgment and prose": "judgment",
  "strongest judgment": "judgment",
  "swarm workers": "quick",
  "no-comments reviewer": "quick",
});

const PANEL_ROLE_SOURCES = Object.freeze({
  "arena runners": "arena",
  "interrogate reviewers": "interrogate",
  "thermos reviewers": "thermos",
});

function normalizeClaudeModel(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (CLAUDE_VALID_SLUGS.has(trimmed)) return trimmed;
  const match = /^claude-(?:[0-9.]+-)*(opus|fable|sonnet|haiku)(?:-|$)/.exec(trimmed);
  return match ? match[1] : null;
}

function normalizeAntigravityModel(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return AGY_VALID_MODELS.has(trimmed) ? trimmed : null;
}

function normalizeCodexModel(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "inherit-parent" || trimmed === "auto") return trimmed;
  return CODEX_SLUG_RE.test(trimmed) ? trimmed : null;
}

const PSTACK_RUNTIMES = Object.freeze({
  claude: {
    resolveConfigDir: ({ home, env }) => env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
    resolveInclude: ({ home, env, sheetPath }) => {
      const configDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
      return {
        filePath: join(configDir, "CLAUDE.md"),
        line: env.CLAUDE_CONFIG_DIR ? `@${resolve(sheetPath)}` : "@~/.claude/pstack-models.md",
      };
    },
    supportsEffort: true,
    normalizeModel: normalizeClaudeModel,
    isCrossJudgeCandidate: (slug) => CLAUDE_REAL_SLUGS.has(slug),
    useDefaultModelFallback: true,
    strongestUsesDefaultModel: false,
    defaultRoleFallback: "opus",
    roleFallbackOverrides: Object.freeze({
      "feature, refactoring": "sonnet",
      "strongest judgment": "fable",
    }),
    crossJudgeFallback: CLAUDE_DEFAULT_CROSS_JUDGE_POOL,
  },
  antigravity: {
    resolveConfigDir: ({ home }) => join(home, ".gemini", "config"),
    resolveInclude: () => null,
    supportsEffort: false,
    normalizeModel: normalizeAntigravityModel,
    isCrossJudgeCandidate: (slug) => AGY_REAL_TIERS.has(slug),
    useDefaultModelFallback: false,
    strongestUsesDefaultModel: false,
    defaultRoleFallback: "inherit",
    roleFallbackOverrides: Object.freeze({}),
    crossJudgeFallback: Object.freeze(["inherit"]),
  },
  codex: {
    resolveConfigDir: ({ home, env }) => env.CODEX_HOME || join(home, ".codex"),
    resolveInclude: () => null,
    supportsEffort: true,
    normalizeModel: normalizeCodexModel,
    isCrossJudgeCandidate: (slug) => !PSTACK_ALIASES.has(slug),
    useDefaultModelFallback: true,
    strongestUsesDefaultModel: true,
    defaultRoleFallback: "inherit-parent",
    roleFallbackOverrides: Object.freeze({}),
    crossJudgeFallback: Object.freeze(["inherit-parent"]),
  },
});

function entryTargetsRuntime(entry, runtimeName, defaultHarness) {
  if (!isPlainObject(entry)) return false;
  const targetHarness = entry.harness || defaultHarness || "";
  return targetHarness === runtimeName;
}

function resolveSingleRoleEntry(entry, runtimeName, spec, defaultHarness, fallbackSlug) {
  if (!entryTargetsRuntime(entry, runtimeName, defaultHarness)) return null;
  const rawModel = typeof entry.model === "string" ? entry.model.trim() : "";
  if (!rawModel) {
    return fallbackSlug ? { slug: fallbackSlug, effort: entry.effort || "" } : null;
  }
  const normalized = spec.normalizeModel(rawModel);
  if (!normalized) return null;
  return { slug: normalized, effort: entry.effort || "" };
}

function resolvePanelRoleEntries(list, runtimeName, spec, defaultHarness, defaultRuntimeModel) {
  if (!Array.isArray(list)) return [];
  const resolved = [];
  for (const entry of list) {
    if (!entryTargetsRuntime(entry, runtimeName, defaultHarness)) continue;
    const rawModel = typeof entry.model === "string" ? entry.model.trim() : "";
    const normalized = rawModel ? spec.normalizeModel(rawModel) : defaultRuntimeModel;
    if (!normalized) continue;
    resolved.push({ slug: normalized, effort: entry.effort || "" });
  }
  return resolved;
}

function formatSheetEntry(slug, effort, defaultEffort, supportsEffort) {
  if (!supportsEffort) return slug;
  const cleanEffort = typeof effort === "string" && VALID_EFFORTS.has(effort.trim()) ? effort.trim() : "";
  if (cleanEffort && cleanEffort !== defaultEffort) {
    return `${slug} @${cleanEffort}`;
  }
  return slug;
}

function parseSessionHookLine(content) {
  if (typeof content !== "string") return null;
  const cleaned = content.replace(/^\uFEFF/, "");
  let found = null;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const match = /^session hook\s*:\s*(on|off)\s*$/.exec(rawLine.trim());
    if (match) found = match[1];
  }
  return found;
}

function hasPstackIncludeLine(content) {
  return content
    .split(/\r?\n/)
    .some((line) => /^@.*pstack-models\.md$/.test(line.trim()));
}

function isPermissionError(error) {
  return error?.code === "EACCES" || error?.code === "EPERM" || error?.code === "EROFS";
}

function collectReferencedRuntimes(globalConfig) {
  const referenced = new Set();
  if (!isPlainObject(globalConfig)) return referenced;
  if (VALID_HARNESSES.has(globalConfig.defaultHarness)) {
    referenced.add(globalConfig.defaultHarness);
  }
  if (isPlainObject(globalConfig.roles)) {
    for (const target of Object.values(globalConfig.roles)) {
      if (isPlainObject(target) && VALID_HARNESSES.has(target.harness)) {
        referenced.add(target.harness);
      }
    }
  }
  if (isPlainObject(globalConfig.reviews)) {
    for (const panelName of ["default", "interrogate", "thermos", "arena"]) {
      const list = globalConfig.reviews[panelName];
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (isPlainObject(entry) && VALID_HARNESSES.has(entry.harness)) {
          referenced.add(entry.harness);
        }
      }
    }
    const gateList = globalConfig.reviews.queueGate?.reviewers;
    if (Array.isArray(gateList)) {
      for (const entry of gateList) {
        if (isPlainObject(entry) && VALID_HARNESSES.has(entry.harness)) {
          referenced.add(entry.harness);
        }
      }
    }
  }
  return referenced;
}

function selectTargetRuntimes(globalConfig, { home, env, runtimes }) {
  if (runtimes !== null && runtimes !== undefined) {
    if (!Array.isArray(runtimes)) {
      throw new Error("runtimes must be an array of runtime names");
    }
    const validated = [];
    for (const runtimeName of runtimes) {
      if (!VALID_HARNESSES.has(runtimeName)) {
        throw new Error(`Unknown runtime "${runtimeName}" (expected ${PSTACK_RUNTIME_ORDER.join(", ")})`);
      }
      if (!validated.includes(runtimeName)) validated.push(runtimeName);
    }
    return validated;
  }

  const referenced = collectReferencedRuntimes(globalConfig);
  return PSTACK_RUNTIME_ORDER.filter((runtimeName) => {
    if (referenced.has(runtimeName)) return true;
    return existsSync(PSTACK_RUNTIMES[runtimeName].resolveConfigDir({ home, env }));
  });
}

export function renderPstackSheet(runtime, globalConfig, { existingSessionHook = null } = {}) {
  const spec = PSTACK_RUNTIMES[runtime];
  if (!spec) {
    throw new Error(`Unknown runtime "${runtime}" (expected ${PSTACK_RUNTIME_ORDER.join(", ")})`);
  }

  const cfg = isPlainObject(globalConfig) ? globalConfig : {};
  const defaultHarness = typeof cfg.defaultHarness === "string" ? cfg.defaultHarness : "";
  const defaultRuntimeModel =
    spec.useDefaultModelFallback && defaultHarness === runtime ? spec.normalizeModel(cfg.defaultModel) : null;
  const defaultEffort =
    typeof cfg.defaultEffort === "string" && VALID_EFFORTS.has(cfg.defaultEffort.trim())
      ? cfg.defaultEffort.trim()
      : "session";
  const sessionHook =
    existingSessionHook === "off"
      ? "off"
      : VALID_SESSION_HOOKS.has(cfg.sessionHook)
        ? cfg.sessionHook
        : "on";

  const rolesObj = isPlainObject(cfg.roles) ? cfg.roles : {};
  const reviewsObj = isPlainObject(cfg.reviews) ? cfg.reviews : {};

  const fallbackForRole = (roleLabel) => {
    const roleDefault = spec.roleFallbackOverrides[roleLabel] || spec.defaultRoleFallback;
    if (roleLabel === "strongest judgment" && !spec.strongestUsesDefaultModel) {
      return roleDefault;
    }
    return defaultRuntimeModel || roleDefault;
  };

  const resolveCrossJudgePool = () => {
    const pool = [];
    const addSlug = (slug) => {
      if (slug && spec.isCrossJudgeCandidate(slug) && !pool.includes(slug)) {
        pool.push(slug);
      }
    };
    for (const entry of resolvePanelRoleEntries(reviewsObj.arena, runtime, spec, defaultHarness, defaultRuntimeModel)) {
      addSlug(entry.slug);
    }
    for (const entry of resolvePanelRoleEntries(reviewsObj.default, runtime, spec, defaultHarness, defaultRuntimeModel)) {
      addSlug(entry.slug);
    }
    const judgmentEntry = resolveSingleRoleEntry(rolesObj.judgment, runtime, spec, defaultHarness, null);
    if (judgmentEntry) addSlug(judgmentEntry.slug);
    if (defaultRuntimeModel) addSlug(defaultRuntimeModel);
    return pool.length > 0 ? pool : [...spec.crossJudgeFallback];
  };

  const roleLines = [];
  for (const roleLabel of PSTACK_ROLES) {
    if (roleLabel === "arena cross-judge pool") {
      roleLines.push(`${roleLabel}: ${resolveCrossJudgePool().join(", ")}`);
      continue;
    }

    const singleSource = SINGLE_ROLE_SOURCES[roleLabel];
    if (singleSource) {
      const fallbackSlug = fallbackForRole(roleLabel);
      const resolved = resolveSingleRoleEntry(rolesObj[singleSource], runtime, spec, defaultHarness, fallbackSlug);
      const formatted = resolved
        ? formatSheetEntry(resolved.slug, resolved.effort, defaultEffort, spec.supportsEffort)
        : fallbackSlug;
      roleLines.push(`${roleLabel}: ${formatted}`);
      continue;
    }

    const panelSource = PANEL_ROLE_SOURCES[roleLabel];
    const specificEntries = resolvePanelRoleEntries(
      reviewsObj[panelSource],
      runtime,
      spec,
      defaultHarness,
      defaultRuntimeModel,
    );
    const panelEntries =
      specificEntries.length > 0
        ? specificEntries
        : resolvePanelRoleEntries(reviewsObj.default, runtime, spec, defaultHarness, defaultRuntimeModel);
    if (panelEntries.length > 0) {
      const formattedList = panelEntries.map((entry) =>
        formatSheetEntry(entry.slug, entry.effort, defaultEffort, spec.supportsEffort),
      );
      roleLines.push(`${roleLabel}: ${formattedList.join(", ")}`);
    } else {
      roleLines.push(`${roleLabel}: ${fallbackForRole(roleLabel)}`);
    }
  }

  const lines = [
    "# pstack model configuration",
    "",
    "Generated by rafistack `/setup` from `~/.config/rafistack/config.json`. Re-run `setup-repo.mjs sync-pstack` or `/setup` to update.",
    "",
    ...roleLines,
    "",
  ];
  if (spec.supportsEffort) {
    lines.push(`default effort: ${defaultEffort}`);
  }
  lines.push(`session hook: ${sessionHook}`);
  return `${lines.join("\n")}\n`;
}

export function syncPstackSheets(
  globalConfig,
  { home = homedir(), env = process.env, runtimes = null, dryRun = false, explicitSessionHook = false } = {},
) {
  const targetRuntimes = selectTargetRuntimes(globalConfig, { home, env, runtimes });
  const results = [];

  for (const runtimeName of targetRuntimes) {
    const spec = PSTACK_RUNTIMES[runtimeName];
    const configDir = spec.resolveConfigDir({ home, env });
    const sheetPath = join(configDir, "pstack-models.md");
    const includeSpec = spec.resolveInclude({ home, env, sheetPath });

    let existingText = null;
    let readPermissionError = null;
    try {
      if (existsSync(sheetPath)) {
        existingText = readFileSync(sheetPath, "utf8");
      }
    } catch (error) {
      if (isPermissionError(error)) {
        readPermissionError = error;
      } else {
        throw error;
      }
    }

    const existingSessionHook = explicitSessionHook ? null : parseSessionHookLine(existingText);
    const content = renderPstackSheet(runtimeName, globalConfig, { existingSessionHook });
    const changed = existingText !== content;
    const makeResult = (status, { didChange = changed, includeUpdated = false, error = null } = {}) => ({
      runtime: runtimeName,
      path: sheetPath,
      status,
      changed: didChange,
      includePath: includeSpec?.filePath || null,
      includeLine: includeSpec?.line || null,
      includeUpdated,
      content,
      error,
    });

    if (readPermissionError) {
      results.push(makeResult("blocked", { didChange: false, error: readPermissionError.message }));
      continue;
    }

    if (!dryRun && changed) {
      try {
        writeFileAtomic(sheetPath, content);
      } catch (error) {
        if (isPermissionError(error)) {
          results.push(makeResult("blocked", { didChange: false, error: error.message }));
          continue;
        }
        throw error;
      }
    }

    let includeUpdated = false;
    if (includeSpec) {
      try {
        const existingIncludeText = existsSync(includeSpec.filePath)
          ? readFileSync(includeSpec.filePath, "utf8")
          : "";
        if (!hasPstackIncludeLine(existingIncludeText)) {
          includeUpdated = true;
          if (!dryRun) {
            const prefix =
              existingIncludeText.length === 0
                ? ""
                : existingIncludeText.endsWith("\n")
                  ? existingIncludeText
                  : `${existingIncludeText}\n`;
            writeFileAtomic(includeSpec.filePath, `${prefix}${includeSpec.line}\n`);
          }
        }
      } catch (error) {
        if (isPermissionError(error)) {
          results.push(makeResult("blocked", { error: error.message }));
          continue;
        }
        throw error;
      }
    }

    results.push(makeResult(dryRun ? "dry-run" : changed ? "written" : "unchanged", { includeUpdated }));
  }

  return results;
}

function ensureLocalGitignore(root, { dryRun = false } = {}) {
  const gitignorePath = join(root, ".gitignore");
  if (isLocalOverrideIgnored(root)) {
    return { gitignorePath, gitignoreUpdated: false };
  }
  if (!dryRun) {
    const current = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
    const prefix = current.length === 0 ? "" : current.endsWith("\n") ? current : `${current}\n`;
    writeFileAtomic(gitignorePath, `${prefix}${LOCAL_OVERRIDE_REL}\n`);
  }
  return { gitignorePath, gitignoreUpdated: true };
}

export function applyToolkit(
  repoRoot,
  patch,
  { ensureGitignore = true, dryRun = false } = {},
) {
  const root = resolveRepoRoot(repoRoot);
  const toolkitPath = join(root, TOOLKIT_REL);
  const existing = readJsonIfExists(toolkitPath);
  if (existing.error) {
    throw new Error(existing.error);
  }

  // Merge order: schema defaults <- existing toolkit.json (preserves manual edits) <- explicit patch.
  // Keep queue.harness empty by default in committed toolkit.json so developers can switch providers freely.
  const merged = deepMerge(deepMerge(clone(DEFAULT_TOOLKIT), existing.data || {}), patch || {});
  const errors = validateToolkitConfig(merged);
  if (errors.length) {
    throw new Error(`Invalid toolkit config:\n- ${errors.join("\n- ")}`);
  }

  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  const previousText = existing.exists ? readFileSync(toolkitPath, "utf8") : null;
  const changed = previousText !== serialized;

  if (!dryRun && changed) {
    writeFileAtomic(toolkitPath, serialized);
  }

  const { gitignorePath, gitignoreUpdated } = ensureGitignore
    ? ensureLocalGitignore(root, { dryRun })
    : { gitignorePath: join(root, ".gitignore"), gitignoreUpdated: false };

  return {
    dryRun,
    changed,
    toolkitPath,
    gitignorePath,
    gitignoreUpdated,
    config: merged,
  };
}

export function applyGlobalConfig(
  patch,
  { dryRun = false, syncPstack = true, runtimes = null, home = homedir(), env = process.env } = {},
) {
  const globalPath = resolveGlobalConfigPath({ home, env });
  const existing = readJsonIfExists(globalPath);
  if (existing.error) {
    throw new Error(existing.error);
  }

  const merged = deepMerge(deepMerge(clone(DEFAULT_GLOBAL_CONFIG), existing.data || {}), patch || {});
  const errors = validateGlobalConfig(merged);
  if (errors.length) {
    throw new Error(`Invalid global config:\n- ${errors.join("\n- ")}`);
  }

  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  const previousText = existing.exists ? readFileSync(globalPath, "utf8") : null;
  const changed = previousText !== serialized;

  if (!dryRun && changed) {
    writeFileAtomic(globalPath, serialized);
  }

  const pstackSheets =
    syncPstack !== false
      ? syncPstackSheets(merged, {
          home,
          env,
          runtimes,
          dryRun,
          explicitSessionHook: patch?.sessionHook !== undefined,
        })
      : [];

  return {
    dryRun,
    changed,
    globalConfigPath: globalPath,
    config: merged,
    pstackSheets,
  };
}

export function applyLocalOverrides(
  repoRoot,
  patch,
  { ensureGitignore = true, dryRun = false, home = homedir(), env = process.env } = {},
) {
  const root = resolveRepoRoot(repoRoot);
  const localPath = join(root, LOCAL_OVERRIDE_REL);
  const existing = readJsonIfExists(localPath);
  if (existing.error) {
    throw new Error(existing.error);
  }

  const mergedLocal = deepMerge(existing.data || {}, patch || {});

  // Validate against effective combined config before writing.
  const toolkitCfg = readJsonIfExists(join(root, TOOLKIT_REL));
  if (toolkitCfg.error) throw new Error(toolkitCfg.error);
  const globalCfg = readJsonIfExists(resolveGlobalConfigPath({ home, env }));
  if (globalCfg.error) throw new Error(globalCfg.error);

  const preview = deepMerge(deepMerge(clone(DEFAULT_TOOLKIT), toolkitCfg.data || {}), mergedLocal);
  const errors = validateToolkitConfig(preview);
  if (errors.length) {
    throw new Error(`Invalid local overrides:\n- ${errors.join("\n- ")}`);
  }

  const serialized = `${JSON.stringify(mergedLocal, null, 2)}\n`;
  const previousText = existing.exists ? readFileSync(localPath, "utf8") : null;
  const changed = previousText !== serialized;

  if (!dryRun && changed) {
    writeFileAtomic(localPath, serialized);
  }

  const { gitignorePath, gitignoreUpdated } = ensureGitignore
    ? ensureLocalGitignore(root, { dryRun })
    : { gitignorePath: join(root, ".gitignore"), gitignoreUpdated: false };

  return {
    dryRun,
    changed,
    localOverridesPath: localPath,
    gitignorePath,
    gitignoreUpdated,
    localOverrides: mergedLocal,
  };
}

export function resolveEffectiveConfig(repoRoot, { home = homedir(), env = process.env } = {}) {
  const root = resolveRepoRoot(repoRoot);
  const globalPath = resolveGlobalConfigPath({ home, env });
  const toolkitPath = join(root, TOOLKIT_REL);
  const localPath = join(root, LOCAL_OVERRIDE_REL);

  const globalCfg = readJsonIfExists(globalPath);
  const toolkitCfg = readJsonIfExists(toolkitPath);
  const localCfg = readJsonIfExists(localPath);

  for (const res of [globalCfg, toolkitCfg, localCfg]) {
    if (res.error) throw new Error(res.error);
  }

  const resolvedGlobal = deepMerge(clone(DEFAULT_GLOBAL_CONFIG), globalCfg.data || {});
  const globalErrors = validateGlobalConfig(resolvedGlobal);
  if (globalErrors.length) {
    throw new Error(`Invalid global config:\n- ${globalErrors.join("\n- ")}`);
  }

  const base = clone(DEFAULT_TOOLKIT);
  const merged = deepMerge(deepMerge(base, toolkitCfg.data || {}), localCfg.data || {});

  // Apply machine-local runtime defaults wherever the project/local files left them unset.
  if (!merged.queue.harness) {
    merged.queue.harness = resolvedGlobal.defaultHarness || "antigravity";
  }
  // defaultModel names a model of a pstack runtime; an empty t3 model means the T3 project default.
  if (!merged.queue.model && resolvedGlobal.defaultModel && merged.queue.harness !== "t3") {
    merged.queue.model = resolvedGlobal.defaultModel;
  }
  if (!merged.queue.effort && resolvedGlobal.defaultEffort) {
    merged.queue.effort = resolvedGlobal.defaultEffort;
  }

  const projectSetReview =
    (toolkitCfg.data?.queue?.review && toolkitCfg.data.queue.review.mode && toolkitCfg.data.queue.review.mode !== "none") ||
    (localCfg.data?.queue?.review && localCfg.data.queue.review.mode !== undefined);
  if (
    !projectSetReview &&
    resolvedGlobal.reviews?.queueGate?.enabled &&
    Array.isArray(resolvedGlobal.reviews.queueGate.reviewers) &&
    resolvedGlobal.reviews.queueGate.reviewers.length > 0
  ) {
    merged.queue.review = {
      ...merged.queue.review,
      mode: resolvedGlobal.reviews.mode !== "none" ? resolvedGlobal.reviews.mode : "cross-provider",
      reviewers: clone(resolvedGlobal.reviews.queueGate.reviewers),
    };
  }

  const errors = validateToolkitConfig(merged);
  if (errors.length) {
    throw new Error(`Invalid effective toolkit config:\n- ${errors.join("\n- ")}`);
  }

  return {
    repoRoot: root,
    sources: {
      global: globalCfg.exists ? globalPath : null,
      project: toolkitCfg.exists ? toolkitPath : null,
      local: localCfg.exists ? localPath : null,
    },
    user: {
      language: resolvedGlobal.language || "en",
      defaultHarness: resolvedGlobal.defaultHarness || merged.queue.harness,
      defaultModel: resolvedGlobal.defaultModel || "",
      defaultEffort: resolvedGlobal.defaultEffort || "",
      sessionHook: resolvedGlobal.sessionHook || "on",
      roles: resolvedGlobal.roles || {},
      reviews: resolvedGlobal.reviews || clone(DEFAULT_GLOBAL_CONFIG.reviews),
      modelOverrides: isPlainObject(resolvedGlobal.modelOverrides) ? resolvedGlobal.modelOverrides : {},
    },
    config: merged,
  };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    return { command: "help", opts: {} };
  }
  const opts = {
    repo: process.cwd(),
    configJson: null,
    configFile: null,
    ensureGitignore: true,
    dryRun: false,
    syncPstack: true,
    runtimes: null,
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--repo") opts.repo = rest[++i];
    else if (arg === "--config-json") opts.configJson = rest[++i];
    else if (arg === "--config-file") opts.configFile = rest[++i];
    else if (arg === "--no-gitignore") opts.ensureGitignore = false;
    else if (arg === "--ensure-gitignore") opts.ensureGitignore = true;
    else if (arg === "--no-sync-pstack") opts.syncPstack = false;
    else if (arg === "--runtimes") {
      const raw = rest[++i];
      if (!raw || raw.startsWith("-")) {
        throw new Error("--runtimes requires a comma-separated list (claude,antigravity,codex)");
      }
      const parsed = raw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      if (parsed.length === 0) {
        throw new Error("--runtimes must include at least one runtime (claude,antigravity,codex)");
      }
      opts.runtimes = parsed;
    } else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--help" || arg === "-h") return { command: "help", opts };
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command: command || "help", opts };
}

function readPatchArg(opts) {
  if (opts.configJson && opts.configFile) {
    throw new Error("Pass only one of --config-json or --config-file");
  }
  if (opts.configJson) return JSON.parse(opts.configJson);
  if (opts.configFile) return JSON.parse(readFileSync(opts.configFile, "utf8"));
  return {};
}

const USAGE = `Usage: node setup-repo.mjs <detect|apply|apply-global|apply-local|sync-pstack|effective> [options]

Commands:
  detect        Inspect root + monorepo subpackages, git branches, harnesses, hooks, and configs
  apply         Idempotently merge and validate .agents/toolkit.json (and update .gitignore)
  apply-global  Idempotently merge and validate ~/.config/rafistack/config.json and sync pstack-models.md
  apply-local   Idempotently merge and validate .agents/toolkit.local.json (gitignored)
  sync-pstack   Regenerate native pstack-models.md sheets from ~/.config/rafistack/config.json
  effective     Resolve merged defaults + global + .agents/toolkit.json + .agents/toolkit.local.json

Options:
  --repo <path>          Target repository path (defaults to current working directory)
  --config-json <json>   JSON patch object for apply / apply-global / apply-local
  --config-file <path>   Path to JSON patch file for apply / apply-global / apply-local
  --no-gitignore         Skip adding .agents/toolkit.local.json to .gitignore
  --no-sync-pstack       Skip syncing pstack-models.md sheets during apply-global
  --runtimes <csv>       Limit pstack-models.md sync to comma-separated runtimes (claude,antigravity,codex)
  --dry-run              Preview changes without writing files
`;

export function main(argv, { home = homedir(), env = process.env } = {}) {
  const { command, opts } = parseArgs(argv);
  if (command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command === "detect") {
    console.log(JSON.stringify(detectRepo(opts.repo, { home, env }), null, 2));
    return 0;
  }
  if (command === "effective") {
    console.log(JSON.stringify(resolveEffectiveConfig(opts.repo, { home, env }), null, 2));
    return 0;
  }
  if (command === "apply") {
    const patch = readPatchArg(opts);
    const result = applyToolkit(opts.repo, patch, {
      ensureGitignore: opts.ensureGitignore,
      dryRun: opts.dryRun,
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (command === "apply-global") {
    const patch = readPatchArg(opts);
    const result = applyGlobalConfig(patch, {
      dryRun: opts.dryRun,
      syncPstack: opts.syncPstack,
      runtimes: opts.runtimes,
      home,
      env,
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (command === "sync-pstack") {
    const globalPath = resolveGlobalConfigPath({ home, env });
    const existing = readJsonIfExists(globalPath);
    if (existing.error) {
      throw new Error(existing.error);
    }
    const merged = deepMerge(clone(DEFAULT_GLOBAL_CONFIG), existing.data || {});
    const errors = validateGlobalConfig(merged);
    if (errors.length) {
      throw new Error(`Invalid global config:\n- ${errors.join("\n- ")}`);
    }
    const pstackSheets = syncPstackSheets(merged, {
      home,
      env,
      runtimes: opts.runtimes,
      dryRun: opts.dryRun,
    });
    console.log(JSON.stringify({ dryRun: opts.dryRun, globalConfigPath: globalPath, pstackSheets }, null, 2));
    return 0;
  }
  if (command === "apply-local") {
    const patch = readPatchArg(opts);
    const result = applyLocalOverrides(opts.repo, patch, {
      ensureGitignore: opts.ensureGitignore,
      dryRun: opts.dryRun,
      home,
      env,
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
