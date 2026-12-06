import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  applyToolkit,
  detectRepo,
  resolveEffectiveConfig,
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
    queue: { maxConcurrentSpecs: 0, maxConcurrentTickets: -1, defaultMergeLevel: "Z", harness: "vim" },
    commands: { test: 123, testFast: "", lint: "", typecheck: "", build: "" },
    checks: { languageChecks: [""] },
  });
  assert.ok(errors.length >= 8, `expected >= 8 validation errors, got ${errors.length}: ${errors.join("; ")}`);
});
