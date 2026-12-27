import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyToolkit } from "../../setup/scripts/setup-repo.mjs";
import { collectDebriefEvidence } from "./collect-evidence.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function initRepoWithCommit(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "Initial commit"], { cwd: dir });
}

test("collectDebriefEvidence captures guardrail gaps and reverts", () => {
  const dir = makeTempDir("rafistack-debrief-");
  const fakeHome = makeTempDir("rafistack-debrief-home-");
  try {
    initRepoWithCommit(dir);
    writeFileSync(join(dir, "AGENTS.md"), `${"x".repeat(5000)}\n`);
    execFileSync("git", ["add", "AGENTS.md"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "Revert \"broken auth change\""], { cwd: dir });

    const bundle = collectDebriefEvidence(dir, { home: fakeHome, env: {} });
    assert.equal(bundle.hasEvidence, true);
    assert.equal(bundle.git.reverts.length, 1);
    assert.ok(bundle.repo.guardrailGaps.some((g) => g.includes("AGENTS.md")));
    assert.ok(bundle.repo.guardrailGaps.some((g) => g.includes("toolkit.json")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("collectDebriefEvidence reports hasEvidence=false for a clean repo with guardrails and zero friction", () => {
  const dir = makeTempDir("rafistack-debrief-clean-");
  const fakeHome = makeTempDir("rafistack-debrief-home-");
  try {
    initRepoWithCommit(dir);
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "name: CI\n");
    applyToolkit(
      dir,
      {
        tracker: { team: "ENG" },
        commands: { test: "npm test", lint: "npm run lint", typecheck: "npm run typecheck", build: "npm run build" },
      },
      { home: fakeHome, env: {} },
    );

    const bundle = collectDebriefEvidence(dir, { home: fakeHome, env: {} });
    assert.equal(bundle.hasEvidence, false);
    assert.equal(bundle.repo.guardrailGaps.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("collectDebriefEvidence counts per-package commands and reports committed hooks that are not enabled", () => {
  const dir = makeTempDir("rafistack-debrief-packages-");
  const fakeHome = makeTempDir("rafistack-debrief-home-");
  try {
    initRepoWithCommit(dir);
    mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "name: CI\n");
    mkdirSync(join(dir, ".githooks"), { recursive: true });
    writeFileSync(join(dir, ".githooks", "pre-push"), "#!/bin/sh\n");
    applyToolkit(
      dir,
      {
        tracker: { team: "ENG" },
        packages: {
          web: { path: "web", commands: { test: "npm test", lint: "npm run lint", typecheck: "tsc", build: "vite build" } },
        },
      },
      { home: fakeHome, env: {} },
    );

    const before = collectDebriefEvidence(dir, { home: fakeHome, env: {} });
    assert.deepEqual(before.repo.missingCommands, []);
    assert.deepEqual(before.repo.disabledHookDirs, [".githooks"]);
    assert.deepEqual(before.repo.guardrailGaps, [
      "Git hooks in .githooks/ are not enabled in this clone (git config core.hooksPath .githooks)",
    ]);

    execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: dir });
    const after = collectDebriefEvidence(dir, { home: fakeHome, env: {} });
    assert.deepEqual(after.repo.disabledHookDirs, []);
    assert.equal(after.repo.guardrailGaps.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
