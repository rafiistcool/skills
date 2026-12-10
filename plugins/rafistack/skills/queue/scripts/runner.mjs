import { handleFailure, processPrSerial } from "./merger.mjs";
import { selectFrontier } from "./scheduler.mjs";
import { IN_FLIGHT_STATUSES, ticketBranchName } from "./state.mjs";
import {
  buildWorkerPrompt,
  detectDefaultBranch,
  extractPrUrl,
  lookupPrByBranch,
  parsePrNumber,
  prepareWorktree,
  resolveBaseRef,
  resolveEffectiveBaseBranch,
  spawnWorkerProcess,
} from "./worker.mjs";

export function buildStatusReport({ store, config }) {
  const meta = store.readMeta();
  const tickets = store.listTickets();

  const grouped = {
    running: [],
    retrying: [],
    pr_open: [],
    ready_for_human: [],
    merging: [],
    merged: [],
    needs_human: [],
    queued: [],
  };

  const activeSpecs = new Set();
  for (const t of tickets) {
    (grouped[t.status] || grouped.queued).push(t);
    if (IN_FLIGHT_STATUSES.has(t.status)) {
      activeSpecs.add(t.specId || `standalone:${t.id}`);
    }
  }

  return {
    repoRoot: store.repoRoot,
    stateDir: store.stateDir,
    paused: Boolean(meta.paused),
    limits: {
      maxConcurrentSpecs: config.queue.maxConcurrentSpecs,
      maxConcurrentTickets: config.queue.maxConcurrentTickets,
    },
    mergeLevel: config.queue.defaultMergeLevel,
    baseBranch: config.queue.baseBranch || "auto",
    harness: config.queue.harness,
    model: config.queue.model || "default",
    effort: config.queue.effort || "default",
    review: config.queue.review || { mode: "none", reviewers: [] },
    tracker: config.tracker.provider,
    activeSpecs: [...activeSpecs],
    counts: {
      running: grouped.running.length,
      retrying: grouped.retrying.length,
      prOpen: grouped.pr_open.length,
      readyForHuman: grouped.ready_for_human.length,
      merging: grouped.merging.length,
      merged: grouped.merged.length,
      needsHuman: grouped.needs_human.length,
    },
    tickets: grouped,
  };
}

export function formatMorningBrief(report) {
  const runtimeLabel = [report.harness, report.model && report.model !== "default" ? report.model : null]
    .filter(Boolean)
    .join(":");
  const reviewLabel =
    report.review?.mode && report.review.mode !== "none" && report.review.reviewers?.length
      ? `${report.review.mode}(${report.review.reviewers.map((r) => [r.harness, r.model].filter(Boolean).join(":")).join(",")})`
      : "off";
  const lines = [
    `rafistack queue (${report.repoRoot})`,
    `State: ${report.paused ? "PAUSED" : "ACTIVE"} | Base: ${report.baseBranch || "auto"} | Merge level: ${report.mergeLevel} | Worker: ${runtimeLabel} | Review gate: ${reviewLabel} | Limits: ${report.limits.maxConcurrentSpecs} spec(s), ${report.limits.maxConcurrentTickets} ticket(s)`,
    `Active specs: ${report.activeSpecs.length ? report.activeSpecs.join(", ") : "none"}`,
    `Counts: merged=${report.counts.merged}, ready_for_human=${report.counts.readyForHuman}, pr_open=${report.counts.prOpen}, running=${report.counts.running}, retrying=${report.counts.retrying}, needs_human=${report.counts.needsHuman}`,
  ];

  if (report.tickets.merged.length) {
    lines.push("", "Merged PRs:");
    for (const t of report.tickets.merged) {
      lines.push(`- ${t.id}: ${t.title}${t.prUrl ? ` (${t.prUrl})` : ""}`);
    }
  }

  if (report.tickets.ready_for_human.length) {
    lines.push("", "Ready for manual merge (Level A):");
    for (const t of report.tickets.ready_for_human) {
      lines.push(`- ${t.id}: ${t.title}${t.prUrl ? ` (${t.prUrl})` : ""}`);
    }
  }

  if (report.tickets.needs_human.length) {
    lines.push("", "Escalated (needs-human):");
    for (const t of report.tickets.needs_human) {
      const check = t.lastFailedCheck ? ` [${t.lastFailedCheck}]` : "";
      lines.push(`- ${t.id}: ${t.title}${check} - ${t.lastError || "see log"}`);
      if (t.prUrl) lines.push(`  PR: ${t.prUrl}`);
      if (t.logPath) lines.push(`  Log: ${t.logPath}`);
    }
  }

  const active = [...report.tickets.running, ...report.tickets.pr_open, ...report.tickets.merging, ...report.tickets.retrying];
  if (active.length) {
    lines.push("", "In flight:");
    for (const t of active) {
      lines.push(`- ${t.id} [${t.status}, attempt ${t.attempt}/${t.maxRetries}]: ${t.title}`);
    }
  }

  return lines.join("\n");
}

