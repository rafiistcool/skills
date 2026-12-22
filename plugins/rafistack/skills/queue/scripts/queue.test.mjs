import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DEFAULT_TOOLKIT } from "../../setup/scripts/setup-repo.mjs";
import { main } from "./cli.mjs";
import { evaluateMergeGate, fetchPrStatus, MERGE_TURN_MS, processPr, processPrSerial, rebaseAndPushWorktree, runQueueReviewGate, runRepoVerificationCommands, selectVerificationCommands } from "./merger.mjs";
import { buildStatusReport, createJobs, formatMorningBrief, resumeFixLoop, runReviewFix, settleJobs, tickOnce } from "./runner.mjs";
import { selectFrontier } from "./scheduler.mjs";
import { QueueStore, ticketBranchName } from "./state.mjs";
import { buildTrainBranch } from "./train.mjs";
import { createLinearTracker, createLocalTracker, normalizeLinearIssues } from "./tracker.mjs";
import {
  buildRereviewPrompt,
  buildReviewPrompt,
  buildRuntimeInvocation,
  buildWorkerPrompt,
  declinedReviewFix,
  extractPrUrl,
  parseReviewVerdict,
  parseT3Result,
  removeWorktreeAndBranch,
  resolveEffectiveBaseBranch,
} from "./worker.mjs";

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

