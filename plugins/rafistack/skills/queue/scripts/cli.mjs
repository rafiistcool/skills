#!/usr/bin/env node
import { resolve } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  resolveEffectiveConfig,
  QUEUE_HARNESSES,
  VALID_EFFORTS,
  VALID_MERGE_LEVELS,
} from "../../setup/scripts/setup-repo.mjs";
import { buildStatusReport, createJobs, formatMorningBrief, resumeFixLoop, settleJobs, tickOnce } from "./runner.mjs";
import { QueueStore, resolveQueueStateDir } from "./state.mjs";
import { ConfigError, createTracker } from "./tracker.mjs";
import { parseT3Model } from "./worker.mjs";

const USAGE = `Usage: rafistack-queue <command> [options]

Commands:
  plan       Dry-run: show which specs and tickets would be scheduled next
  start      Run the autonomous queue loop (pass --once for a single cycle)
  status     Show current queue state, active specs, limits, and ticket counts
  brief      Print a compact morning summary (merged PRs, active, needs-human)
  pause      Pause new ticket dispatches while allowing running work to finish
  resume     Resume ticket dispatches (pass --retry <id> to requeue a needs-human ticket)

Options:
  --repo <path>          Target repository path (defaults to current directory)
  --state-dir <path>     Override queue state directory
  --once                 Run one scheduling + merge cycle and exit (start only)
  --poll-seconds <n>     Seconds between polling cycles (default: 30, start only)
  --max-retries <n>      Max attempts per ticket before needs-human (default: 2)
  --merge-level <A|B|C>  Override configured defaultMergeLevel for this run
  --max-specs <n>        Override configured maxConcurrentSpecs for this run
  --max-tickets <n>      Override configured maxConcurrentTickets for this run
  --harness <name>         Override configured worker harness (antigravity|claude|codex|t3)
  --model <name>           Override worker model for this run (e.g. opus, fable, gemini-4-neon;
                           for t3: <provider>/<model>, e.g. claudeAgent/claude-opus-5-5)
  --effort <level>         Override worker effort (low|medium|high|xhigh|max)
  --base-branch <branch>   Override target integration branch (e.g. v0.17)
  --review-harness <name>  Override PR review gate harness (antigravity|claude|codex|t3|none)
  --review-model <name>    Override PR review gate model for this run
  --retry <id>             Requeue a needs_human ticket when resuming (fresh worker)
  --fix <id>               Send a needs_human ticket's stored findings back to its T3 worker thread
  --dry-run              Show planned actions without launching workers or merging
  --json                 Emit machine-readable JSON output
  --help                 Show this help
`;

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    return { command: "help", opts: {} };
  }
  const opts = {
    repo: process.cwd(),
    stateDir: null,
    once: false,
    pollSeconds: 30,
    maxRetries: 2,
    mergeLevel: null,
    maxSpecs: null,
    maxTickets: null,
    harness: null,
    model: null,
    effort: null,
    baseBranch: null,
    reviewHarness: null,
    reviewModel: null,
    retryId: null,
    fixId: null,
    dryRun: false,
    json: false,
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--repo") opts.repo = rest[++i];
    else if (arg === "--state-dir") opts.stateDir = rest[++i];
    else if (arg === "--once") opts.once = true;
    else if (arg === "--poll-seconds") opts.pollSeconds = Number(rest[++i]);
    else if (arg === "--max-retries") opts.maxRetries = Number(rest[++i]);
    else if (arg === "--merge-level") opts.mergeLevel = rest[++i];
    else if (arg === "--max-specs") opts.maxSpecs = Number(rest[++i]);
    else if (arg === "--max-tickets") opts.maxTickets = Number(rest[++i]);
    else if (arg === "--harness") opts.harness = rest[++i];
    else if (arg === "--model") opts.model = rest[++i];
    else if (arg === "--effort") opts.effort = rest[++i];
    else if (arg === "--base-branch") opts.baseBranch = rest[++i];
    else if (arg === "--review-harness") opts.reviewHarness = rest[++i];
    else if (arg === "--review-model") opts.reviewModel = rest[++i];
    else if (arg === "--retry") opts.retryId = rest[++i];
    else if (arg === "--fix") opts.fixId = rest[++i];
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--help" || arg === "-h") return { command: "help", opts };
    else throw new Error(`Unknown argument: ${arg}`);
  }

  return { command: command || "help", opts };
}

