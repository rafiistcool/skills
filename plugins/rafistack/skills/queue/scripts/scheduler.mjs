import { IN_FLIGHT_STATUSES } from "./state.mjs";

const TERMINAL_TRACKER_STATES = new Set(["completed", "canceled", "cancelled", "done", "merged"]);

export function specKeyFor(issue) {
  return issue.specId || `standalone:${issue.id}`;
}

export function isTrackerIssueDone(issue) {
  return TERMINAL_TRACKER_STATES.has(String(issue?.stateType || "").toLowerCase());
}

/**
 * Pure frontier selector.
 * Enforces:
 * - readyLabel required, blockedLabel excluded
 * - all blocking edges resolved (done in tracker or merged in queue)
 * - maxConcurrentSpecs across active + newly selected specs
 * - maxConcurrentTickets across in-flight + newly selected tickets
 */
export function selectFrontier({
  issues,
  ticketRecords = [],
  limits = { maxConcurrentSpecs: 1, maxConcurrentTickets: 5 },
  readyLabel = "ready-for-agent",
  blockedLabel = "needs-human",
}) {
  const maxSpecs = Math.max(1, Number(limits.maxConcurrentSpecs) || 1);
  const maxTickets = Math.max(1, Number(limits.maxConcurrentTickets) || 5);

  const issueById = new Map();
  for (const issue of issues) {
    issueById.set(issue.id, issue);
  }

  const recordById = new Map();
  const activeSpecs = new Set();
  const startedSpecs = new Set();
  let inFlightCount = 0;

  for (const record of ticketRecords) {
    recordById.set(record.id, record);
    const key = record.specId || `standalone:${record.id}`;
    if (IN_FLIGHT_STATUSES.has(record.status)) {
      inFlightCount++;
      activeSpecs.add(key);
      startedSpecs.add(key);
    } else if (record.status === "merged" || record.status === "ready_for_human") {
      startedSpecs.add(key);
    }
  }

  const availableSlots = Math.max(0, maxTickets - inFlightCount);

  const isBlockerSatisfied = (blockerId) => {
    const rec = recordById.get(blockerId);
    if (rec && rec.status === "merged") return true;
    const trackerIssue = issueById.get(blockerId);
    if (!trackerIssue) return true;
    return isTrackerIssueDone(trackerIssue);
  };

  const candidates = [];
  const skipped = [];

  for (const issue of issues) {
    const labels = new Set((issue.labels || []).map((l) => String(l)));
    if (isTrackerIssueDone(issue)) {
      skipped.push({ id: issue.id, reason: "already-done" });
      continue;
    }
    if (labels.has(blockedLabel)) {
      skipped.push({ id: issue.id, reason: "needs-human" });
      continue;
    }
    if (!labels.has(readyLabel)) {
      skipped.push({ id: issue.id, reason: "missing-ready-label" });
      continue;
    }

    const existing = recordById.get(issue.id);
    if (existing) {
      if (existing.status === "merged" || existing.status === "ready_for_human") {
        skipped.push({ id: issue.id, reason: `queue-${existing.status}` });
        continue;
      }
      if (existing.status === "needs_human") {
        skipped.push({ id: issue.id, reason: "queue-needs-human" });
        continue;
      }
      if (existing.status === "running" || existing.status === "pr_open" || existing.status === "merging") {
        skipped.push({ id: issue.id, reason: `in-flight-${existing.status}` });
        continue;
      }
    }

    const unresolvedBlockers = (issue.blockedBy || []).filter((blockerId) => !isBlockerSatisfied(blockerId));
    if (unresolvedBlockers.length > 0) {
      skipped.push({ id: issue.id, reason: "blocked", blockers: unresolvedBlockers });
      continue;
    }

    candidates.push(issue);
  }

  // Sort candidates deterministically:
  // 1. Retrying tickets first (already claimed in an active spec)
  // 2. Tickets belonging to an already-active or already-started spec (finish started specs first)
  // 3. Lower Linear priority number (1 = Urgent .. 4 = Low; 0 = No priority last)
  // 4. Earlier creation timestamp, then id
  const rankPriority = (p) => (typeof p === "number" && p > 0 ? p : 99);
  candidates.sort((a, b) => {
    const aRetry = recordById.get(a.id)?.status === "retrying" ? 0 : 1;
    const bRetry = recordById.get(b.id)?.status === "retrying" ? 0 : 1;
    if (aRetry !== bRetry) return aRetry - bRetry;

    const aActive = activeSpecs.has(specKeyFor(a)) ? 0 : startedSpecs.has(specKeyFor(a)) ? 1 : 2;
    const bActive = activeSpecs.has(specKeyFor(b)) ? 0 : startedSpecs.has(specKeyFor(b)) ? 1 : 2;
    if (aActive !== bActive) return aActive - bActive;

    const pDiff = rankPriority(a.priority) - rankPriority(b.priority);
    if (pDiff !== 0) return pDiff;

    const timeDiff = String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
    if (timeDiff !== 0) return timeDiff;

    return String(a.id).localeCompare(String(b.id));
  });

  const selected = [];
  const selectedSpecs = new Set(activeSpecs);

  for (const issue of candidates) {
    if (selected.length >= availableSlots) {
      skipped.push({ id: issue.id, reason: "ticket-limit" });
      continue;
    }
    const key = specKeyFor(issue);
    if (!selectedSpecs.has(key) && selectedSpecs.size >= maxSpecs) {
      skipped.push({ id: issue.id, reason: "spec-limit", specId: key });
      continue;
    }
    selectedSpecs.add(key);
    selected.push({
      ...issue,
      specKey: key,
    });
  }

  return {
    selected,
    skipped,
    activeSpecs: [...selectedSpecs],
    inFlightCount,
    availableSlots,
    limits: { maxConcurrentSpecs: maxSpecs, maxConcurrentTickets: maxTickets },
  };
}
