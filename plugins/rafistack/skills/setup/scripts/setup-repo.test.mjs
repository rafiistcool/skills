import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  PSTACK_ROLES,
  applyGlobalConfig,
  applyLocalOverrides,
  applyToolkit,
  detectRepo,
  loadPstackDefaults,
  renderPstackSheet,
  resolveEffectiveConfig,
  syncPstackSheets,
  validateGlobalConfig,
  DEFAULT_TOOLKIT,
  validateToolkitConfig,
} from "./setup-repo.mjs";

const SCRIPT_PATH = fileURLToPath(new URL("./setup-repo.mjs", import.meta.url));
const PLUGIN_ROOT = resolve(dirname(SCRIPT_PATH), "..", "..", "..");

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
}

test("detectRepo discovers Node/TypeScript stack, pnpm scripts, language checks, and git hooks", () => {
  const dir = makeTempDir("rafistack-setup-node-");
  const fakeHome = makeTempDir("rafistack-setup-home-");
  try {
    initGitRepo(dir);
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify(
        {
          name: "demo-app",
          packageManager: "pnpm@9.1.0",
          scripts: {
            test: "vitest run",
            "test:unit": "vitest run --dir unit",
            lint: "eslint .",
            typecheck: "tsc --noEmit",
            build: "vite build",
          },
          devDependencies: {
            typescript: "^5.0.0",
            eslint: "^9.0.0",
          },
        },
        null,
        2,
      ),
    );
    mkdirSync(join(dir, ".husky"), { recursive: true });

    const info = detectRepo(dir, { home: fakeHome, env: {} });
    assert.deepEqual(info.stacks, ["node", "typescript"]);
    assert.equal(info.packageManager, "pnpm");
    assert.deepEqual(info.detectedCommands, {
      test: "pnpm test",
      testFast: "pnpm test:unit",
      lint: "pnpm lint",
      typecheck: "pnpm typecheck",
      build: "pnpm build",
    });
    assert.deepEqual(info.detectedLanguageChecks, ["eslint", "tsc"]);
    assert.deepEqual(info.gitHooks, [".husky/"]);
    assert.equal(info.gitignoreHasLocal, false);
    assert.deepEqual(info.missingRequired, ["tracker.team"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("detectRepo discovers Python/uv and Rust/Cargo repositories", () => {
  const pyDir = makeTempDir("rafistack-setup-py-");
  const rsDir = makeTempDir("rafistack-setup-rs-");
  const fakeHome = makeTempDir("rafistack-setup-home-");
  try {
    writeFileSync(join(pyDir, "pyproject.toml"), "[tool.ruff]\n[tool.pytest.ini_options]\n[tool.mypy]\n");
    writeFileSync(join(pyDir, "uv.lock"), "");
    const pyInfo = detectRepo(pyDir, { home: fakeHome, env: {} });
    assert.deepEqual(pyInfo.stacks, ["python"]);
    assert.equal(pyInfo.packageManager, "uv");
    assert.equal(pyInfo.detectedCommands.test, "uv run pytest");
    assert.equal(pyInfo.detectedCommands.lint, "uv run ruff check .");
    assert.equal(pyInfo.detectedCommands.typecheck, "uv run mypy .");

    writeFileSync(join(rsDir, "Cargo.toml"), '[package]\nname = "demo"\n');
    const rsInfo = detectRepo(rsDir, { home: fakeHome, env: {} });
    assert.deepEqual(rsInfo.stacks, ["rust"]);
    assert.equal(rsInfo.packageManager, "cargo");
    assert.equal(rsInfo.detectedCommands.test, "cargo test");
    assert.equal(rsInfo.detectedCommands.lint, "cargo clippy --all-targets");
  } finally {
    rmSync(pyDir, { recursive: true, force: true });
    rmSync(rsDir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("applyToolkit is idempotent, preserves manual edits, and updates .gitignore once", () => {
  const dir = makeTempDir("rafistack-setup-apply-");
  const fakeHome = makeTempDir("rafistack-setup-home-");
  try {
    initGitRepo(dir);
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");

    const first = applyToolkit(
      dir,
      {
        tracker: { team: "ENG" },
        commands: { test: "pnpm test", lint: "pnpm lint" },
        checks: { languageChecks: ["tsc", "eslint"] },
      },
      { home: fakeHome, env: {} },
    );
    assert.equal(first.changed, true);
    assert.equal(first.gitignoreUpdated, true);
    assert.equal(first.config.tracker.team, "ENG");
    assert.equal(first.config.queue.defaultMergeLevel, "B");
    assert.equal(first.config.queue.maxConcurrentSpecs, 1);
    assert.equal(first.config.queue.maxConcurrentTickets, 5);

    // Second run with same patch is a clean no-op.
    const second = applyToolkit(
      dir,
      {
        tracker: { team: "ENG" },
        commands: { test: "pnpm test", lint: "pnpm lint" },
        checks: { languageChecks: ["tsc", "eslint"] },
      },
      { home: fakeHome, env: {} },
    );
    assert.equal(second.changed, false);
    assert.equal(second.gitignoreUpdated, false);

    // Third run updating only build command preserves earlier team, test, lint, and custom keys.
    const toolkitPath = join(dir, ".agents", "toolkit.json");
    const withCustom = JSON.parse(readFileSync(toolkitPath, "utf8"));
    withCustom.customNote = "keep-me";
    writeFileSync(toolkitPath, `${JSON.stringify(withCustom, null, 2)}\n`);

    const third = applyToolkit(dir, { commands: { build: "pnpm build" } }, { home: fakeHome, env: {} });
    assert.equal(third.changed, true);
    assert.equal(third.config.tracker.team, "ENG");
    assert.equal(third.config.commands.test, "pnpm test");
    assert.equal(third.config.commands.build, "pnpm build");
    assert.equal(third.config.customNote, "keep-me");

    const gitignoreLines = readFileSync(join(dir, ".gitignore"), "utf8").trim().split("\n");
    assert.equal(gitignoreLines.filter((l) => l === ".agents/toolkit.local.json").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("resolveEffectiveConfig layers global config, project toolkit, and local overrides", () => {
  const dir = makeTempDir("rafistack-setup-eff-");
  const fakeHome = makeTempDir("rafistack-setup-home-");
  try {
    initGitRepo(dir);
    mkdirSync(join(fakeHome, ".config", "rafistack"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".config", "rafistack", "config.json"),
      JSON.stringify({ language: "de", defaultHarness: "claude" }),
    );

    applyToolkit(dir, { tracker: { team: "CORE" } }, { home: fakeHome, env: {} });
    writeFileSync(
      join(dir, ".agents", "toolkit.local.json"),
      JSON.stringify({ queue: { maxConcurrentTickets: 2, harness: "codex" } }),
    );

    const eff = resolveEffectiveConfig(dir, { home: fakeHome, env: {} });
    assert.equal(eff.user.language, "de");
    assert.equal(eff.config.tracker.team, "CORE");
    assert.equal(eff.config.queue.harness, "codex");
    assert.equal(eff.config.queue.maxConcurrentTickets, 2);
    assert.equal(eff.config.queue.maxConcurrentSpecs, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("validateToolkitConfig rejects invalid merge level, harness, provider, and concurrency", () => {
  const errors = validateToolkitConfig({
    plugin: "wrong",
    tracker: { provider: "jira", team: 42, labels: { ready: "", blocked: "needs-human" } },
    queue: { maxConcurrentSpecs: 0, maxConcurrentTickets: -1, defaultMergeLevel: "Z", harness: "vim", effort: "ultra" },
    commands: { test: 123, testFast: "", lint: "", typecheck: "", build: "", ciOnly: ["bogus"] },
    packages: { web: { path: "", commands: { unknownKey: "x" }, ciOnly: ["nope"] } },
    checks: { languageChecks: [""] },
  });
  assert.ok(errors.length >= 12, `expected >= 12 validation errors, got ${errors.length}: ${errors.join("; ")}`);
});

test("validateToolkitConfig checks queue.branch and queue.prReference", () => {
  const valid = structuredClone(DEFAULT_TOOLKIT);
  valid.queue.branch = { template: "{type}/{id}-{slug}", types: { Bug: "fix" }, defaultType: "feature" };
  valid.queue.prReference = "Fixes {id}";
  assert.deepEqual(validateToolkitConfig(valid), []);

  const invalid = structuredClone(DEFAULT_TOOLKIT);
  invalid.queue.branch = { template: "{type}/{slug}", types: { Bug: "Fix It" }, defaultType: "" };
  invalid.queue.prReference = 7;
  const errors = validateToolkitConfig(invalid);
  for (const field of ["queue.branch.template", "queue.branch.types.Bug", "queue.branch.defaultType", "queue.prReference"]) {
    assert.ok(errors.some((e) => e.startsWith(field)), `expected an error for ${field}: ${errors.join("; ")}`);
  }
});

test("the t3 harness is valid for the queue and its review gate only, with a <provider>/<model> model", () => {
  const valid = structuredClone(DEFAULT_TOOLKIT);
  valid.queue.harness = "t3";
  valid.queue.model = "claudeAgent/claude-opus-5-5";
  valid.queue.review = { mode: "single", reviewers: [{ harness: "t3", model: "", effort: "high" }] };
  assert.deepEqual(validateToolkitConfig(valid), []);

  const badModel = structuredClone(valid);
  badModel.queue.model = "opus";
  assert.ok(validateToolkitConfig(badModel).some((e) => e.startsWith("queue.model")));

  const globalErrors = validateGlobalConfig({
    roles: { feature: { harness: "t3", model: "claudeAgent/claude-opus-5-5" } },
    reviews: { queueGate: { reviewers: [{ harness: "t3", model: "claudeAgent/claude-opus-5-5" }] } },
  });
  assert.ok(globalErrors.some((e) => e.startsWith("roles.feature.harness")), globalErrors.join("; "));
  assert.ok(!globalErrors.some((e) => e.startsWith("reviews.queueGate")), globalErrors.join("; "));
});

test("resolveEffectiveConfig leaves an empty t3 model empty instead of applying the global defaultModel", () => {
  const dir = makeTempDir("rafistack-setup-t3-");
  const fakeHome = makeTempDir("rafistack-setup-t3-home-");
  try {
    initGitRepo(dir);
    mkdirSync(join(fakeHome, ".config", "rafistack"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".config", "rafistack", "config.json"),
      JSON.stringify({ defaultHarness: "claude", defaultModel: "opus", defaultEffort: "high" }),
    );
    applyToolkit(dir, { tracker: { team: "CORE" } }, { home: fakeHome, env: {} });
    writeFileSync(join(dir, ".agents", "toolkit.local.json"), JSON.stringify({ queue: { harness: "t3" } }));

    const eff = resolveEffectiveConfig(dir, { home: fakeHome, env: {} });
    assert.equal(eff.config.queue.harness, "t3");
    assert.equal(eff.config.queue.model, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("detectRepo discovers polyglot monorepo subpackages and workspace containers", () => {
  const dir = makeTempDir("rafistack-setup-mono-");
  const fakeHome = makeTempDir("rafistack-setup-home-");
  try {
    initGitRepo(dir);
    mkdirSync(join(dir, "web"), { recursive: true });
    mkdirSync(join(dir, "backend"), { recursive: true });
    mkdirSync(join(dir, "desktop"), { recursive: true });
    mkdirSync(join(dir, "packages", "shared"), { recursive: true });

    writeFileSync(
      join(dir, "web", "package.json"),
      JSON.stringify({
        name: "web",
        scripts: { test: "vitest run", lint: "eslint .", build: "vite build" },
        devDependencies: { typescript: "^5.0.0", eslint: "^9.0.0" },
      }),
    );
    writeFileSync(join(dir, "web", "tsconfig.json"), "{}");
    writeFileSync(join(dir, "backend", "Cargo.toml"), '[workspace]\nmembers = ["api"]\n');
    writeFileSync(join(dir, "desktop", "Cargo.toml"), '[package]\nname = "desktop"\n');
    writeFileSync(
      join(dir, "packages", "shared", "package.json"),
      JSON.stringify({ name: "shared", scripts: { test: "node --test" } }),
    );

    const info = detectRepo(dir, { home: fakeHome, env: {} });
    assert.equal(info.isMonorepo, true);
    assert.deepEqual(info.stacks, ["node", "rust", "typescript"]);
    const byName = Object.fromEntries(info.detectedPackages.map((p) => [p.name, p]));
    assert.ok(byName.web);
    assert.equal(byName.web.commands.test, "npm --prefix web test");
    assert.equal(byName.web.commands.lint, "npm --prefix web run lint");
    assert.equal(byName.web.commands.typecheck, "(cd web && npx tsc --noEmit)");
    assert.ok(byName.backend);
    assert.equal(byName.backend.commands.test, "(cd backend && cargo test)");
    assert.ok(byName.desktop);
    assert.ok(byName.shared);
    assert.equal(byName.shared.path, "packages/shared");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("applyGlobalConfig, applyLocalOverrides, and resolveEffectiveConfig layer models, reviews, and provider-neutral toolkit", () => {
  const dir = makeTempDir("rafistack-setup-global-");
  const fakeHome = makeTempDir("rafistack-setup-home-");
  try {
    initGitRepo(dir);
    const g1 = applyGlobalConfig(
      {
        language: "de",
        defaultHarness: "claude",
        defaultModel: "opus",
        defaultEffort: "high",
        roles: {
          feature: { harness: "claude", model: "sonnet", effort: "high" },
          quick: { harness: "antigravity", model: "gemini-4-neon", effort: "high" },
        },
        reviews: {
          mode: "cross-provider",
          interrogate: [
            { harness: "claude", model: "opus", effort: "high" },
            { harness: "antigravity", model: "gemini-4-neon", effort: "high" },
          ],
          queueGate: {
            enabled: true,
            reviewers: [{ harness: "antigravity", model: "gemini-4-neon", effort: "high" }],
          },
        },
      },
      { home: fakeHome, env: {} },
    );
    assert.equal(g1.changed, true);

    // Committed toolkit leaves queue.harness empty so developers can switch providers freely.
    const proj = applyToolkit(
      dir,
      {
        tracker: { team: "GEL" },
        queue: { baseBranch: "v0.17" },
        packages: {
          web: { path: "web", commands: { test: "npm --prefix web test" }, languageChecks: ["eslint"] },
          desktop: { path: "desktop", skip: "Requires prebuilt libwebrtc" },
        },
      },
      { home: fakeHome, env: {} },
    );
    assert.equal(proj.config.queue.harness, "");
    assert.equal(proj.config.queue.baseBranch, "v0.17");

    // Effective config inherits global worker and cross-provider queue review gate.
    const eff1 = resolveEffectiveConfig(dir, { home: fakeHome, env: {} });
    assert.equal(eff1.config.queue.harness, "claude");
    assert.equal(eff1.config.queue.model, "opus");
    assert.equal(eff1.config.queue.effort, "high");
    assert.equal(eff1.config.queue.baseBranch, "v0.17");
    assert.equal(eff1.config.queue.review.mode, "cross-provider");
    assert.equal(eff1.config.queue.review.reviewers[0].harness, "antigravity");

    // Local override switches this checkout to Antigravity Neon without touching committed toolkit.json.
    const loc = applyLocalOverrides(
      dir,
      { queue: { harness: "antigravity", model: "gemini-4-neon" } },
      { home: fakeHome, env: {} },
    );
    assert.equal(loc.changed, true);
    const eff2 = resolveEffectiveConfig(dir, { home: fakeHome, env: {} });
    assert.equal(eff2.config.queue.harness, "antigravity");
    assert.equal(eff2.config.queue.model, "gemini-4-neon");

    const badGlobal = validateGlobalConfig({
      defaultHarness: "nope",
      defaultEffort: "insane",
      sessionHook: "maybe",
      reviews: { mode: "bad" },
    });
    assert.ok(badGlobal.length >= 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("applyGlobalConfig syncs Claude pstack-models.md with canonical roles and idempotently wires CLAUDE.md", () => {
  const fakeHome = makeTempDir("rafistack-pstack-claude-");
  try {
    mkdirSync(join(fakeHome, ".claude"), { recursive: true });
    writeFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "# Global Claude rules\n");

    const patch = {
      defaultHarness: "claude",
      defaultModel: "opus",
      defaultEffort: "high",
      roles: {
        judgment: { harness: "claude", model: "fable", effort: "high" },
        quick: { harness: "claude", model: "opus", effort: "medium" },
      },
      reviews: {
        mode: "single",
        default: [{ harness: "claude", model: "opus", effort: "high" }],
      },
    };

    const first = applyGlobalConfig(patch, { home: fakeHome, env: {} });
    assert.equal(first.changed, true);
    assert.equal(first.pstackSheets.length, 1);
    assert.equal(first.pstackSheets[0].runtime, "claude");
    assert.equal(first.pstackSheets[0].status, "written");
    assert.equal(first.pstackSheets[0].includeUpdated, true);
    assert.equal(first.pstackSheets[0].includeLine, "@~/.claude/pstack-models.md");

    // Unused runtimes are not created on an empty home directory.
    assert.equal(existsSync(join(fakeHome, ".gemini")), false);
    assert.equal(existsSync(join(fakeHome, ".codex")), false);

    const sheetPath = join(fakeHome, ".claude", "pstack-models.md");
    const sheetText = readFileSync(sheetPath, "utf8");
    const roleLines = sheetText
      .split("\n")
      .filter((line) => PSTACK_ROLES.some((label) => line.startsWith(`${label}: `)));
    assert.deepEqual(
      roleLines.map((line) => line.split(":")[0]),
      [...PSTACK_ROLES],
    );
    assert.match(sheetText, /^feature, refactoring: opus$/m);
    assert.match(sheetText, /^bug-fix: opus$/m);
    assert.match(sheetText, /^perf-issue: opus$/m);
    assert.match(sheetText, /^hillclimb: opus$/m);
    assert.match(sheetText, /^judgment and prose: fable$/m);
    assert.match(sheetText, /^strongest judgment: fable$/m);
    assert.match(sheetText, /^arena runners: opus$/m);
    assert.match(sheetText, /^arena cross-judge pool: opus, fable$/m);
    assert.match(sheetText, /^swarm workers: opus @medium$/m);
    assert.match(sheetText, /^interrogate reviewers: opus$/m);
    assert.match(sheetText, /^thermos reviewers: opus$/m);
    assert.match(sheetText, /^no-comments reviewer: opus @medium$/m);
    assert.match(sheetText, /^default effort: high$/m);
    assert.match(sheetText, /^session hook: on$/m);

    const claudeMd = readFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "utf8");
    assert.equal(
      claudeMd.split("\n").filter((line) => line.trim() === "@~/.claude/pstack-models.md").length,
      1,
    );

    // Re-running applyGlobalConfig is idempotent for both the sheet and CLAUDE.md.
    const second = applyGlobalConfig(patch, { home: fakeHome, env: {} });
    assert.equal(second.changed, false);
    assert.equal(second.pstackSheets[0].status, "unchanged");
    assert.equal(second.pstackSheets[0].includeUpdated, false);
    const claudeMdAfter = readFileSync(join(fakeHome, ".claude", "CLAUDE.md"), "utf8");
    assert.equal(claudeMdAfter, claudeMd);

    // Custom CLAUDE_CONFIG_DIR wires the resolved absolute sheet path.
    const customClaudeDir = join(fakeHome, "custom-claude");
    const customSync = syncPstackSheets(patch, {
      home: fakeHome,
      env: { CLAUDE_CONFIG_DIR: customClaudeDir },
      runtimes: ["claude"],
    });
    const expectedCustomLine = `@${resolve(customClaudeDir, "pstack-models.md")}`;
    assert.equal(customSync[0].includeLine, expectedCustomLine);
    assert.equal(
      readFileSync(join(customClaudeDir, "CLAUDE.md"), "utf8").trim(),
      expectedCustomLine,
    );
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("cross-provider sync normalizes Claude, validates Antigravity with session-start.sh, syncs Codex, and preserves session hook off", () => {
  const dir = makeTempDir("rafistack-pstack-repo-");
  const fakeHome = makeTempDir("rafistack-pstack-multi-");
  try {
    initGitRepo(dir);
    mkdirSync(join(fakeHome, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(fakeHome, ".gemini", "config", "pstack-models.md"),
      "# existing\nsession hook: off\n",
    );

    const res = applyGlobalConfig(
      {
        defaultHarness: "claude",
        defaultModel: "claude-opus-4-6",
        defaultEffort: "high",
        roles: {
          feature: { harness: "claude", model: "claude-sonnet-4-6", effort: "high" },
          bugFix: { harness: "antigravity", model: "pro", effort: "xhigh" },
          judgment: { harness: "codex", model: "o3", effort: "xhigh" },
          quick: { harness: "antigravity", model: "flash", effort: "low" },
        },
        reviews: {
          mode: "cross-provider",
          interrogate: [
            { harness: "claude", model: "claude-sonnet-4-6", effort: "medium" },
            { harness: "antigravity", model: "gemini-4-neon", effort: "high" },
            { harness: "codex", model: "gpt-5.4", effort: "xhigh" },
          ],
          thermos: [
            { harness: "claude", model: "claude-haiku-4-5", effort: "high" },
            { harness: "antigravity", model: "flash_lite", effort: "low" },
          ],
          arena: [
            { harness: "claude", model: "opus", effort: "high" },
            { harness: "antigravity", model: "pro", effort: "high" },
            { harness: "codex", model: "gpt-5.4", effort: "high" },
          ],
        },
      },
      { home: fakeHome, env: {} },
    );

    assert.deepEqual(
      res.pstackSheets.map((item) => item.runtime),
      ["claude", "antigravity", "codex"],
    );

    // Claude normalizes full IDs, drops non-Claude entries, and keeps canonical defaults.
    const claudeText = readFileSync(join(fakeHome, ".claude", "pstack-models.md"), "utf8");
    assert.match(claudeText, /^feature, refactoring: sonnet$/m);
    assert.match(claudeText, /^bug-fix: opus$/m);
    assert.match(claudeText, /^strongest judgment: fable$/m);
    assert.match(claudeText, /^interrogate reviewers: sonnet @medium$/m);
    assert.match(claudeText, /^thermos reviewers: haiku$/m);
    assert.match(claudeText, /^arena runners: opus$/m);
    assert.doesNotMatch(claudeText, /gemini-4-neon|gpt-5\.4|flash_lite/);

    // Antigravity emits only valid tiers with no default effort or @effort suffixes.
    const agyText = readFileSync(join(fakeHome, ".gemini", "config", "pstack-models.md"), "utf8");
    assert.match(agyText, /^feature, refactoring: inherit$/m);
    assert.match(agyText, /^bug-fix: pro$/m);
    assert.match(agyText, /^swarm workers: flash$/m);
    assert.match(agyText, /^thermos reviewers: flash_lite$/m);
    assert.match(agyText, /^interrogate reviewers: inherit$/m);
    assert.match(agyText, /^arena runners: pro$/m);
    assert.doesNotMatch(agyText, /default effort:/);
    assert.doesNotMatch(agyText, /@[a-z]+/);
    assert.doesNotMatch(agyText, /gemini-4-neon/);
    // Existing `session hook: off` in the Antigravity sheet was preserved.
    assert.match(agyText, /^session hook: off$/m);

    // Codex keeps valid Codex slugs and falls back to inherit-parent for non-Codex roles.
    const codexText = readFileSync(join(fakeHome, ".codex", "pstack-models.md"), "utf8");
    assert.match(codexText, /^feature, refactoring: inherit-parent$/m);
    assert.match(codexText, /^judgment and prose: o3 @xhigh$/m);
    assert.match(codexText, /^strongest judgment: o3 @xhigh$/m);
    assert.match(codexText, /^interrogate reviewers: gpt-5\.4 @xhigh$/m);
    assert.match(codexText, /^arena runners: gpt-5\.4$/m);
    assert.match(codexText, /^default effort: high$/m);
    assert.match(codexText, /^session hook: on$/m);

    // With session hook: off preserved, session-start.sh agy leaves out the routing mandate and keeps the role lines.
    const offHook = spawnSync("sh", ["hooks/session-start.sh", "agy"], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, HOME: fakeHome, PSTACK_SESSION_HOOK: "" },
      encoding: "utf8",
    });
    assert.equal(offHook.status, 0, offHook.stderr);
    const offMsg = JSON.parse(offHook.stdout).injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.match(offMsg, /^bug-fix: pro$/m);
    assert.doesNotMatch(offMsg, /poteto-mode/);

    // Explicitly setting sessionHook: "on" flips the Antigravity sheet back to on.
    const flipped = applyGlobalConfig({ sessionHook: "on" }, { home: fakeHome, env: {} });
    assert.equal(flipped.config.sessionHook, "on");
    const agyAfterFlip = readFileSync(join(fakeHome, ".gemini", "config", "pstack-models.md"), "utf8");
    assert.match(agyAfterFlip, /^session hook: on$/m);

    // Real Antigravity SessionStart hook integration check: valid JSON with synced role lines.
    const onHook = spawnSync("sh", ["hooks/session-start.sh", "agy"], {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, HOME: fakeHome, PSTACK_SESSION_HOOK: "" },
      encoding: "utf8",
    });
    assert.equal(onHook.status, 0, onHook.stderr);
    const parsedHook = JSON.parse(onHook.stdout);
    const systemMsg = parsedHook.injectSteps?.[0]?.systemMessage?.systemMessage;
    assert.equal(typeof systemMsg, "string");
    assert.match(systemMsg, /feature, refactoring: inherit/);
    assert.match(systemMsg, /bug-fix: pro/);
    assert.match(systemMsg, /swarm workers: flash/);
    assert.match(systemMsg, /thermos reviewers: flash_lite/);
    assert.match(systemMsg, /no-comments reviewer: flash/);

    // resolveEffectiveConfig exposes user.sessionHook.
    const eff = resolveEffectiveConfig(dir, { home: fakeHome, env: {} });
    assert.equal(eff.user.sessionHook, "on");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("syncPstackSheets reports blocked status on EACCES and sync-pstack CLI works with --runtimes and --no-sync-pstack", () => {
  const fakeHome = makeTempDir("rafistack-pstack-cli-");
  const agyDir = join(fakeHome, ".gemini", "config");
  try {
    const cleanEnv = {
      ...process.env,
      HOME: fakeHome,
      XDG_CONFIG_HOME: "",
      CLAUDE_CONFIG_DIR: "",
      CODEX_HOME: "",
    };

    // apply-global --no-sync-pstack writes config.json without creating sheets.
    const noSyncRun = spawnSync(
      process.execPath,
      [
        SCRIPT_PATH,
        "apply-global",
        "--no-sync-pstack",
        "--config-json",
        JSON.stringify({
          defaultHarness: "claude",
          defaultModel: "opus",
          defaultEffort: "high",
          sessionHook: "on",
          roles: {
            quick: { harness: "codex", model: "gpt-5.4", effort: "medium" },
          },
        }),
      ],
      { env: cleanEnv, encoding: "utf8" },
    );
    assert.equal(noSyncRun.status, 0, noSyncRun.stderr);
    const noSyncOut = JSON.parse(noSyncRun.stdout);
    assert.deepEqual(noSyncOut.pstackSheets, []);
    assert.equal(existsSync(join(fakeHome, ".claude", "pstack-models.md")), false);

    // sync-pstack CLI regenerates requested runtimes from saved config.json.
    const syncRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, "sync-pstack", "--runtimes", "claude,codex"],
      { env: cleanEnv, encoding: "utf8" },
    );
    assert.equal(syncRun.status, 0, syncRun.stderr);
    const syncOut = JSON.parse(syncRun.stdout);
    assert.deepEqual(
      syncOut.pstackSheets.map((item) => [item.runtime, item.status]),
      [
        ["claude", "written"],
        ["codex", "written"],
      ],
    );
    assert.match(readFileSync(join(fakeHome, ".claude", "pstack-models.md"), "utf8"), /^feature, refactoring: opus$/m);
    assert.match(readFileSync(join(fakeHome, ".codex", "pstack-models.md"), "utf8"), /^swarm workers: gpt-5\.4 @medium$/m);
    assert.equal(existsSync(join(fakeHome, ".gemini", "config", "pstack-models.md")), false);

    // renderPstackSheet rejects unknown runtime names at the boundary.
    assert.throws(() => renderPstackSheet("bogus", {}), /Unknown runtime/);

    // Protected Antigravity directory or file returns status: "blocked" with content instead of throwing.
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      mkdirSync(agyDir, { recursive: true });
      chmodSync(agyDir, 0o555);
      const blockedWrite = syncPstackSheets(
        { defaultHarness: "antigravity", roles: { quick: { harness: "antigravity", model: "flash" } } },
        { home: fakeHome, env: {}, runtimes: ["antigravity"] },
      );
      assert.equal(blockedWrite.length, 1);
      assert.equal(blockedWrite[0].runtime, "antigravity");
      assert.equal(blockedWrite[0].status, "blocked");
      assert.ok(blockedWrite[0].error);
      assert.match(blockedWrite[0].content, /^swarm workers: flash$/m);

      chmodSync(agyDir, 0o755);
      const agySheet = join(agyDir, "pstack-models.md");
      writeFileSync(agySheet, "session hook: off\n");
      chmodSync(agySheet, 0o000);
      const blockedRead = syncPstackSheets(
        { defaultHarness: "antigravity", roles: { quick: { harness: "antigravity", model: "flash" } } },
        { home: fakeHome, env: {}, runtimes: ["antigravity"] },
      );
      assert.equal(blockedRead[0].status, "blocked");
      assert.match(blockedRead[0].content, /^swarm workers: flash$/m);
      chmodSync(agySheet, 0o644);
      assert.equal(readFileSync(agySheet, "utf8"), "session hook: off\n");
    }
  } finally {
    if (existsSync(agyDir)) {
      chmodSync(agyDir, 0o755);
      const agySheet = join(agyDir, "pstack-models.md");
      if (existsSync(agySheet)) chmodSync(agySheet, 0o644);
    }
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("loadPstackDefaults resolves models.json roles and cross-provider install flags and detectRepo exposes them", () => {
  const dir = makeTempDir("rafistack-pstack-defaults-");
  const fakeHome = makeTempDir("rafistack-pstack-defaults-home-");
  try {
    const defaults = loadPstackDefaults({ installedHarnesses: ["claude"] });
    assert.equal(defaults.defaultEffort, "session");
    assert.deepEqual(defaults.efforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(defaults.claude.tiers, {
      default: "opus",
      strongest: "fable",
      worker: "sonnet",
      panel: ["opus", "fable", "sonnet", "haiku"],
    });
    assert.deepEqual(Object.keys(defaults.claude.roles), [...PSTACK_ROLES]);
    assert.equal(defaults.claude.roles["feature, refactoring"], "sonnet");
    assert.equal(defaults.claude.roles["bug-fix"], "opus");
    assert.equal(defaults.claude.roles["strongest judgment"], "fable");
    assert.deepEqual(defaults.claude.roles["arena runners"], ["opus", "fable", "sonnet", "haiku"]);
    assert.deepEqual(defaults.claude.roles["interrogate reviewers"], ["opus", "fable", "sonnet", "haiku"]);
    assert.equal(defaults.codex.default, "gpt-6.2-sol");
    assert.equal(defaults.codex.strongest, "gpt-6.2-astra");
    assert.deepEqual(defaults.antigravity, {
      defaultTier: "inherit",
      tiers: ["inherit", "pro", "flash", "flash_lite"],
      recommendedCrossProviderModel: "gemini-4-neon",
    });
    assert.equal(typeof defaults.recommendedCrossProvider.why, "string");
    assert.ok(defaults.recommendedCrossProvider.why.length > 0);
    assert.deepEqual(
      defaults.recommendedCrossProvider.providers.map((provider) => [provider.harness, provider.installed]),
      [
        ["claude", true],
        ["antigravity", false],
        ["codex", false],
      ],
    );
    for (const provider of defaults.recommendedCrossProvider.providers) {
      assert.equal(typeof provider.summary, "string");
      assert.ok(provider.summary.length > 0);
    }

    const customModelsPath = join(fakeHome, "custom-models.json");
    writeFileSync(
      customModelsPath,
      JSON.stringify({
        tiers: { default: "custom-default", strongest: "custom-strong", worker: "custom-worker", panel: ["a", "b"] },
        efforts: ["low", "high"],
        defaultEffort: "high",
        roles: [{ role: "feature, refactoring", models: "worker" }],
        codex: { default: "codex-a", strongest: "codex-b", worker: "codex-a", panel: ["codex-b", "codex-a"] },
      }),
    );
    const custom = loadPstackDefaults({ installedHarnesses: ["claude", "codex"], modelsPath: customModelsPath });
    assert.equal(custom.defaultEffort, "high");
    assert.deepEqual(custom.efforts, ["low", "high"]);
    assert.equal(custom.claude.roles["feature, refactoring"], "custom-worker");
    assert.equal(custom.claude.roles["bug-fix"], "custom-default");
    assert.equal(custom.claude.roles["strongest judgment"], "custom-strong");
    assert.deepEqual(custom.claude.roles["arena runners"], ["a", "b"]);
    assert.equal(custom.codex.strongest, "codex-b");
    assert.match(custom.recommendedCrossProvider.providers[0].summary, /custom-worker/);
    assert.match(custom.recommendedCrossProvider.providers[2].summary, /codex-b/);

    const fallback = loadPstackDefaults({
      installedHarnesses: ["codex"],
      modelsPath: join(fakeHome, "missing-models.json"),
    });
    assert.equal(fallback.claude.roles["feature, refactoring"], "sonnet");
    assert.equal(fallback.codex.strongest, "gpt-6.2-astra");
    assert.deepEqual(
      fallback.recommendedCrossProvider.providers.map((provider) => [provider.harness, provider.installed]),
      [
        ["claude", false],
        ["antigravity", false],
        ["codex", true],
      ],
    );

    initGitRepo(dir);
    const info = detectRepo(dir, { home: fakeHome, env: {} });
    assert.ok(info.pstackDefaults);
    assert.deepEqual(Object.keys(info.pstackDefaults.claude.roles), [...PSTACK_ROLES]);
    assert.deepEqual(
      info.pstackDefaults.recommendedCrossProvider.providers.map((provider) => [provider.harness, provider.installed]),
      ["claude", "antigravity", "codex"].map((harness) => [harness, info.installedHarnesses.includes(harness)]),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("applyGlobalConfig and syncPstackSheets preserve live and dangling symlinks and reject symlink loops", () => {
  const fakeHome = makeTempDir("rafistack-symlink-home-");
  const dotfilesDir = makeTempDir("rafistack-symlink-dotfiles-");
  try {
    const claudeDir = join(fakeHome, ".claude");
    const configDir = join(fakeHome, ".config", "rafistack");
    mkdirSync(claudeDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const realClaudeMd = join(dotfilesDir, "claude", "CLAUDE.md");
    mkdirSync(dirname(realClaudeMd), { recursive: true });
    writeFileSync(realClaudeMd, "# Personal rules\n");
    const linkedClaudeMd = join(claudeDir, "CLAUDE.md");
    const relClaudeMdTarget = relative(claudeDir, realClaudeMd);
    symlinkSync(relClaudeMdTarget, linkedClaudeMd);

    const realConfigPath = join(dotfilesDir, "rafistack", "config.json");
    mkdirSync(dirname(realConfigPath), { recursive: true });
    writeFileSync(realConfigPath, "{}\n");
    const linkedConfigPath = join(configDir, "config.json");
    symlinkSync(realConfigPath, linkedConfigPath);

    const danglingSheetTarget = join(dotfilesDir, "new-dir", "pstack-models.md");
    const linkedSheetPath = join(claudeDir, "pstack-models.md");
    const relDanglingSheetTarget = relative(claudeDir, danglingSheetTarget);
    symlinkSync(relDanglingSheetTarget, linkedSheetPath);

    const res = applyGlobalConfig(
      {
        language: "en",
        defaultHarness: "claude",
        defaultModel: "opus",
        defaultEffort: "high",
      },
      { home: fakeHome, env: {}, runtimes: ["claude"] },
    );

    assert.equal(res.changed, true);
    assert.equal(lstatSync(linkedConfigPath).isSymbolicLink(), true);
    assert.equal(readlinkSync(linkedConfigPath), realConfigPath);
    assert.equal(JSON.parse(readFileSync(realConfigPath, "utf8")).defaultModel, "opus");

    assert.equal(lstatSync(linkedClaudeMd).isSymbolicLink(), true);
    assert.equal(readlinkSync(linkedClaudeMd), relClaudeMdTarget);
    const updatedClaudeMd = readFileSync(realClaudeMd, "utf8");
    assert.match(updatedClaudeMd, /^# Personal rules\n/);
    assert.match(updatedClaudeMd, /@~\/\.claude\/pstack-models\.md\n$/);

    assert.equal(lstatSync(linkedSheetPath).isSymbolicLink(), true);
    assert.equal(readlinkSync(linkedSheetPath), relDanglingSheetTarget);
    assert.equal(existsSync(danglingSheetTarget), true);
    assert.match(readFileSync(danglingSheetTarget, "utf8"), /bug-fix: opus/);

    const dotDotRoot = makeTempDir("rafistack-symlink-dotdot-");
    try {
      const nestedDir = join(dotDotRoot, "real", "nested");
      mkdirSync(nestedDir, { recursive: true });
      const dirLink = join(dotDotRoot, "dir-link");
      symlinkSync(nestedDir, dirLink);
      const unrelatedFile = join(dotDotRoot, "pstack-models.md");
      writeFileSync(unrelatedFile, "do-not-touch\n");

      const dotDotClaudeDir = join(dotDotRoot, "home", ".claude");
      mkdirSync(dotDotClaudeDir, { recursive: true });
      const trickySheet = join(dotDotClaudeDir, "pstack-models.md");
      symlinkSync("../../dir-link/../pstack-models.md", trickySheet);

      syncPstackSheets(
        { defaultHarness: "claude", defaultModel: "opus" },
        { home: join(dotDotRoot, "home"), env: {}, runtimes: ["claude"] },
      );

      assert.equal(readFileSync(unrelatedFile, "utf8"), "do-not-touch\n");
      const intendedTarget = join(dotDotRoot, "real", "pstack-models.md");
      assert.equal(existsSync(intendedTarget), true);
      assert.match(readFileSync(intendedTarget, "utf8"), /bug-fix: opus/);
    } finally {
      rmSync(dotDotRoot, { recursive: true, force: true });
    }

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const roHome = makeTempDir("rafistack-symlink-ro-");
      const roTargetDir = join(roHome, "ro-target");
      try {
        const roClaudeDir = join(roHome, ".claude");
        mkdirSync(roClaudeDir, { recursive: true });
        mkdirSync(roTargetDir, { recursive: true });
        const roClaudeMd = join(roTargetDir, "CLAUDE.md");
        writeFileSync(roClaudeMd, "# Read-only\n");
        const roLink = join(roClaudeDir, "CLAUDE.md");
        symlinkSync(roClaudeMd, roLink);
        chmodSync(roTargetDir, 0o555);
        chmodSync(roClaudeMd, 0o444);

        const roResults = syncPstackSheets(
          { defaultHarness: "claude", defaultModel: "opus" },
          { home: roHome, env: {}, runtimes: ["claude"] },
        );
        assert.equal(roResults[0].status, "blocked");
        assert.equal(lstatSync(roLink).isSymbolicLink(), true);
      } finally {
        chmodSync(roTargetDir, 0o755);
        const roClaudeMd = join(roTargetDir, "CLAUDE.md");
        if (existsSync(roClaudeMd)) chmodSync(roClaudeMd, 0o644);
        rmSync(roHome, { recursive: true, force: true });
      }
    }

    const loopHome = makeTempDir("rafistack-symlink-loop-");
    try {
      const loopClaudeDir = join(loopHome, ".claude");
      mkdirSync(loopClaudeDir, { recursive: true });
      const loopA = join(loopClaudeDir, "pstack-models.md");
      const loopB = join(loopClaudeDir, "loop-b.md");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      assert.throws(
        () => syncPstackSheets({ defaultHarness: "claude", defaultModel: "opus" }, { home: loopHome, env: {}, runtimes: ["claude"] }),
        (error) => error?.code === "ELOOP",
      );
      assert.equal(lstatSync(loopA).isSymbolicLink(), true);
    } finally {
      rmSync(loopHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
    rmSync(dotfilesDir, { recursive: true, force: true });
  }
});

test("queue.mergeTrain is optional and needs a branch name and at least two PRs", () => {
  const withTrain = (mergeTrain) => validateToolkitConfig({ ...DEFAULT_TOOLKIT, queue: { ...DEFAULT_TOOLKIT.queue, mergeTrain } });
  assert.deepEqual(withTrain(undefined), []);
  assert.deepEqual(withTrain({ branch: "chore/eng-9-merge-train", reference: "Part of ENG-9", maxPrs: 4 }), []);
  assert.match(withTrain({ maxPrs: 4 }).join("\n"), /mergeTrain\.branch/);
  assert.match(withTrain({ branch: "train", maxPrs: 1 }).join("\n"), /mergeTrain\.maxPrs/);
});

test("queue.review.maxFixRounds defaults to 3 and must be a non-negative integer", () => {
  assert.equal(DEFAULT_TOOLKIT.queue.review.maxFixRounds, 3);
  const zero = structuredClone(DEFAULT_TOOLKIT);
  zero.queue.review.maxFixRounds = 0;
  assert.deepEqual(validateToolkitConfig(zero), []);
  for (const bad of [-1, 1.5, "3"]) {
    const invalid = structuredClone(DEFAULT_TOOLKIT);
    invalid.queue.review.maxFixRounds = bad;
    assert.ok(validateToolkitConfig(invalid).some((e) => e.startsWith("queue.review.maxFixRounds")), String(bad));
  }
});