function applyCliOverrides(config, opts) {
  const next = JSON.parse(JSON.stringify(config));
  if (opts.mergeLevel) {
    if (!VALID_MERGE_LEVELS.has(opts.mergeLevel)) {
      throw new Error(`Invalid --merge-level "${opts.mergeLevel}" (expected A, B, or C)`);
    }
    next.queue.defaultMergeLevel = opts.mergeLevel;
  }
  if (opts.maxSpecs !== null) {
    if (!Number.isInteger(opts.maxSpecs) || opts.maxSpecs < 1) {
      throw new Error("--max-specs must be an integer >= 1");
    }
    next.queue.maxConcurrentSpecs = opts.maxSpecs;
  }
  if (opts.maxTickets !== null) {
    if (!Number.isInteger(opts.maxTickets) || opts.maxTickets < 1) {
      throw new Error("--max-tickets must be an integer >= 1");
    }
    next.queue.maxConcurrentTickets = opts.maxTickets;
  }
  if (opts.harness) {
    if (!QUEUE_HARNESSES.has(opts.harness)) {
      throw new Error(`Invalid --harness "${opts.harness}" (expected antigravity, claude, codex, or t3)`);
    }
    // A model configured for another harness means nothing to T3, so switching to t3
    // without --model runs on the T3 project's default model.
    if (opts.harness === "t3" && next.queue.harness !== "t3" && opts.model === null) {
      next.queue.model = "";
    }
    next.queue.harness = opts.harness;
  }
  if (opts.model !== null) {
    next.queue.model = String(opts.model).trim();
  }
  if (opts.effort) {
    if (!VALID_EFFORTS.has(opts.effort)) {
      throw new Error(`Invalid --effort "${opts.effort}" (expected low, medium, high, xhigh, or max)`);
    }
    next.queue.effort = opts.effort;
  }
  if (opts.baseBranch !== null) {
    next.queue.baseBranch = String(opts.baseBranch).trim();
  }
  if (opts.reviewHarness) {
    if (opts.reviewHarness === "none") {
      next.queue.review = { ...next.queue.review, mode: "none", reviewers: [] };
    } else {
      if (!QUEUE_HARNESSES.has(opts.reviewHarness)) {
        throw new Error(`Invalid --review-harness "${opts.reviewHarness}" (expected antigravity, claude, codex, t3, or none)`);
      }
      next.queue.review = {
        ...next.queue.review,
        mode: opts.reviewHarness === next.queue.harness ? "single" : "cross-provider",
        reviewers: [
          {
            harness: opts.reviewHarness,
            model: opts.reviewModel ? String(opts.reviewModel).trim() : "",
            effort: next.queue.effort || "",
          },
        ],
      };
    }
  } else if (opts.reviewModel && next.queue.review?.reviewers?.length) {
    next.queue.review.reviewers = next.queue.review.reviewers.map((r) => ({
      ...r,
      model: String(opts.reviewModel).trim(),
    }));
  }
  // Flags skip /setup's validation, so check the t3 model format before any worker starts.
  for (const target of [next.queue, ...(next.queue.review?.reviewers || [])]) {
    if (target.harness === "t3") parseT3Model(String(target.model || "").trim());
  }
  return next;
}

/** The longest pause between cycles that fail in a row; the first one waits the normal poll time, each next one twice as long. */
const MAX_ERROR_PAUSE_MS = 5 * 60 * 1000;

/** Sleeps until the time is up or the loop is told to stop. */
const sleepUnlessStopped = (ms, signal) => sleepFor(ms, undefined, { signal }).catch(() => {});

