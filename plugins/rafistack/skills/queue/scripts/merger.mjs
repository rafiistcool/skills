import { execFile, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import {
  buildReviewPrompt,
  buildRereviewPrompt,
  cleanupWorktree,
  findWorktreeForBranch,
  parseReviewVerdict,
  refreshReviewCheckout,
  removeWorktreeAndBranch,
  settleWorker,
  spawnWorkerProcess,
} from "./worker.mjs";

export const DEFAULT_MAX_FIX_ROUNDS = 3;

/** How many times the review gate sends findings back to the worker thread before it escalates. */
export function maxFixRounds(config) {
  const value = config?.queue?.review?.maxFixRounds;
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_FIX_ROUNDS;
}

const FAILING_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "STALE",
  "ERROR",
]);

const PENDING_STATUSES = new Set(["QUEUED", "IN_PROGRESS", "WAITING", "PENDING", "EXPECTED", "REQUESTED"]);
// GitHub sometimes leaves a job of a finished run "in progress" with its conclusion already set; the conclusion wins.
const PASSING_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/**
 * How long a head without any check waits. GitHub attaches checks only after a
 * push, so "none yet" and "this repo has no CI" look the same at first.
 */
export const NO_CHECKS_GRACE_MS = 10 * 60 * 1000;

/**
 * How long an up-to-date PR keeps the other PRs from being rebased while its
 * checks run. The limit frees them from a CI run that never ends.
 */
export const MERGE_TURN_MS = 45 * 60 * 1000;

const checkName = (item) => item.name || item.context || "unnamed-check";

export function classifyChecks(rollup = []) {
  const failing = [];
  const pending = [];
  let passed = 0;

  const failingLinks = [];
  for (const item of rollup || []) {
    const name = checkName(item);
    const conclusion = String(item.conclusion || item.state || "").toUpperCase();
    const status = String(item.status || "").toUpperCase();

    if (FAILING_CONCLUSIONS.has(conclusion)) {
      failing.push(name);
      failingLinks.push({ name, url: item.detailsUrl || item.targetUrl || null });
    } else if (
      !PASSING_CONCLUSIONS.has(conclusion) &&
      (PENDING_STATUSES.has(status) || PENDING_STATUSES.has(conclusion) || (!conclusion && status !== "COMPLETED"))
    ) {
      pending.push(name);
    } else {
      passed++;
    }
  }

  return { failing, failingLinks, pending, passed };
}

/**
 * Pure Merge-Gate decision function for Levels A, B, and C. `noChecksForMs` is
 * how long the queue has seen this head without any check.
 */
export function evaluateMergeGate({ pr, mergeLevel = "B", noChecksForMs = 0 }) {
  if (!pr) {
    return { action: "fail", reason: "PR could not be loaded", failedCheck: "pr-fetch" };
  }
  if (String(pr.state || "").toUpperCase() === "MERGED") {
    return { action: "already_merged", reason: "PR is already merged" };
  }
  if (String(pr.state || "").toUpperCase() === "CLOSED") {
    return { action: "fail", reason: "PR was closed without merging", failedCheck: "pr-closed" };
  }
  if (pr.isDraft) {
    return { action: "fail", reason: "PR is a draft (worker must open a ready PR)", failedCheck: "pr-draft" };
  }

  if (mergeLevel === "A") {
    return { action: "ready_for_human", reason: "Merge Level A: PR is ready for manual merge" };
  }

  const mergeable = String(pr.mergeable || "").toUpperCase();
  const mergeState = String(pr.mergeStateStatus || "").toUpperCase();
  const reviewDecision = String(pr.reviewDecision || "").toUpperCase();
  const checks = classifyChecks(pr.statusCheckRollup);

  if (checks.failing.length > 0) {
    return {
      action: "fail",
      kind: "ci",
      reason: `CI checks failed: ${checks.failing.join(", ")}`,
      failedCheck: checks.failing[0],
      failingChecks: checks.failingLinks,
    };
  }

  if (mergeLevel === "B" && reviewDecision === "CHANGES_REQUESTED") {
    return {
      action: "fail",
      reason: "Review gate requested changes",
      failedCheck: "review-changes-requested",
    };
  }

  if (mergeable === "CONFLICTING" || mergeState === "DIRTY" || mergeState === "BEHIND") {
    return {
      action: "rebase",
      conflicting: mergeable === "CONFLICTING" || mergeState === "DIRTY",
      reason: `PR branch is ${mergeable === "CONFLICTING" || mergeState === "DIRTY" ? "conflicting" : "behind base"}`,
    };
  }

  // GitHub reports UNKNOWN for a moment after every push, so it does not say yet whether the branch is behind.
  const upToDate = mergeable !== "UNKNOWN" && mergeState !== "UNKNOWN";
  if (mergeable === "UNKNOWN" || checks.pending.length > 0) {
    return {
      action: "wait",
      takesTurn: upToDate,
      reason:
        checks.pending.length > 0
          ? `Waiting for checks: ${checks.pending.join(", ")}`
          : "Waiting for GitHub mergeability calculation",
    };
  }

  const rollup = pr.statusCheckRollup || [];
  if (rollup.length === 0 && noChecksForMs < NO_CHECKS_GRACE_MS) {
    return { action: "wait", takesTurn: upToDate, reason: "Waiting for checks to start" };
  }
  const attached = new Set(rollup.map(checkName));
  const missing = (pr.requiredChecks || []).filter((name) => !attached.has(name));
  if (missing.length > 0) {
    return { action: "wait", takesTurn: upToDate, reason: `Waiting for required checks to start: ${missing.join(", ")}` };
  }

  if (mergeLevel === "B" && reviewDecision === "REVIEW_REQUIRED") {
    return {
      action: "wait",
      reason: "Merge Level B: waiting for required review approval",
    };
  }

  return { action: "merge", reason: `Merge Level ${mergeLevel} gates passed` };
}

