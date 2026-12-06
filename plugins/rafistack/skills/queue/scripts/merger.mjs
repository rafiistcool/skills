import { execFileSync } from "node:child_process";

import { cleanupWorktree } from "./worker.mjs";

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

export function runRepoVerificationCommands({ worktreePath, commands = {} }) {
  const ordered = ["lint", "typecheck", "testFast", "test", "build"];
  const ran = [];
  for (const key of ordered) {
    const cmd = commands[key];
    if (typeof cmd !== "string" || !cmd.trim()) continue;
    try {
      execFileSync("sh", ["-c", cmd], { cwd: worktreePath, stdio: "pipe", encoding: "utf8" });
      ran.push(key);
    } catch (error) {
      const stderr = String(error.stderr || error.stdout || error.message || "").trim().slice(-600);
      return { ok: false, failedCheck: `commands.${key}`, detail: stderr || `Command "${cmd}" failed` };
    }
  }
  return { ok: true, ran };
}

export function rebaseAndPushWorktree({ worktreePath, branch, baseRef, commands }) {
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

  const verify = runRepoVerificationCommands({ worktreePath, commands });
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
      // Return to pr_open so CI runs on the freshly rebased head SHA before merging.
      const updated = store.transitionTicket(ticket.id, "pr_open", {
        headSha: rebased.headSha,
        lastError: null,
        lastFailedCheck: null,
      });
      return { status: "rebased", ticket: updated };
    }

    if (decision.action === "merge") {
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
        prNumber: pr.number,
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

export async function handleFailure({ store, ticket, issue, config, tracker, reason, failedCheck }) {
  const canRetry = ticket.attempt < ticket.maxRetries;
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