export async function main(argv, { sleep = sleepUnlessStopped } = {}) {
  const { command, opts } = parseArgs(argv);
  if (command === "help") {
    console.log(USAGE);
    return 0;
  }

  const effective = resolveEffectiveConfig(opts.repo);
  const config = applyCliOverrides(effective.config, opts);
  const stateDir = resolveQueueStateDir(effective.repoRoot, { stateDir: opts.stateDir });
  const store = new QueueStore(stateDir, effective.repoRoot);

  if (command === "status" || command === "brief") {
    // Read-only: a running loop owns its tickets, so only the loop reconciles them.
    const report = buildStatusReport({ store, config });
    if (opts.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatMorningBrief(report));
    return 0;
  }

  if (command === "pause") {
    const meta = store.writeMeta({ paused: true });
    if (opts.json) console.log(JSON.stringify(meta, null, 2));
    else console.log(`Queue paused for ${effective.repoRoot} (${stateDir}).`);
    return 0;
  }

  if (command === "resume") {
    const meta = store.writeMeta({ paused: false });
    let retried = null;
    if (opts.retryId) {
      const existing = store.readTicket(opts.retryId);
      if (!existing) throw new Error(`Ticket "${opts.retryId}" not found in queue state`);
      retried = store.transitionTicket(opts.retryId, "retrying", {
        attempt: 0,
        lastError: null,
        lastFailedCheck: null,
        fixRound: 0,
        reviewFindings: null,
        rereview: [],
      });
    }
    let fixing = null;
    if (opts.fixId) {
      fixing = resumeFixLoop({ store, ticketId: opts.fixId, config });
      const tracker = createTracker(config, { repoRoot: effective.repoRoot });
      const issue = (await tracker.fetchIssues()).find((i) => i.id === opts.fixId);
      if (issue) {
        await tracker.markResumed(issue, { readyLabel: config.tracker.labels.ready, blockedLabel: config.tracker.labels.blocked });
      }
    }
    if (opts.json) console.log(JSON.stringify({ meta, retried, fixing }, null, 2));
    else {
      console.log(`Queue resumed for ${effective.repoRoot}.`);
      if (retried) console.log(`Requeued ${retried.id} for retry.`);
      if (fixing) console.log(`Sent ${fixing.id}'s findings back to its worker thread (fix round 1).`);
    }
    return 0;
  }

  if (command === "plan") {
    const tracker = createTracker(config, { repoRoot: effective.repoRoot });
    const result = await tickOnce({ store, tracker, config, dryRun: true, maxRetries: opts.maxRetries });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      const { frontier } = result;
      console.log(
        `Plan for ${effective.repoRoot} (limits: ${frontier.limits.maxConcurrentSpecs} spec(s), ${frontier.limits.maxConcurrentTickets} ticket(s), merge level ${config.queue.defaultMergeLevel}):`,
      );
      if (!frontier.selected.length) {
        console.log("  No runnable tickets in the frontier.");
      } else {
        for (const item of frontier.selected) {
          console.log(`  + ${item.id} [spec: ${item.specKey}] ${item.title}`);
        }
      }
      if (frontier.skipped.length) {
        console.log(`  Skipped: ${frontier.skipped.length} issue(s)`);
      }
    }
    return 0;
  }

  if (command === "start") {
    const tracker = createTracker(config, { repoRoot: effective.repoRoot });
    if (opts.once || opts.dryRun) {
      const result = await tickOnce({
        store,
        tracker,
        config,
        dryRun: opts.dryRun,
        maxRetries: opts.maxRetries,
      });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else console.log(formatMorningBrief(buildStatusReport({ store, config })));
      return 0;
    }

    const stop = new AbortController();
    const onStop = () => stop.abort();
    process.on("SIGINT", onStop);
    process.on("SIGTERM", onStop);

    // `status` and `brief` show these settings while this process runs.
    store.writeMeta({ loop: { pid: process.pid, startedAt: new Date().toISOString(), queue: config.queue } });

    const pollMs = Math.max(5, Number(opts.pollSeconds) || 30) * 1000;
    // Workers, fix rounds and merge gates run as jobs, so a cycle never waits for one.
    const jobs = createJobs();
    let completedCycle = false;
    let failedInARow = 0;
    while (!stop.signal.aborted) {
      let result = null;
      let pauseMs = pollMs;
      try {
        result = await tickOnce({
          store,
          tracker,
          config,
          dryRun: false,
          maxRetries: opts.maxRetries,
          jobs,
        });
        completedCycle = true;
        failedInARow = 0;
      } catch (error) {
        if (error instanceof ConfigError && !completedCycle) throw error;
        // Tickets live on disk and jobs keep running, so the next cycle picks up where this one failed.
        pauseMs = Math.max(pollMs, Math.min(pollMs * 2 ** failedInARow++, MAX_ERROR_PAUSE_MS));
        const cause = error?.cause?.message ? ` (${error.cause.message})` : "";
        console.error(
          `[${new Date().toISOString()}] cycle failed: ${String(error?.message || error).slice(0, 400)}${cause}; next try in ${pauseMs / 1000} s`,
        );
      }
      for (const { id, error } of jobs.errors.splice(0)) {
        console.error(`[${new Date().toISOString()}] job for ${id} failed: ${error}`);
      }
      if (!result) {
        await sleep(pauseMs, stop.signal);
        continue;
      }
      const report = buildStatusReport({ store, config });
      if (opts.json) {
        console.log(JSON.stringify({ timestamp: new Date().toISOString(), result, report }));
      } else {
        console.log(`\n[${new Date().toISOString()}]\n${formatMorningBrief(report)}`);
      }
      const hasWork =
        jobs.running.size > 0 ||
        result.frontier.selected.length > 0 ||
        report.counts.running > 0 ||
        report.counts.waiting > 0 ||
        report.counts.prOpen > 0 ||
        report.counts.fixing > 0 ||
        report.counts.retrying > 0 ||
        report.counts.merging > 0;
      if (!hasWork && !report.paused) {
        console.log("Queue drained: no runnable or in-flight tickets remain.");
        break;
      }
      await sleep(pauseMs, stop.signal);
    }
    if (jobs.running.size > 0) {
      console.log(`Waiting for ${jobs.running.size} running job(s) to finish: ${[...jobs.running.keys()].join(", ")}`);
      await settleJobs(jobs);
    }
    store.writeMeta({ loop: null });
    return 0;
  }

  throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
