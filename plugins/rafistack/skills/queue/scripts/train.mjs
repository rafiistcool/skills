import { execFileSync } from "node:child_process";
import { join } from "node:path";

import {
  evaluateMergeGate,
  fetchCiRun,
  fetchPrStatus,
  isApproved,
  mergeLevelOf,
  rerunFailedJobs,
  runCommand,
  ticketWithMergeTurn,
} from "./merger.mjs";
import { cleanupWorktree } from "./worker.mjs";

/**
 * A merge train: one branch that merges several approved PRs on top of the
 * base, with a PR of its own. Its CI judges the PRs together, and its merge
 * brings all of them in, so they cost one CI run instead of one each. The
 * record lives in the store (`train.json`); there is at most one.
 */

export const DEFAULT_TRAIN_PRS = 4;

/** How long a train may wait for its checks, so a CI run that never ends does not stop all merges. */
export const TRAIN_WAIT_MS = 60 * 60 * 1000;

/** `queue.mergeTrain`, or null when the repo uses no trains. */
export function trainConfig(config) {
  const train = config.queue?.mergeTrain;
  if (!train?.branch || mergeLevelOf(config) === "A") return null;
  return { branch: train.branch, reference: train.reference || "", maxPrs: train.maxPrs || DEFAULT_TRAIN_PRS };
}

const baseBranchOf = (baseRef) => baseRef.replace(/^origin\//, "");

/** Merges the PR heads one after another on top of the base and pushes the result. A PR that conflicts is left out. */
export async function buildTrainBranch({ repoRoot, worktreePath, branch, baseRef, prs }) {
  const git = (...args) => runCommand("git", ["-C", worktreePath, ...args]);
  cleanupWorktree({ repoRoot, worktreePath });
  await runCommand("git", ["-C", repoRoot, "fetch", "origin", baseBranchOf(baseRef), ...prs.map((pr) => pr.branch)]);
  await runCommand("git", ["-C", repoRoot, "worktree", "add", "--detach", worktreePath, baseRef]);
  try {
    const numbers = [];
    for (const pr of prs) {
      try {
        await git("merge", "--no-ff", "--no-verify", "-m", `Merge pull request #${pr.number}: ${pr.title}`, pr.headSha);
        numbers.push(pr.number);
      } catch (error) {
        // Only a conflict leaves a merge to abort; without one the abort fails and the build with it.
        await git("merge", "--abort").catch(() => {
          throw error;
        });
      }
    }
    if (numbers.length >= 2) await git("push", "--no-verify", "origin", `HEAD:refs/heads/${branch}`);
    return { numbers };
  } finally {
    cleanupWorktree({ repoRoot, worktreePath });
  }
}

export function openTrainPr({ repoRoot, baseRef, branch, title, body }) {
  const url = execFileSync("gh", ["pr", "create", "--base", baseBranchOf(baseRef), "--head", branch, "--title", title, "--body", body], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  })
    .trim()
    .split("\n")
    .find((line) => /\/pull\/\d+$/.test(line));
  return { url, number: Number(url.split("/").pop()) };
}

