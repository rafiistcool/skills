import { fetchPrStatus, handleFailure, maxFixRounds, processPr, processPrSerial, reviewReadyPr } from "./merger.mjs";
import { selectFrontier } from "./scheduler.mjs";
import { IN_FLIGHT_STATUSES, ticketBranchName } from "./state.mjs";
import { runMergeTrain, trainConfig } from "./train.mjs";
import {
  buildReviewFixPrompt,
  buildWorkerPrompt,
  declinedReviewFix,
  detectDefaultBranch,
  hasPrUrlTag,
  extractPrUrl,
  findWorktreeForBranch,
  lookupPrByBranch,
  parsePrNumber,
  prepareWorktree,
  readT3Thread,
  removeWorktreeAndBranch,
  resolveBaseRef,
  resolveEffectiveBaseBranch,
  settleWorker,
  spawnWorkerProcess,
} from "./worker.mjs";

/** The loop that `start` recorded, if its process still runs. */
export function runningLoop(meta) {
  const loop = meta?.loop;
  if (!loop?.pid || !loop.queue) return null;
  try {
    process.kill(loop.pid, 0);
    return loop;
  } catch (error) {
    return error?.code === "EPERM" ? loop : null;
  }
}

/**
 * While a loop runs, the report shows the settings it runs with, flags
 * included, not the ones toolkit.json would give a new loop.
 */
