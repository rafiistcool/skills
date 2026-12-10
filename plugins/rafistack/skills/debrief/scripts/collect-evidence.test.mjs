import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { QueueStore } from "../../queue/scripts/state.mjs";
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

test("collectDebriefEvidence captures needs-human tickets, retries, log tails, guardrail gaps, and reverts", () => {
  const dir = makeTempDir("rafistack-debrief-");
  const fakeHome = makeTempDir("rafistack-debrief-home-");
  try {
    initRepoWithCommit(dir);
    writeFileSync(join(dir, "AGENTS.md"), `${"x".repeat(5000)}\n`);
    execFileSync("git", ["add", "AGENTS.md"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "Revert \"broken auth change\""], { cwd: dir });

    const stateDir = join(dir, ".state");
    const store = new QueueStore(stateDir, dir);
    store.createTicket({ id: "ENG-1", specId: "SPEC-1", title: "Clean ticket", maxRetries: 2 });
    store.transitionTicket("ENG-1", "running", { attempt: 1 });
    store.transitionTicket("ENG-1", "pr_open", { prUrl: "https://github.com/a/b/pull/1" });
    store.transitionTicket("ENG-1", "merging");
    store.transitionTicket("ENG-1", "merged");

    store.createTicket({ id: "ENG-2", specId: "SPEC-1", title: "Flaky test ticket", maxRetries: 2 });
    const logPath = store.logPath("ENG-2", 2);
    store.ensureDirs();
    writeFileSync(logPath, "step 1 ok\nFAIL src/auth.test.ts: expected 200 got 401\n");
    store.transitionTicket("ENG-2", "running", { attempt: 2, logPath });
    store.transitionTicket("ENG-2", "needs_human", {
      lastError: "CI checks failed: unit-tests",
      lastFailedCheck: "unit-tests",
      logPath,
    });

    const bundle = collectDebriefEvidence(dir, { stateDir, home: fakeHome, env: {} });
    assert.equal(bundle.hasEvidence, true);
    assert.equal(bundle.queue.counts.merged, 1);
    assert.equal(bundle.queue.counts.needsHuman, 1);
    assert.equal(bundle.queue.counts.retried, 1);
    assert.equal(bundle.queue.failedCheckCounts["unit-tests"], 1);
    assert.equal(bundle.queue.frictionTickets.length, 1);
    assert.match(bundle.queue.frictionTickets[0].logTail, /expected 200 got 401/);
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

    const stateDir = join(dir, ".state");
    const store = new QueueStore(stateDir, dir);
    store.createTicket({ id: "ENG-1", specId: "SPEC-1", title: "Smooth ticket", maxRetries: 2 });
    store.transitionTicket("ENG-1", "running", { attempt: 1 });
    store.transitionTicket("ENG-1", "pr_open", { prUrl: "https://github.com/a/b/pull/1" });
    store.transitionTicket("ENG-1", "merging");
    store.transitionTicket("ENG-1", "merged");

    const bundle = collectDebriefEvidence(dir, { stateDir, home: fakeHome, env: {} });
    assert.equal(bundle.hasEvidence, false);
    assert.equal(bundle.queue.frictionTickets.length, 0);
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
    const stateDir = join(dir, ".state");

    const before = collectDebriefEvidence(dir, { stateDir, home: fakeHome, env: {} });
    assert.deepEqual(before.repo.missingCommands, []);
    assert.deepEqual(before.repo.disabledHookDirs, [".githooks"]);
    assert.deepEqual(before.repo.guardrailGaps, [
      "Git hooks in .githooks/ are not enabled in this clone (git config core.hooksPath .githooks)",
    ]);

    execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: dir });
    const after = collectDebriefEvidence(dir, { stateDir, home: fakeHome, env: {} });
    assert.deepEqual(after.repo.disabledHookDirs, []);
    assert.equal(after.repo.guardrailGaps.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
