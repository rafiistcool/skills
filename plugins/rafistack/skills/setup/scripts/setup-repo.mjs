#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_PROVIDERS = new Set(["linear", "github", "local"]);
export const VALID_MERGE_LEVELS = new Set(["A", "B", "C"]);
export const VALID_HARNESSES = new Set(["antigravity", "claude", "codex"]);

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
    maxConcurrentSpecs: 1,
    maxConcurrentTickets: 5,
    defaultMergeLevel: "B",
    harness: "antigravity",
  },
  commands: {
    test: "",
    testFast: "",
    lint: "",
    typecheck: "",
    build: "",
  },
  checks: {
    languageChecks: [],
  },
});

const LOCAL_OVERRIDE_REL = ".agents/toolkit.local.json";
const TOOLKIT_REL = ".agents/toolkit.json";

function clone(value) {
  return JSON.parse(JSON.stringify(value));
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

function detectNodePackageManager(repoRoot, pkg) {
  if (typeof pkg?.packageManager === "string") {
    const pm = pkg.packageManager.split("@")[0].trim();
    if (["pnpm", "bun", "yarn", "npm"].includes(pm)) return pm;
  }
  if (existsSync(join(repoRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repoRoot, "bun.lock")) || existsSync(join(repoRoot, "bun.lockb"))) return "bun";
  if (existsSync(join(repoRoot, "yarn.lock"))) return "yarn";
  if (existsSync(join(repoRoot, "package-lock.json"))) return "npm";
  return "npm";
}

function formatRunScript(pm, scriptName) {
  if (pm === "yarn") return `yarn ${scriptName}`;
  if (pm === "pnpm") return `pnpm ${scriptName}`;
  if (pm === "bun") return `bun run ${scriptName}`;
  return scriptName === "test" ? "npm test" : `npm run ${scriptName}`;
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

function detectMakefileTargets(repoRoot) {
  const makefile = join(repoRoot, "Makefile");
  if (!existsSync(makefile)) return new Set();
  const content = readFileSync(makefile, "utf8");
  const targets = new Set();
  for (const line of content.split("\n")) {
    const match = /^([a-zA-Z0-9_.-]+)\s*:/.exec(line);
    if (match && !match[1].startsWith(".")) targets.add(match[1]);
  }
  return targets;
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
  const stacks = new Set();
  let packageManager = null;
  const detectedCommands = { test: "", testFast: "", lint: "", typecheck: "", build: "" };
  const languageChecks = new Set();

  // Node / TypeScript
  const pkgResult = readJsonIfExists(join(root, "package.json"));
  if (pkgResult.exists && isPlainObject(pkgResult.data)) {
    const pkg = pkgResult.data;
    stacks.add("node");
    packageManager = detectNodePackageManager(root, pkg);
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    if (existsSync(join(root, "tsconfig.json")) || "typescript" in deps) {
      stacks.add("typescript");
      languageChecks.add("tsc");
    }
    if ("eslint" in deps || existsSync(join(root, "eslint.config.js")) || existsSync(join(root, "eslint.config.mjs")) || existsSync(join(root, ".eslintrc.json"))) {
      languageChecks.add("eslint");
    }
    if ("@biomejs/biome" in deps || existsSync(join(root, "biome.json")) || existsSync(join(root, "biome.jsonc"))) {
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
      detectedCommands.test = formatRunScript(packageManager, testScript);
    }
    if (testFastScript) detectedCommands.testFast = formatRunScript(packageManager, testFastScript);
    if (lintScript) detectedCommands.lint = formatRunScript(packageManager, lintScript);
    if (typecheckScript) detectedCommands.typecheck = formatRunScript(packageManager, typecheckScript);
    if (buildScript) detectedCommands.build = formatRunScript(packageManager, buildScript);
  } else if (existsSync(join(root, "tools", "build-check.mjs"))) {
    stacks.add("node");
    detectedCommands.test = "node tools/build-check.mjs";
    detectedCommands.build = "node tools/build-check.mjs";
  }

  // Python
  if (existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "requirements.txt"))) {
    stacks.add("python");
    const pyproject = existsSync(join(root, "pyproject.toml"))
      ? readFileSync(join(root, "pyproject.toml"), "utf8")
      : "";
    if (!packageManager) {
      if (existsSync(join(root, "uv.lock"))) packageManager = "uv";
      else if (existsSync(join(root, "poetry.lock"))) packageManager = "poetry";
      else packageManager = "pip";
    }
    const runner = packageManager === "uv" ? "uv run " : packageManager === "poetry" ? "poetry run " : "";
    if (!detectedCommands.test && (/pytest/i.test(pyproject) || existsSync(join(root, "tests")))) {
      detectedCommands.test = `${runner}pytest`;
    }
    if (/ruff/i.test(pyproject) || existsSync(join(root, "ruff.toml"))) {
      languageChecks.add("ruff");
      if (!detectedCommands.lint) detectedCommands.lint = `${runner}ruff check .`;
    }
    if (/mypy/i.test(pyproject)) {
      languageChecks.add("mypy");
      if (!detectedCommands.typecheck) detectedCommands.typecheck = `${runner}mypy .`;
    }
    if (/pyright/i.test(pyproject) || existsSync(join(root, "pyrightconfig.json"))) {
      languageChecks.add("pyright");
      if (!detectedCommands.typecheck) detectedCommands.typecheck = `${runner}pyright`;
    }
  }

  // Rust
  if (existsSync(join(root, "Cargo.toml"))) {
    stacks.add("rust");
    if (!packageManager) packageManager = "cargo";
    languageChecks.add("clippy");
    languageChecks.add("rustfmt");
    if (!detectedCommands.test) detectedCommands.test = "cargo test";
    if (!detectedCommands.lint) detectedCommands.lint = "cargo clippy --all-targets";
    if (!detectedCommands.typecheck) detectedCommands.typecheck = "cargo check --all-targets";
    if (!detectedCommands.build) detectedCommands.build = "cargo build";
  }

  // Go
  if (existsSync(join(root, "go.mod"))) {
    stacks.add("go");
    if (!packageManager) packageManager = "go";
    languageChecks.add("go-vet");
    languageChecks.add("gofmt");
    if (!detectedCommands.test) detectedCommands.test = "go test ./...";
    if (!detectedCommands.lint) detectedCommands.lint = "go vet ./...";
    if (!detectedCommands.build) detectedCommands.build = "go build ./...";
  }

  // Makefile fallbacks
  const makeTargets = detectMakefileTargets(root);
  if (!detectedCommands.test && makeTargets.has("test")) detectedCommands.test = "make test";
  if (!detectedCommands.lint && makeTargets.has("lint")) detectedCommands.lint = "make lint";
  if (!detectedCommands.typecheck && makeTargets.has("typecheck")) detectedCommands.typecheck = "make typecheck";
  if (!detectedCommands.build && makeTargets.has("build")) detectedCommands.build = "make build";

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

  return {
    repoRoot: root,
    stacks: [...stacks].sort(),
    packageManager,
    detectedCommands,
    detectedLanguageChecks: [...languageChecks].sort(),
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
    if (!Number.isInteger(config.queue.maxConcurrentSpecs) || config.queue.maxConcurrentSpecs < 1) {
      errors.push("queue.maxConcurrentSpecs must be an integer >= 1");
    }
    if (!Number.isInteger(config.queue.maxConcurrentTickets) || config.queue.maxConcurrentTickets < 1) {
      errors.push("queue.maxConcurrentTickets must be an integer >= 1");
    }
    if (!VALID_MERGE_LEVELS.has(config.queue.defaultMergeLevel)) {
      errors.push(`queue.defaultMergeLevel must be one of ${[...VALID_MERGE_LEVELS].join(", ")}`);
    }
    if (!VALID_HARNESSES.has(config.queue.harness)) {
      errors.push(`queue.harness must be one of ${[...VALID_HARNESSES].join(", ")}`);
    }
  }

  if (!isPlainObject(config.commands)) {
    errors.push("commands must be an object");
  } else {
    for (const field of ["test", "testFast", "lint", "typecheck", "build"]) {
      if (typeof config.commands[field] !== "string") {
        errors.push(`commands.${field} must be a string`);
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

function writeFileAtomic(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempDir = mkdtempSync(join(dir, ".rafistack-tmp-"));
  const tempFile = join(tempDir, "file");
  try {
    writeFileSync(tempFile, content, "utf8");
    renameSync(tempFile, filePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function applyToolkit(
  repoRoot,
  patch,
  { ensureGitignore = true, dryRun = false, home = homedir(), env = process.env } = {},
) {
  const root = resolveRepoRoot(repoRoot);
  const toolkitPath = join(root, TOOLKIT_REL);
  const existing = readJsonIfExists(toolkitPath);
  if (existing.error) {
    throw new Error(existing.error);
  }

  const globalConfig = readJsonIfExists(resolveGlobalConfigPath({ home, env }));
  const baseDefaults = clone(DEFAULT_TOOLKIT);
  if (globalConfig.data?.defaultHarness && VALID_HARNESSES.has(globalConfig.data.defaultHarness)) {
    baseDefaults.queue.harness = globalConfig.data.defaultHarness;
  }

  // Merge order: schema defaults <- existing toolkit.json (preserves manual edits) <- explicit patch.
  const merged = deepMerge(deepMerge(baseDefaults, existing.data || {}), patch || {});
  const errors = validateToolkitConfig(merged);
  if (errors.length) {
    throw new Error(`Invalid toolkit config:\n- ${errors.join("\n- ")}`);
  }

  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  const previousText = existing.exists ? readFileSync(toolkitPath, "utf8") : null;
  const changed = previousText !== serialized;

  let gitignoreUpdated = false;
  const gitignorePath = join(root, ".gitignore");
  const needsGitignoreEntry = ensureGitignore && !isLocalOverrideIgnored(root);

  if (!dryRun) {
    if (changed) writeFileAtomic(toolkitPath, serialized);
    if (needsGitignoreEntry) {
      const current = existsSync(gitignorePath) ? readFileSync(gitignorePath, "utf8") : "";
      const prefix = current.length === 0 ? "" : current.endsWith("\n") ? current : `${current}\n`;
      writeFileAtomic(gitignorePath, `${prefix}${LOCAL_OVERRIDE_REL}\n`);
      gitignoreUpdated = true;
    }
  } else if (needsGitignoreEntry) {
    gitignoreUpdated = true;
  }

  return {
    dryRun,
    changed,
    toolkitPath,
    gitignorePath,
    gitignoreUpdated,
    config: merged,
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

  const base = clone(DEFAULT_TOOLKIT);
  if (globalCfg.data?.defaultHarness && VALID_HARNESSES.has(globalCfg.data.defaultHarness)) {
    base.queue.harness = globalCfg.data.defaultHarness;
  }

  const merged = deepMerge(deepMerge(base, toolkitCfg.data || {}), localCfg.data || {});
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
      language: globalCfg.data?.language || "en",
      defaultHarness: globalCfg.data?.defaultHarness || merged.queue.harness,
      modelOverrides: isPlainObject(globalCfg.data?.modelOverrides) ? globalCfg.data.modelOverrides : {},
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
  };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--repo") opts.repo = rest[++i];
    else if (arg === "--config-json") opts.configJson = rest[++i];
    else if (arg === "--config-file") opts.configFile = rest[++i];
    else if (arg === "--no-gitignore") opts.ensureGitignore = false;
    else if (arg === "--ensure-gitignore") opts.ensureGitignore = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--help" || arg === "-h") return { command: "help", opts };
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { command: command || "help", opts };
}

const USAGE = `Usage: node setup-repo.mjs <detect|apply|effective> [options]

Commands:
  detect     Inspect stack, package manager, scripts, hooks, and existing rafistack configs
  apply      Idempotently merge and validate .agents/toolkit.json (and update .gitignore)
  effective  Resolve merged defaults + global + .agents/toolkit.json + .agents/toolkit.local.json

Options:
  --repo <path>          Target repository path (defaults to current working directory)
  --config-json <json>   JSON patch object for apply
  --config-file <path>   Path to JSON patch file for apply
  --no-gitignore         Skip adding .agents/toolkit.local.json to .gitignore
  --dry-run              Preview apply changes without writing files
`;

export function main(argv) {
  const { command, opts } = parseArgs(argv);
  if (command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command === "detect") {
    console.log(JSON.stringify(detectRepo(opts.repo), null, 2));
    return 0;
  }
  if (command === "effective") {
    console.log(JSON.stringify(resolveEffectiveConfig(opts.repo), null, 2));
    return 0;
  }
  if (command === "apply") {
    let patch = {};
    if (opts.configJson && opts.configFile) {
      throw new Error("Pass only one of --config-json or --config-file");
    }
    if (opts.configJson) patch = JSON.parse(opts.configJson);
    else if (opts.configFile) patch = JSON.parse(readFileSync(opts.configFile, "utf8"));
    const result = applyToolkit(opts.repo, patch, {
      ensureGitignore: opts.ensureGitignore,
      dryRun: opts.dryRun,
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
