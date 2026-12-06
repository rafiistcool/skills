import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_TOOLKIT } from "../../setup/scripts/setup-repo.mjs";
import { evaluateMergeGate, processPrSerial } from "./merger.mjs";
import { buildStatusReport, formatMorningBrief, tickOnce } from "./runner.mjs";
import { selectFrontier } from "./scheduler.mjs";
import { QueueStore } from "./state.mjs";
import { createLocalTracker, normalizeLinearIssues } from "./tracker.mjs";
import { buildRuntimeInvocation, buildWorkerPrompt, extractPrUrl } from "./worker.mjs";

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeConfig(overrides = {}) {
  const base = JSON.parse(JSON.stringify(DEFAULT_TOOLKIT));
  return {
    ...base,
    ...overrides,
    tracker: { ...base.tracker, ...(overrides.tracker || {}) },
    queue: { ...base.queue, ...(overrides.queue || {}) },
    commands: { ...base.commands, ...(overrides.commands || {}) },
  };
}

test("selectFrontier enforces maxConcurrentSpecs, maxConcurrentTickets, labels, and blocking edges", () => {
  const issues = [
    { id: "ENG-1", specId: "SPEC-1", title: "Slice 1", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" },
    { id: "ENG-2", specId: "SPEC-1", title: "Slice 2", labels: ["ready-for-agent"], blockedBy: [], priority: 2, createdAt: "2026-01-02" },
    { id: "ENG-3", specId: "SPEC-1", title: "Blocked by ENG-1", labels: ["ready-for-agent"], blockedBy: ["ENG-1"], priority: 1, createdAt: "2026-01-03" },
    { id: "ENG-4", specId: "SPEC-1", title: "Needs human", labels: ["ready-for-agent", "needs-human"], blockedBy: [], priority: 1, createdAt: "2026-01-04" },
    { id: "ENG-5", specId: "SPEC-1", title: "Slice 5", labels: ["ready-for-agent"], blockedBy: [], priority: 3, createdAt: "2026-01-05" },
    { id: "ENG-6", specId: "SPEC-2", title: "Other spec", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" },
  ];

  // Limit 1 spec, 2 tickets: picks ENG-1 & ENG-2 from SPEC-1, skips ENG-3 (blocked), ENG-4 (needs-human), ENG-5 (ticket-limit), ENG-6 (spec-limit)
  const f1 = selectFrontier({
    issues,
    ticketRecords: [],
    limits: { maxConcurrentSpecs: 1, maxConcurrentTickets: 2 },
  });
  assert.deepEqual(
    f1.selected.map((i) => i.id),
    ["ENG-1", "ENG-2"],
  );
  assert.deepEqual(f1.activeSpecs, ["SPEC-1"]);

  // Once ENG-1 is merged, ENG-3 becomes unblocked; with limit 2 specs & 5 tickets, SPEC-2 is also admitted.
  const f2 = selectFrontier({
    issues,
    ticketRecords: [{ id: "ENG-1", specId: "SPEC-1", status: "merged" }],
    limits: { maxConcurrentSpecs: 2, maxConcurrentTickets: 5 },
  });
  assert.deepEqual(
    f2.selected.map((i) => i.id),
    ["ENG-3", "ENG-2", "ENG-5", "ENG-6"],
  );
  assert.deepEqual(f2.activeSpecs.sort(), ["SPEC-1", "SPEC-2"]);
});

test("QueueStore enforces legal transitions, reconciles dead worker PIDs, and locks serial merges", () => {
  const dir = makeTempDir("rafistack-q-state-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-10", specId: "SPEC-1", title: "Test", maxRetries: 2 });
    assert.throws(() => store.transitionTicket("ENG-10", "merged"), /Illegal ticket transition/);

    store.transitionTicket("ENG-10", "running", { attempt: 1, pid: 999999999 });
    const recovered = store.reconcileStaleRuns();
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].status, "retrying");

    const release = store.acquireMergeLock();
    assert.ok(release);
    assert.equal(store.acquireMergeLock(), null);
    release();
    const release2 = store.acquireMergeLock();
    assert.ok(release2);
    release2();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("normalizeLinearIssues maps both relations and inverseRelations blocking edges", () => {
  const normalized = normalizeLinearIssues([
    {
      id: "uuid-1",
      identifier: "ENG-1",
      title: "Base",
      state: { type: "unstarted" },
      parent: { identifier: "ENG-0", title: "Spec" },
      labels: { nodes: [{ id: "l1", name: "ready-for-agent" }] },
      relations: { nodes: [{ type: "blocks", relatedIssue: { identifier: "ENG-2" } }] },
      inverseRelations: { nodes: [] },
    },
    {
      id: "uuid-2",
      identifier: "ENG-2",
      title: "Dependent",
      state: { type: "unstarted" },
      parent: { identifier: "ENG-0", title: "Spec" },
      labels: { nodes: [{ id: "l1", name: "ready-for-agent" }] },
      relations: { nodes: [] },
      inverseRelations: { nodes: [{ type: "blocks", issue: { identifier: "ENG-1" } }] },
    },
  ]);

  assert.deepEqual(normalized[0].blockedBy, []);
  assert.deepEqual(normalized[1].blockedBy, ["ENG-1"]);
  assert.equal(normalized[1].specId, "ENG-0");
});

test("createLocalTracker parses /to-tickets markdown files and updates status", async () => {
  const dir = makeTempDir("rafistack-q-local-");
  try {
    const issuesDir = join(dir, ".scratch", "auth-flow", "issues");
    mkdirSync(issuesDir, { recursive: true });
    writeFileSync(
      join(issuesDir, "01-session-store.md"),
      "# 01: Session store\n\n**Blocked by:** None (can start immediately)\n\n**Status:** ready-for-agent\n",
    );
    writeFileSync(
      join(issuesDir, "02-login-endpoint.md"),
      "# 02: Login endpoint\n\n**Blocked by:** 01: Session store\n\n**Status:** ready-for-agent\n",
    );

    const tracker = createLocalTracker({ repoRoot: dir });
    const issues = await tracker.fetchIssues();
    assert.equal(issues.length, 2);
    assert.equal(issues[0].id, "auth-flow-01");
    assert.deepEqual(issues[0].blockedBy, []);
    assert.deepEqual(issues[1].blockedBy, ["auth-flow-01"]);

    await tracker.markNeedsHuman(issues[0], { blockedLabel: "needs-human", comment: "CI failed" });
    const updatedText = readFileSync(issues[0].filePath, "utf8");
    assert.match(updatedText, /\*\*Status:\*\* needs-human/);
    assert.match(updatedText, /CI failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("evaluateMergeGate honors Merge Levels A, B, and C", () => {
  const greenPr = {
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
  };
  assert.equal(evaluateMergeGate({ pr: greenPr, mergeLevel: "A" }).action, "ready_for_human");
  assert.equal(evaluateMergeGate({ pr: greenPr, mergeLevel: "B" }).action, "merge");

  const needsReviewPr = { ...greenPr, reviewDecision: "REVIEW_REQUIRED" };
  assert.equal(evaluateMergeGate({ pr: needsReviewPr, mergeLevel: "B" }).action, "wait");
  assert.equal(evaluateMergeGate({ pr: needsReviewPr, mergeLevel: "C" }).action, "merge");

  const behindPr = { ...greenPr, mergeStateStatus: "BEHIND" };
  assert.equal(evaluateMergeGate({ pr: behindPr, mergeLevel: "B" }).action, "rebase");

  const failingPr = {
    ...greenPr,
    statusCheckRollup: [{ name: "unit-tests", status: "COMPLETED", conclusion: "FAILURE" }],
  };
  const failDecision = evaluateMergeGate({ pr: failingPr, mergeLevel: "B" });
  assert.equal(failDecision.action, "fail");
  assert.equal(failDecision.failedCheck, "unit-tests");
});

test("tickOnce runs parallel workers on Level A, merges serially on Level B, and escalates failures to needs-human", async () => {
  const dir = makeTempDir("rafistack-q-e2e-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({
      queue: { maxConcurrentSpecs: 1, maxConcurrentTickets: 5, defaultMergeLevel: "B", harness: "antigravity" },
    });

    const mergedInTracker = [];
    const escalatedInTracker = [];
    const issues = [
      { id: "ENG-1", specId: "SPEC-1", title: "Good ticket 1", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" },
      { id: "ENG-2", specId: "SPEC-1", title: "Good ticket 2", labels: ["ready-for-agent"], blockedBy: [], priority: 2, createdAt: "2026-01-02" },
      { id: "ENG-3", specId: "SPEC-1", title: "Failing ticket", labels: ["ready-for-agent"], blockedBy: [], priority: 3, createdAt: "2026-01-03" },
      { id: "ENG-4", specId: "SPEC-2", title: "Held by spec limit", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" },
    ];

    const tracker = {
      async fetchIssues() {
        return issues;
      },
      async markMerged(issue, info) {
        mergedInTracker.push({ id: issue.id, ...info });
      },
      async markNeedsHuman(issue, info) {
        escalatedInTracker.push({ id: issue.id, ...info });
      },
    };

    const mergeOrder = [];
    let concurrentMerges = 0;
    let maxConcurrentMerges = 0;

    const deps = {
      detectDefaultBranch: () => "main",
      resolveBaseRef: () => "origin/main",
      prepareWorktree: ({ worktreePath }) => {
        mkdirSync(worktreePath, { recursive: true });
        return worktreePath;
      },
      cleanupWorktree: () => {},
      spawnWorkerProcess: ({ prompt, logPath }) => {
        const idMatch = /Deliver ticket (ENG-\d+):/.exec(prompt);
        const id = idMatch[1];
        const ok = id !== "ENG-3";
        const prNum = id === "ENG-1" ? 101 : 102;
        const text = ok ? `Done\nPR_URL=https://github.com/acme/repo/pull/${prNum}\n` : "Tests failed\n";
        mkdirSync(join(dir, "state", "logs"), { recursive: true });
        writeFileSync(logPath, text);
        return {
          pid: 1234,
          done: Promise.resolve({ exitCode: ok ? 0 : 1, signal: null, spawnError: null }),
          readLog: () => text,
        };
      },
      fetchPrStatus: ({ prRef }) => ({
        number: Number(prRef),
        url: `https://github.com/acme/repo/pull/${prRef}`,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        headRefOid: `sha-${prRef}`,
        statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      mergePrByHead: ({ prNumber, headSha }) => {
        concurrentMerges++;
        maxConcurrentMerges = Math.max(maxConcurrentMerges, concurrentMerges);
        mergeOrder.push({ prNumber, headSha });
        concurrentMerges--;
      },
    };

    // Cycle 1: ENG-1 & ENG-2 merge serially; ENG-3 fails attempt 1 -> retrying; ENG-4 held by maxConcurrentSpecs=1.
    const r1 = await tickOnce({ store, tracker, config, maxRetries: 2, deps });
    assert.deepEqual(
      r1.frontier.selected.map((i) => i.id),
      ["ENG-1", "ENG-2", "ENG-3"],
    );
    assert.equal(maxConcurrentMerges, 1);
    assert.equal(mergeOrder.length, 2);
    assert.equal(mergedInTracker.length, 2);
    assert.equal(store.readTicket("ENG-3").status, "retrying");
    assert.equal(escalatedInTracker.length, 0);

    // Cycle 2: ENG-3 fails attempt 2 -> escalated to needs_human and marked in tracker.
    await tickOnce({ store, tracker, config, maxRetries: 2, deps });
    assert.equal(store.readTicket("ENG-3").status, "needs_human");
    assert.equal(escalatedInTracker.length, 1);
    assert.equal(escalatedInTracker[0].id, "ENG-3");
    assert.match(escalatedInTracker[0].comment, /needs-human/);

    // Verify morning brief formatting
    const report = buildStatusReport({ store, config });
    const brief = formatMorningBrief(report);
    assert.match(brief, /Merged PRs:/);
    assert.match(brief, /ENG-1/);
    assert.match(brief, /Escalated \(needs-human\):/);
    assert.match(brief, /ENG-3/);

    // Paused queue dispatches nothing even when SPEC-2 is now eligible.
    store.writeMeta({ paused: true });
    const r3 = await tickOnce({ store, tracker, config, maxRetries: 2, deps });
    assert.equal(r3.paused, true);
    assert.equal(r3.workerResults.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildWorkerPrompt starts with worker.md kickoff and buildRuntimeInvocation covers all 3 runtimes", () => {
  const prompt = buildWorkerPrompt({
    issue: { id: "ENG-9", specId: "SPEC-1", title: "Add rate limit", description: "Limit 10 req/s" },
    branch: "rafistack/eng-9",
    worktreePath: "/tmp/wt/eng-9",
    config: makeConfig({ commands: { test: "pnpm test" } }),
    attempt: 1,
  });
  const firstLine = prompt.split("\n")[0];
  assert.match(firstLine, /^Read .+poteto-mode\/worker\.md before anything else\.$/);
  assert.match(prompt, /pnpm test/);
  assert.equal(extractPrUrl("done\nPR_URL=https://github.com/a/b/pull/42\n"), "https://github.com/a/b/pull/42");

  assert.equal(buildRuntimeInvocation({ harness: "antigravity", prompt: "hi", worktreePath: "/tmp/w" }).bin, "agy");
  assert.equal(buildRuntimeInvocation({ harness: "claude", prompt: "hi", worktreePath: "/tmp/w" }).bin, "claude");
  assert.equal(buildRuntimeInvocation({ harness: "codex", prompt: "hi", worktreePath: "/tmp/w" }).bin, "codex");
});