/** A merge commit keeps the PRs' own commits, by which GitHub sees that they are merged. */
export function mergeTrainPr({ repoRoot, number, headSha }) {
  execFileSync("gh", ["pr", "merge", String(number), "--merge", "--match-head-commit", headSha, "--delete-branch"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function closeTrainPr({ repoRoot, number, comment }) {
  execFileSync("gh", ["pr", "close", String(number), "--comment", comment, "--delete-branch"], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function deleteRemoteBranch({ repoRoot, branch }) {
  execFileSync("git", ["-C", repoRoot, "push", "--no-verify", "origin", "--delete", branch], { stdio: "pipe" });
}

/** The most PRs a train with this ticket may have: a failed train halves it for the heads it had. */
function trainLimit(ticket, headSha, maxPrs) {
  return ticket.trainLimit?.headSha === headSha ? Math.min(ticket.trainLimit.size, maxPrs) : maxPrs;
}

/**
 * One step of the merge train, once per cycle before the merge gates. Returns
 * what the gates may do meanwhile: with a train on its way (`active`) none of
 * them merges or rebases, and otherwise only the ticket `solo` rebases. Null
 * means that the repo uses no trains.
 */
export async function runMergeTrain({ store, config, baseRef, tracker, issueById, deps = {} }) {
  const settings = trainConfig(config);
  const train = store.readTrain();
  if (!settings && !train) return null;
  const release = store.acquireMergeLock();
  if (!release) return { active: Boolean(train), solo: null };
  try {
    const context = { store, config, baseRef, tracker, issueById, deps, settings, now: (deps.now || Date.now)() };
    let solo = null;
    if (train) await driveTrain(context, train);
    else solo = await startTrain(context);
    return { active: Boolean(store.readTrain()), solo };
  } finally {
    release();
  }
}

/** Starts a train when at least two approved PRs are ready. Returns the ticket that should go on its own instead, if any. */
async function startTrain({ store, config, baseRef, deps, settings, now }) {
  if (ticketWithMergeTurn({ store, now })) return null;
  const getPr = deps.fetchPrStatus || fetchPrStatus;
  const ready = [];
  const approved = store
    .listTickets()
    .filter((t) => t.status === "pr_open" && isApproved(config, t))
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  for (const ticket of approved) {
    const pr = getPr({ repoRoot: store.repoRoot, prRef: ticket.prNumber || ticket.prUrl });
    // For a moment after each merge GitHub does not know which PRs still fit; the next cycle asks again.
    if (pr.state === "OPEN" && (pr.mergeable === "UNKNOWN" || pr.mergeStateStatus === "UNKNOWN")) return null;
    if (ticket.reviewedHeadSha && ticket.reviewedHeadSha !== pr.headRefOid) continue;
    // An up-to-date PR merges at once in its own gate, without another CI run.
    if (evaluateMergeGate({ pr, mergeLevel: "C" }).action === "merge") return null;
    const onItsBase = pr.mergeStateStatus === "BEHIND" ? { ...pr, mergeStateStatus: "CLEAN" } : pr;
    if (evaluateMergeGate({ pr: onItsBase, mergeLevel: "C" }).action !== "merge") continue;
    ready.push({
      id: ticket.id,
      number: pr.number,
      title: ticket.title,
      branch: ticket.branch,
      headSha: pr.headRefOid,
      limit: trainLimit(ticket, pr.headRefOid, settings.maxPrs),
    });
  }
  if (ready.length === 0) return null;

  const picks = [];
  for (const pr of ready) {
    if (picks.length < Math.min(pr.limit, ...picks.map((p) => p.limit))) picks.push(pr);
  }
  if (picks.length < 2) return ready[0].id;

  try {
    if (await openTrain({ store, baseRef, deps, settings, now }, picks)) return null;
  } catch (error) {
    // Merging goes on without a train; the next one gets its own try.
    console.error(`[${new Date().toISOString()}] could not start a merge train: ${String(error.stderr || error.message).trim()}`);
  }
  return ready[0].id;
}

/** Builds and records a train of the picked PRs. False when too few of them fit together. */
async function openTrain({ store, baseRef, deps, settings, now }, picks) {
  const branch = `${settings.branch}-${now.toString(36)}`;
  const build = deps.buildTrainBranch || buildTrainBranch;
  const { numbers } = await build({
    repoRoot: store.repoRoot,
    worktreePath: join(store.worktreesDir, "merge-train"),
    branch,
    baseRef,
    prs: picks,
  });
  const members = picks.filter((pr) => numbers.includes(pr.number));
  if (members.length < 2) return false;

  const list = members.map((m) => `#${m.number}`).join(", ");
  let opened;
  try {
    opened = (deps.openTrainPr || openTrainPr)({
      repoRoot: store.repoRoot,
      baseRef,
      branch,
      title: `chore: merge ${list} together`,
      body: [
        settings.reference,
        "The rafistack queue merges these pull requests together, so CI runs once on their combination. Each one has its own green CI and its own review.",
        members.map((m) => `- #${m.number}`).join("\n"),
        "Do not push to this branch. The queue merges or closes this pull request.",
      ]
        .filter(Boolean)
        .join("\n\n"),
    });
  } catch (error) {
    (deps.deleteRemoteBranch || deleteRemoteBranch)({ repoRoot: store.repoRoot, branch });
    throw error;
  }
  const at = new Date(now).toISOString();
  store.writeTrain({
    ...opened,
    branch,
    createdAt: at,
    waitingSince: at,
    ciRerun: null,
    members: members.map(({ id, number, headSha, branch: memberBranch }) => ({ id, number, headSha, branch: memberBranch })),
  });
  return true;
}

async function driveTrain(context, train) {
  const { store, config, deps, now } = context;
  const getPr = deps.fetchPrStatus || fetchPrStatus;
  const pr = getPr({ repoRoot: store.repoRoot, prRef: train.number });
  const decision = evaluateMergeGate({ pr, mergeLevel: "C", noChecksForMs: now - Date.parse(train.createdAt) });
  if (decision.action === "already_merged") return await finishTrain(context, train);

  const left = train.members.find((m) => {
    const ticket = store.readTicket(m.id);
    return ticket?.status !== "pr_open" || !isApproved(config, ticket);
  });
  if (left) return dissolveTrain(context, train, `#${left.number} is no longer ready to merge.`);

  if (decision.action === "wait") {
    if (now - Date.parse(train.waitingSince) < TRAIN_WAIT_MS) return;
    return dissolveTrain(context, train, `The checks did not finish in time: ${decision.reason}`);
  }
  if (decision.action === "merge") {
    const moved = train.members.find((m) => {
      const member = getPr({ repoRoot: store.repoRoot, prRef: m.number });
      return member.state !== "OPEN" || member.headRefOid !== m.headSha;
    });
    if (moved) return dissolveTrain(context, train, `#${moved.number} changed after it joined.`);
    try {
      (deps.mergeTrainPr || mergeTrainPr)({ repoRoot: store.repoRoot, number: train.number, headSha: pr.headRefOid });
    } catch (error) {
      const { state } = getPr({ repoRoot: store.repoRoot, prRef: train.number });
      if (state !== "MERGED") {
        return dissolveTrain(context, train, `GitHub refused the merge: ${String(error.stderr || error.message).trim().slice(0, 300)}`);
      }
    }
    return await finishTrain(context, train);
  }
  if (decision.kind === "ci") return judgeRedTrain(context, train, decision);
  return dissolveTrain(context, train, decision.reason);
}

/** A red train gets one re-run of its failed jobs, since a flaky test should not split it. Red again, it is split. */
function judgeRedTrain(context, train, decision) {
  const { store, deps, now } = context;
  const runIds = [...new Set(decision.failingChecks.map(({ url }) => /\/actions\/runs\/(\d+)/.exec(url || "")?.[1]))];
  if (runIds.includes(undefined)) return splitTrain(context, train, decision.reason);
  const runs = runIds.map((runId) => ({ runId, ...(deps.fetchCiRun || fetchCiRun)({ repoRoot: store.repoRoot, runId }) }));
  if (runs.some((run) => run.status !== "completed")) return;
  if (train.ciRerun) {
    // Until GitHub counts the re-run as a new attempt, the old red result still shows.
    if (runs.some((run) => run.attempt > (train.ciRerun[run.runId] ?? 0))) splitTrain(context, train, decision.reason);
    return;
  }
  for (const { runId } of runs) (deps.rerunFailedJobs || rerunFailedJobs)({ repoRoot: store.repoRoot, runId });
  store.writeTrain({
    ...train,
    waitingSince: new Date(now).toISOString(),
    ciRerun: Object.fromEntries(runs.map((run) => [run.runId, run.attempt])),
  });
}

/** Lets the PRs of a red train try again in halves, until the one that fails is alone and goes back to its worker. */
function splitTrain(context, train, reason) {
  const size = Math.ceil(train.members.length / 2);
  for (const m of train.members) {
    const ticket = context.store.readTicket(m.id);
    context.store.transitionTicket(m.id, ticket.status, { trainLimit: { headSha: m.headSha, size } });
  }
  dissolveTrain(context, train, `${reason}. The queue tries ${size === 1 ? "each of its pull requests alone" : "smaller groups"} next.`);
}

function dissolveTrain({ store, deps }, train, reason) {
  try {
    (deps.closeTrainPr || closeTrainPr)({ repoRoot: store.repoRoot, number: train.number, comment: reason });
  } catch (error) {
    // Someone may have closed it already; the queue is done with it either way.
    console.error(`[${new Date().toISOString()}] could not close merge train #${train.number}: ${String(error.stderr || error.message).trim()}`);
  }
  store.writeTrain(null);
}

async function finishTrain({ store, config, tracker, issueById, deps }, train) {
  const mergedAt = new Date().toISOString();
  for (const m of train.members) {
    const ticket = store.readTicket(m.id);
    if (ticket?.status !== "pr_open") continue;
    store.transitionTicket(m.id, "merged", { headSha: m.headSha, mergedAt, lastError: null, lastFailedCheck: null });
    (deps.cleanupWorktree || cleanupWorktree)({ repoRoot: store.repoRoot, worktreePath: ticket.worktreePath });
    const issue = issueById.get(m.id);
    if (issue) {
      await tracker.markMerged(issue, {
        readyLabel: config.tracker.labels.ready,
        comment: `Merged together with other pull requests in ${train.url}: ${ticket.prUrl}`,
      });
    }
  }
  store.writeTrain(null);
  await deleteMergedBranches({ store, deps }, train);
}

/**
 * GitHub marks the PRs as merged a moment after the train. Deleting a branch
 * before that would close its PR as not merged, so a branch whose PR does not
 * say so in time stays.
 */
async function deleteMergedBranches({ store, deps }, train) {
  const getPr = deps.fetchPrStatus || fetchPrStatus;
  const pause = deps.pause || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let open = train.members;
  for (let tries = 0; open.length > 0 && tries < 6; tries++) {
    if (tries > 0) await pause(5000);
    open = open.filter((m) => {
      if (getPr({ repoRoot: store.repoRoot, prRef: m.number }).state !== "MERGED") return true;
      try {
        (deps.deleteRemoteBranch || deleteRemoteBranch)({ repoRoot: store.repoRoot, branch: m.branch });
      } catch {
        // GitHub deletes it itself where the repo is set up that way.
      }
      return false;
    });
  }
  for (const m of open) {
    console.error(`[${new Date().toISOString()}] #${m.number} is in merge train #${train.number}, but GitHub does not show it as merged; its branch ${m.branch} stays`);
  }
}