test("a fix round declines only with the marker on its own line", () => {
  assert.equal(declinedReviewFix("The checkout hung, nothing in this PR.\nREVIEW_FIX=DECLINED"), true);
  assert.equal(declinedReviewFix("Wrong finding.\n\n`REVIEW_FIX=DECLINED`\nPR_URL=https://github.com/acme/repo/pull/1"), true);
  assert.equal(declinedReviewFix("Fixed and pushed, so I'm not ending with `REVIEW_FIX=DECLINED`.\nPR_URL=https://github.com/acme/repo/pull/1"), false);
  assert.equal(declinedReviewFix(null), false);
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

test("status shows a running loop's own settings, and the configured ones without a loop", () => {
  const dir = makeTempDir("rafistack-queue-loop-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({ queue: { maxConcurrentSpecs: 3, maxConcurrentTickets: 5 } });
    const loopQueue = {
      ...config.queue,
      maxConcurrentSpecs: 8,
      maxConcurrentTickets: 10,
      review: { mode: "single", reviewers: [{ harness: "claude", model: "opus", effort: "high" }] },
    };

    store.writeMeta({ loop: { pid: process.pid, startedAt: "2026-12-12T14:54:00.000Z", queue: loopQueue } });
    const running = buildStatusReport({ store, config });
    assert.deepEqual(running.limits, { maxConcurrentSpecs: 8, maxConcurrentTickets: 10 });
    assert.deepEqual(running.review.reviewers.map((r) => r.harness), ["claude"]);
    assert.match(formatMorningBrief(running), new RegExp(`Loop: running \\(pid ${process.pid}`));

    // A loop that died without clearing its record no longer counts.
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
    store.writeMeta({ loop: { pid: deadPid, startedAt: "2026-12-12T14:54:00.000Z", queue: loopQueue } });
    const dead = buildStatusReport({ store, config });
    assert.deepEqual(dead.limits, { maxConcurrentSpecs: 3, maxConcurrentTickets: 5 });
    assert.equal(dead.loop, null);
    assert.match(formatMorningBrief(dead), /Loop: not running/);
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

  const agyWithModel = buildRuntimeInvocation({
    harness: "antigravity",
    model: "gemini-4-neon",
    effort: "high",
    prompt: "hi",
    worktreePath: "/tmp/w",
  });
  assert.ok(agyWithModel.args.includes("--model"));
  assert.ok(agyWithModel.args.includes("gemini-4-neon"));
  assert.ok(agyWithModel.args.includes("--effort"));
  assert.ok(agyWithModel.args.includes("high"));

  const claudeWithModel = buildRuntimeInvocation({
    harness: "claude",
    model: "fable",
    effort: "xhigh",
    prompt: "hi",
    worktreePath: "/tmp/w",
  });
  assert.ok(claudeWithModel.args.includes("--model"));
  assert.ok(claudeWithModel.args.includes("fable"));
  assert.ok(claudeWithModel.args.includes("--effort"));
  assert.ok(claudeWithModel.args.includes("xhigh"));

  const codexWithModel = buildRuntimeInvocation({
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "high",
    prompt: "hi",
    worktreePath: "/tmp/w",
  });
  assert.ok(codexWithModel.args.includes("-m"));
  assert.ok(codexWithModel.args.includes("gpt-6.2-sol"));
  assert.ok(codexWithModel.args.includes("model_reasoning_effort=high"));
});

test("selectVerificationCommands scopes monorepo packages by changed paths, skips ciOnly/skip, and avoids double test runs", () => {
  const config = makeConfig({
    packages: {
      web: {
        path: "web",
        commands: {
          lint: "npm --prefix web run lint",
          typecheck: "cd web && npx tsc --noEmit",
          testFast: "npm --prefix web test",
          test: "npm --prefix web test && npm --prefix web run test:checks",
          build: "npm --prefix web run build",
        },
      },
      backend: {
        path: "backend",
        commands: {
          lint: "(cd backend && cargo clippy --all-targets)",
          test: "sh backend/build/run-native-ci.sh test",
        },
        ciOnly: ["test"],
      },
      desktop: {
        path: "desktop",
        skip: "Requires prebuilt libwebrtc",
        commands: { test: "cargo test" },
      },
    },
  });

  // Web-only change runs only web commands, and runs `test` instead of duplicating `testFast` + `test`.
  const webOnly = selectVerificationCommands({ config, changedFiles: ["web/src/App.tsx"] });
  assert.deepEqual(
    webOnly.map((c) => c.key),
    ["packages.web.lint", "packages.web.typecheck", "packages.web.test", "packages.web.build"],
  );

  // Backend + desktop change runs backend lint, skips backend ciOnly test, and skips desktop entirely.
  const backendDesktop = selectVerificationCommands({
    config,
    changedFiles: ["backend/src/main.rs", "desktop/src/lib.rs"],
  });
  assert.deepEqual(
    backendDesktop.map((c) => c.key),
    ["packages.backend.lint"],
  );

  // Explicit baseBranch overrides auto-detected default branch.
  assert.equal(
    resolveEffectiveBaseBranch("/tmp/repo", makeConfig({ queue: { baseBranch: "v0.17" } }), () => "main"),
    "v0.17",
  );
  assert.equal(resolveEffectiveBaseBranch("/tmp/repo", makeConfig(), () => "main"), "main");
});

test("runQueueReviewGate enforces cross-provider review verdict and caches approval per headSha", async () => {
  const dir = makeTempDir("rafistack-q-review-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const ticket = store.createTicket({ id: "GEL-1", specId: "SPEC-1", title: "Fix auth", maxRetries: 2 });
    store.transitionTicket("GEL-1", "running", { attempt: 1 });
    const openTicket = store.transitionTicket("GEL-1", "pr_open", {
      prUrl: "https://github.com/acme/repo/pull/99",
      prNumber: 99,
      headSha: "abc123",
    });

    const config = makeConfig({
      queue: {
        harness: "claude",
        defaultMergeLevel: "B",
        review: {
          mode: "cross-provider",
          reviewers: [{ harness: "antigravity", model: "gemini-4-neon", effort: "high" }],
        },
      },
    });

    const calls = [];
    const makeSpawner = (verdictText) => ({ harness, model, effort, logPath }) => {
      calls.push({ harness, model, effort });
      mkdirSync(join(dir, "state", "logs"), { recursive: true });
      writeFileSync(logPath, verdictText);
      return {
        pid: 4321,
        done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null }),
        readLog: () => verdictText,
      };
    };

    // Reviewer requests changes -> gate fails.
    const rejected = await runQueueReviewGate({
      store,
      ticket: openTicket,
      issue: { id: "GEL-1", title: "Fix auth" },
      pr: { number: 99, url: openTicket.prUrl, headRefOid: "abc123" },
      baseRef: "origin/v0.17",
      config,
      deps: { spawnReviewerProcess: makeSpawner("Missing null check\nREVIEW_VERDICT=CHANGES_REQUESTED\n- src/auth.ts:12\n") },
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.failedCheck, "queue-review:antigravity:gemini-4-neon");
    assert.equal(calls[0].harness, "antigravity");
    assert.equal(calls[0].model, "gemini-4-neon");

    // Reviewer approves -> gate passes and returns reviewedHeadSha.
    const approved = await runQueueReviewGate({
      store,
      ticket: openTicket,
      issue: { id: "GEL-1", title: "Fix auth" },
      pr: { number: 99, url: openTicket.prUrl, headRefOid: "abc123" },
      baseRef: "origin/v0.17",
      config,
      deps: { spawnReviewerProcess: makeSpawner("Looks solid.\nREVIEW_VERDICT=APPROVE\n") },
    });
    assert.equal(approved.ok, true);
    assert.equal(approved.reviewedHeadSha, "abc123");

    // Already-reviewed headSha is cached without re-invoking reviewer.
    const callsBefore = calls.length;
    const cached = await runQueueReviewGate({
      store,
      ticket: { ...openTicket, reviewedHeadSha: "abc123" },
      issue: { id: "GEL-1", title: "Fix auth" },
      pr: { number: 99, url: openTicket.prUrl, headRefOid: "abc123" },
      baseRef: "origin/v0.17",
      config,
      deps: { spawnReviewerProcess: makeSpawner("REVIEW_VERDICT=CHANGES_REQUESTED") },
    });
    assert.equal(cached.ok, true);
    assert.equal(cached.cached, true);
    assert.equal(calls.length, callsBefore);

    assert.equal(parseReviewVerdict("ok\nREVIEW_VERDICT=APPROVE").verdict, "APPROVE");
    assert.equal(parseReviewVerdict("no tag").verdict, "UNKNOWN");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ticketBranchName follows queue.branch and keeps rafistack/<id> without a template", () => {
  const issue = {
    id: "GEL-227",
    title: "Uploads: give the real reason for refused files and limits, and show the daily upload quota",
    labels: ["Improvement", "Web", "ready-for-agent"],
  };
  const branch = {
    template: "{type}/{id}-{slug}",
    types: { Bug: "fix", Betrieb: "chore", Feature: "feature", Improvement: "feature" },
    defaultType: "feature",
  };

  assert.equal(ticketBranchName(issue, branch), "feature/gel-227-uploads-give-the-real-reason-for-refused");
  assert.equal(ticketBranchName({ ...issue, labels: ["Bug", "Betrieb"] }, branch).split("/")[0], "fix");
  assert.equal(ticketBranchName({ ...issue, labels: ["Betrieb", "Improvement"] }, branch).split("/")[0], "chore");
  assert.equal(ticketBranchName({ ...issue, labels: [] }, branch).split("/")[0], "feature");
  assert.equal(
    ticketBranchName({ id: "GEL-9", title: "Größe: Ärger mit Übergängen", labels: [] }, branch),
    "feature/gel-9-grosse-arger-mit-ubergangen",
  );
  assert.equal(ticketBranchName(issue, makeConfig().queue.branch), "rafistack/gel-227");
  assert.equal(ticketBranchName(issue, undefined), "rafistack/gel-227");

  const store = new QueueStore(makeTempDir("rafistack-branch-"), makeTempDir("rafistack-repo-"));
  const created = store.createTicket({ id: issue.id, title: issue.title, branch: ticketBranchName(issue, branch) });
  assert.equal(store.readTicket(issue.id).branch, created.branch);
});

test("buildWorkerPrompt asks for queue.prReference in the PR description", () => {
  const issue = { id: "GEL-227", title: "Uploads", description: "Body" };
  const withReference = buildWorkerPrompt({
    issue,
    branch: "feature/gel-227-uploads",
    worktreePath: "/tmp/wt",
    config: makeConfig({ queue: { baseBranch: "v0.17", prReference: "Fixes {id}" } }),
    attempt: 1,
  });
  assert.match(withReference, /targeting `v0\.17` whose description contains the line `Fixes GEL-227`/);

  const without = buildWorkerPrompt({ issue, branch: "rafistack/gel-227", worktreePath: "/tmp/wt", config: makeConfig(), attempt: 1 });
  assert.match(without, /referencing GEL-227\./);
});

test("buildRuntimeInvocation starts a t3 thread in its own worktree and parses the waited result", () => {
  const { bin, args } = buildRuntimeInvocation({
    harness: "t3",
    model: "claudeAgent/claude-opus-5-5",
    effort: "high",
    prompt: "do it",
    worktreePath: "/ignored",
    repoRoot: "/repo",
    baseRef: "origin/main",
    branch: "rafistack/eng-1",
    title: "ENG-1: Add thing",
  });
  assert.equal(bin, "t3");
  assert.deepEqual(args.slice(0, 4), ["thread", "start", "/repo", "do it"]);
  const flag = (name) => args[args.indexOf(name) + 1];
  assert.equal(flag("--worktree"), "origin/main");
  assert.equal(flag("--branch"), "rafistack/eng-1");
  assert.equal(flag("--provider"), "claudeAgent");
  assert.equal(flag("--model"), "claude-opus-5-5");
  assert.equal(flag("--option"), "effort=high");
  assert.ok(args.includes("--wait") && args.includes("--json"));

  const codex = buildRuntimeInvocation({ harness: "t3", model: "codex/gpt-6.2-sol", effort: "xhigh", prompt: "p", repoRoot: "/r", baseRef: "main" });
  assert.ok(codex.args.includes("reasoningEffort=xhigh"));
  assert.ok(!codex.args.includes("--branch"));

  const antigravity = buildRuntimeInvocation({ harness: "t3", model: "antigravity/gemini-4-neon", effort: "high", prompt: "p", repoRoot: "/r", baseRef: "main" });
  assert.ok(antigravity.args.includes("thought_level=high"));
  assert.ok(!antigravity.args.includes("effort=high"));

  const projectDefault = buildRuntimeInvocation({ harness: "t3", effort: "high", prompt: "p", repoRoot: "/r", baseRef: "main" });
  assert.ok(!projectDefault.args.includes("--provider") && !projectDefault.args.includes("--option"));

  assert.throws(() => buildRuntimeInvocation({ harness: "t3", model: "opus", prompt: "p", repoRoot: "/r", baseRef: "main" }), /<provider>\/<model>/);

  const log = 'Thread x stopped\n{"threadId":"mcp:1","status":"completed","reply":"done\\nPR_URL=https://github.com/a/b/pull/9","error":null}\n';
  const result = parseT3Result(log);
  assert.equal(result.threadId, "mcp:1");
  assert.equal(extractPrUrl(result.reply), "https://github.com/a/b/pull/9");
  assert.equal(parseT3Result("no json here"), null);
});

test("tickOnce on the t3 harness lets T3 own the worktree and picks up a waiting thread once it is answered", async () => {
  const dir = makeTempDir("rafistack-q-t3-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({
      queue: { maxConcurrentSpecs: 1, maxConcurrentTickets: 5, defaultMergeLevel: "A", harness: "t3" },
    });
    const issues = [
      { id: "ENG-1", specId: "SPEC-1", title: "Works", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" },
      { id: "ENG-2", specId: "SPEC-1", title: "Asks a question", labels: ["ready-for-agent"], blockedBy: [], priority: 2, createdAt: "2026-01-02" },
    ];
    const escalated = [];
    const tracker = {
      async fetchIssues() {
        return issues;
      },
      async markMerged() {},
      async markNeedsHuman(issue, info) {
        escalated.push({ id: issue.id, ...info });
      },
    };
    const released = [];
    const spawned = [];
    const threadStates = new Map();
    const deps = {
      detectDefaultBranch: () => "main",
      resolveBaseRef: () => "origin/main",
      prepareWorktree: () => {
        throw new Error("the t3 harness must not prepare a queue worktree");
      },
      removeWorktreeAndBranch: (args) => released.push(args),
      lookupPrByBranch: () => null,
      readT3Thread: ({ threadId }) => threadStates.get(threadId) || { status: null, reply: "" },
      fetchPrStatus: ({ prRef }) => ({
        number: Number(prRef),
        url: `https://github.com/acme/repo/pull/${prRef}`,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        headRefOid: "sha-5",
        statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      spawnWorkerProcess: (args) => {
        spawned.push(args);
        const id = /Deliver ticket (ENG-\d+):/.exec(args.prompt)[1];
        const waiting = id === "ENG-2";
        const thread = {
          id: `mcp:${id}`,
          link: `https://app.t3.codes/threads/p/mcp%3A${id}`,
          worktreePath: `/t3/worktrees/${id}`,
          branch: args.branch,
          status: waiting ? "waiting" : "completed",
          error: null,
        };
        return {
          pid: 4321,
          done: Promise.resolve({ exitCode: waiting ? 2 : 0, signal: null, spawnError: null, waitingForHuman: waiting, thread }),
          readLog: () => (waiting ? "Which API should I use?" : "PR_URL=https://github.com/acme/repo/pull/5"),
        };
      },
    };

    await tickOnce({ store, tracker, config, maxRetries: 2, deps });

    const ok = store.readTicket("ENG-1");
    assert.equal(ok.status, "ready_for_human");
    assert.equal(ok.worktreePath, "/t3/worktrees/ENG-1");
    assert.equal(ok.threadLink, "https://app.t3.codes/threads/p/mcp%3AENG-1");
    assert.deepEqual(
      released.map((r) => r.branch).sort(),
      [ok.branch, store.readTicket("ENG-2").branch].sort(),
    );
    const eng1Spawn = spawned.find((s) => s.title.startsWith("ENG-1"));
    assert.equal(eng1Spawn.repoRoot, store.repoRoot);
    assert.equal(eng1Spawn.baseRef, "origin/main");
    assert.doesNotMatch(eng1Spawn.prompt, /isolated worktree: /);

    const waiting = store.readTicket("ENG-2");
    assert.equal(waiting.status, "waiting");
    assert.equal(waiting.lastFailedCheck, "worker-waiting");
    assert.match(waiting.lastError, /waiting for your answer: https:\/\/app\.t3\.codes/);
    assert.equal(escalated.length, 0);

    const brief = formatMorningBrief(buildStatusReport({ store, config }));
    assert.match(brief, /Waiting on T3 threads/);
    assert.match(brief, /ENG-2 \[waiting for your answer\]/);
    assert.match(brief, /T3 thread: https:\/\/app\.t3\.codes\/threads\/p\/mcp%3AENG-2/);

    // While the thread still waits, the next cycle neither restarts nor escalates it.
    const spawnsBefore = spawned.length;
    threadStates.set("mcp:ENG-2", { status: "waiting", reply: "" });
    await tickOnce({ store, tracker, config, maxRetries: 2, deps });
    assert.equal(store.readTicket("ENG-2").status, "waiting");
    assert.equal(spawned.length, spawnsBefore);

    // After the human answers, the finished thread's PR is adopted without a new worker.
    threadStates.set("mcp:ENG-2", { status: "completed", reply: "Done.\nPR_URL=https://github.com/acme/repo/pull/6" });
    await tickOnce({ store, tracker, config, maxRetries: 2, deps });
    const answered = store.readTicket("ENG-2");
    assert.equal(answered.status, "ready_for_human");
    assert.equal(answered.prNumber, 6);
    assert.equal(answered.attempt, 1);
    assert.equal(spawned.length, spawnsBefore);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removeWorktreeAndBranch frees a ticket branch even when the ticket lost track of its worktree", () => {
  const dir = makeTempDir("rafistack-q-wt-");
  try {
    const repo = join(dir, "repo");
    const git = (...args) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe", encoding: "utf8" });
    mkdirSync(repo);
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
    const orphan = join(dir, "t3-worktree");
    git("worktree", "add", "-q", "-b", "rafistack/eng-7", orphan, "main");

    // The ticket still points at the queue's default path, as after a crash mid-run.
    removeWorktreeAndBranch({ repoRoot: repo, worktreePath: join(dir, "queue-default"), branch: "rafistack/eng-7" });

    assert.equal(existsSync(orphan), false);
    assert.equal(git("branch", "--list", "rafistack/eng-7").trim(), "");
    assert.equal(git("branch", "--show-current").trim(), "main");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a waiting ticket whose T3 thread is gone fails instead of holding its slot forever", async () => {
  const dir = makeTempDir("rafistack-q-t3-missing-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-8", specId: "SPEC-1", title: "Gone", maxRetries: 2 });
    store.transitionTicket("ENG-8", "running", { attempt: 1 });
    store.transitionTicket("ENG-8", "waiting", { threadId: "mcp:gone", lastFailedCheck: "worker-waiting" });
    const config = makeConfig({ queue: { harness: "t3", defaultMergeLevel: "A" } });
    const tracker = { fetchIssues: async () => [], markMerged: async () => {}, markNeedsHuman: async () => {} };

    await tickOnce({
      store,
      tracker,
      config,
      deps: {
        detectDefaultBranch: () => "main",
        resolveBaseRef: () => "origin/main",
        readT3Thread: () => ({ status: null, reply: "" }),
      },
    });
    assert.equal(store.readTicket("ENG-8").status, "waiting", "an unreachable T3 server is retried next cycle");

    await tickOnce({
      store,
      tracker,
      config,
      deps: {
        detectDefaultBranch: () => "main",
        resolveBaseRef: () => "origin/main",
        readT3Thread: () => ({ status: "missing", reply: "" }),
      },
    });
    const ticket = store.readTicket("ENG-8");
    assert.equal(ticket.status, "retrying");
    assert.equal(ticket.lastFailedCheck, "worker-exit");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a t3 reviewer that asks a question escalates the PR without spending a worker attempt", async () => {
  const dir = makeTempDir("rafistack-q-t3-review-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-9", specId: "SPEC-1", title: "Reviewed", maxRetries: 2 });
    store.transitionTicket("ENG-9", "running", { attempt: 1 });
    const ticket = store.transitionTicket("ENG-9", "pr_open", { prUrl: "https://github.com/acme/repo/pull/9", prNumber: 9 });
    const config = makeConfig({
      queue: { harness: "t3", defaultMergeLevel: "B", review: { mode: "single", reviewers: [{ harness: "t3", model: "" }] } },
    });
    const removed = [];
    const escalated = [];
    const result = await processPr({
      store,
      ticket,
      issue: { id: "ENG-9", title: "Reviewed" },
      config,
      baseRef: "origin/main",
      tracker: { markNeedsHuman: async (issue) => escalated.push(issue.id) },
      deps: {
        fetchPrStatus: () => ({
          number: 9,
          url: ticket.prUrl,
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          headRefOid: "sha-9",
          statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
        }),
        removeWorktreeAndBranch: (args) => removed.push(args),
        spawnReviewerProcess: () => ({
          pid: 1,
          done: Promise.resolve({
            exitCode: 2,
            signal: null,
            spawnError: null,
            waitingForHuman: true,
            thread: { id: "mcp:r", link: "https://app.t3.codes/threads/p/mcp%3Ar", worktreePath: "/t3/wt/r", branch: "t3/r" },
          }),
          readLog: () => "",
        }),
      },
    });
    assert.equal(result.status, "needs_human");
    assert.match(store.readTicket("ENG-9").lastError, /asked a question/);
    assert.deepEqual(escalated, ["ENG-9"]);
    assert.deepEqual(removed, [], "the waiting reviewer keeps its worktree");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a review that requests changes goes back to the worker thread, and only that reviewer re-reviews in its own thread", async () => {
  const dir = makeTempDir("rafistack-q-fix-loop-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-3", specId: "SPEC-1", title: "Quota", maxRetries: 2, branch: "feature/eng-3-quota" });
    store.transitionTicket("ENG-3", "running", { attempt: 1, threadId: "mcp:worker", threadLink: "https://app.t3.codes/t/w" });
    store.transitionTicket("ENG-3", "pr_open", { prUrl: "https://github.com/acme/repo/pull/3", prNumber: 3 });
    const config = makeConfig({
      queue: {
        harness: "t3",
        defaultMergeLevel: "B",
        review: {
          mode: "cross-provider",
          reviewers: [
            { harness: "t3", model: "claudeAgent/claude-opus-5-5" },
            { harness: "t3", model: "antigravity/gemini-4-neon" },
          ],
        },
      },
    });

    let head = "sha-1";
    const reviews = [];
    const fixes = [];
    const refreshed = [];
    const removed = [];
    const merged = [];
    const reviewer = (args) => {
      reviews.push(args);
      const index = args.model.startsWith("antigravity") ? 1 : 0;
      const text =
        index === 1 && head === "sha-1"
          ? "REVIEW_VERDICT=CHANGES_REQUESTED\n- desktop/security.rs:574: hide the section on a 404"
          : "REVIEW_VERDICT=APPROVE";
      const thread = { id: args.threadId || `mcp:rev${index}`, worktreePath: `/t3/wt/rev${index}`, branch: `t3/rev${index}` };
      return { pid: 7, done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null, thread }), readLog: () => text };
    };
    const deps = {
      detectDefaultBranch: () => "v0.17",
      resolveBaseRef: () => "origin/v0.17",
      lookupPrByBranch: () => null,
      fetchPrStatus: () => ({
        number: 3,
        url: "https://github.com/acme/repo/pull/3",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "",
        headRefOid: head,
        statusCheckRollup: [{ name: "ci-ok", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      spawnReviewerProcess: reviewer,
      spawnWorkerProcess: (args) => {
        fixes.push(args);
        head = "sha-2";
        return {
          pid: 8,
          done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null, thread: { id: args.threadId } }),
          readLog: () => "Fixed.\nPR_URL=https://github.com/acme/repo/pull/3",
        };
      },
      refreshReviewCheckout: (args) => refreshed.push(args),
      removeWorktreeAndBranch: (args) => removed.push(args.worktreePath),
      mergePrByHead: (args) => merged.push(args),
    };
    const tracker = { fetchIssues: async () => [], markMerged: async () => {}, markNeedsHuman: async () => {} };

    await tickOnce({ store, tracker, config, maxRetries: 2, deps });

    // Both reviewers ran on sha-1; the worker thread got the Gemini finding.
    assert.equal(fixes.length, 1);
    assert.equal(fixes[0].threadId, "mcp:worker");
    assert.match(fixes[0].prompt, /Fix round 1\/3/);
    assert.match(fixes[0].prompt, /hide the section on a 404/);
    // Only the reviewer that requested changes ran again, in its own thread on the fixed head.
    assert.deepEqual(
      reviews.map((r) => [r.model, r.threadId]),
      [
        ["claudeAgent/claude-opus-5-5", ""],
        ["antigravity/gemini-4-neon", ""],
        ["antigravity/gemini-4-neon", "mcp:rev1"],
      ],
    );
    assert.match(reviews[2].prompt, /Re-review PR #3/);
    assert.deepEqual(refreshed, [{ repoRoot: store.repoRoot, worktreePath: "/t3/wt/rev1", branch: "feature/eng-3-quota" }]);
    assert.deepEqual(removed.filter((p) => p.startsWith("/t3/wt/")), ["/t3/wt/rev0", "/t3/wt/rev1"]);
    assert.deepEqual(merged, [{ repoRoot: store.repoRoot, prNumber: 3, headSha: "sha-2" }]);
    const done = store.readTicket("ENG-3");
    assert.equal(done.status, "merged");
    assert.equal(done.fixRound, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the review fix loop escalates after maxFixRounds and when the worker declines a finding", async () => {
  const dir = makeTempDir("rafistack-q-fix-limit-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({
      queue: { harness: "t3", defaultMergeLevel: "B", review: { mode: "single", reviewers: [{ harness: "t3", model: "" }], maxFixRounds: 1 } },
    });
    const escalated = [];
    const tracker = { markNeedsHuman: async (issue) => escalated.push(issue.id) };
    const removed = [];
    const pr = {
      number: 4,
      url: "https://github.com/acme/repo/pull/4",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: "",
      headRefOid: "sha-4",
      statusCheckRollup: [{ name: "ci-ok", status: "COMPLETED", conclusion: "SUCCESS" }],
    };
    store.createTicket({ id: "ENG-4", specId: null, title: "Limit", maxRetries: 2 });
    store.transitionTicket("ENG-4", "running", { attempt: 1, threadId: "mcp:worker" });
    const ticket = store.transitionTicket("ENG-4", "pr_open", { prUrl: pr.url, prNumber: 4, fixRound: 1 });
    const result = await processPr({
      store,
      ticket,
      issue: { id: "ENG-4", title: "Limit" },
      config,
      baseRef: "origin/main",
      tracker,
      deps: {
        fetchPrStatus: () => pr,
        removeWorktreeAndBranch: (args) => removed.push(args.worktreePath),
        spawnReviewerProcess: () => ({
          pid: 1,
          done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null, thread: { id: "mcp:r", worktreePath: "/t3/wt/r" } }),
          readLog: () => "REVIEW_VERDICT=CHANGES_REQUESTED\n- still broken",
        }),
      },
    });
    assert.equal(result.status, "needs_human");
    assert.match(store.readTicket("ENG-4").lastError, /after 1 fix round/);
    assert.deepEqual(removed, ["/t3/wt/r"], "an escalated reviewer's kept worktree is removed");
    // The findings stay on the ticket, so `resume --fix` can send them to the worker thread.
    const escalatedTicket = store.readTicket("ENG-4");
    assert.deepEqual(escalatedTicket.reviewFindings, [{ source: "review", label: "t3", details: "- still broken" }]);
    assert.equal(escalatedTicket.rereview[0].threadId, "mcp:r");
    const resumed = resumeFixLoop({ store, ticketId: "ENG-4", config });
    assert.equal(resumed.status, "fixing");
    assert.equal(resumed.fixRound, 1);
    assert.equal(resumed.pid, null);
    assert.throws(() => resumeFixLoop({ store, ticketId: "ENG-4", config }), /only resumes a needs_human ticket/);

    store.createTicket({ id: "ENG-5", specId: null, title: "Decline", maxRetries: 2 });
    store.transitionTicket("ENG-5", "running", { attempt: 1, threadId: "mcp:worker5" });
    store.transitionTicket("ENG-5", "pr_open", { prUrl: "https://github.com/acme/repo/pull/5", prNumber: 5 });
    const fixing = store.transitionTicket("ENG-5", "fixing", { fixRound: 1, reviewFindings: [{ label: "t3", details: "- x" }] });
    const declined = await runReviewFix({
      store,
      ticket: fixing,
      issue: { id: "ENG-5", title: "Decline" },
      config,
      tracker,
      deps: {
        spawnWorkerProcess: () => ({
          pid: 2,
          done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null }),
          readLog: () => "The finding is wrong because v0.16 has the route.\nREVIEW_FIX=DECLINED",
        }),
      },
    });
    assert.equal(declined.status, "needs_human");
    store.createTicket({ id: "ENG-6", specId: null, title: "CI failed", maxRetries: 1 });
    store.transitionTicket("ENG-6", "running", { attempt: 1, threadId: "mcp:w6" });
    store.transitionTicket("ENG-6", "needs_human", { prNumber: 6, lastFailedCheck: "ci" });
    assert.throws(() => resumeFixLoop({ store, ticketId: "ENG-6", config }), /no stored findings \(it escalated for: ci\)/);
    assert.equal(store.readTicket("ENG-5").lastFailedCheck, "review-fix-declined");
    assert.deepEqual(escalated, ["ENG-4", "ENG-5"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fixing ticket whose queue process died keeps polling its worker thread", () => {
  const dir = makeTempDir("rafistack-q-fix-stale-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-6", specId: null, title: "Stale", maxRetries: 2 });
    store.transitionTicket("ENG-6", "running", { attempt: 1, threadId: "mcp:w" });
    store.transitionTicket("ENG-6", "pr_open", { prNumber: 6 });
    store.transitionTicket("ENG-6", "fixing", { fixRound: 1, pid: 999999 });
    store.reconcileStaleRuns();
    assert.equal(store.readTicket("ENG-6").status, "waiting");

    const send = buildRuntimeInvocation({ harness: "t3", prompt: "fix", repoRoot: "/r", threadId: "mcp:w" });
    assert.deepEqual(send, { bin: "t3", args: ["thread", "send", "mcp:w", "fix", "--wait", "--json"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a t3 worker that ends a turn without PR_URL stays polled instead of sending an unpushed branch to review", async () => {
  const dir = makeTempDir("rafistack-q-unfinished-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({
      queue: { harness: "t3", defaultMergeLevel: "A", review: { mode: "single", reviewers: [{ harness: "t3", model: "" }] } },
    });
    store.createTicket({ id: "ENG-7", specId: null, title: "Unfinished", maxRetries: 2 });
    store.transitionTicket("ENG-7", "running", { attempt: 1, threadId: "mcp:w7" });
    store.transitionTicket("ENG-7", "pr_open", { prUrl: "https://github.com/acme/repo/pull/7", prNumber: 7 });
    const fixing = store.transitionTicket("ENG-7", "fixing", { fixRound: 1, reviewFindings: [{ label: "t3", details: "- x" }] });
    const tracker = { fetchIssues: async () => [], markMerged: async () => {}, markNeedsHuman: async () => {} };
    const deps = {
      lookupPrByBranch: () => ({ url: "https://github.com/acme/repo/pull/7", number: 7, headRefOid: "old" }),
      spawnWorkerProcess: (args) => {
        assert.match(args.prompt, /Do not end your turn while anything still runs in the background/);
        return {
          pid: 3,
          done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null }),
          readLog: () => "The fix is committed locally. I'm waiting for the full test run before pushing.",
        };
      },
    };

    const res = await runReviewFix({ store, ticket: fixing, issue: null, config, tracker, deps });
    assert.equal(res.status, "waiting");
    assert.equal(store.readTicket("ENG-7").lastFailedCheck, "worker-unfinished");

    // A later turn that still has no PR_URL keeps the ticket waiting.
    const threadStates = new Map([["mcp:w7", { status: "completed", reply: "Tests are still running." }]]);
    const tickDeps = {
      ...deps,
      detectDefaultBranch: () => "main",
      resolveBaseRef: () => "origin/main",
      readT3Thread: ({ threadId }) => threadStates.get(threadId),
      fetchPrStatus: () => ({ number: 7, url: "https://github.com/acme/repo/pull/7", state: "OPEN", isDraft: false }),
    };
    await tickOnce({ store, tracker, config, deps: tickDeps });
    assert.equal(store.readTicket("ENG-7").status, "waiting");

    // Once the thread reports the pushed PR, the ticket goes back to the merge gate.
    threadStates.set("mcp:w7", { status: "completed", reply: "Pushed.\nPR_URL=https://github.com/acme/repo/pull/7" });
    await tickOnce({ store, tracker, config, deps: tickDeps });
    assert.equal(store.readTicket("ENG-7").status, "ready_for_human");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a start-loop cycle does not wait for a running worker, so another ticket's PR merges meanwhile", async () => {
  const dir = makeTempDir("rafistack-q-detached-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({ queue: { harness: "t3", maxConcurrentSpecs: 3, maxConcurrentTickets: 5, defaultMergeLevel: "B" } });
    store.createTicket({ id: "ENG-1", specId: null, title: "Done", maxRetries: 2 });
    store.transitionTicket("ENG-1", "running", { attempt: 1, threadId: "mcp:1" });
    store.transitionTicket("ENG-1", "pr_open", { prUrl: "https://github.com/acme/repo/pull/1", prNumber: 1 });
    const issues = [
      { id: "ENG-2", specId: null, title: "Slow", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" },
    ];
    const merged = [];
    let finishWorker;
    const workerDone = new Promise((resolveDone) => {
      finishWorker = resolveDone;
    });
    const spawned = [];
    const deps = {
      detectDefaultBranch: () => "main",
      resolveBaseRef: () => "origin/main",
      removeWorktreeAndBranch: () => {},
      cleanupWorktree: () => {},
      lookupPrByBranch: () => null,
      fetchPrStatus: ({ prRef }) => ({
        number: Number(prRef),
        url: `https://github.com/acme/repo/pull/${prRef}`,
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "",
        headRefOid: `sha-${prRef}`,
        statusCheckRollup: [{ name: "ci-ok", status: "COMPLETED", conclusion: "SUCCESS" }],
      }),
      mergePrByHead: ({ prNumber }) => merged.push(prNumber),
      spawnWorkerProcess: (args) => {
        spawned.push(args.title);
        return {
          pid: process.pid,
          done: workerDone.then(() => ({ exitCode: 0, signal: null, spawnError: null, thread: { id: "mcp:2" } })),
          readLog: () => "PR_URL=https://github.com/acme/repo/pull/2",
        };
      },
    };
    const tracker = { fetchIssues: async () => issues, markMerged: async () => {}, markNeedsHuman: async () => {} };
    const jobs = createJobs();

    const first = await tickOnce({ store, tracker, config, deps, jobs });
    assert.deepEqual(first.dispatched.worker, ["ENG-2"]);
    assert.deepEqual(first.dispatched.merge, ["ENG-1"]);
    // Let the dispatched merge job finish while the worker keeps running.
    await jobs.running.get("ENG-1");
    assert.deepEqual(merged, [1]);
    assert.equal(store.readTicket("ENG-2").status, "running");

    // The next cycle neither restarts the running worker nor waits for it.
    const second = await tickOnce({ store, tracker, config, deps, jobs });
    assert.deepEqual(second.dispatched.worker, []);
    assert.equal(spawned.length, 1);

    finishWorker();
    await settleJobs(jobs);
    assert.equal(store.readTicket("ENG-2").status, "pr_open");
    const third = await tickOnce({ store, tracker, config, deps, jobs });
    assert.deepEqual(third.dispatched.merge, ["ENG-2"]);
    await settleJobs(jobs);
    assert.deepEqual(merged, [1, 2]);
    assert.deepEqual(jobs.errors, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the review gate starts all reviewers at once", { timeout: 5000 }, async () => {
  const dir = makeTempDir("rafistack-q-parallel-review-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-8", specId: null, title: "Parallel", maxRetries: 2 });
    store.transitionTicket("ENG-8", "running", { attempt: 1 });
    const ticket = store.transitionTicket("ENG-8", "pr_open", { prUrl: "https://github.com/acme/repo/pull/8", prNumber: 8 });
    const config = makeConfig({
      queue: {
        harness: "t3",
        defaultMergeLevel: "B",
        review: {
          mode: "cross-provider",
          reviewers: [
            { harness: "t3", model: "claudeAgent/claude-opus-5-5" },
            { harness: "t3", model: "antigravity/gemini-4-neon" },
          ],
        },
      },
    });
    // Each reviewer finishes only once both have started, so a gate that
    // waits for one before starting the next never gets here.
    let started = 0;
    const reviewPrompts = [];
    let bothStarted;
    const barrier = new Promise((resolveBarrier) => {
      bothStarted = resolveBarrier;
    });
    const removed = [];
    const result = await runQueueReviewGate({
      store,
      ticket,
      issue: { id: "ENG-8", title: "Parallel" },
      pr: { number: 8, url: ticket.prUrl, headRefOid: "sha-8" },
      baseRef: "origin/main",
      config,
      deps: {
        removeWorktreeAndBranch: (args) => removed.push(args.worktreePath),
        spawnReviewerProcess: (args) => {
          reviewPrompts.push(args.prompt);
          started += 1;
          if (started === 2) bothStarted();
          const index = args.model.startsWith("antigravity") ? 1 : 0;
          const text = index === 1 ? "REVIEW_VERDICT=CHANGES_REQUESTED\n- broken" : "REVIEW_VERDICT=APPROVE";
          return {
            pid: 1,
            done: barrier.then(() => ({ exitCode: 0, signal: null, spawnError: null, thread: { id: `mcp:r${index}`, worktreePath: `/wt/r${index}` } })),
            readLog: () => text,
          };
        },
      },
    });
    assert.equal(started, 2);
    assert.equal(result.changesRequested.length, 1);
    assert.equal(result.changesRequested[0].threadId, "mcp:r1");
    assert.deepEqual(removed, ["/wt/r0"], "the approving reviewer's worktree goes, the requesting one stays for the re-review");
    assert.ok(reviewPrompts.every((p) => /AGENTS\.md/.test(p)), "reviewers are told to apply the repository's rules");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fixLoopFixture({ prefix, rollupFor, mergeStateFor = () => "CLEAN", fixRound = 0, maxFixRounds = 3 }) {
  const dir = makeTempDir(prefix);
  const store = new QueueStore(join(dir, "state"), dir);
  store.createTicket({ id: "ENG-5", specId: null, title: "Auth", maxRetries: 2, branch: "feature/eng-5-auth" });
  store.transitionTicket("ENG-5", "running", { attempt: 1, threadId: "mcp:worker", threadLink: "https://app.t3.codes/t/w" });
  store.transitionTicket("ENG-5", "pr_open", { prUrl: "https://github.com/acme/repo/pull/5", prNumber: 5, fixRound });
  const config = makeConfig({
    queue: {
      harness: "t3",
      defaultMergeLevel: "B",
      review: { mode: "cross-provider", maxFixRounds, reviewers: [{ harness: "t3", model: "claudeAgent/claude-opus-5-5" }] },
    },
  });
  const state = { head: "sha-1", fixes: [], merged: [], escalated: [] };
  const deps = {
    detectDefaultBranch: () => "v0.17",
    resolveBaseRef: () => "origin/v0.17",
    lookupPrByBranch: () => null,
    cleanupWorktree: () => {},
    removeWorktreeAndBranch: () => {},
    refreshReviewCheckout: () => {},
    fetchPrStatus: () => ({
      number: 5,
      url: "https://github.com/acme/repo/pull/5",
      state: "OPEN",
      isDraft: false,
      mergeable: mergeStateFor(state.head) === "DIRTY" ? "CONFLICTING" : "MERGEABLE",
      mergeStateStatus: mergeStateFor(state.head),
      reviewDecision: "",
      headRefOid: state.head,
      statusCheckRollup: rollupFor(state.head),
    }),
    spawnReviewerProcess: () => ({
      pid: 7,
      done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null, thread: { id: "mcp:rev", worktreePath: "/t3/wt/rev" } }),
      readLog: () => "REVIEW_VERDICT=APPROVE",
    }),
    spawnWorkerProcess: (args) => {
      state.fixes.push(args);
      state.head = "sha-2";
      return {
        pid: 8,
        done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null, thread: { id: args.threadId } }),
        readLog: () => "Fixed.\nPR_URL=https://github.com/acme/repo/pull/5",
      };
    },
    mergePrByHead: (args) => state.merged.push(args.headSha),
  };
  const tracker = {
    fetchIssues: async () => [],
    markMerged: async () => {},
    markNeedsHuman: async (issue) => state.escalated.push(issue),
  };
  const tick = () => tickOnce({ store, tracker, config, maxRetries: 2, deps });
  const tickUntilSettled = async () => {
    for (let i = 0; i < 6; i++) {
      await tick();
      const status = store.readTicket("ENG-5").status;
      if (status === "merged" || status === "needs_human") return status;
    }
    return store.readTicket("ENG-5").status;
  };
  return { dir, store, config, deps, state, tick, tickUntilSettled };
}

const GREEN = [{ name: "ci-ok", status: "COMPLETED", conclusion: "SUCCESS" }];

test("a red CI run on a T3 ticket goes back to its worker thread as a fix round, without spending an attempt", async () => {
  const f = fixLoopFixture({
    prefix: "rafistack-q-ci-fix-",
    rollupFor: (head) =>
      head === "sha-1"
        ? [
            { name: "Frontend", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/repo/actions/runs/1/job/2" },
            { name: "Rust tests", status: "IN_PROGRESS", conclusion: "" },
          ]
        : GREEN,
  });
  try {
    assert.equal(await f.tickUntilSettled(), "merged");
    assert.equal(f.state.fixes.length, 1);
    assert.equal(f.state.fixes[0].threadId, "mcp:worker");
    assert.match(f.state.fixes[0].prompt, /### CI/);
    assert.match(f.state.fixes[0].prompt, /Frontend: https:\/\/github\.com\/acme\/repo\/actions\/runs\/1\/job\/2/);
    assert.equal(f.store.readTicket("ENG-5").attempt, 1);
    assert.deepEqual(f.state.merged, ["sha-2"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a rebase the queue cannot finish goes back to the worker thread to resolve", async () => {
  const f = fixLoopFixture({
    prefix: "rafistack-q-rebase-fix-",
    rollupFor: () => GREEN,
    mergeStateFor: (head) => (head === "sha-1" ? "DIRTY" : "CLEAN"),
  });
  f.deps.rebaseAndPushWorktree = () => ({
    ok: false,
    failedCheck: "git-rebase",
    detail: "Rebase onto origin/v0.17 conflicted: could not apply fde0a2dd",
  });
  try {
    assert.equal(await f.tickUntilSettled(), "merged");
    assert.equal(f.state.fixes.length, 1);
    assert.match(f.state.fixes[0].prompt, /### Rebase onto origin\/v0\.17/);
    assert.match(f.state.fixes[0].prompt, /could not apply fde0a2dd/);
    assert.match(f.state.fixes[0].prompt, /--force-with-lease/);
    assert.equal(f.store.readTicket("ENG-5").attempt, 1);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("CI and review fix rounds share one budget, and a used-up budget escalates with the CI findings kept", async () => {
  const f = fixLoopFixture({
    prefix: "rafistack-q-ci-budget-",
    rollupFor: () => [{ name: "Frontend", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://ci/job/9" }],
    fixRound: 1,
    maxFixRounds: 1,
  });
  try {
    assert.equal(await f.tickUntilSettled(), "needs_human");
    const ticket = f.store.readTicket("ENG-5");
    assert.equal(f.state.fixes.length, 0);
    assert.equal(ticket.attempt, 1, "a T3 ticket escalates instead of starting a fresh worker");
    assert.equal(ticket.reviewFindings[0].source, "ci");
    assert.match(ticket.reviewFindings[0].details, /https:\/\/ci\/job\/9/);
    assert.match(ticket.lastError, /Still failing after 1 fix round/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a started T3 worker that no queue loop owns is handed to the thread poller", async () => {
  const dir = makeTempDir("rafistack-q-orphan-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-6", specId: null, title: "Orphan", maxRetries: 2 });
    // A worker process that still runs (this test's own pid), started by a loop that died.
    store.transitionTicket("ENG-6", "running", { attempt: 1, pid: process.pid, threadId: "mcp:orphan" });
    store.createTicket({ id: "ENG-7", specId: null, title: "Queued fix", maxRetries: 2 });
    store.transitionTicket("ENG-7", "running", { attempt: 1, threadId: "mcp:7" });
    store.transitionTicket("ENG-7", "pr_open", { prNumber: 7 });
    store.transitionTicket("ENG-7", "fixing", { pid: null, fixRound: 1 });

    const config = makeConfig({ queue: { harness: "t3" } });
    const tracker = { fetchIssues: async () => [], markMerged: async () => {}, markNeedsHuman: async () => {} };
    const deps = { detectDefaultBranch: () => "main", resolveBaseRef: () => "origin/main" };
    // `plan` runs beside a live loop, so its dry run changes no ticket.
    await tickOnce({ store, tracker, config, dryRun: true, deps });
    assert.equal(store.readTicket("ENG-6").status, "running");

    // The loop that still runs the job keeps it.
    store.reconcileStaleRuns({ owned: new Set(["ENG-6"]) });
    assert.equal(store.readTicket("ENG-6").status, "running");

    store.reconcileStaleRuns({ owned: new Set() });
    assert.equal(store.readTicket("ENG-6").status, "waiting");
    assert.equal(store.readTicket("ENG-6").threadId, "mcp:orphan");
    assert.match(
      formatMorningBrief(buildStatusReport({ store, config })),
      /ENG-6 \[still working, picked up after a queue restart\]/,
      "an adopted worker does not look like it waits for a person",
    );
    assert.equal(store.readTicket("ENG-7").status, "fixing", "a fix round not yet started stays queued");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a T3 worker picked up after a queue restart gets its T3 worktree when its PR opens", async () => {
  const dir = makeTempDir("rafistack-q-restart-wt-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    for (const id of ["ENG-1", "ENG-2"]) {
      store.createTicket({ id, specId: null, title: id, maxRetries: 2, branch: `feature/${id.toLowerCase()}` });
      // Started by a loop that has since been restarted.
      store.transitionTicket(id, "running", { attempt: 1, pid: process.pid, threadId: `mcp:${id}` });
    }
    const config = makeConfig({ queue: { harness: "t3", defaultMergeLevel: "A" } });
    const tracker = { fetchIssues: async () => [], markMerged: async () => {}, markNeedsHuman: async () => {} };
    await tickOnce({
      store,
      tracker,
      config,
      deps: {
        detectDefaultBranch: () => "main",
        resolveBaseRef: () => "origin/main",
        lookupPrByBranch: () => null,
        readT3Thread: ({ threadId }) => ({
          status: "completed",
          reply: `PR_URL=https://github.com/acme/repo/pull/${threadId.slice(-1)}`,
          // T3 does not always report the thread's worktree.
          worktreePath: threadId === "mcp:ENG-1" ? "/t3/worktrees/eng-1" : null,
        }),
        findWorktreeForBranch: ({ branch }) => `/t3/worktrees/by-branch/${branch}`,
        fetchPrStatus: ({ prRef }) => ({ number: Number(prRef), state: "OPEN", isDraft: false }),
      },
    });

    assert.equal(store.readTicket("ENG-1").status, "ready_for_human");
    assert.equal(store.readTicket("ENG-1").worktreePath, "/t3/worktrees/eng-1");
    assert.equal(store.readTicket("ENG-2").worktreePath, "/t3/worktrees/by-branch/feature/eng-2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a rebase that throws goes to the worker thread instead of leaving the ticket in merging", async () => {
  const f = fixLoopFixture({
    prefix: "rafistack-q-rebase-throws-",
    rollupFor: () => GREEN,
    mergeStateFor: (head) => (head === "sha-1" ? "BEHIND" : "CLEAN"),
  });
  const rebasedIn = [];
  // The ticket still names the queue's own worktree folder, which T3 never creates.
  f.deps.findWorktreeForBranch = ({ branch }) => (branch === "feature/eng-5-auth" ? "/t3/wt/eng-5" : null);
  f.deps.rebaseAndPushWorktree = ({ worktreePath }) => {
    rebasedIn.push(worktreePath);
    throw Object.assign(new Error("Command failed: git fetch origin v0.17"), {
      stderr: Buffer.from("fatal: unable to access 'https://github.com/acme/repo/': Could not resolve host\n"),
    });
  };
  try {
    assert.equal(await f.tickUntilSettled(), "merged");
    assert.deepEqual(rebasedIn, ["/t3/wt/eng-5"]);
    assert.equal(f.store.readTicket("ENG-5").worktreePath, "/t3/wt/eng-5");
    assert.equal(f.state.fixes.length, 1);
    assert.match(f.state.fixes[0].prompt, /### Rebase onto origin\/v0\.17/);
    assert.match(f.state.fixes[0].prompt, /could not rebase in \/t3\/wt\/eng-5: fatal: unable to access/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a merging ticket that no job owns and no merge gate holds goes back to pr_open", () => {
  const dir = makeTempDir("rafistack-q-stale-merging-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-9", specId: null, title: "Stranded", maxRetries: 2 });
    store.transitionTicket("ENG-9", "running", { attempt: 1 });
    store.transitionTicket("ENG-9", "pr_open", { prNumber: 9 });
    store.transitionTicket("ENG-9", "merging", {});

    store.reconcileStaleRuns({ owned: new Set(["ENG-9"]) });
    assert.equal(store.readTicket("ENG-9").status, "merging", "the loop that runs the gate keeps it");

    const release = store.acquireMergeLock();
    store.reconcileStaleRuns();
    assert.equal(store.readTicket("ENG-9").status, "merging", "a gate running in another process keeps it");
    release();

    store.reconcileStaleRuns();
    const ticket = store.readTicket("ENG-9");
    assert.equal(ticket.status, "pr_open");
    assert.equal(ticket.lastFailedCheck, "merge-gate");
    assert.match(
      formatMorningBrief(buildStatusReport({ store, config: makeConfig() })),
      /ENG-9 \[pr_open[^\n]*\n  Last error: No queue process finished the merge gate/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a queue job that throws leaves its error on the ticket, where brief shows it", async () => {
  const dir = makeTempDir("rafistack-q-job-error-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-4", specId: null, title: "Unreachable PR", maxRetries: 2 });
    store.transitionTicket("ENG-4", "running", { attempt: 1 });
    store.transitionTicket("ENG-4", "pr_open", { prNumber: 4 });
    const config = makeConfig({ queue: { harness: "t3" } });
    const tracker = { fetchIssues: async () => [], markMerged: async () => {}, markNeedsHuman: async () => {} };
    const jobs = createJobs();
    await tickOnce({
      store,
      tracker,
      config,
      jobs,
      deps: {
        detectDefaultBranch: () => "main",
        resolveBaseRef: () => "origin/main",
        fetchPrStatus: () => {
          throw new Error("gh: could not resolve host api.github.com");
        },
      },
    });
    await settleJobs(jobs);

    assert.equal(jobs.errors.length, 1);
    const ticket = store.readTicket("ENG-4");
    assert.equal(ticket.status, "pr_open");
    assert.equal(ticket.lastError, "Queue job failed: gh: could not resolve host api.github.com");
    assert.match(
      formatMorningBrief(buildStatusReport({ store, config })),
      /Last error: Queue job failed: gh: could not resolve host/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a T3 worker's thread id is stored while the worker still runs", async () => {
  const dir = makeTempDir("rafistack-q-early-thread-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({ queue: { harness: "t3", maxConcurrentSpecs: 3, maxConcurrentTickets: 5 } });
    const issues = [
      { id: "ENG-8", specId: null, title: "Slow", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" },
    ];
    let finishWorker;
    const workerDone = new Promise((resolveDone) => {
      finishWorker = resolveDone;
    });
    const deps = {
      detectDefaultBranch: () => "main",
      resolveBaseRef: () => "origin/main",
      removeWorktreeAndBranch: () => {},
      lookupPrByBranch: () => null,
      spawnWorkerProcess: () => ({
        pid: process.pid,
        threadStarted: Promise.resolve({ threadId: "mcp:early", link: "https://app.t3.codes/t/early" }),
        done: workerDone.then(() => ({ exitCode: 0, signal: null, spawnError: null, thread: { id: "mcp:early" } })),
        readLog: () => "PR_URL=https://github.com/acme/repo/pull/8",
      }),
    };
    const tracker = { fetchIssues: async () => issues, markMerged: async () => {}, markNeedsHuman: async () => {} };
    const jobs = createJobs();

    await tickOnce({ store, tracker, config, deps, jobs });
    await new Promise((r) => setImmediate(r));
    const running = store.readTicket("ENG-8");
    assert.equal(running.status, "running");
    assert.equal(running.threadId, "mcp:early");
    assert.equal(running.threadLink, "https://app.t3.codes/t/early");

    finishWorker();
    await settleJobs(jobs);
    assert.equal(store.readTicket("ENG-8").status, "pr_open");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("T3 reviewers settle their own thread, and the worker prompt names no merge level", () => {
  const ticket = { id: "ENG-9", title: "x", prNumber: 9 };
  const settle = /t3_thread_organize` with action `settle`/;
  assert.match(buildReviewPrompt({ ticket, baseRef: "origin/main", pr: { number: 9 }, reviewer: { harness: "t3" } }), settle);
  assert.doesNotMatch(buildReviewPrompt({ ticket, baseRef: "origin/main", pr: { number: 9 }, reviewer: { harness: "claude" } }), settle);
  assert.match(buildRereviewPrompt({ ticket, baseRef: "origin/main", pr: { number: 9 } }), settle);
  const worker = buildWorkerPrompt({ issue: { id: "ENG-9", title: "x" }, branch: "b", config: makeConfig({ queue: { defaultMergeLevel: "B" } }), attempt: 1 });
  assert.doesNotMatch(worker, /Merge Level A/);
});

test("a PR someone merged by hand moves its ticket to merged and marks the issue merged", async () => {
  const dir = makeTempDir("rafistack-q-hand-merged-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-10", specId: "SPEC-1", title: "Merged by hand", maxRetries: 2 });
    store.transitionTicket("ENG-10", "running", { attempt: 1 });
    const ticket = store.transitionTicket("ENG-10", "pr_open", { prUrl: "https://github.com/acme/repo/pull/10", prNumber: 10 });
    const marked = [];
    const result = await processPrSerial({
      store,
      ticket,
      issue: { id: "ENG-10", title: "Merged by hand" },
      config: makeConfig({ queue: { defaultMergeLevel: "B" } }),
      baseRef: "origin/main",
      tracker: { markMerged: async (issue) => marked.push(issue.id) },
      deps: {
        fetchPrStatus: () => ({ number: 10, url: ticket.prUrl, state: "MERGED", headRefOid: "sha-10" }),
        cleanupWorktree: () => {},
      },
    });
    assert.equal(result.status, "merged");
    assert.equal(store.readTicket("ENG-10").status, "merged");
    assert.deepEqual(marked, ["ENG-10"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the Linear tracker moves a not-yet-started issue to the team's first started state", async () => {
  const updates = [];
  const fetchImpl = async (_url, { body }) => {
    const { query, variables } = JSON.parse(body);
    let data = { issueUpdate: { success: true } };
    if (query.includes("TeamMeta")) {
      data = {
        teams: {
          nodes: [
            {
              id: "team",
              key: "ENG",
              labels: { nodes: [] },
              states: {
                nodes: [
                  { id: "s-backlog", name: "Backlog", type: "backlog", position: 0 },
                  { id: "s-review", name: "In Review", type: "started", position: 3 },
                  { id: "s-progress", name: "In Progress", type: "started", position: 2 },
                ],
              },
            },
          ],
        },
      };
    } else {
      updates.push(variables);
    }
    return { ok: true, json: async () => ({ data }) };
  };
  const tracker = createLinearTracker({ team: "ENG", apiKey: "test-key", fetchImpl });

  await tracker.markStarted({ id: "ENG-1", internalId: "i-1", stateType: "backlog" });
  await tracker.markStarted({ id: "ENG-2", internalId: "i-2", stateType: "started" });

  assert.deepEqual(updates, [{ id: "i-1", stateId: "s-progress" }], "an issue already started keeps its state");
});

test("starting a worker marks its issue started, and a tracker error does not stop the worker", async () => {
  const dir = makeTempDir("rafistack-q-started-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({ queue: { harness: "claude", maxConcurrentSpecs: 1, maxConcurrentTickets: 1, defaultMergeLevel: "A" } });
    const started = [];
    const tracker = {
      async fetchIssues() {
        return [{ id: "ENG-1", specId: "SPEC-1", title: "Start me", labels: ["ready-for-agent"], blockedBy: [], priority: 1, createdAt: "2026-01-01" }];
      },
      async markStarted(issue) {
        started.push(issue.id);
        throw new Error("Linear is down");
      },
      async markMerged() {},
      async markNeedsHuman() {},
    };
    const text = "Done\nPR_URL=https://github.com/acme/repo/pull/7\n";
    await tickOnce({
      store,
      tracker,
      config,
      deps: {
        detectDefaultBranch: () => "main",
        resolveBaseRef: () => "origin/main",
        prepareWorktree: ({ worktreePath }) => mkdirSync(worktreePath, { recursive: true }),
        cleanupWorktree: () => {},
        spawnWorkerProcess: ({ logPath }) => {
          mkdirSync(join(dir, "state", "logs"), { recursive: true });
          writeFileSync(logPath, text);
          return { pid: 1, done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null }), readLog: () => text };
        },
        fetchPrStatus: () => ({ number: 7, url: "https://github.com/acme/repo/pull/7", state: "OPEN", isDraft: false, headRefOid: "sha-7" }),
      },
    });
    assert.deepEqual(started, ["ENG-1"]);
    assert.equal(store.readTicket("ENG-1").status, "ready_for_human");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a check that reports a passing conclusion counts as passed even when GitHub still says in progress", () => {
  const pr = {
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "",
    statusCheckRollup: [
      { name: "ci-ok", status: "COMPLETED", conclusion: "SUCCESS" },
      // GitHub left this job of a completed run in progress, with its conclusion already set.
      { name: "Branch rules", status: "IN_PROGRESS", conclusion: "SUCCESS" },
    ],
  };
  assert.notEqual(evaluateMergeGate({ pr, mergeLevel: "B" }).action, "wait");

  const running = { ...pr, statusCheckRollup: [{ name: "Branch rules", status: "IN_PROGRESS", conclusion: "" }] };
  assert.equal(evaluateMergeGate({ pr: running, mergeLevel: "B" }).action, "wait", "a check without a conclusion still runs");
});

test("a head without any check waits for CI to start, and a repo without CI still merges", async () => {
  const f = fixLoopFixture({ prefix: "rafistack-q-no-checks-", rollupFor: () => [] });
  let now = Date.parse("2026-12-18T12:00:00Z");
  const reviewed = [];
  const { spawnReviewerProcess } = f.deps;
  f.deps.now = () => now;
  f.deps.spawnReviewerProcess = (args) => {
    reviewed.push(f.state.head);
    return spawnReviewerProcess(args);
  };
  try {
    await f.tick();
    now += 9 * 60_000;
    await f.tick();
    assert.equal(f.store.readTicket("ENG-5").status, "pr_open");
    assert.deepEqual(reviewed, [], "no review starts before CI had its chance");

    // A new push starts the wait again.
    f.state.head = "sha-2";
    now += 2 * 60_000;
    await f.tick();
    assert.equal(f.store.readTicket("ENG-5").status, "pr_open");
    assert.deepEqual(f.state.merged, []);

    now += 10 * 60_000;
    await f.tick();
    assert.equal(f.store.readTicket("ENG-5").status, "merged");
    assert.deepEqual(f.state.merged, ["sha-2"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

/** Puts a `gh` on PATH that answers like GitHub does for PR 1762 while only its Dependabot check is attached. */
function withFakeGh(dir, { rules, branch }, run) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const pr = {
    number: 1762,
    state: "OPEN",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    reviewDecision: "",
    headRefOid: "667badb",
    baseRefName: "release/v0.23",
    statusCheckRollup: [{ name: ".github/dependabot.yml", status: "COMPLETED", conclusion: "SUCCESS" }],
  };
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
const args = process.argv.slice(2);
const answers = ${JSON.stringify({
      pr,
      "repos/{owner}/{repo}/rules/branches/release%2Fv0.23": rules,
      "repos/{owner}/{repo}/branches/release%2Fv0.23": branch,
    })};
const answer = args[0] === "pr" ? answers.pr : answers[args[1].split("?")[0]];
if (!answer || answer.http) {
  process.stderr.write("gh: refused (HTTP " + (answer ? answer.http : 500) + ")");
  process.exit(1);
}
process.stdout.write(JSON.stringify(answer));
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    return run();
  } finally {
    process.env.PATH = path;
  }
}

test("a required check that GitHub has not attached yet holds the gate, even when other checks are green", () => {
  const dir = makeTempDir("rafistack-q-required-");
  const gate = (answers) =>
    withFakeGh(dir, answers, () => evaluateMergeGate({ pr: fetchPrStatus({ repoRoot: dir, prRef: 1762 }), mergeLevel: "B" }));
  const ruleset = [
    { type: "deletion" },
    { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-ok", integration_id: 15368 }] } },
  ];
  const unprotected = { protection: { enabled: false, required_status_checks: { contexts: [] } } };
  try {
    const fromRuleset = gate({ rules: ruleset, branch: unprotected });
    assert.equal(fromRuleset.action, "wait");
    assert.match(fromRuleset.reason, /ci-ok/);

    // Classic branch protection, on a plan without rulesets.
    const classic = { protection: { enabled: true, required_status_checks: { contexts: ["ci-ok"] } } };
    assert.equal(gate({ rules: { http: 403 }, branch: classic }).action, "wait");

    // Blocked for another reason: the merge is tried, and GitHub's refusal escalates as before.
    assert.equal(gate({ rules: [], branch: unprotected }).action, "merge");
    // An answer GitHub could not give is no "nothing required".
    assert.throws(() => gate({ rules: { http: 502 }, branch: unprotected }), /HTTP 502/);
    assert.throws(() => gate({ rules: { http: "403: API rate limit exceeded" }, branch: unprotected }), /rate limit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a merge GitHub refuses while checks still run waits for them and costs no attempt", async () => {
  const refusal = Object.assign(new Error("Command failed: gh pr merge"), {
    stderr: "X Pull request acme/repo#5 is not mergeable: the base branch policy prohibits the merge.",
  });
  const running = [{ name: "Rust tests", status: "IN_PROGRESS", conclusion: "" }];
  let rollup = GREEN;
  const f = fixLoopFixture({ prefix: "rafistack-q-refused-", rollupFor: () => rollup });
  const merge = f.deps.mergePrByHead;
  f.deps.mergePrByHead = () => {
    rollup = running;
    throw refusal;
  };
  try {
    await f.tick();
    const waiting = f.store.readTicket("ENG-5");
    assert.equal(waiting.status, "pr_open");
    assert.equal(waiting.attempt, 1);
    assert.deepEqual(f.state.fixes, [], "no worker starts");

    rollup = GREEN;
    f.deps.mergePrByHead = merge;
    assert.equal(await f.tickUntilSettled(), "merged");
    assert.deepEqual(f.state.merged, ["sha-1"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a merge GitHub refuses although every check passed still fails the ticket", async () => {
  const f = fixLoopFixture({ prefix: "rafistack-q-refused-green-", rollupFor: () => GREEN });
  f.deps.mergePrByHead = () => {
    throw Object.assign(new Error("Command failed: gh pr merge"), { stderr: "the base branch policy prohibits the merge" });
  };
  try {
    await f.tick();
    assert.equal(f.store.readTicket("ENG-5").status, "retrying");
    assert.equal(f.store.readTicket("ENG-5").lastFailedCheck, "gh-pr-merge");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

// `t3 thread start|send --wait` exits 130 without its result line when its stream to the T3 server is cut.
const interruptedCli = (extra = {}) => ({
  pid: 1,
  done: Promise.resolve({ exitCode: 130, signal: null, spawnError: null, thread: null }),
  readLog: () => "",
  ...extra,
});

test("a T3 worker whose CLI exits 130 is judged by its thread, not by the exit code", async () => {
  const dir = makeTempDir("rafistack-q-cli-130-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({ queue: { harness: "t3", defaultMergeLevel: "A", maxConcurrentSpecs: 1, maxConcurrentTickets: 5 } });
    const issue = (id, priority) => ({ id, specId: "SPEC-1", title: id, labels: ["ready-for-agent"], blockedBy: [], priority, createdAt: "2026-01-01" });
    // ENG-1 still runs, ENG-2 finished, ENG-3 failed, ENG-4 never showed up in T3.
    const issues = [issue("ENG-1", 1), issue("ENG-2", 2), issue("ENG-3", 3), issue("ENG-4", 4)];
    const tracker = { fetchIssues: async () => issues, markMerged: async () => {}, markNeedsHuman: async () => {} };
    const threads = new Map([
      ["mcp:ENG-1", { status: "running", link: "https://app.t3.codes/t/1", reply: "" }],
      ["mcp:ENG-2", { status: "completed", link: "https://app.t3.codes/t/2", worktreePath: "/t3/wt/2", reply: "Done.\nPR_URL=https://github.com/acme/repo/pull/2" }],
      ["mcp:ENG-3", { status: "failed", link: "https://app.t3.codes/t/3", reply: "" }],
    ]);
    const released = [];
    const spawned = [];
    const deps = {
      detectDefaultBranch: () => "main",
      resolveBaseRef: () => "origin/main",
      removeWorktreeAndBranch: (args) => released.push(args.branch),
      lookupPrByBranch: () => null,
      fetchPrStatus: ({ prRef }) => ({ number: Number(prRef), state: "OPEN", isDraft: false }),
      readT3Thread: ({ threadId }) => threads.get(threadId) || { status: "missing", reply: "" },
      // The CLI prints the thread id only at the end, so the id comes from the title lookup.
      spawnWorkerProcess: ({ title }) => {
        const id = title.split(":")[0];
        spawned.push(id);
        return interruptedCli({ threadStarted: Promise.resolve(id === "ENG-4" ? null : { threadId: `mcp:${id}`, link: null }) });
      },
    };

    await tickOnce({ store, tracker, config, maxRetries: 2, deps });

    const open = store.readTicket("ENG-1");
    assert.equal(open.status, "waiting");
    assert.equal(open.lastFailedCheck, "worker-cli-exit");
    assert.equal(open.threadId, "mcp:ENG-1");
    assert.equal(open.threadLink, "https://app.t3.codes/t/1");
    assert.match(open.lastError, /exited with code 130, but its thread is still open/);
    assert.match(formatMorningBrief(buildStatusReport({ store, config })), /ENG-1 \[still working, the T3 CLI stopped waiting on it\]/);

    const finished = store.readTicket("ENG-2");
    assert.equal(finished.status, "ready_for_human");
    assert.equal(finished.prNumber, 2);
    assert.equal(finished.worktreePath, "/t3/wt/2");

    assert.equal(store.readTicket("ENG-3").status, "retrying");
    assert.equal(store.readTicket("ENG-3").lastFailedCheck, "worker-exit");
    assert.equal(store.readTicket("ENG-4").status, "retrying");

    // The open thread gets no second attempt and keeps its branch until it reports its PR.
    const ownBranch = (id) => released.filter((b) => b === store.readTicket(id).branch).length;
    await tickOnce({ store, tracker, config, maxRetries: 2, deps });
    assert.equal(store.readTicket("ENG-1").status, "waiting");
    assert.equal(spawned.filter((id) => id === "ENG-1").length, 1);
    assert.equal(ownBranch("ENG-1"), 1);
    threads.set("mcp:ENG-1", { status: "completed", reply: "PR_URL=https://github.com/acme/repo/pull/1" });
    await tickOnce({ store, tracker, config, maxRetries: 2, deps });
    const done = store.readTicket("ENG-1");
    assert.equal(done.status, "ready_for_human");
    assert.equal(done.attempt, 1);
    assert.equal(ownBranch("ENG-1"), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fix round whose T3 CLI exits 130 is judged by the turn it started in the worker thread", async () => {
  const dir = makeTempDir("rafistack-q-fix-130-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    const config = makeConfig({
      queue: { harness: "t3", defaultMergeLevel: "B", review: { mode: "single", reviewers: [{ harness: "t3", model: "" }] } },
    });
    const tracker = { markNeedsHuman: async () => {} };
    const fixing = (id) => {
      store.createTicket({ id, specId: null, title: id, maxRetries: 2 });
      store.transitionTicket(id, "running", { attempt: 1, threadId: `mcp:${id}`, threadLink: `https://app.t3.codes/t/${id}` });
      store.transitionTicket(id, "pr_open", { prUrl: "https://github.com/acme/repo/pull/7", prNumber: 7 });
      return store.transitionTicket(id, "fixing", { fixRound: 1, reviewFindings: [{ label: "t3", details: "- x" }] });
    };
    // The thread was on run 1 when the queue sent the findings.
    const threads = new Map([
      ["mcp:ENG-1", { status: "running", runId: "run:2", reply: "" }],
      ["mcp:ENG-2", { status: "completed", runId: "run:2", reply: "Fixed.\nPR_URL=https://github.com/acme/repo/pull/7" }],
      ["mcp:ENG-3", { status: "completed", runId: "run:1", reply: "Old reply.\nPR_URL=https://github.com/acme/repo/pull/7" }],
    ]);
    const deps = {
      lookupPrByBranch: () => null,
      findWorktreeForBranch: () => null,
      readT3Thread: ({ threadId }) => threads.get(threadId),
      spawnWorkerProcess: () => interruptedCli({ priorRunId: "run:1" }),
    };
    const run = (id) => runReviewFix({ store, ticket: fixing(id), issue: { id, title: id }, config, tracker, deps });

    assert.equal((await run("ENG-1")).status, "waiting");
    assert.equal(store.readTicket("ENG-1").lastFailedCheck, "worker-cli-exit");
    assert.equal(store.readTicket("ENG-1").threadLink, "https://app.t3.codes/t/ENG-1");
    assert.equal((await run("ENG-2")).status, "pr_open");
    // Still on run 1: the findings never reached the thread, so its old reply does not count.
    assert.equal((await run("ENG-3")).status, "needs_human");
    assert.equal(store.readTicket("ENG-3").lastFailedCheck, "review-fix");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a T3 reviewer whose CLI exits 130 follows its thread to the verdict", async () => {
  const dir = makeTempDir("rafistack-q-review-130-");
  try {
    const store = new QueueStore(join(dir, "state"), dir);
    store.createTicket({ id: "ENG-9", specId: null, title: "Reviewed", maxRetries: 2 });
    store.transitionTicket("ENG-9", "running", { attempt: 1 });
    const ticket = store.transitionTicket("ENG-9", "pr_open", { prUrl: "https://github.com/acme/repo/pull/9", prNumber: 9 });
    const config = makeConfig({
      queue: { harness: "t3", review: { mode: "single", reviewers: [{ harness: "t3", model: "" }] } },
    });
    const gate = (states) => {
      const reads = [...states];
      return runQueueReviewGate({
        store,
        ticket,
        issue: { id: "ENG-9", title: "Reviewed" },
        pr: { number: 9, url: ticket.prUrl, headRefOid: `sha-${states.length}` },
        baseRef: "origin/main",
        config,
        deps: {
          removeWorktreeAndBranch: () => {},
          sleep: async () => {},
          readT3Thread: () => (reads.length > 1 ? reads.shift() : reads[0]),
          spawnReviewerProcess: () => interruptedCli({ threadStarted: Promise.resolve({ threadId: "mcp:r", link: null }) }),
        },
      });
    };

    const approved = await gate([
      { status: "running", reply: "" },
      { status: null, reply: "" },
      { status: "completed", worktreePath: "/t3/wt/r", reply: "Looks right.\nREVIEW_VERDICT=APPROVE" },
    ]);
    assert.equal(approved.ok, true);

    const failed = await gate([{ status: "running", reply: "" }, { status: "failed", reply: "" }]);
    assert.equal(failed.ok, false);
    assert.match(failed.reason, /exited with code 130/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A T3 ticket on `sha-1` whose Actions run 77 failed and whose worker declines
 * the CI fix round. `ci` is GitHub's side: the run's state and the re-runs asked for.
 */
function declinedCiFixture({ prefix, url = "https://github.com/acme/repo/actions/runs/77/job/1", pushes = false }) {
  const ci = { conclusion: "FAILURE", status: "completed", attempt: 1, reruns: [] };
  const f = fixLoopFixture({
    prefix,
    rollupFor: () => [{ name: "Frontend", status: "COMPLETED", conclusion: ci.conclusion, detailsUrl: url }],
  });
  f.deps.spawnWorkerProcess = (args) => {
    f.state.fixes.push(args);
    if (pushes) f.state.head = "sha-2";
    return {
      pid: 8,
      done: Promise.resolve({ exitCode: 0, signal: null, spawnError: null, thread: { id: args.threadId } }),
      readLog: () => "The checkout hung, nothing in this PR.\nREVIEW_FIX=DECLINED",
    };
  };
  f.deps.fetchCiRun = () => ({ status: ci.status, attempt: ci.attempt });
  f.deps.rerunFailedJobs = ({ runId }) => {
    if (ci.status !== "completed") throw new Error("run 77 cannot be rerun; This workflow is already running");
    ci.reruns.push(runId);
  };
  return { ...f, ci, ticket: () => f.store.readTicket("ENG-5") };
}

test("a CI failure the worker declines is re-run once the run is complete, and the PR then merges", async () => {
  const f = declinedCiFixture({ prefix: "rafistack-q-ci-rerun-" });
  try {
    // Other jobs of the run still work, so GitHub would refuse a re-run.
    f.ci.status = "in_progress";
    await f.tick();
    await f.tick();
    assert.equal(f.ticket().status, "pr_open");
    assert.deepEqual(f.ci.reruns, []);

    f.ci.status = "completed";
    await f.tick();
    // GitHub can still report the old attempt right after the re-run was asked for.
    await f.tick();
    assert.deepEqual(f.ci.reruns, ["77"]);
    Object.assign(f.ci, { status: "in_progress", attempt: 2 });
    await f.tick();
    assert.equal(f.ticket().status, "pr_open");

    Object.assign(f.ci, { status: "completed", conclusion: "SUCCESS" });
    assert.equal(await f.tickUntilSettled(), "merged");
    assert.deepEqual(f.ci.reruns, ["77"]);
    assert.equal(f.state.fixes.length, 1, "the worker is asked once");
    assert.equal(f.state.escalated.length, 0);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a declined CI failure that fails again after its re-run escalates and says so", async () => {
  const f = declinedCiFixture({ prefix: "rafistack-q-ci-rerun-fails-" });
  try {
    await f.tick();
    assert.deepEqual(f.ci.reruns, ["77"]);
    f.ci.attempt = 2;
    assert.equal(await f.tickUntilSettled(), "needs_human");
    assert.deepEqual(f.ci.reruns, ["77"]);
    assert.equal(f.ticket().lastFailedCheck, "review-fix-declined");
    assert.match(f.ticket().lastError, /re-ran the failed jobs once.*failed again.*Frontend/s);
    assert.match(f.ticket().lastError, /The checkout hung/);
    assert.equal(resumeFixLoop({ store: f.store, ticketId: "ENG-5", config: f.config }).status, "fixing");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a declined CI failure that someone else already re-ran to green needs no re-run", async () => {
  const f = declinedCiFixture({ prefix: "rafistack-q-ci-rerun-green-" });
  const spawn = f.deps.spawnWorkerProcess;
  f.deps.spawnWorkerProcess = (args) => {
    Object.assign(f.ci, { attempt: 2, conclusion: "SUCCESS" });
    return spawn(args);
  };
  try {
    assert.equal(await f.tickUntilSettled(), "merged");
    assert.deepEqual(f.ci.reruns, []);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a declined CI failure the queue cannot re-run escalates", async () => {
  const external = declinedCiFixture({ prefix: "rafistack-q-ci-external-", url: "https://ci.example/job/9" });
  const refused = declinedCiFixture({ prefix: "rafistack-q-ci-refused-" });
  refused.deps.rerunFailedJobs = () => {
    throw Object.assign(new Error("Command failed"), { stderr: "run 77 cannot be rerun; its workflow file may be broken" });
  };
  const pushed = declinedCiFixture({ prefix: "rafistack-q-ci-pushed-", pushes: true });
  try {
    for (const f of [external, refused, pushed]) {
      assert.equal(await f.tickUntilSettled(), "needs_human");
      assert.equal(f.ticket().lastFailedCheck, "review-fix-declined");
      assert.match(f.ticket().lastError, /The checkout hung/);
      assert.deepEqual(f.ci.reruns, []);
      assert.equal(f.state.fixes.length, 1);
    }
    assert.match(refused.ticket().lastError, /workflow file may be broken/);
  } finally {
    for (const f of [external, refused, pushed]) rmSync(f.dir, { recursive: true, force: true });
  }
});

/** Runs `start` as a loop on a Linear queue whose API answers each request with the next of `answers`, then with no issues. */
async function runLoop(answers, { apiKey = "lin_test", deps } = {}) {
  const dir = makeTempDir("rafistack-q-loop-");
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, ".agents", "toolkit.json"), JSON.stringify({ ...makeConfig(), tracker: { ...makeConfig().tracker, provider: "linear", team: "ENG" } }));
  const saved = { fetch: globalThis.fetch, key: process.env.LINEAR_API_KEY, log: console.log, error: console.error };
  const pauses = [];
  const errors = [];
  if (apiKey) process.env.LINEAR_API_KEY = apiKey;
  else delete process.env.LINEAR_API_KEY;
  globalThis.fetch = async () => {
    const answer = answers.shift() ?? { data: { issues: { nodes: [], pageInfo: {} } } };
    if (answer instanceof Error) throw answer;
    return { ok: !answer.http, status: answer.http || 200, text: async () => "refused", json: async () => answer };
  };
  console.log = () => {};
  console.error = (line) => errors.push(line);
  try {
    const code = await main(["start", "--repo", dir, "--state-dir", join(dir, "state")], deps || { sleep: async (ms) => pauses.push(ms / 1000) });
    return { code, pauses, errors };
  } finally {
    globalThis.fetch = saved.fetch;
    if (saved.key === undefined) delete process.env.LINEAR_API_KEY;
    else process.env.LINEAR_API_KEY = saved.key;
    Object.assign(console, { log: saved.log, error: saved.error });
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a network error in a cycle is logged and retried with a growing pause, and the loop goes on", async () => {
  const offline = () => new TypeError("fetch failed", { cause: new Error("getaddrinfo ENOTFOUND api.linear.app") });
  const { code, pauses, errors } = await runLoop([offline(), offline(), { http: 503 }, offline(), offline(), offline()]);
  assert.equal(code, 0);
  assert.deepEqual(pauses, [30, 60, 120, 240, 300, 300]);
  assert.equal(errors.length, 6);
  assert.match(errors[0], /fetch failed.*ENOTFOUND.*30 s/);
});

test("a missing or rejected Linear key ends the loop at start", async () => {
  await assert.rejects(runLoop([], { apiKey: "" }), /LINEAR_API_KEY is not set/);
  await assert.rejects(runLoop([{ http: 401 }]), /LINEAR_API_KEY/);
});

test("a loop that pauses after an error still stops at once on SIGTERM", { timeout: 5000 }, async () => {
  const loop = runLoop([new TypeError("fetch failed")], { deps: {} });
  setTimeout(() => process.emit("SIGTERM"), 500);
  const { code, errors } = await loop;
  assert.equal(code, 0);
  assert.equal(errors.length, 1);
});

test("the --review-harness flag keeps the configured number of fix rounds", async () => {
  const dir = makeTempDir("rafistack-q-review-flag-");
  mkdirSync(join(dir, ".agents"));
  const toolkit = makeConfig();
  toolkit.queue.review = { ...toolkit.queue.review, maxFixRounds: 6 };
  writeFileSync(join(dir, ".agents", "toolkit.json"), JSON.stringify(toolkit));
  const { log } = console;
  try {
    for (const harness of ["claude", "none"]) {
      const lines = [];
      console.log = (line) => lines.push(line);
      await main(["status", "--json", "--repo", dir, "--state-dir", join(dir, "state"), "--review-harness", harness]);
      assert.equal(JSON.parse(lines.join("\n")).maxFixRounds, 6, harness);
    }
  } finally {
    console.log = log;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a check that passes stays green however much it prints", async () => {
  const worktreePath = makeTempDir("rafistack-queue-loud-check-");
  try {
    const config = makeConfig({ commands: { test: `node -e 'process.stdout.write("x".repeat(3 << 20))'` } });
    assert.deepEqual(await runRepoVerificationCommands({ worktreePath, config }), { ok: true, ran: ["commands.test"] });
  } finally {
    rmSync(worktreePath, { recursive: true, force: true });
  }
});

/** A clone whose ticket branch is behind origin/main, with a pre-push hook that refuses every push. */
function behindBranchFixture(prefix) {
  const dir = makeTempDir(prefix);
  const git = (cwd, ...args) =>
    execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const origin = join(dir, "origin.git");
  const clone = join(dir, "clone");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, clone], { stdio: "pipe" });
  git(clone, "config", "user.name", "t");
  git(clone, "config", "user.email", "t@t");
  const commit = (file) => {
    writeFileSync(join(clone, file), file);
    git(clone, "add", "-A");
    git(clone, "commit", "-q", "-m", file);
  };
  git(clone, "switch", "-q", "-c", "main");
  commit("base");
  git(clone, "push", "-q", "origin", "main");
  git(clone, "switch", "-q", "-c", "feature/a");
  commit("a");
  git(clone, "push", "-q", "origin", "feature/a");
  git(clone, "switch", "-q", "main");
  commit("newer");
  git(clone, "push", "-q", "origin", "main");
  git(clone, "switch", "-q", "feature/a");
  const setHook = (body) => writeFileSync(join(clone, ".git/hooks/pre-push"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const pushedFiles = () => git(origin, "ls-tree", "--name-only", "feature/a").split("\n");
  return { dir, clone, setHook, pushedFiles };
}

test("a rebased PR with CI is pushed without running its checks here", async () => {
  const f = behindBranchFixture("rafistack-q-ci-verifies-");
  try {
    f.setHook("exit 1");
    const result = await rebaseAndPushWorktree({
      worktreePath: f.clone,
      branch: "feature/a",
      baseRef: "origin/main",
      config: makeConfig({ commands: { test: "exit 1" } }),
      ciVerifies: true,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(f.pushedFiles(), ["a", "base", "newer"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a rebased PR without CI runs its checks and the pre-push hook here, and the loop goes on meanwhile", async () => {
  const f = behindBranchFixture("rafistack-q-local-verifies-");
  // Each command waits for a file that only a loop that still runs can write.
  const waitForLoop = `rm -f "${join(f.dir, "from-loop")}"; while [ ! -f "${join(f.dir, "from-loop")}" ]; do sleep 0.02; done`;
  const loop = setInterval(() => {
    writeFileSync(join(f.dir, "from-loop"), "");
  }, 20);
  const args = { worktreePath: f.clone, branch: "feature/a", baseRef: "origin/main" };
  try {
    f.setHook(`${waitForLoop}; touch "${join(f.dir, "hook-ran")}"`);
    const red = await rebaseAndPushWorktree({ ...args, config: makeConfig({ commands: { test: "echo broken >&2; exit 1" } }) });
    assert.deepEqual(red, { ok: false, failedCheck: "commands.test", detail: "broken" });
    assert.deepEqual(f.pushedFiles(), ["a", "base"], "a red check keeps the branch from being pushed");

    const green = await rebaseAndPushWorktree({ ...args, config: makeConfig({ commands: { test: waitForLoop } }) });
    assert.equal(green.ok, true);
    assert.ok(existsSync(join(f.dir, "hook-ran")));
    assert.deepEqual(f.pushedFiles(), ["a", "base", "newer"]);
  } finally {
    clearInterval(loop);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

/** PRs on a base branch that requires up-to-date branches: a merge puts all others behind. */
function strictBaseFixture(prefix, prs) {
  const dir = makeTempDir(prefix);
  const store = new QueueStore(join(dir, "state"), dir);
  for (const [i, pr] of prs.entries()) {
    pr.number = i + 1;
    pr.head = `${pr.id}-0`;
    store.createTicket({ id: pr.id, specId: null, title: pr.id, maxRetries: 2, branch: `feature/${pr.id}` });
    store.transitionTicket(pr.id, "running", { attempt: 1, threadId: `mcp:${pr.id}` });
    store.transitionTicket(pr.id, "pr_open", { prUrl: `https://github.com/acme/repo/pull/${pr.number}`, prNumber: pr.number });
  }
  const state = { now: Date.parse("2026-12-22T22:00:00Z"), rebased: [], merged: [] };
  const deps = {
    now: () => state.now,
    findWorktreeForBranch: ({ branch }) => `/wt/${branch}`,
    cleanupWorktree: () => {},
    fetchPrStatus: ({ prRef }) => {
      const pr = prs.find((p) => p.number === prRef);
      return {
        number: pr.number,
        url: `https://github.com/acme/repo/pull/${pr.number}`,
        state: pr.merged ? "MERGED" : pr.closed ? "CLOSED" : "OPEN",
        mergeable: pr.merge === "DIRTY" ? "CONFLICTING" : pr.merge === "UNKNOWN" ? "UNKNOWN" : "MERGEABLE",
        mergeStateStatus: pr.merge,
        headRefOid: pr.head,
        statusCheckRollup: [
          {
            name: "ci-ok",
            status: pr.ci === "pending" ? "IN_PROGRESS" : "COMPLETED",
            conclusion: { pending: "", green: "SUCCESS", red: "FAILURE" }[pr.ci],
            detailsUrl: `https://github.com/acme/repo/actions/runs/${pr.number}/job/1`,
          },
        ],
      };
    },
    rebaseAndPushWorktree: ({ branch, ciVerifies, reviewedHeadSha }) => {
      const pr = prs.find((p) => branch === `feature/${p.id}`);
      const sameDiff = reviewedHeadSha === pr.head && !pr.diffChanges;
      state.rebased.push(pr.id);
      assert.equal(ciVerifies, true);
      pr.head = `${pr.id}-${state.rebased.length}`;
      Object.assign(pr, { merge: "BLOCKED", ci: "pending" });
      return { ok: true, headSha: pr.head, sameDiff };
    },
    mergePrByHead: ({ prNumber }) => {
      for (const pr of prs) {
        if (pr.number === prNumber) pr.merged = true;
        else pr.merge = "BEHIND";
      }
      state.merged.push(prs.find((p) => p.number === prNumber).id);
    },
  };
  const config = makeConfig({ queue: { harness: "t3", defaultMergeLevel: "C" } });
  const gate = (id) => processPrSerial({ store, ticket: store.readTicket(id), issue: null, config, baseRef: "origin/main", deps });
  return { dir, store, state, deps, gate };
}

test("only one PR at a time is rebased onto a new base; the next one follows once it merged", async () => {
  const [a, b, c] = [
    { id: "A", merge: "BEHIND", ci: "green" },
    { id: "B", merge: "BEHIND", ci: "green" },
    { id: "C", merge: "BEHIND", ci: "green" },
  ];
  const f = strictBaseFixture("rafistack-q-turn-", [a, b, c]);
  try {
    assert.equal((await f.gate("A")).status, "rebased");
    assert.match((await f.gate("B")).reason, /rebases after A/);
    a.merge = "UNKNOWN"; // GitHub still works out the pushed head.
    assert.equal((await f.gate("A")).status, "waiting");
    assert.equal((await f.gate("C")).status, "waiting");
    Object.assign(a, { merge: "CLEAN", ci: "green" });
    assert.equal((await f.gate("A")).status, "merged");
    assert.equal((await f.gate("B")).status, "rebased");
    assert.equal((await f.gate("C")).status, "waiting");
    assert.deepEqual(f.state.rebased, ["A", "B"]);
    assert.deepEqual(f.state.merged, ["A"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a PR that is up to date and still runs CI keeps the others from rebasing until it falls behind itself", async () => {
  const a = { id: "A", merge: "BLOCKED", ci: "pending" };
  const b = { id: "B", merge: "BEHIND", ci: "green" };
  const f = strictBaseFixture("rafistack-q-turn-behind-", [a, b]);
  try {
    await f.gate("A");
    assert.equal((await f.gate("B")).status, "waiting");
    a.merge = "BEHIND"; // Someone merged a PR by hand.
    assert.equal((await f.gate("A")).status, "rebased");
    assert.equal((await f.gate("B")).status, "waiting");
    assert.deepEqual(f.state.rebased, ["A"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a conflicting PR does not wait for its turn, and a CI run that never ends gives the turn away", async () => {
  const a = { id: "A", merge: "BLOCKED", ci: "pending" };
  const b = { id: "B", merge: "BEHIND", ci: "green" };
  const c = { id: "C", merge: "DIRTY", ci: "green" };
  const f = strictBaseFixture("rafistack-q-turn-limit-", [a, b, c]);
  try {
    await f.gate("A");
    assert.equal((await f.gate("B")).status, "waiting");
    f.state.now += MERGE_TURN_MS;
    assert.equal((await f.gate("B")).status, "rebased");
    assert.equal((await f.gate("C")).status, "rebased");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

/** The strict base with a review gate, driven by the start loop's cycles. */
function reviewedBaseFixture(prefix, prs, queue = {}) {
  const f = strictBaseFixture(prefix, prs);
  const config = makeConfig({
    queue: { harness: "t3", defaultMergeLevel: "B", review: { mode: "cross-provider", reviewers: [{ harness: "claude", model: "opus" }] }, ...queue },
  });
  const reviews = [];
  Object.assign(f.deps, {
    detectDefaultBranch: () => "main",
    resolveBaseRef: () => "origin/main",
    readT3Thread: () => ({ status: "running" }),
    removeWorktreeAndBranch: () => {},
    spawnReviewerProcess: ({ prompt }) => {
      const id = /ticket (\w+):/.exec(prompt)[1];
      let approve;
      const done = new Promise((resolve) => {
        approve = () => resolve({ exitCode: 0, signal: null, spawnError: null, thread: null });
      });
      reviews.push({ id, approve });
      return { pid: 1, done, readLog: () => "REVIEW_VERDICT=APPROVE" };
    },
  });
  const tracker = {
    fetchIssues: async () => prs.map((pr) => ({ id: pr.id, title: pr.id, labels: [], blockedBy: [] })),
    markMerged: async (issue) => f.state.closedIssues.push(issue.id),
    markNeedsHuman: async () => {},
  };
  f.state.closedIssues = [];
  const jobs = createJobs();
  /** One cycle, after which every job but the open reviews has finished. */
  const cycle = async () => {
    await tickOnce({ store: f.store, tracker, config, deps: f.deps, jobs });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(jobs.errors, []);
  };
  return { ...f, reviews, cycle, jobs };
}

test("PRs behind their base are reviewed side by side once their own CI is green, and another PR merges meanwhile", async () => {
  const prs = [
    { id: "A", merge: "BEHIND", ci: "green" },
    { id: "B", merge: "BEHIND", ci: "green" },
    { id: "C", merge: "BEHIND", ci: "pending" },
    { id: "D", merge: "CLEAN", ci: "green" },
  ];
  const f = reviewedBaseFixture("rafistack-q-early-review-", prs);
  try {
    f.store.transitionTicket("D", "pr_open", { reviewedHeadSha: "D-0" });
    await f.cycle();
    assert.deepEqual(f.reviews.map((r) => r.id), ["A", "B"], "C waits for its CI, D is reviewed already");
    assert.deepEqual(f.state.merged, ["D"], "the open reviews hold up no merge");
    assert.deepEqual(f.state.rebased, [], "no PR is rebased before its review");
  } finally {
    for (const r of f.reviews) r.approve();
    await settleJobs(f.jobs);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("an approval survives a rebase that keeps the diff, and a changed diff is reviewed again", async () => {
  const a = { id: "A", merge: "BEHIND", ci: "green" };
  const b = { id: "B", merge: "BEHIND", ci: "green", diffChanges: true };
  const f = reviewedBaseFixture("rafistack-q-keep-review-", [a, b]);
  try {
    await f.cycle();
    for (const r of f.reviews) r.approve();
    await f.cycle();
    await f.cycle();
    assert.deepEqual(f.state.rebased, ["A"]);
    Object.assign(a, { merge: "CLEAN", ci: "green" });
    await f.cycle();
    assert.deepEqual(f.state.merged, ["A"]);
    assert.equal(f.reviews.length, 2, "A merged on its first review");

    await f.cycle();
    assert.deepEqual(f.state.rebased, ["A", "B"]);
    Object.assign(b, { merge: "CLEAN", ci: "green" });
    await f.cycle();
    assert.deepEqual(f.reviews.map((r) => r.id), ["A", "B", "B"]);
    assert.deepEqual(f.state.merged, ["A"], "B waits for its second review");
    f.reviews[2].approve();
    await f.cycle();
    await f.cycle();
    assert.deepEqual(f.state.merged, ["A", "B"]);
  } finally {
    for (const r of f.reviews) r.approve();
    await settleJobs(f.jobs);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a push after the review takes the approval away", async () => {
  const a = { id: "A", merge: "BLOCKED", ci: "pending" };
  const f = reviewedBaseFixture("rafistack-q-stale-review-", [a]);
  try {
    f.store.transitionTicket("A", "pr_open", { reviewedHeadSha: "A-0" });
    Object.assign(a, { head: "A-pushed", merge: "CLEAN", ci: "green" });
    await f.cycle();
    await f.cycle();
    assert.deepEqual(f.state.merged, []);
    assert.deepEqual(f.reviews.map((r) => r.id), ["A"]);
  } finally {
    for (const r of f.reviews) r.approve();
    await settleJobs(f.jobs);
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a rebase says whether the reviewed diff is still the same", async () => {
  const f = behindBranchFixture("rafistack-q-same-diff-");
  const git = (...args) => execFileSync("git", ["-C", f.clone, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const rebase = (reviewedHeadSha) =>
    rebaseAndPushWorktree({ worktreePath: f.clone, branch: "feature/a", baseRef: "origin/main", ciVerifies: true, reviewedHeadSha });
  /** Commits `lines` to shared.txt on main, as another merged PR would. */
  const mergeOnMain = (lines) => {
    git("switch", "-q", "main");
    writeFileSync(join(f.clone, "shared.txt"), lines.join("\n"));
    git("add", "-A");
    git("commit", "-q", "-m", "main");
    git("push", "-q", "origin", "main");
    git("switch", "-q", "feature/a");
  };
  try {
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    mergeOnMain(lines);
    assert.equal((await rebase(null)).sameDiff, false, "nobody reviewed it yet");
    writeFileSync(join(f.clone, "shared.txt"), lines.with(20, "changed by the PR").join("\n"));
    writeFileSync(join(f.clone, "image.bin"), Buffer.from([0, 1, 2, 255]));
    git("add", "-A");
    git("commit", "-q", "-m", "change");
    git("push", "-q", "--no-verify", "origin", "feature/a");

    mergeOnMain(["new first line", ...lines]);
    assert.equal((await rebase(git("rev-parse", "HEAD"))).sameDiff, true, "only the line numbers moved");
    mergeOnMain(["new first line", ...lines.with(18, "changed next to the PR's line")]);
    assert.equal((await rebase(git("rev-parse", "HEAD"))).sameDiff, false, "the code around the change is new");
    mergeOnMain(["newer first line", ...lines.with(18, "changed next to the PR's line")]);
    assert.equal((await rebase(git("rev-parse", "HEAD~1"))).sameDiff, false, "the branch holds a commit nobody reviewed");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

/**
 * Approved PRs behind a strict base, with merge trains. `f.trains` lists the
 * trains, whose PRs are part of the fake GitHub: a test sets their `ci`.
 */
function trainFixture(prefix, ids) {
  const prs = ids.map((id) => ({ id, merge: "BEHIND", ci: "green" }));
  const f = reviewedBaseFixture(prefix, prs, { mergeTrain: { branch: "chore/eng-9-merge-train", reference: "Part of ENG-9" } });
  for (const pr of prs) f.store.transitionTicket(pr.id, "pr_open", { reviewedHeadSha: pr.head });
  const trains = [];
  const fixes = [];
  const runs = new Map();
  let joining;
  Object.assign(f.deps, {
    pause: async () => {},
    buildTrainBranch: async ({ branch, prs: picks }) => {
      joining = { branch, members: picks.map((p) => prs.find((pr) => pr.number === p.number)) };
      return { numbers: picks.map((p) => p.number) };
    },
    openTrainPr: ({ body }) => {
      const number = 100 + trains.length;
      const train = { ...joining, id: `T${number}`, number, body, head: `T${number}-0`, merge: "BLOCKED", ci: "pending" };
      trains.push(train);
      prs.push(train);
      return { number, url: `https://github.com/acme/repo/pull/${number}` };
    },
    mergeTrainPr: ({ number, headSha }) => {
      const train = trains.find((t) => t.number === number);
      assert.equal(headSha, train.head);
      for (const pr of prs) {
        if (pr === train || train.members.includes(pr)) pr.merged = true;
        else pr.merge = "BEHIND";
      }
    },
    closeTrainPr: ({ number, comment }) => Object.assign(prs.find((p) => p.number === number), { closed: true, comment }),
    deleteRemoteBranch: () => {},
    fetchCiRun: ({ runId }) => runs.get(runId) || { status: "completed", attempt: 1 },
    rerunFailedJobs: ({ runId }) => {
      runs.set(runId, { status: "completed", attempt: 2 });
      prs.find((p) => String(p.number) === runId).ci = "pending";
    },
    spawnWorkerProcess: (args) => {
      fixes.push(args.threadId);
      return { pid: process.pid, done: new Promise(() => {}), readLog: () => "" };
    },
  });
  const status = (id) => f.store.readTicket(id).status;
  const members = () => trains.map((t) => t.members.map((m) => m.id).join(""));
  return { ...f, prs, trains, members, fixes, status };
}

test("approved PRs merge together after one CI run, and nothing else merges or rebases meanwhile", async () => {
  const f = trainFixture("rafistack-q-train-", ["A", "B", "C", "D", "E"]);
  try {
    await f.cycle();
    assert.deepEqual(f.members(), ["ABCD"], "at most four, oldest first");
    assert.match(f.trains[0].body, /^Part of ENG-9\n/);
    assert.match(f.trains[0].branch, /^chore\/eng-9-merge-train-[a-z0-9]+$/);
    assert.match(formatMorningBrief(buildStatusReport({ store: f.store, config: makeConfig() })), /Merge train: #1, #2, #3, #4 in https/);

    f.prs[4].merge = "CLEAN";
    await f.cycle();
    assert.deepEqual([f.state.merged, f.state.rebased], [[], []], "E waits, though it could merge");

    f.prs[4].merge = "BEHIND";
    Object.assign(f.trains[0], { merge: "CLEAN", ci: "green" });
    await f.cycle();
    assert.deepEqual(["A", "B", "C", "D"].map(f.status), ["merged", "merged", "merged", "merged"]);
    assert.deepEqual(f.state.closedIssues, ["A", "B", "C", "D"]);

    await f.cycle();
    assert.deepEqual(f.state.rebased, ["E"], "a PR without company goes on its own");
    assert.equal(f.trains.length, 1);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a red train is re-run once, then split until the failing PR stands alone and the others are merged", async () => {
  const f = trainFixture("rafistack-q-train-red-", ["A", "B", "C", "D"]);
  const judge = async (ci) => {
    const train = f.trains.at(-1);
    Object.assign(train, { ci, merge: ci === "green" ? "CLEAN" : "BLOCKED" });
    await f.cycle();
  };
  try {
    await f.cycle();
    await judge("red");
    assert.equal(f.trains[0].ci, "pending", "the failed jobs run once more");
    await judge("red");
    assert.equal(f.trains[0].closed, true);
    assert.deepEqual(f.state.closedIssues, []);

    // B is the one that breaks.
    await f.cycle();
    assert.deepEqual(f.members(), ["ABCD", "AB"]);
    await judge("red");
    await judge("red");
    await f.cycle();
    assert.deepEqual(f.state.rebased, ["A"], "A and B are alone now, A first");
    Object.assign(f.prs[0], { merge: "CLEAN", ci: "green" });
    await f.cycle();
    assert.equal(f.status("A"), "merged");

    await f.cycle();
    assert.deepEqual(f.state.rebased, ["A", "B"]);
    f.prs[1].ci = "red";
    await f.cycle();
    await f.cycle();
    assert.deepEqual(f.fixes, ["mcp:B"], "B's worker gets the failure");
    assert.deepEqual(f.members(), ["ABCD", "AB", "CD"], "C and D go on together");
    await judge("green");
    assert.deepEqual(["C", "D"].map(f.status), ["merged", "merged"]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a green train whose PR changed after it joined is closed instead of merged", async () => {
  const f = trainFixture("rafistack-q-train-moved-", ["A", "B"]);
  try {
    await f.cycle();
    f.prs[1].head = "B-pushed";
    Object.assign(f.trains[0], { merge: "CLEAN", ci: "green" });
    await f.cycle();
    assert.equal(f.trains[0].closed, true);
    assert.equal(f.trains[0].merged, undefined);
    assert.deepEqual(["A", "B"].map(f.status), ["pr_open", "pr_open"]);
  } finally {
    for (const r of f.reviews) r.approve();
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a train that fell behind or never finishes its checks makes room for a new one with the same PRs", async () => {
  const f = trainFixture("rafistack-q-train-behind-", ["A", "B", "C"]);
  try {
    await f.cycle();
    f.trains[0].merge = "BEHIND";
    await f.cycle();
    await f.cycle();
    f.state.now += 59 * 60 * 1000;
    await f.cycle();
    assert.equal(f.trains[1].closed, undefined);
    f.state.now += 60 * 1000;
    await f.cycle();
    await f.cycle();
    assert.deepEqual(f.members(), ["ABC", "ABC", "ABC"]);
    assert.deepEqual(f.trains.map((t) => Boolean(t.closed)), [true, true, false]);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a loop that died right after a train merged finishes its tickets on the next start", async () => {
  const f = trainFixture("rafistack-q-train-crash-", ["A", "B"]);
  try {
    await f.cycle();
    for (const pr of f.prs) pr.merged = true;
    f.store.transitionTicket("A", "merged");
    await f.cycle();
    assert.deepEqual(["A", "B"].map(f.status), ["merged", "merged"]);
    assert.equal(f.store.readTrain(), null);
    assert.equal(f.trains[0].closed, undefined, "a merged train is not closed as failed");
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("when a train cannot be started, its oldest PR merges alone", async (t) => {
  const f = trainFixture("rafistack-q-train-fallback-", ["A", "B"]);
  const log = t.mock.method(console, "error", () => {});
  const deleted = [];
  f.deps.deleteRemoteBranch = ({ branch }) => deleted.push(branch);
  f.deps.openTrainPr = () => {
    throw new Error("GitHub is down");
  };
  try {
    await f.cycle();
    assert.deepEqual(f.state.rebased, ["A"]);
    assert.equal(deleted.length, 1, "the pushed branch goes again");
    assert.match(log.mock.calls[0].arguments[0], /could not start a merge train: GitHub is down/);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});

test("a train branch holds the heads of its PRs and leaves out one that conflicts", async () => {
  const f = behindBranchFixture("rafistack-q-train-git-");
  const git = (...args) => execFileSync("git", ["-C", f.clone, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const makePr = (number, branch, file, text) => {
    git("switch", "-q", "-c", branch, "origin/main~1");
    writeFileSync(join(f.clone, file), text);
    git("add", "-A");
    git("commit", "-q", "-m", branch);
    git("push", "-q", "--no-verify", "origin", branch);
    return { number, title: branch, branch, headSha: git("rev-parse", "HEAD") };
  };
  try {
    f.setHook("exit 1");
    const one = makePr(1, "feature/one", "shared.txt", "one");
    const two = makePr(2, "feature/two", "shared.txt", "two");
    const three = makePr(3, "feature/three", "three.txt", "three");
    const build = (branch, prs) =>
      buildTrainBranch({ repoRoot: f.clone, worktreePath: join(f.dir, "train"), branch, baseRef: "origin/main", prs });

    assert.deepEqual(await build("train-1", [one, two, three]), { numbers: [1, 3] });
    const files = git("ls-tree", "--name-only", "origin/train-1").split("\n");
    assert.deepEqual(files, ["base", "newer", "shared.txt", "three.txt"]);
    for (const base of ["origin/main", one.headSha, three.headSha]) git("merge-base", "--is-ancestor", base, "origin/train-1");
    assert.equal(git("log", "-1", "--format=%s", "origin/train-1"), "Merge pull request #3: feature/three");

    assert.deepEqual(await build("train-2", [one, two]), { numbers: [1] });
    assert.equal(git("ls-remote", "origin", "train-2"), "", "one PR is no train");
    await assert.rejects(build("train-3", [one, { ...three, headSha: "0".repeat(39) + "1" }]), "a head that is missing is no conflict");
    assert.equal(git("worktree", "list").split("\n").length, 1);
  } finally {
    rmSync(f.dir, { recursive: true, force: true });
  }
});
