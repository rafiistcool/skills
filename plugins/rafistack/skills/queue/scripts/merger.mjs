import { execFileSync } from "node:child_process";

import {
  buildReviewPrompt,
  cleanupWorktree,
  parseReviewVerdict,
  removeWorktreeAndBranch,
  spawnWorkerProcess,
} from "./worker.mjs";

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

export function classifyChecks(rollup = []) {
  const failing = [];
  const pending = [];
  let passed = 0;

  for (const item of rollup || []) {
    const name = item.name || item.context || "unnamed-check";
    const conclusion = String(item.conclusion || item.state || "").toUpperCase();
    const status = String(item.status || "").toUpperCase();

    if (FAILING_CONCLUSIONS.has(conclusion)) {
      failing.push(name);
    } else if (PENDING_STATUSES.has(status) || PENDING_STATUSES.has(conclusion) || (!conclusion && status !== "COMPLETED")) {
      pending.push(name);
    } else {
      passed++;
    }
  }

  return { failing, pending, passed };
}

/**
 * Pure Merge-Gate decision function for Levels A, B, and C.
 */
export function evaluateMergeGate({ pr, mergeLevel = "B" }) {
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
      reason: `CI checks failed: ${checks.failing.join(", ")}`,
      failedCheck: checks.failing[0],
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
      reason: `PR branch is ${mergeable === "CONFLICTING" || mergeState === "DIRTY" ? "conflicting" : "behind base"}`,
    };
  }

  if (mergeable === "UNKNOWN" || checks.pending.length > 0) {
    return {
      action: "wait",
      reason:
        checks.pending.length > 0
          ? `Waiting for checks: ${checks.pending.join(", ")}`
          : "Waiting for GitHub mergeability calculation",
    };
  }

  if (mergeLevel === "B" && reviewDecision === "REVIEW_REQUIRED") {
    return {
      action: "wait",
      reason: "Merge Level B: waiting for required review approval",
    };
  }

  return { action: "merge", reason: `Merge Level ${mergeLevel} gates passed` };
}

