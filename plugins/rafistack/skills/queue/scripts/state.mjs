import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export const TICKET_STATUSES = new Set([
  "queued",
  "running",
  "waiting",
  "retrying",
  "pr_open",
  "fixing",
  "ready_for_human",
  "merging",
  "merged",
  "needs_human",
]);

export const IN_FLIGHT_STATUSES = new Set(["running", "waiting", "retrying", "pr_open", "fixing", "merging"]);

const ALLOWED_TRANSITIONS = Object.freeze({
  queued: new Set(["running", "needs_human"]),
  running: new Set(["pr_open", "waiting", "retrying", "needs_human"]),
  // A `t3` worker thread asked a question; the queue polls it each cycle.
  waiting: new Set(["pr_open", "retrying", "needs_human"]),
  retrying: new Set(["running", "needs_human"]),
  pr_open: new Set(["ready_for_human", "merging", "merged", "fixing", "retrying", "needs_human"]),
  // The worker thread fixes the review gate's findings on the same branch.
  fixing: new Set(["pr_open", "waiting", "needs_human"]),
  ready_for_human: new Set(["merging", "merged", "needs_human"]),
  merging: new Set(["fixing", "merged", "pr_open", "retrying", "needs_human"]),
  merged: new Set([]),
  // `resume --fix` sends an escalated ticket's findings back to its worker thread.
  needs_human: new Set(["queued", "retrying", "fixing"]),
});

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function sanitizeId(raw) {
  return String(raw)
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

const SLUG_MAX_LENGTH = 40;

function slugify(raw) {
  const slug = String(raw || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replaceAll("ß", "ss")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= SLUG_MAX_LENGTH) return slug;
  const cut = slug.slice(0, SLUG_MAX_LENGTH);
  if (slug[SLUG_MAX_LENGTH] === "-") return cut;
  const lastDash = cut.lastIndexOf("-");
  return lastDash > 0 ? cut.slice(0, lastDash) : cut;
}

/**
 * Branch name for a ticket from `queue.branch` in .agents/toolkit.json.
 * `{id}` is the sanitized ticket id, `{slug}` the title in lowercase words,
 * `{type}` the value of the first `types` entry whose label the issue carries
 * (else `defaultType`). Without a template the branch is `rafistack/{id}`.
 */
export function ticketBranchName(issue, branchConfig = {}) {
  const template = branchConfig.template || "rafistack/{id}";
  const labels = new Set((issue.labels || []).map((l) => String(l)));
  const typeEntry = Object.entries(branchConfig.types || {}).find(([label]) => labels.has(label));
  const type = typeEntry ? typeEntry[1] : branchConfig.defaultType || "feature";
  return template
    .replaceAll("{type}", type)
    .replaceAll("{id}", sanitizeId(issue.id))
    .replaceAll("{slug}", slugify(issue.title) || "ticket");
}

export function resolveQueueStateDir(repoRoot, { home = homedir(), env = process.env, stateDir = null } = {}) {
  if (stateDir) return resolve(stateDir);
  const absRepo = resolve(repoRoot);
  const slug = sanitizeId(basename(absRepo)) || "repo";
  const hash = createHash("sha256").update(absRepo).digest("hex").slice(0, 12);
  const stateBase = env.XDG_STATE_HOME || join(home, ".local", "state");
  return join(stateBase, "rafistack", "queues", `${slug}-${hash}`);
}

export function writeFileAtomic(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tempDir = mkdtempSync(join(dir, ".rafistack-q-"));
  const tempFile = join(tempDir, "tmp");
  try {
    writeFileSync(tempFile, content, "utf8");
    renameSync(tempFile, filePath);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function writeJsonAtomic(filePath, value) {
  writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonOrNull(filePath) {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, "utf8"));
}

export class QueueStore {
  constructor(stateDir, repoRoot) {
    this.stateDir = resolve(stateDir);
    this.repoRoot = resolve(repoRoot);
    this.ticketsDir = join(this.stateDir, "tickets");
    this.logsDir = join(this.stateDir, "logs");
    this.worktreesDir = join(this.stateDir, "worktrees");
    this.metaPath = join(this.stateDir, "queue.json");
    this.mergeLockPath = join(this.stateDir, "merge.lock");
    this.trainPath = join(this.stateDir, "train.json");
  }

  ensureDirs() {
    mkdirSync(this.ticketsDir, { recursive: true });
    mkdirSync(this.logsDir, { recursive: true });
    mkdirSync(this.worktreesDir, { recursive: true });
  }

  readMeta() {
    const existing = readJsonOrNull(this.metaPath);
    if (existing) return existing;
    return {
      schemaVersion: 1,
      repoRoot: this.repoRoot,
      paused: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  writeMeta(patch) {
    this.ensureDirs();
    const next = {
      ...this.readMeta(),
      ...patch,
      repoRoot: this.repoRoot,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.metaPath, next);
    return next;
  }

  ticketPath(ticketId) {
    return join(this.ticketsDir, `${sanitizeId(ticketId)}.json`);
  }

  logPath(ticketId, attempt) {
    return join(this.logsDir, `${sanitizeId(ticketId)}-attempt-${attempt}.log`);
  }

  reviewLogPath(ticketId, headSha, index = 0) {
    const shortSha = sanitizeId(String(headSha || "head")).slice(0, 12) || "head";
    return join(this.logsDir, `${sanitizeId(ticketId)}-review-${shortSha}-${index}.log`);
  }

  worktreePath(ticketId) {
    return join(this.worktreesDir, sanitizeId(ticketId));
  }

  readTicket(ticketId) {
    return readJsonOrNull(this.ticketPath(ticketId));
  }

  listTickets() {
    if (!existsSync(this.ticketsDir)) return [];
    const records = [];
    for (const entry of readdirSync(this.ticketsDir).sort()) {
      if (!entry.endsWith(".json")) continue;
      const data = readJsonOrNull(join(this.ticketsDir, entry));
      if (data) records.push(data);
    }
    return records;
  }

  writeTicket(record) {
    this.ensureDirs();
    if (!TICKET_STATUSES.has(record.status)) {
      throw new Error(`Invalid ticket status: ${record.status}`);
    }
    const next = {
      ...record,
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomic(this.ticketPath(record.id), next);
    return next;
  }

  createTicket({ id, specId, title, url = null, maxRetries = 2, branch = `rafistack/${sanitizeId(id)}` }) {
    const now = new Date().toISOString();
    return this.writeTicket({
      id,
      specId: specId || null,
      title,
      url,
      status: "queued",
      attempt: 0,
      maxRetries,
      branch,
      worktreePath: this.worktreePath(id),
      pid: null,
      prUrl: null,
      prNumber: null,
      headSha: null,
      reviewedHeadSha: null,
      logPath: null,
      threadId: null,
      threadLink: null,
      // Fix loop: rounds sent to the worker thread, the findings of the
      // last round, and the reviewers that must re-review the fixed head.
      fixRound: 0,
      reviewFindings: null,
      rereview: [],
      // A head whose CI failure the worker declined: `{ headSha, declined, attempts }`,
      // with the attempt each failed Actions run had when the queue re-ran it.
      ciRerun: null,
      lastError: null,
      lastFailedCheck: null,
      createdAt: now,
      startedAt: null,
      mergedAt: null,
    });
  }

  transitionTicket(ticketId, toStatus, patch = {}) {
    const current = this.readTicket(ticketId);
    if (!current) {
      throw new Error(`Unknown ticket in queue store: ${ticketId}`);
    }
    if (!TICKET_STATUSES.has(toStatus)) {
      throw new Error(`Invalid target ticket status: ${toStatus}`);
    }
    if (current.status !== toStatus && !ALLOWED_TRANSITIONS[current.status]?.has(toStatus)) {
      throw new Error(`Illegal ticket transition for ${ticketId}: ${current.status} -> ${toStatus}`);
    }
    return this.writeTicket({
      ...current,
      ...patch,
      status: toStatus,
    });
  }

  /**
   * Recovers tickets whose process this queue loop no longer tracks. `owned`
   * holds the ticket ids whose jobs the calling loop still runs. A T3 thread
   * outlives the queue process, so a started worker or fix round that no job
   * owns goes to `waiting`, where the loop polls its thread. A `merging`
   * ticket that no job owns and no live merge gate holds goes back to
   * `pr_open`, since the merge gate only takes `pr_open` tickets.
   */
  reconcileStaleRuns({ owned = new Set() } = {}) {
    const recovered = [];
    for (const ticket of this.listTickets()) {
      if (ticket.status === "merging" && !owned.has(ticket.id) && !this.mergeLockHeld()) {
        recovered.push(
          this.transitionTicket(ticket.id, "pr_open", {
            lastError: "No queue process finished the merge gate; back to pr_open",
            lastFailedCheck: "merge-gate",
          }),
        );
        continue;
      }
      const started = (ticket.status === "running" || ticket.status === "fixing") && ticket.pid;
      if (started && ticket.threadId && !owned.has(ticket.id)) {
        const what = ticket.status === "fixing" ? `fix round ${ticket.fixRound}` : `attempt ${ticket.attempt}`;
        recovered.push(
          this.transitionTicket(ticket.id, "waiting", {
            pid: null,
            lastError: `No queue process tracks ${what}; polling the worker thread`,
            lastFailedCheck: "worker-process",
          }),
        );
        continue;
      }
      if (ticket.status === "running" && ticket.pid && !isProcessAlive(ticket.pid)) {
        const nextStatus = ticket.attempt < ticket.maxRetries ? "retrying" : "needs_human";
        const updated = this.transitionTicket(ticket.id, nextStatus, {
          pid: null,
          lastError: `Worker process ${ticket.pid} exited unexpectedly before recording status`,
          lastFailedCheck: "worker-process",
        });
        recovered.push(updated);
      }
    }
    return recovered;
  }

  /** Whether a live process holds the merge lock, that is, a merge gate runs right now. */
  mergeLockHeld() {
    let lock = null;
    try {
      lock = readJsonOrNull(this.mergeLockPath);
    } catch {
      // A half-written lock file belongs to a gate that is starting.
      return true;
    }
    return Boolean(lock?.pid && isProcessAlive(lock.pid));
  }

  /** The merge train on its way, or null. */
  readTrain() {
    return readJsonOrNull(this.trainPath);
  }

  writeTrain(train) {
    if (train) writeJsonAtomic(this.trainPath, train);
    else rmSync(this.trainPath, { force: true });
  }

  acquireMergeLock() {
    this.ensureDirs();
    const tryCreate = () => {
      const fd = openSync(this.mergeLockPath, "wx");
      try {
        writeFileSync(
          fd,
          `${JSON.stringify({ pid: process.pid, acquiredAt: new Date().toISOString() })}\n`,
          "utf8",
        );
      } finally {
        closeSync(fd);
      }
    };

    try {
      tryCreate();
      return () => {
        try {
          unlinkSync(this.mergeLockPath);
        } catch {
          // Lock already released.
        }
      };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const existing = readJsonOrNull(this.mergeLockPath);
      if (existing?.pid && !isProcessAlive(existing.pid)) {
        try {
          unlinkSync(this.mergeLockPath);
        } catch {
          // Another process cleared it first.
        }
        tryCreate();
        return () => {
          try {
            unlinkSync(this.mergeLockPath);
          } catch {
            // Lock already released.
          }
        };
      }
      return null;
    }
  }
}
