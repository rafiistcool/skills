import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  applyGlobalConfig,
  applyLocalOverrides,
  applyToolkit,
  detectRepo,
  resolveEffectiveConfig,
  validateGlobalConfig,
  validateToolkitConfig,
} from "./setup-repo.mjs";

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

    const badGlobal = validateGlobalConfig({ defaultHarness: "nope", defaultEffort: "insane", reviews: { mode: "bad" } });
    assert.ok(badGlobal.length >= 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