export async function runSingleWorker({
  store,
  issue,
  config,
  baseBranch = "",
  baseRef,
  tracker,
  maxRetries = 2,
  deps = {},
}) {
  const prep = deps.prepareWorktree || prepareWorktree;
  const spawnWorker = deps.spawnWorkerProcess || spawnWorkerProcess;
  const findPr = deps.lookupPrByBranch || lookupPrByBranch;

  let ticket = store.readTicket(issue.id);
  if (!ticket) {
    ticket = store.createTicket({
      id: issue.id,
      specId: issue.specId,
      title: issue.title,
      url: issue.url,
      maxRetries,
      branch: ticketBranchName(issue, config?.queue?.branch),
    });
  }

  const attempt = ticket.attempt + 1;
  const logPath = store.logPath(issue.id, attempt);
  const previousError = ticket.lastError;

  try {
    prep({
      repoRoot: store.repoRoot,
      worktreePath: ticket.worktreePath,
      branch: ticket.branch,
      baseRef,
    });
  } catch (error) {
    ticket = store.transitionTicket(ticket.id, "running", {
      attempt,
      logPath,
      startedAt: ticket.startedAt || new Date().toISOString(),
    });
    return await handleFailure({
      store,
      ticket,
      issue,
      config,
      tracker,
      reason: `Failed to prepare worktree: ${String(error.stderr || error.message).trim().slice(0, 400)}`,
      failedCheck: "git-worktree",
    });
  }

  const prompt = buildWorkerPrompt({
    issue,
    branch: ticket.branch,
    baseBranch,
    worktreePath: ticket.worktreePath,
    config,
    attempt,
    previousError,
  });

  const proc = spawnWorker({
    harness: config.queue.harness,
    model: config.queue.model || "",
    effort: config.queue.effort || "",
    prompt,
    worktreePath: ticket.worktreePath,
    logPath,
  });

  ticket = store.transitionTicket(ticket.id, "running", {
    attempt,
    pid: proc.pid ?? null,
    logPath,
    startedAt: ticket.startedAt || new Date().toISOString(),
  });

  const outcome = await proc.done;
  const logText = proc.readLog();

  if (outcome.spawnError || outcome.exitCode !== 0) {
    return await handleFailure({
      store,
      ticket: store.readTicket(ticket.id),
      issue,
      config,
      tracker,
      reason: outcome.spawnError
        ? `Worker failed to start: ${outcome.spawnError}`
        : `Worker exited with code ${outcome.exitCode}${outcome.signal ? ` (signal ${outcome.signal})` : ""}`,
      failedCheck: "worker-exit",
    });
  }

  let prUrl = extractPrUrl(logText);
  let prNumber = parsePrNumber(prUrl);
  let headSha = null;

  if (!prUrl) {
    const found = findPr({ repoRoot: store.repoRoot, branch: ticket.branch });
    if (found) {
      prUrl = found.url;
      prNumber = found.number;
      headSha = found.headRefOid || null;
    }
  }

  if (!prUrl) {
    return await handleFailure({
      store,
      ticket: store.readTicket(ticket.id),
      issue,
      config,
      tracker,
      reason: "Worker exited 0 but no ready PR URL was found in output or on GitHub",
      failedCheck: "pr-missing",
    });
  }

  const updated = store.transitionTicket(ticket.id, "pr_open", {
    pid: null,
    prUrl,
    prNumber,
    headSha,
    lastError: null,
    lastFailedCheck: null,
  });
  return { status: "pr_open", ticket: updated };
}

/**
 * Runs one full queue cycle:
 * 1. Reconciles any crashed worker processes.
 * 2. Processes existing open PRs serially through the merge gate.
 * 3. If not paused, selects the runnable frontier respecting spec & ticket limits
 *    and executes selected workers in parallel (up to maxConcurrentTickets).
 * 4. Runs the serial merge gate again for PRs opened in this cycle.
 */
export async function tickOnce({
  store,
  tracker,
  config,
  dryRun = false,
  maxRetries = 2,
  deps = {},
}) {
  const recovered = store.reconcileStaleRuns();
  const meta = store.readMeta();
  const issues = await tracker.fetchIssues();
  const issueById = new Map(issues.map((i) => [i.id, i]));

  const defaultBranch = resolveEffectiveBaseBranch(
    store.repoRoot,
    config,
    deps.detectDefaultBranch || detectDefaultBranch,
  );
  const baseRef = dryRun ? defaultBranch : (deps.resolveBaseRef || resolveBaseRef)(store.repoRoot, defaultBranch);

  const mergeResults = [];
  if (!dryRun) {
    const openPrTickets = store
      .listTickets()
      .filter((t) => t.status === "pr_open")
      .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
    for (const ticket of openPrTickets) {
      const res = await processPrSerial({
        store,
        ticket,
        issue: issueById.get(ticket.id) || null,
        config,
        baseRef,
        tracker,
        deps,
      });
      mergeResults.push({ id: ticket.id, ...res });
    }
  }

  const frontier = selectFrontier({
    issues,
    ticketRecords: store.listTickets(),
    limits: {
      maxConcurrentSpecs: config.queue.maxConcurrentSpecs,
      maxConcurrentTickets: config.queue.maxConcurrentTickets,
    },
    readyLabel: config.tracker.labels.ready,
    blockedLabel: config.tracker.labels.blocked,
  });

  if (dryRun || meta.paused) {
    return {
      paused: Boolean(meta.paused),
      dryRun,
      recovered,
      frontier,
      workerResults: [],
      mergeResults,
    };
  }

  // Launch selected workers concurrently (each owns an isolated worktree, branch, and ticket file).
  const workerResults = await Promise.all(
    frontier.selected.map(async (issue) => {
      const res = await runSingleWorker({
        store,
        issue,
        config,
        baseBranch: defaultBranch,
        baseRef,
        tracker,
        maxRetries,
        deps,
      });
      return { id: issue.id, ...res };
    }),
  );

  // Serially integrate any PRs opened by workers in this cycle.
  const newlyOpen = store
    .listTickets()
    .filter((t) => t.status === "pr_open")
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

  for (const ticket of newlyOpen) {
    const res = await processPrSerial({
      store,
      ticket,
      issue: issueById.get(ticket.id) || null,
      config,
      baseRef,
      tracker,
      deps,
    });
    mergeResults.push({ id: ticket.id, ...res });
  }

  return {
    paused: false,
    dryRun: false,
    recovered,
    frontier,
    workerResults,
    mergeResults,
  };
}