function ghJson(repoRoot, args) {
  return JSON.parse(execFileSync("gh", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

/** The checks GitHub requires on a base branch, from its rulesets and its classic branch protection. */
function fetchRequiredChecks({ repoRoot, baseBranch }) {
  const branch = encodeURIComponent(baseBranch);
  const read = (path, fallback) => {
    try {
      return ghJson(repoRoot, ["api", `repos/{owner}/{repo}/${path}`]);
    } catch (error) {
      // GitHub answers 403 or 404 where the plan or the branch has no such rules.
      const message = String(error.stderr);
      if (/HTTP 40[34]/.test(message) && !/rate limit/i.test(message)) return fallback;
      throw error;
    }
  };
  const fromRulesets = read(`rules/branches/${branch}?per_page=100`, [])
    .filter((rule) => rule.type === "required_status_checks")
    .flatMap((rule) => rule.parameters.required_status_checks.map((check) => check.context));
  const fromProtection = read(`branches/${branch}`, {}).protection?.required_status_checks?.contexts || [];
  return [...new Set([...fromRulesets, ...fromProtection])];
}

export function fetchPrStatus({ repoRoot, prRef }) {
  const pr = ghJson(repoRoot, [
    "pr",
    "view",
    String(prRef),
    "--json",
    "number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid,baseRefName,statusCheckRollup",
  ]);
  // The rollup lists only checks that exist, so a required one that has not started shows up nowhere but in BLOCKED.
  // Without any check, the required ones also tell a repo whose CI has not started from one without CI.
  const noChecks = (pr.statusCheckRollup || []).length === 0;
  const mayMissChecks = pr.mergeStateStatus === "BLOCKED" || pr.mergeStateStatus === "BEHIND";
  if (noChecks || (mayMissChecks && classifyChecks(pr.statusCheckRollup).pending.length === 0)) {
    pr.requiredChecks = fetchRequiredChecks({ repoRoot, baseBranch: pr.baseRefName });
  }
  return pr;
}

/** Whether a GitHub Actions run still works, and which attempt it is on. */
export function fetchCiRun({ repoRoot, runId }) {
  return ghJson(repoRoot, ["run", "view", runId, "--json", "status,attempt"]);
}

export function rerunFailedJobs({ repoRoot, runId }) {
  execFileSync("gh", ["run", "rerun", runId, "--failed"], { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function normalizePathPrefix(rawPath) {
  return String(rawPath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+$/, "");
}

function fileMatchesPackage(filePath, pkgPath) {
  const file = normalizePathPrefix(filePath);
  const prefix = normalizePathPrefix(pkgPath);
  if (!prefix) return true;
  return file === prefix || file.startsWith(`${prefix}/`);
}

function pickLocalCommandsFromBlock(block, scopeLabel, ciOnlyList = []) {
  if (!block || typeof block !== "object") return [];
  const ciOnly = new Set(Array.isArray(ciOnlyList) ? ciOnlyList : []);
  const get = (key) => {
    if (ciOnly.has(key)) return "";
    const val = block[key];
    return typeof val === "string" ? val.trim() : "";
  };

  const selected = [];
  const lint = get("lint");
  const typecheck = get("typecheck");
  const test = get("test");
  const testFast = get("testFast");
  const build = get("build");

  if (lint) selected.push({ key: `${scopeLabel}.lint`, cmd: lint });
  if (typecheck) selected.push({ key: `${scopeLabel}.typecheck`, cmd: typecheck });
  // Run full `test` when locally runnable; fall back to `testFast` when `test` is missing or CI-only
  // so fast suites are never executed twice back-to-back.
  if (test) selected.push({ key: `${scopeLabel}.test`, cmd: test });
  else if (testFast) selected.push({ key: `${scopeLabel}.testFast`, cmd: testFast });
  if (build) selected.push({ key: `${scopeLabel}.build`, cmd: build });

  return selected;
}

/**
 * Pure selector for locally runnable verification commands.
 * Supports path-scoped monorepo `packages` (respecting `skip` and `ciOnly`) and flat root `commands`.
 */
export function selectVerificationCommands({ config = null, commands = null, changedFiles = null } = {}) {
  const out = [];
  const seenCmds = new Set();
  const pushUnique = (entry) => {
    if (seenCmds.has(entry.cmd)) return;
    seenCmds.add(entry.cmd);
    out.push(entry);
  };

  const packagesObj = config?.packages && typeof config.packages === "object" ? config.packages : null;
  const packageEntries = packagesObj ? Object.entries(packagesObj) : [];

  if (packageEntries.length > 0) {
    const files = Array.isArray(changedFiles) ? changedFiles : null;
    for (const [name, pkg] of packageEntries) {
      if (!pkg || typeof pkg !== "object" || (typeof pkg.skip === "string" && pkg.skip.trim())) continue;
      if (files && files.length > 0 && !files.some((f) => fileMatchesPackage(f, pkg.path))) continue;
      for (const item of pickLocalCommandsFromBlock(pkg.commands, `packages.${name}`, pkg.ciOnly)) {
        pushUnique(item);
      }
    }
  }

  const rootCommands = commands || config?.commands || null;
  if (rootCommands) {
    for (const item of pickLocalCommandsFromBlock(rootCommands, "commands", rootCommands.ciOnly)) {
      pushUnique(item);
    }
  }

  return out;
}

export function getChangedFiles({ worktreePath, baseRef }) {
  try {
    const out = execFileSync("git", ["-C", worktreePath, "diff", "--name-only", `${baseRef}...HEAD`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return null;
  }
}

/** Runs a command without holding up the loop, which has other workers and tickets to serve meanwhile. */
export function runCommand(file, args, options = {}) {
  // Node kills a command that prints more than maxBuffer, 1 MiB by default, which would fail a green check.
  const running = promisify(execFile)(file, args, { encoding: "utf8", maxBuffer: Infinity, ...options });
  running.child.stdin?.end();
  return running;
}

export async function runRepoVerificationCommands({ worktreePath, config = null, commands = null, changedFiles = null }) {
  const selected = selectVerificationCommands({ config, commands, changedFiles });
  const ran = [];
  for (const item of selected) {
    try {
      await runCommand("sh", ["-c", item.cmd], { cwd: worktreePath });
      ran.push(item.key);
    } catch (error) {
      const stderr = String(error.stderr || error.stdout || error.message || "").trim().slice(-600);
      return { ok: false, failedCheck: item.key, detail: stderr || `Command "${item.cmd}" failed` };
    }
  }
  return { ok: true, ran };
}

/**
 * Rebases a ticket branch and pushes it. With `ciVerifies` the PR's CI judges
 * the new head, so neither the local commands nor the repo's pre-push hook
 * test the same commit a second time here. `sameDiff` in the result says that
 * the branch was at `reviewedHeadSha` and the rebase left its own diff as it
 * was, so the review still holds for the new head.
 */
export async function rebaseAndPushWorktree({
  worktreePath,
  branch,
  baseRef,
  config = null,
  commands = null,
  ciVerifies = false,
  reviewedHeadSha = null,
}) {
  const remoteBranch = baseRef.startsWith("origin/") ? baseRef.slice("origin/".length) : baseRef;
  execFileSync("git", ["-C", worktreePath, "fetch", "origin", remoteBranch], { stdio: "pipe" });
  const reviewedDiff = reviewedHeadSha && headOf(worktreePath) === reviewedHeadSha ? diffId({ worktreePath, baseRef }) : null;
  try {
    execFileSync("git", ["-C", worktreePath, "rebase", baseRef], { stdio: "pipe" });
  } catch (error) {
    try {
      execFileSync("git", ["-C", worktreePath, "rebase", "--abort"], { stdio: "ignore" });
    } catch {
      // Ignore abort errors.
    }
    return {
      ok: false,
      failedCheck: "git-rebase",
      detail: `Rebase onto ${baseRef} conflicted: ${String(error.stderr || error.message).trim().slice(0, 400)}`,
    };
  }

  if (!ciVerifies) {
    const changedFiles = getChangedFiles({ worktreePath, baseRef });
    const verify = await runRepoVerificationCommands({ worktreePath, config, commands, changedFiles });
    if (!verify.ok) return verify;
  }

  const skipHook = ciVerifies ? ["--no-verify"] : [];
  await runCommand("git", ["-C", worktreePath, "push", "--force-with-lease", ...skipHook, "origin", branch]);
  return { ok: true, headSha: headOf(worktreePath), sameDiff: reviewedDiff !== null && diffId({ worktreePath, baseRef }) === reviewedDiff };
}

function headOf(worktreePath) {
  return execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Identifies what a branch changes against its base: every changed line and its context, but not its line numbers. */
function diffId({ worktreePath, baseRef }) {
  const diff = execFileSync("git", ["-C", worktreePath, "diff", "--binary", "--full-index", `${baseRef}...HEAD`], {
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: Infinity,
  });
  const id = execFileSync("git", ["-C", worktreePath, "patch-id", "--verbatim"], { input: diff, encoding: "utf8", stdio: "pipe" });
  return id.split(" ")[0];
}

export function mergePrByHead({ repoRoot, prNumber, headSha }) {
  execFileSync(
    "gh",
    ["pr", "merge", String(prNumber), "--squash", "--match-head-commit", headSha, "--delete-branch"],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

/**
 * Runs the review gate on the PR head. After a fix round only the reviewers
 * that requested changes run again, each in its own T3 thread when it has one.
 * Returns `changesRequested` (one entry per such reviewer, with its thread and
 * worktree kept for the re-review) when any reviewer wants changes.
 */
export async function runQueueReviewGate({ store, ticket, issue, pr, baseRef, config, deps = {} }) {
  const reviewCfg = config?.queue?.review;
  const reviewers = Array.isArray(reviewCfg?.reviewers) ? reviewCfg.reviewers : [];
  if (!reviewCfg || reviewCfg.mode === "none" || reviewers.length === 0) {
    return { ok: true, skipped: true };
  }

  const headSha = pr?.headRefOid || ticket.headSha || "";
  if (headSha && ticket.reviewedHeadSha === headSha) {
    return { ok: true, cached: true };
  }

  const spawnReviewer = deps.spawnReviewerProcess || deps.spawnWorkerProcess || spawnWorkerProcess;
  const removeWorkspace = deps.removeWorktreeAndBranch || removeWorktreeAndBranch;
  const refreshCheckout = deps.refreshReviewCheckout || refreshReviewCheckout;
  const rereview = new Map((ticket.rereview || []).map((r) => [r.reviewerIndex, r]));

  // Every reviewer runs at the same time; their verdicts are judged together below.
  const runReviewer = async (reviewer, i) => {
    const previous = rereview.get(i);
    const label = [reviewer.harness, reviewer.model].filter(Boolean).join(":");
    const sameThread = reviewer.harness === "t3" && Boolean(previous?.threadId && previous?.worktreePath);
    if (sameThread) {
      try {
        refreshCheckout({ repoRoot: store.repoRoot, worktreePath: previous.worktreePath, branch: ticket.branch });
      } catch (error) {
        return {
          i,
          label,
          failure: `Could not put reviewer ${label}'s checkout on the fixed head: ${String(error.stderr || error.message).trim().slice(0, 400)}`,
        };
      }
    }

    const proc = spawnReviewer({
      harness: reviewer.harness,
      model: reviewer.model || "",
      effort: reviewer.effort || "",
      prompt: sameThread
        ? buildRereviewPrompt({ ticket, baseRef, pr })
        : buildReviewPrompt({ ticket, issue, baseRef, pr, reviewer }),
      worktreePath: ticket.worktreePath,
      logPath: store.reviewLogPath(ticket.id, headSha || "head", i),
      // A new `t3` reviewer gets its own T3 worktree, branched from the ticket branch.
      repoRoot: store.repoRoot,
      baseRef: ticket.branch,
      title: `Review ${ticket.id}${reviewer.role ? ` (${reviewer.role})` : ""}`,
      threadId: sameThread ? previous.threadId : "",
    });
    // A reviewer has no ticket of its own for the thread poller, so an open thread is followed here.
    const { outcome, readReply } = await settleWorker({
      proc,
      harness: reviewer.harness,
      repoRoot: store.repoRoot,
      threadId: sameThread ? previous.threadId : "",
      follow: true,
      deps,
    });
    const thread = outcome.thread || (sameThread ? { id: previous.threadId, worktreePath: previous.worktreePath } : null);
    if (outcome.waitingForHuman) {
      return { i, label, waiting: `Reviewer ${label} asked a question instead of giving a verdict${outcome.thread?.link ? `: ${outcome.thread.link}` : ""}` };
    }
    if (outcome.spawnError || outcome.exitCode !== 0) {
      return {
        i,
        label,
        thread,
        failure: outcome.spawnError
          ? `Reviewer ${label} failed to start: ${outcome.spawnError}`
          : `Reviewer ${label} exited with code ${outcome.exitCode}${outcome.thread?.error ? `: ${outcome.thread.error}` : ""}`,
      };
    }
    const parsed = parseReviewVerdict(readReply());
    if (parsed.verdict === "CHANGES_REQUESTED") {
      const inThread = reviewer.harness === "t3" && thread?.id && thread?.worktreePath;
      return {
        i,
        label,
        thread,
        changes: {
          reviewerIndex: i,
          label,
          summary: parsed.summary,
          details: parsed.details,
          threadId: inThread ? thread.id : null,
          worktreePath: inThread ? thread.worktreePath : null,
        },
      };
    }
    if (parsed.verdict !== "APPROVE") {
      return { i, label, thread, failure: `Reviewer ${label} did not emit REVIEW_VERDICT=APPROVE: ${parsed.summary}` };
    }
    return { i, label, thread };
  };

  const results = await Promise.all(
    reviewers.map((reviewer, i) => (rereview.size > 0 && !rereview.has(i) ? null : runReviewer(reviewer, i))),
  ).then((all) => all.filter(Boolean));

  const waiting = results.find((r) => r.waiting);
  const failure = results.find((r) => r.failure);
  // A reviewer that requested changes keeps its worktree for the re-review in
  // its thread, unless the gate escalates instead; a waiting reviewer keeps its
  // worktree so its question can still be answered in T3.
  const keepForRereview = !waiting && !failure;
  for (const r of results) {
    if (r.waiting || !r.thread?.worktreePath) continue;
    if (r.changes && keepForRereview) continue;
    removeWorkspace({ repoRoot: store.repoRoot, worktreePath: r.thread.worktreePath, branch: r.thread.branch });
  }
  if (waiting) {
    return { ok: false, escalate: true, failedCheck: `queue-review:${waiting.label}`, reason: waiting.waiting };
  }
  if (failure) {
    return { ok: false, failedCheck: `queue-review:${failure.label}`, reason: failure.failure };
  }
  const changesRequested = results.filter((r) => r.changes).map((r) => r.changes);

  if (changesRequested.length > 0) {
    return {
      ok: false,
      changesRequested,
      failedCheck: `queue-review:${changesRequested[0].label}`,
      reason: changesRequested.map((c) => `Reviewer ${c.label} requested changes: ${c.summary}`).join("\n"),
    };
  }
  return { ok: true, reviewedHeadSha: headSha };
}

export function formatEscalationComment({ ticket, reason, failedCheck }) {
  return [
    `**rafistack queue escalated to \`needs-human\`**`,
    `- Ticket: ${ticket.id}`,
    `- Attempts: ${ticket.attempt}/${ticket.maxRetries}`,
    ticket.prUrl ? `- PR: ${ticket.prUrl}` : null,
    failedCheck ? `- Last failed check: \`${failedCheck}\`` : null,
    `- Cause: ${reason}`,
    ticket.logPath ? `- Log: \`${ticket.logPath}\`` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

export function mergeLevelOf(config) {
  return config.queue?.defaultMergeLevel || "B";
}

function needsReview(config) {
  const review = config.queue?.review;
  return mergeLevelOf(config) === "B" && Boolean(review?.reviewers?.length) && review.mode !== "none";
}

/** Whether the ticket's PR passed its review, or needs none. The gate takes the approval away when the head changes. */
export function isApproved(config, ticket) {
  return !needsReview(config) || Boolean(ticket.reviewedHeadSha);
}

/**
 * Reviews a PR as soon as its own CI is green, also while it is behind its
 * base. It holds no merge lock, so reviews run beside each other and beside
 * merges. Returns whether the ticket may go on to the merge gate; otherwise
 * the review already moved it on (a fix round, a retry or an escalation).
 */
export async function reviewReadyPr({ store, ticket, issue, config, baseRef, tracker, deps = {} }) {
  if (isApproved(config, ticket)) return true;
  const getPr = deps.fetchPrStatus || fetchPrStatus;
  const reviewGate = deps.runQueueReviewGate || runQueueReviewGate;

  const pr = getPr({ repoRoot: store.repoRoot, prRef: ticket.prNumber || ticket.prUrl });
  const noChecksForMs = noChecksFor({ store, ticket, pr, now: (deps.now || Date.now)() });
  const ownBase = pr?.mergeStateStatus === "BEHIND" ? { ...pr, mergeStateStatus: "CLEAN" } : pr;
  if (evaluateMergeGate({ pr: ownBase, mergeLevel: "B", noChecksForMs }).action !== "merge") return true;

  const reviewResult = await reviewGate({ store, ticket, issue, pr, baseRef, config, deps });
  if (reviewResult.changesRequested) {
    await handleChangesRequested({ store, ticket: store.readTicket(ticket.id), issue, config, tracker, reviewResult, deps });
    return false;
  }
  if (!reviewResult.ok) {
    await handleFailure({
      store,
      ticket: store.readTicket(ticket.id),
      issue,
      config,
      tracker,
      reason: reviewResult.reason,
      failedCheck: reviewResult.failedCheck,
      // A reviewer's question is no fault of the worker, so it costs no worker attempt.
      allowRetry: !reviewResult.escalate,
    });
    return false;
  }
  store.transitionTicket(ticket.id, "pr_open", {
    reviewedHeadSha: reviewResult.reviewedHeadSha || pr.headRefOid,
    reviewFindings: null,
    rereview: [],
  });
  return true;
}

/** Reviews a PR when it is ready for that, then takes it through the merge gate. */
export async function processPr({ ticket, ...gate }) {
  const goOn = await reviewReadyPr({ ...gate, ticket });
  const current = gate.store.readTicket(ticket.id);
  return goOn ? await processPrSerial({ ...gate, ticket: current }) : { status: current.status, ticket: current };
}

/** How long the queue has seen this head without any check; the first sight is kept on the ticket. */
function noChecksFor({ store, ticket, pr, now }) {
  if (!pr || (pr.statusCheckRollup || []).length > 0) return 0;
  const { status, noChecks } = store.readTicket(ticket.id);
  if (noChecks && noChecks.headSha === pr.headRefOid) return now - Date.parse(noChecks.since);
  store.transitionTicket(ticket.id, status, {
    noChecks: { headSha: pr.headRefOid, since: new Date(now).toISOString() },
  });
  return 0;
}

/**
 * With a base branch that requires up-to-date PRs, each merge puts every other
 * PR behind. A reviewed PR that is up to date and only waits for its checks
 * therefore has the turn: the others rebase after it, once, instead of after
 * every merge. A PR the queue has rebased keeps its turn through a new review.
 */
function updateMergeTurn({ store, ticket, pr, decision, approved, now }) {
  const headSha = pr?.headRefOid;
  const { status, mergeTurn } = store.readTicket(ticket.id);
  if (decision.action === "merge" || decision.takesTurn) {
    if (mergeTurn?.headSha === headSha || !approved) return;
    store.transitionTicket(ticket.id, status, { mergeTurn: { headSha, since: new Date(now).toISOString() } });
  } else if (mergeTurn && (decision.action !== "wait" || mergeTurn.headSha !== headSha)) {
    store.transitionTicket(ticket.id, status, { mergeTurn: null });
  }
}

export function ticketWithMergeTurn({ store, exceptId = null, now }) {
  return store
    .listTickets()
    .find((t) => t.id !== exceptId && t.status === "pr_open" && t.mergeTurn && now - Date.parse(t.mergeTurn.since) < MERGE_TURN_MS);
}

/** Takes one PR through the merge gate. `train` is what `runMergeTrain` left to the single gates, null without trains. */
export async function processPrSerial({
  store,
  ticket,
  issue,
  config,
  baseRef,
  tracker,
  train = null,
  deps = {},
}) {
  const release = store.acquireMergeLock();
  if (!release) {
    return { status: "busy", reason: "Another merge is already in progress" };
  }

  const getPr = deps.fetchPrStatus || fetchPrStatus;
  const rebase = deps.rebaseAndPushWorktree || rebaseAndPushWorktree;
  const doMerge = deps.mergePrByHead || mergePrByHead;
  const removeWorktree = deps.cleanupWorktree || cleanupWorktree;

  try {
    const mergeLevel = mergeLevelOf(config);
    const prRef = ticket.prNumber || ticket.prUrl;
    const readGate = () => {
      const pr = getPr({ repoRoot: store.repoRoot, prRef });
      const noChecksForMs = noChecksFor({ store, ticket, pr, now: (deps.now || Date.now)() });
      return { pr, decision: evaluateMergeGate({ pr, mergeLevel, noChecksForMs }) };
    };
    const { pr, decision } = readGate();
    const now = (deps.now || Date.now)();
    if (ticket.reviewedHeadSha && pr?.headRefOid && ticket.reviewedHeadSha !== pr.headRefOid) {
      // Someone pushed after the review, so the next cycle reviews the new head.
      ticket = store.transitionTicket(ticket.id, ticket.status, { reviewedHeadSha: null });
    }
    const approved = isApproved(config, ticket);
    updateMergeTurn({ store, ticket, pr, decision, approved, now });

    if (decision.action === "already_merged") {
      const updated = store.transitionTicket(ticket.id, "merged", {
        prUrl: pr.url || ticket.prUrl,
        prNumber: pr.number || ticket.prNumber,
        headSha: pr.headRefOid || ticket.headSha,
        mergedAt: new Date().toISOString(),
        lastError: null,
        lastFailedCheck: null,
      });
      removeWorktree({ repoRoot: store.repoRoot, worktreePath: ticket.worktreePath });
      if (tracker && issue) {
        await tracker.markMerged(issue, {
          readyLabel: config.tracker.labels.ready,
          comment: `Merged via ${updated.prUrl || prRef}.`,
        });
      }
      return { status: "merged", ticket: updated };
    }

    if (decision.action === "ready_for_human") {
      const updated = store.transitionTicket(ticket.id, "ready_for_human", {
        prUrl: pr.url || ticket.prUrl,
        prNumber: pr.number || ticket.prNumber,
        headSha: pr.headRefOid || ticket.headSha,
      });
      return { status: "ready_for_human", ticket: updated };
    }

    if (decision.action === "wait") {
      return { status: "waiting", reason: decision.reason };
    }

    if (decision.action === "rebase") {
      // A conflict goes to its worker right away; a branch that is only behind waits for its turn.
      if (!decision.conflicting && !approved) return { status: "waiting", reason: "Behind base; rebases once it is reviewed" };
      if (!decision.conflicting && train && (train.active || train.solo !== ticket.id)) {
        return { status: "waiting", reason: "Behind base; waits for a merge train" };
      }
      const ahead = decision.conflicting ? null : ticketWithMergeTurn({ store, exceptId: ticket.id, now });
      if (ahead) return { status: "waiting", reason: `Behind base; rebases after ${ahead.id}, which is up to date` };

      // A ticket can name a worktree that is gone or never existed; git knows where its branch is checked out.
      const findWorktree = deps.findWorktreeForBranch || findWorktreeForBranch;
      const worktreePath = existsSync(ticket.worktreePath)
        ? ticket.worktreePath
        : findWorktree({ repoRoot: store.repoRoot, branch: ticket.branch }) || ticket.worktreePath;
      store.transitionTicket(ticket.id, "merging", { headSha: pr.headRefOid || ticket.headSha, worktreePath });
      let rebased;
      try {
        rebased = await rebase({
          worktreePath,
          branch: ticket.branch,
          baseRef,
          config,
          commands: config.commands,
          reviewedHeadSha: ticket.reviewedHeadSha,
          ciVerifies: (pr.statusCheckRollup || []).length > 0 || (pr.requiredChecks || []).length > 0,
        });
      } catch (error) {
        rebased = {
          ok: false,
          failedCheck: "queue-rebase",
          detail: `The queue could not rebase in ${worktreePath}: ${(String(error.stderr || "").trim() || error.message).slice(0, 400)}`,
        };
      }
      if (!rebased.ok) {
        return await sendBackToWorker({
          store,
          ticket: store.readTicket(ticket.id),
          issue,
          config,
          tracker,
          findings: [rebaseFinding({ rebased, baseRef, branch: ticket.branch })],
          reason: rebased.detail,
          failedCheck: rebased.failedCheck,
        });
      }
      // Back to pr_open: CI judges the rebased head before the merge, and the reviewers do when its diff is a different one.
      const updated = store.transitionTicket(ticket.id, "pr_open", {
        headSha: rebased.headSha,
        mergeTurn: { headSha: rebased.headSha, since: new Date(now).toISOString() },
        reviewedHeadSha: rebased.sameDiff ? rebased.headSha : null,
        lastError: null,
        lastFailedCheck: null,
      });
      return { status: "rebased", ticket: updated };
    }

    if (decision.action === "merge") {
      if (!approved) return { status: "waiting", reason: "Waiting for the review of this head" };
      // Its merge would put the train behind and waste the train's CI run.
      if (train?.active) return { status: "waiting", reason: "Waiting for the merge train on its way" };

      store.transitionTicket(ticket.id, "merging", {
        prUrl: pr.url || ticket.prUrl,
        prNumber: pr.number || ticket.prNumber,
        headSha: pr.headRefOid,
      });
      try {
        doMerge({ repoRoot: store.repoRoot, prNumber: pr.number, headSha: pr.headRefOid });
      } catch (error) {
        // The PR may have changed since the gate read it.
        const { decision: current } = readGate();
        if (current.action !== "merge") {
          const updated = store.transitionTicket(ticket.id, "pr_open");
          return { status: "waiting", reason: current.reason, ticket: updated };
        }
        return await handleFailure({
          store,
          ticket: store.readTicket(ticket.id),
          issue,
          config,
          tracker,
          reason: `gh pr merge failed: ${String(error.stderr || error.message).trim().slice(0, 400)}`,
          failedCheck: "gh-pr-merge",
        });
      }
      const updated = store.transitionTicket(ticket.id, "merged", {
        prUrl: pr.url || ticket.prUrl,
        prNumber: pr.number || ticket.prNumber,
        headSha: pr.headRefOid,
        mergedAt: new Date().toISOString(),
        lastError: null,
        lastFailedCheck: null,
      });
      removeWorktree({ repoRoot: store.repoRoot, worktreePath: ticket.worktreePath });
      if (tracker && issue) {
        await tracker.markMerged(issue, {
          readyLabel: config.tracker.labels.ready,
          comment: `Merged serially at Merge Level ${mergeLevel}: ${updated.prUrl}`,
        });
      }
      return { status: "merged", ticket: updated };
    }

    if (decision.kind === "ci" && ticket.ciRerun?.headSha === pr.headRefOid) {
      return await rerunDeclinedCi({ store, ticket, issue, config, tracker, decision, deps });
    }
    if (decision.kind === "ci") {
      return await sendBackToWorker({
        store,
        ticket,
        issue,
        config,
        tracker,
        findings: [ciFinding({ decision, pr })],
        reason: decision.reason,
        failedCheck: decision.failedCheck,
      });
    }
    return await handleFailure({
      store,
      ticket,
      issue,
      config,
      tracker,
      reason: decision.reason,
      failedCheck: decision.failedCheck || "merge-gate",
    });
  } finally {
    release();
  }
}

/**
 * The worker declined this head's CI failure as not its PR's fault, so the queue
 * re-runs the failed jobs, once per Actions run. GitHub refuses that while a run
 * still works, so the ticket stays in `pr_open` and each gate pass comes back here
 * until the runs are complete. A run that fails again after its re-run, or that
 * the queue cannot re-run, escalates with the worker's reason.
 */
async function rerunDeclinedCi({ store, ticket, issue, config, tracker, decision, deps }) {
  const getRun = deps.fetchCiRun || fetchCiRun;
  const rerun = deps.rerunFailedJobs || rerunFailedJobs;
  const { declined } = ticket.ciRerun;
  const attempts = { ...ticket.ciRerun.attempts };
  const escalate = (why) =>
    handleFailure({
      store,
      ticket,
      issue,
      config,
      tracker,
      reason: `${why}\n${declined}`,
      failedCheck: "review-fix-declined",
      allowRetry: false,
    });

  const runIds = new Set();
  for (const { name, url } of decision.failingChecks) {
    const runId = /\/actions\/runs\/(\d+)/.exec(url || "")?.[1];
    if (!runId) return await escalate(`The queue cannot re-run "${name}", which is no GitHub Actions check.`);
    runIds.add(runId);
  }
  const runs = [...runIds].map((runId) => ({ runId, ...getRun({ repoRoot: store.repoRoot, runId }) }));
  if (runs.some((run) => run.status !== "completed")) {
    return { status: "waiting", reason: "Waiting for the CI run to finish" };
  }
  if (runs.some((run) => run.attempt > attempts[run.runId])) {
    return await escalate(`The queue re-ran the failed jobs once, and they failed again. ${decision.reason}`);
  }
  for (const { runId, attempt } of runs.filter((run) => !(run.runId in attempts))) {
    try {
      rerun({ repoRoot: store.repoRoot, runId });
    } catch (error) {
      const message = String(error.stderr || error.message).trim();
      // `gh` words GitHub's 403 this way; anything else may be the network, so the next gate pass tries again.
      if (!/cannot be rerun/.test(message) || /rate limit/i.test(message)) throw error;
      return await escalate(`GitHub refused to re-run the failed jobs: ${message.slice(0, 400)}`);
    }
    attempts[runId] = attempt;
    store.transitionTicket(ticket.id, "pr_open", {
      ciRerun: { ...ticket.ciRerun, attempts },
      lastError: `Worker declined the CI failure; the queue re-ran the failed jobs of run ${runId}`,
    });
  }
  return { status: "waiting", reason: "Waiting for the re-run of the failed CI jobs" };
}

/** What a worker thread needs to fix a red CI run on its PR. */
function ciFinding({ decision, pr }) {
  const lines = (decision.failingChecks || []).map((c) => `- ${c.name}${c.url ? `: ${c.url}` : ""}`);
  return {
    source: "ci",
    label: "CI",
    headSha: pr?.headRefOid || null,
    details: [
      `These checks failed on PR #${pr?.number || "unknown"} at \`${String(pr?.headRefOid || "").slice(0, 12)}\`:`,
      ...lines,
      "Read each failed job's log (`gh run view --job <job-id> --log-failed`), find the cause, and fix it with a test where it is a bug.",
      "When the failure does not come from this PR (a flaky test, a broken base branch), change no code for it: say so with the evidence and end your reply with `REVIEW_FIX=DECLINED`. The queue then re-runs the failed jobs.",
    ].join("\n"),
  };
}

/** What a worker thread needs to rebase its branch when the queue's own rebase failed. */
function rebaseFinding({ rebased, baseRef, branch }) {
  const checkFailed = rebased.failedCheck !== "git-rebase" && rebased.failedCheck !== "queue-rebase";
  return {
    source: "rebase",
    label: checkFailed ? `Checks after rebasing onto ${baseRef}` : `Rebase onto ${baseRef}`,
    details: [
      rebased.detail,
      checkFailed
        ? `The queue rebased \`${branch}\` onto \`${baseRef}\` without conflicts, but this check then failed. Rebase the same way, fix the failure, run the checks, then push with \`--force-with-lease\`.`
        : `Fetch, rebase \`${branch}\` onto \`${baseRef}\` and resolve any conflicts so both sides keep their intent. Run the checks, then push with \`--force-with-lease\`.`,
    ].join("\n"),
  };
}

/**
 * Sends findings (from reviewers, a red CI run, or a failed rebase) back to the
 * T3 worker thread that owns the ticket (status `fixing`; the runner dispatches
 * it), sharing one budget of fix rounds. Without a worker thread, or once the
 * rounds are used up, the ticket escalates with its findings kept for
 * `resume --fix`. `rereview` names the reviewers who re-check the next head;
 * CI and rebase findings keep the reviewers still owed a re-review.
 */
async function sendBackToWorker({ store, ticket, issue, config, tracker, findings, rereview = ticket.rereview || [], reason, failedCheck }) {
  const round = (ticket.fixRound || 0) + 1;
  const limit = maxFixRounds(config);
  const usesThread = config.queue?.harness === "t3" && Boolean(ticket.threadId);
  const kept = { reviewFindings: findings, rereview };
  if (usesThread && round <= limit) {
    const updated = store.transitionTicket(ticket.id, "fixing", {
      pid: null,
      fixRound: round,
      ...kept,
      lastError: reason,
      lastFailedCheck: failedCheck,
    });
    return { status: "fixing", ticket: updated };
  }
  ticket = store.transitionTicket(ticket.id, ticket.status, kept);
  return await handleFailure({
    store,
    ticket,
    issue,
    config,
    tracker,
    reason: usesThread ? `Still failing after ${limit} fix round(s): ${reason}` : reason,
    failedCheck,
    // A fresh worker would not know the PR or the findings, so a T3 ticket escalates instead.
    allowRetry: !usesThread,
  });
}

/** Reviewer findings go to the worker thread; reviewers that asked keep their worktree for the re-review. */
async function handleChangesRequested({ store, ticket, issue, config, tracker, reviewResult, deps }) {
  const round = (ticket.fixRound || 0) + 1;
  const usesThread = config.queue?.harness === "t3" && Boolean(ticket.threadId);
  if (!usesThread || round > maxFixRounds(config)) {
    // Escalating: the re-review re-creates a removed worktree after `resume --fix`.
    const removeWorkspace = deps.removeWorktreeAndBranch || removeWorktreeAndBranch;
    for (const c of reviewResult.changesRequested) {
      if (c.worktreePath) removeWorkspace({ repoRoot: store.repoRoot, worktreePath: c.worktreePath });
    }
  }
  return await sendBackToWorker({
    store,
    ticket,
    issue,
    config,
    tracker,
    findings: reviewResult.changesRequested.map(({ label, details }) => ({ source: "review", label, details })),
    rereview: reviewResult.changesRequested.map(({ reviewerIndex, label, threadId, worktreePath }) => ({
      reviewerIndex,
      label,
      threadId,
      worktreePath,
    })),
    reason: reviewResult.reason,
    failedCheck: reviewResult.failedCheck,
  });
}

export async function handleFailure({ store, ticket, issue, config, tracker, reason, failedCheck, allowRetry = true }) {
  const canRetry = allowRetry && ticket.attempt < ticket.maxRetries;
  if (canRetry) {
    const updated = store.transitionTicket(ticket.id, "retrying", {
      pid: null,
      lastError: reason,
      lastFailedCheck: failedCheck || null,
    });
    return { status: "retrying", ticket: updated };
  }

  const updated = store.transitionTicket(ticket.id, "needs_human", {
    pid: null,
    lastError: reason,
    lastFailedCheck: failedCheck || null,
  });

  if (tracker && issue) {
    const comment = formatEscalationComment({ ticket: updated, reason, failedCheck });
    await tracker.markNeedsHuman(issue, {
      readyLabel: config.tracker.labels.ready,
      blockedLabel: config.tracker.labels.blocked,
      comment,
    });
  }
  return { status: "needs_human", ticket: updated };
}