export function buildStatusReport({ store, config: configured }) {
  const meta = store.readMeta();
  const loop = runningLoop(meta);
  const config = loop ? { ...configured, queue: loop.queue } : configured;
  const tickets = store.listTickets();

  const grouped = {
    running: [],
    waiting: [],
    retrying: [],
    pr_open: [],
    fixing: [],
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
    loop: loop ? { pid: loop.pid, startedAt: loop.startedAt } : null,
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
    maxFixRounds: maxFixRounds(config),
    tracker: config.tracker.provider,
    activeSpecs: [...activeSpecs],
    train: store.readTrain(),
    counts: {
      running: grouped.running.length,
      waiting: grouped.waiting.length,
      retrying: grouped.retrying.length,
      prOpen: grouped.pr_open.length,
      fixing: grouped.fixing.length,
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
    report.loop
      ? `Loop: running (pid ${report.loop.pid}, since ${report.loop.startedAt}); settings are the loop's own`
      : "Loop: not running; settings are the ones a new loop would use",
    `Active specs: ${report.activeSpecs.length ? report.activeSpecs.join(", ") : "none"}`,
    `Counts: merged=${report.counts.merged}, ready_for_human=${report.counts.readyForHuman}, pr_open=${report.counts.prOpen}, merging=${report.counts.merging}, fixing=${report.counts.fixing}, running=${report.counts.running}, waiting=${report.counts.waiting}, retrying=${report.counts.retrying}, needs_human=${report.counts.needsHuman}`,
  ];

  if (report.train) {
    lines.push(`Merge train: ${report.train.members.map((m) => `#${m.number}`).join(", ")} in ${report.train.url}`);
  }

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

  if (report.tickets.waiting.length) {
    lines.push("", "Waiting on T3 threads (the queue picks the result up once the thread reports it):");
    for (const t of report.tickets.waiting) {
      const why =
        t.lastFailedCheck === "worker-unfinished"
          ? "still working, no PR_URL yet"
          : t.lastFailedCheck === "worker-process"
            ? "still working, picked up after a queue restart"
            : t.lastFailedCheck === "worker-cli-exit"
              ? "still working, the T3 CLI stopped waiting on it"
              : "waiting for your answer";
      lines.push(`- ${t.id} [${why}]: ${t.title}`);
      if (t.threadLink) lines.push(`  T3 thread: ${t.threadLink}`);
    }
  }

  if (report.tickets.needs_human.length) {
    lines.push("", "Escalated (needs-human):");
    for (const t of report.tickets.needs_human) {
      const check = t.lastFailedCheck ? ` [${t.lastFailedCheck}]` : "";
      lines.push(`- ${t.id}: ${t.title}${check} - ${t.lastError || "see log"}`);
      if (t.prUrl) lines.push(`  PR: ${t.prUrl}`);
      if (t.threadLink) lines.push(`  T3 thread: ${t.threadLink}`);
      if (t.logPath) lines.push(`  Log: ${t.logPath}`);
    }
  }

  const active = [
    ...report.tickets.running,
    ...report.tickets.pr_open,
    ...report.tickets.fixing,
    ...report.tickets.merging,
    ...report.tickets.retrying,
  ];
  if (active.length) {
    lines.push("", "In flight:");
    for (const t of active) {
      const fix = t.fixRound ? `, fix round ${t.fixRound}/${report.maxFixRounds}` : "";
      lines.push(`- ${t.id} [${t.status}, attempt ${t.attempt}/${t.maxRetries}${fix}]: ${t.title}`);
      if (t.threadLink) lines.push(`  T3 thread: ${t.threadLink}`);
      // A merge gate or job that failed leaves its error here, not only in the loop log.
      if (t.lastError) lines.push(`  Last error: ${String(t.lastError).split("\n")[0].slice(0, 300)}`);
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
  const releaseBranch = deps.removeWorktreeAndBranch || removeWorktreeAndBranch;
  const spawnWorker = deps.spawnWorkerProcess || spawnWorkerProcess;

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
  // On the `t3` harness T3 creates the worktree, so the queue only frees the
  // ticket branch and the previous attempt's worktree.
  const usesT3 = config.queue.harness === "t3";

  try {
    if (usesT3) {
      releaseBranch({ repoRoot: store.repoRoot, worktreePath: ticket.worktreePath, branch: ticket.branch });
    } else {
      prep({
        repoRoot: store.repoRoot,
        worktreePath: ticket.worktreePath,
        branch: ticket.branch,
        baseRef,
      });
    }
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
    worktreePath: usesT3 ? null : ticket.worktreePath,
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
    repoRoot: store.repoRoot,
    baseRef,
    branch: ticket.branch,
    title: `${issue.id}: ${issue.title}`,
  });

  ticket = store.transitionTicket(ticket.id, "running", {
    attempt,
    pid: proc.pid ?? null,
    logPath,
    startedAt: ticket.startedAt || new Date().toISOString(),
    fixRound: 0,
    reviewFindings: null,
    rereview: [],
    threadId: null,
    threadLink: null,
  });
  // The status is a courtesy for people watching the tracker; a tracker error must not stop the worker.
  tracker?.markStarted?.(issue).catch((error) => {
    console.error(`[${new Date().toISOString()}] could not mark ${issue.id} started: ${error.message}`);
  });
  proc.threadStarted?.then((found) => {
    const current = store.readTicket(issue.id);
    if (found && current?.status === "running" && current.attempt === attempt && !current.threadId) {
      store.transitionTicket(issue.id, "running", { threadId: found.threadId, threadLink: found.link });
    }
  });

  const { outcome, readReply } = await settleWorker({ proc, harness: config.queue.harness, repoRoot: store.repoRoot, deps });
  const logText = readReply();
  const thread = outcome.thread || null;

  if (usesT3) {
    ticket = store.transitionTicket(ticket.id, "running", {
      threadId: thread?.id || null,
      threadLink: thread?.link || null,
    });
  }

  if (outcome.waitingForHuman) {
    const waiting = store.transitionTicket(ticket.id, "waiting", {
      pid: null,
      lastError: `Worker thread is waiting for your answer${thread?.link ? `: ${thread.link}` : ""}`,
      lastFailedCheck: "worker-waiting",
    });
    return { status: "waiting", ticket: waiting };
  }

  if (outcome.threadOpen) {
    return { status: "waiting", ticket: pollOpenThread({ store, ticketId: ticket.id, outcome, what: `attempt ${attempt}` }) };
  }

  if (outcome.spawnError || outcome.exitCode !== 0) {
    const threadError = thread?.error ? `: ${thread.error}` : "";
    return await handleFailure({
      store,
      ticket: store.readTicket(ticket.id),
      issue,
      config,
      tracker,
      reason: outcome.spawnError
        ? `Worker failed to start: ${outcome.spawnError}`
        : `Worker exited with code ${outcome.exitCode}${outcome.signal ? ` (signal ${outcome.signal})` : ""}${threadError}`,
      failedCheck: "worker-exit",
    });
  }

  return await recordWorkerReply({ store, ticketId: ticket.id, issue, config, tracker, replyText: logText, thread, deps });
}

/**
 * The T3 CLI that waited on a worker or fix round exited while its thread
 * still works. The ticket waits for the thread poller, so no second attempt
 * starts beside the thread and its branch stays as it is.
 */
function pollOpenThread({ store, ticketId, outcome, what }) {
  const { id, link } = outcome.thread;
  const signal = outcome.signal ? ` (signal ${outcome.signal})` : "";
  return store.transitionTicket(ticketId, "waiting", {
    pid: null,
    threadId: id,
    threadLink: link || store.readTicket(ticketId).threadLink || null,
    lastError: `The T3 CLI waiting on ${what} exited with code ${outcome.exitCode}${signal}, but its thread is still open; polling it${link ? `: ${link}` : ""}`,
    lastFailedCheck: "worker-cli-exit",
  });
}

/**
 * Moves a finished worker's ticket to `pr_open`, or fails it when no PR exists.
 * Every path that sees a worker finish (its process, a fix round, the thread
 * poller after a restart) ends here, so here a `t3` ticket learns the worktree
 * T3 made for it: the merge gate rebases and pushes in it.
 */
async function recordWorkerReply({ store, ticketId, issue, config, tracker, replyText, thread = null, deps = {} }) {
  const findPr = deps.lookupPrByBranch || lookupPrByBranch;
  const ticket = store.readTicket(ticketId);
  if (declinedReviewFix(replyText)) {
    const declined = `Worker declined the findings of fix round ${ticket.fixRound}: ${String(replyText).trim().slice(-600)}`;
    const ciHead = ticket.reviewFindings?.find((f) => f.source === "ci")?.headSha;
    const getPr = deps.fetchPrStatus || fetchPrStatus;
    if (ciHead && getPr({ repoRoot: store.repoRoot, prRef: ticket.prNumber || ticket.prUrl }).headRefOid === ciHead) {
      const updated = store.transitionTicket(ticket.id, "pr_open", {
        pid: null,
        ciRerun: { headSha: ciHead, declined, attempts: {} },
        lastError: "Worker declined the CI failure; the queue re-runs the failed jobs once the CI run is complete",
        lastFailedCheck: "review-fix-declined",
      });
      return { status: "pr_open", ticket: updated };
    }
    return await handleFailure({
      store,
      ticket,
      issue,
      config,
      tracker,
      reason: declined,
      failedCheck: "review-fix-declined",
      allowRetry: false,
    });
  }
  // A T3 thread lives on after a turn. A reply without the PR_URL line means the
  // worker ended a turn mid-work (for example while tests ran in the background),
  // so the queue keeps polling the thread instead of judging an unpushed branch.
  if (config.queue?.harness === "t3" && ticket.threadId && !hasPrUrlTag(replyText)) {
    const waiting = store.transitionTicket(ticket.id, "waiting", {
      pid: null,
      lastError: `Worker thread ended a turn without PR_URL; polling it until it reports one${ticket.threadLink ? `: ${ticket.threadLink}` : ""}`,
      lastFailedCheck: "worker-unfinished",
    });
    return { status: "waiting", ticket: waiting };
  }
  let prUrl = extractPrUrl(replyText);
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
      reason: "Worker finished but no ready PR URL was found in output or on GitHub",
      failedCheck: "pr-missing",
    });
  }

  const findWorktree = deps.findWorktreeForBranch || findWorktreeForBranch;
  const worktreePath =
    config.queue?.harness === "t3"
      ? thread?.worktreePath || findWorktree({ repoRoot: store.repoRoot, branch: ticket.branch })
      : null;
  const updated = store.transitionTicket(ticket.id, "pr_open", {
    ...(worktreePath ? { worktreePath } : {}),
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
 * Sends a `fixing` ticket's findings (review, CI or rebase) to the T3 worker thread that owns
 * it. The thread fixes them on the same branch and pushes; the ticket returns
 * to `pr_open`, and the next merge gate re-runs the reviewers that asked.
 */
export async function runReviewFix({ store, ticket, issue, config, tracker, deps = {} }) {
  const spawnWorker = deps.spawnWorkerProcess || spawnWorkerProcess;
  const logPath = store.logPath(ticket.id, `${ticket.attempt}-fix-${ticket.fixRound}`);
  const prompt = buildReviewFixPrompt({
    ticket,
    pr: { number: ticket.prNumber, url: ticket.prUrl },
    findings: ticket.reviewFindings || [],
    round: ticket.fixRound,
    maxRounds: maxFixRounds(config),
  });

  const proc = spawnWorker({
    harness: "t3",
    prompt,
    worktreePath: ticket.worktreePath,
    logPath,
    repoRoot: store.repoRoot,
    threadId: ticket.threadId,
  });
  store.transitionTicket(ticket.id, "fixing", { pid: proc.pid ?? null, logPath });

  const { outcome, readReply } = await settleWorker({ proc, harness: "t3", repoRoot: store.repoRoot, threadId: ticket.threadId, deps });
  const reply = readReply();

  if (outcome.waitingForHuman) {
    const waiting = store.transitionTicket(ticket.id, "waiting", {
      pid: null,
      lastError: `Worker thread is waiting for your answer in fix round ${ticket.fixRound}${ticket.threadLink ? `: ${ticket.threadLink}` : ""}`,
      lastFailedCheck: "worker-waiting",
    });
    return { status: "waiting", ticket: waiting };
  }
  if (outcome.threadOpen) {
    return { status: "waiting", ticket: pollOpenThread({ store, ticketId: ticket.id, outcome, what: `fix round ${ticket.fixRound}` }) };
  }
  if (outcome.spawnError || outcome.exitCode !== 0) {
    const threadError = outcome.thread?.error ? `: ${outcome.thread.error}` : "";
    return await handleFailure({
      store,
      ticket: store.readTicket(ticket.id),
      issue,
      config,
      tracker,
      reason: outcome.spawnError
        ? `Fix round ${ticket.fixRound} failed to start: ${outcome.spawnError}`
        : `Fix round ${ticket.fixRound} ended with code ${outcome.exitCode}${threadError}`,
      failedCheck: "review-fix",
      allowRetry: false,
    });
  }
  return await recordWorkerReply({ store, ticketId: ticket.id, issue, config, tracker, replyText: reply, thread: outcome.thread, deps });
}

/**
 * Sends an escalated ticket's stored findings back to its T3 worker
 * thread (`resume --fix`), with a fresh budget of fix rounds. Throws when the
 * ticket has no worker thread or no findings to send.
 */
export function resumeFixLoop({ store, ticketId, config }) {
  const ticket = store.readTicket(ticketId);
  if (!ticket) throw new Error(`Ticket "${ticketId}" not found in queue state`);
  if (ticket.status !== "needs_human") {
    throw new Error(`Ticket ${ticketId} is ${ticket.status}; --fix only resumes a needs_human ticket`);
  }
  if (config.queue?.harness !== "t3" || !ticket.threadId) {
    throw new Error(`Ticket ${ticketId} has no T3 worker thread to send findings to; use --retry for a fresh worker`);
  }
  if (!ticket.prNumber && !ticket.prUrl) throw new Error(`Ticket ${ticketId} has no PR to fix`);
  if (!ticket.reviewFindings?.length) {
    throw new Error(`Ticket ${ticketId} has no stored findings (it escalated for: ${ticket.lastFailedCheck || "unknown"})`);
  }
  return store.transitionTicket(ticketId, "fixing", { pid: null, fixRound: 1, ciRerun: null, lastError: null, lastFailedCheck: null });
}

/**
 * Polls every `waiting` ticket's T3 thread. Once the human has answered and the
 * thread has finished, its last reply is handled like a worker's final output.
 */
// Statuses in which a T3 thread may still finish. Anything else besides
// `completed` (failed, stopped, missing) ends the attempt. A null status means
// T3 could not be asked this cycle, so the queue checks again next cycle.
const THREAD_STILL_OPEN = new Set(["waiting", "running"]);

async function reconcileWaitingThreads({ store, issueById, config, tracker, deps }) {
  const readThread = deps.readT3Thread || readT3Thread;
  const results = [];
  for (const ticket of store.listTickets().filter((t) => t.status === "waiting")) {
    const thread = readThread({ threadId: ticket.threadId, repoRoot: store.repoRoot });
    const issue = issueById.get(ticket.id) || null;
    if (thread.status === "completed") {
      const res = await recordWorkerReply({ store, ticketId: ticket.id, issue, config, tracker, replyText: thread.reply, thread, deps });
      results.push({ id: ticket.id, ...res });
    } else if (thread.status && !THREAD_STILL_OPEN.has(thread.status)) {
      const res = await handleFailure({
        store,
        ticket,
        issue,
        config,
        tracker,
        reason: `Worker thread ${thread.status} after waiting for an answer${ticket.threadLink ? `: ${ticket.threadLink}` : ""}`,
        failedCheck: "worker-exit",
      });
      results.push({ id: ticket.id, ...res });
    }
  }
  return results;
}

/**
 * Work a `queue start` loop has dispatched but not yet seen finish: workers,
 * reviews, review fix rounds and merge gates, keyed by ticket id. Merge gates run one
 * after another on `mergeChain`, so a cycle never waits for a slow worker or
 * reviewer, and two merges never overlap.
 */
export function createJobs() {
  return { running: new Map(), mergeChain: Promise.resolve(), train: null, errors: [] };
}

/** Waits for every dispatched job; the loop calls it before it exits. */
export async function settleJobs(jobs) {
  while (jobs.running.size > 0) {
    await Promise.allSettled([...jobs.running.values()]);
  }
}

function dispatch(jobs, store, id, run) {
  const job = Promise.resolve()
    .then(run)
    .catch((error) => {
      jobs.errors.push({ id, error: String(error?.stack || error) });
      try {
        recordJobError(store, id, error);
      } catch {
        // The loop log above still has the error.
      }
    })
    .finally(() => jobs.running.delete(id));
  jobs.running.set(id, job);
  return job;
}

/**
 * Puts a failed job's error on its ticket, where `brief` shows it. The merge
 * gate only takes `pr_open` tickets, so a gate that failed in `merging` hands
 * its ticket back.
 */
function recordJobError(store, id, error) {
  const ticket = store.readTicket(id);
  if (!ticket) return;
  const message = (String(error?.stderr || "").trim() || String(error?.message || error)).split("\n")[0].slice(0, 400);
  store.transitionTicket(id, ticket.status === "merging" ? "pr_open" : ticket.status, {
    lastError: `Queue job failed: ${message}`,
    lastFailedCheck: "queue-job",
  });
}

/** The merge train's key among the running jobs, which are otherwise keyed by ticket id. */
const TRAIN_JOB = "merge-train";

/** Runs a merge gate after the ones before it. */
function chainMerge(jobs, run) {
  const job = jobs.mergeChain.then(run);
  jobs.mergeChain = job.catch(() => {});
  return job;
}

const byAge = (a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || ""));

/**
 * Runs one full queue cycle:/**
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
  jobs = null,
}) {
  if (jobs && !dryRun) {
    return dispatchCycle({ store, tracker, config, maxRetries, deps, jobs });
  }
  // A dry run (`plan`) may run beside a live loop, so it changes no ticket.
  const recovered = dryRun ? [] : store.reconcileStaleRuns();
  const meta = store.readMeta();
  const issues = await tracker.fetchIssues();
  const issueById = new Map(issues.map((i) => [i.id, i]));
  const answered = dryRun ? [] : await reconcileWaitingThreads({ store, issueById, config, tracker, deps });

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
      .sort(byAge);
    const train = await runMergeTrain({ store, config, baseRef, tracker, issueById, deps });
    for (const { id } of openPrTickets) {
      const ticket = store.readTicket(id);
      if (ticket.status !== "pr_open") continue;
      const res = await processPr({ store, ticket, issue: issueById.get(ticket.id) || null, config, baseRef, tracker, train, deps });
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
      answered,
      frontier,
      workerResults: [],
      mergeResults,
    };
  }

  // Fix rounds go to the worker threads that own their tickets, alongside new workers.
  const fixResults = store
    .listTickets()
    .filter((t) => t.status === "fixing" && !t.pid)
    .map(async (ticket) => {
      const res = await runReviewFix({ store, ticket, issue: issueById.get(ticket.id) || null, config, tracker, deps });
      return { id: ticket.id, fix: true, ...res };
    });

  // Launch selected workers concurrently (each owns an isolated worktree, branch, and ticket file).
  const workerResults = await Promise.all([
    ...fixResults,
    ...frontier.selected.map(async (issue) => {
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
  ]);

  // Serially integrate any PRs opened by workers in this cycle.
  const newlyOpen = store
    .listTickets()
    .filter((t) => t.status === "pr_open")
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

  for (const ticket of newlyOpen) {
    const res = await processPr({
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
    answered,
    frontier,
    workerResults,
    mergeResults,
  };
}

/**
 * One cycle of a `queue start` loop: dispatches merge gates, fix rounds and
 * workers into `jobs` and returns without waiting for them. Each job records
 * its result on its ticket; the next cycle sees it.
 */
async function dispatchCycle({ store, tracker, config, maxRetries, deps, jobs }) {
  const recovered = store.reconcileStaleRuns({ owned: new Set(jobs.running.keys()) });
  const meta = store.readMeta();
  const issues = await tracker.fetchIssues();
  const issueById = new Map(issues.map((i) => [i.id, i]));
  const answered = await reconcileWaitingThreads({ store, issueById, config, tracker, deps });

  const defaultBranch = resolveEffectiveBaseBranch(
    store.repoRoot,
    config,
    deps.detectDefaultBranch || detectDefaultBranch,
  );
  const baseRef = (deps.resolveBaseRef || resolveBaseRef)(store.repoRoot, defaultBranch);
  const idle = (t) => !jobs.running.has(t.id);

  // First in the chain, so that the gates of this cycle know which train is on its way.
  const openTrain = store.readTrain();
  const hasOpenPrs = store.listTickets().some((t) => t.status === "pr_open");
  if (openTrain || (trainConfig(config) && hasOpenPrs)) {
    jobs.train ??= { active: Boolean(openTrain), solo: null };
    if (idle({ id: TRAIN_JOB })) {
      dispatch(jobs, store, TRAIN_JOB, () =>
        chainMerge(jobs, async () => {
          // What the gates go by when this step throws.
          jobs.train = { active: Boolean(store.readTrain()), solo: null };
          jobs.train = await runMergeTrain({ store, config, baseRef, tracker, issueById, deps });
        }),
      );
    }
  }

  const mergeDispatched = [];
  for (const ticket of store.listTickets().filter((t) => t.status === "pr_open" && idle(t)).sort(byAge)) {
    mergeDispatched.push(ticket.id);
    const gate = { store, issue: issueById.get(ticket.id) || null, config, baseRef, tracker, deps };
    dispatch(jobs, store, ticket.id, async () => {
      if (!(await reviewReadyPr({ ...gate, ticket }))) return;
      await chainMerge(jobs, async () => {
        const current = store.readTicket(ticket.id);
        if (current?.status === "pr_open") await processPrSerial({ ...gate, ticket: current, train: jobs.train });
      });
    });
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
  if (meta.paused) {
    return { paused: true, dryRun: false, recovered, answered, frontier, dispatched: { merge: mergeDispatched, fix: [], worker: [] } };
  }

  const fixDispatched = [];
  for (const ticket of store.listTickets().filter((t) => t.status === "fixing" && !t.pid && idle(t))) {
    fixDispatched.push(ticket.id);
    dispatch(jobs, store, ticket.id, () =>
      runReviewFix({ store, ticket, issue: issueById.get(ticket.id) || null, config, tracker, deps }),
    );
  }

  const workerDispatched = [];
  for (const issue of frontier.selected.filter((i) => !jobs.running.has(i.id))) {
    workerDispatched.push(issue.id);
    dispatch(jobs, store, issue.id, () =>
      runSingleWorker({ store, issue, config, baseBranch: defaultBranch, baseRef, tracker, maxRetries, deps }),
    );
  }

  return {
    paused: false,
    dryRun: false,
    recovered,
    answered,
    frontier,
    dispatched: { merge: mergeDispatched, fix: fixDispatched, worker: workerDispatched },
  };
}