export function fetchPrStatus({ repoRoot, prRef }) {
  const out = execFileSync(
    "gh",
    [
      "pr",
      "view",
      String(prRef),
      "--json",
      "number,url,state,isDraft,mergeable,mergeStateStatus,reviewDecision,headRefOid,statusCheckRollup",
    ],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(out);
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

export function runRepoVerificationCommands({ worktreePath, config = null, commands = null, changedFiles = null }) {
  const selected = selectVerificationCommands({ config, commands, changedFiles });
  const ran = [];
  for (const item of selected) {
    try {
      execFileSync("sh", ["-c", item.cmd], { cwd: worktreePath, stdio: "pipe", encoding: "utf8" });
      ran.push(item.key);
    } catch (error) {
      const stderr = String(error.stderr || error.stdout || error.message || "").trim().slice(-600);
      return { ok: false, failedCheck: item.key, detail: stderr || `Command "${item.cmd}" failed` };
    }
  }
  return { ok: true, ran };
}

export function rebaseAndPushWorktree({ worktreePath, branch, baseRef, config = null, commands = null }) {
  const remoteBranch = baseRef.startsWith("origin/") ? baseRef.slice("origin/".length) : baseRef;
  execFileSync("git", ["-C", worktreePath, "fetch", "origin", remoteBranch], { stdio: "pipe" });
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

  const changedFiles = getChangedFiles({ worktreePath, baseRef });
  const verify = runRepoVerificationCommands({ worktreePath, config, commands, changedFiles });
  if (!verify.ok) return verify;

  execFileSync("git", ["-C", worktreePath, "push", "--force-with-lease", "origin", branch], { stdio: "pipe" });
  const headSha = execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  return { ok: true, headSha };
}

export function mergePrByHead({ repoRoot, prNumber, headSha }) {
  execFileSync(
    "gh",
    ["pr", "merge", String(prNumber), "--squash", "--match-head-commit", headSha, "--delete-branch"],
    { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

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

  for (let i = 0; i < reviewers.length; i++) {
    const reviewer = reviewers[i];
    const prompt = buildReviewPrompt({ ticket, issue, baseRef, pr, reviewer });
    const logPath = store.reviewLogPath(ticket.id, headSha || "head", i);
    const label = [reviewer.harness, reviewer.model].filter(Boolean).join(":");

    const proc = spawnReviewer({
      harness: reviewer.harness,
      model: reviewer.model || "",
      effort: reviewer.effort || "",
      prompt,
      worktreePath: ticket.worktreePath,
      logPath,
      // A `t3` reviewer gets its own T3 worktree, branched from the ticket branch.
      repoRoot: store.repoRoot,
      baseRef: ticket.branch,
      title: `Review ${ticket.id}${reviewer.role ? ` (${reviewer.role})` : ""}`,
    });

    const outcome = await proc.done;
    const output = proc.readLog();
    if (outcome.waitingForHuman) {
      // Keep the reviewer's worktree so the question can still be answered in T3.
      return {
        ok: false,
        escalate: true,
        failedCheck: `queue-review:${label}`,
        reason: `Reviewer ${label} asked a question instead of giving a verdict${outcome.thread?.link ? `: ${outcome.thread.link}` : ""}`,
      };
    }
    if (outcome.thread?.worktreePath) {
      removeWorkspace({
        repoRoot: store.repoRoot,
        worktreePath: outcome.thread.worktreePath,
        branch: outcome.thread.branch,
      });
    }
    if (outcome.spawnError || outcome.exitCode !== 0) {
      return {
        ok: false,
        failedCheck: `queue-review:${label}`,
        reason: outcome.spawnError
          ? `Reviewer ${label} failed to start: ${outcome.spawnError}`
          : `Reviewer ${label} exited with code ${outcome.exitCode}${outcome.thread?.error ? `: ${outcome.thread.error}` : ""}`,
      };
    }

    const parsed = parseReviewVerdict(output);
    if (parsed.verdict !== "APPROVE") {
      return {
        ok: false,
        failedCheck: `queue-review:${label}`,
        reason:
          parsed.verdict === "CHANGES_REQUESTED"
            ? `Reviewer ${label} requested changes: ${parsed.summary}`
            : `Reviewer ${label} did not emit REVIEW_VERDICT=APPROVE: ${parsed.summary}`,
      };
    }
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

export async function processPrSerial({
  store,
  ticket,
  issue,
  config,
  baseRef,
  tracker,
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
  const reviewGate = deps.runQueueReviewGate || runQueueReviewGate;

  try {
    const mergeLevel = config.queue?.defaultMergeLevel || "B";
    const prRef = ticket.prNumber || ticket.prUrl;
    const pr = getPr({ repoRoot: store.repoRoot, prRef });
    const decision = evaluateMergeGate({ pr, mergeLevel });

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
      store.transitionTicket(ticket.id, "merging", { headSha: pr.headRefOid || ticket.headSha });
      const rebased = rebase({
        worktreePath: ticket.worktreePath,
        branch: ticket.branch,
        baseRef,
        config,
        commands: config.commands,
      });
      if (!rebased.ok) {
        return await handleFailure({
          store,
          ticket: store.readTicket(ticket.id),
          issue,
          config,
          tracker,
          reason: rebased.detail,
          failedCheck: rebased.failedCheck,
        });
      }
      // Return to pr_open so CI and review gate run on the freshly rebased head SHA before merging.
      const updated = store.transitionTicket(ticket.id, "pr_open", {
        headSha: rebased.headSha,
        reviewedHeadSha: null,
        lastError: null,
        lastFailedCheck: null,
      });
      return { status: "rebased", ticket: updated };
    }

    if (decision.action === "merge") {
      if (mergeLevel === "B") {
        const reviewResult = await reviewGate({ store, ticket, issue, pr, baseRef, config, deps });
        if (!reviewResult.ok) {
          return await handleFailure({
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
        }
        if (reviewResult.reviewedHeadSha) {
          ticket = store.transitionTicket(ticket.id, "pr_open", {
            reviewedHeadSha: reviewResult.reviewedHeadSha,
          });
        }
      }

      store.transitionTicket(ticket.id, "merging", {
        prUrl: pr.url || ticket.prUrl,
        prNumber: pr.number || ticket.prNumber,
        headSha: pr.headRefOid,
      });
      try {
        doMerge({ repoRoot: store.repoRoot, prNumber: pr.number, headSha: pr.headRefOid });
      } catch (error) {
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
