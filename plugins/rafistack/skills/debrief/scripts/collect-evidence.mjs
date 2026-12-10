#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { QueueStore, resolveQueueStateDir } from "../../queue/scripts/state.mjs";
import { detectRepo, resolveEffectiveConfig } from "../../setup/scripts/setup-repo.mjs";

const ROOT_DOC_BLOAT_BYTES = 4096;
const LOG_TAIL_LINES = 30;
const LOG_TAIL_MAX_CHARS = 1800;

function readTail(filePath, maxLines = LOG_TAIL_LINES, maxChars = LOG_TAIL_MAX_CHARS) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    const raw = readFileSync(filePath, "utf8");
    const lines = raw.split(/\r?\n/);
    const sliced = lines.slice(-maxLines).join("\n").trim();
    return sliced.length > maxChars ? sliced.slice(-maxChars) : sliced;
  } catch {
    return null;
  }
}

function hasCiWorkflows(repoRoot) {
  for (const rel of [".github/workflows", ".forgejo/workflows", ".gitea/workflows"]) {
    const dir = join(repoRoot, rel);
    if (!existsSync(dir)) continue;
    try {
      const files = readdirSync(dir).filter((f) => /\.ya?ml$/i.test(f));
      if (files.length > 0) return files.map((f) => join(rel, f));
    } catch {
      // Ignore unreadable workflow dirs.
    }
  }
  return [];
}

function inspectRootAgentDocs(repoRoot) {
  const docs = [];
  for (const name of ["AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
    const full = join(repoRoot, name);
    if (!existsSync(full)) continue;
    try {
      const st = statSync(full);
      const text = readFileSync(full, "utf8");
      docs.push({
        file: name,
        bytes: st.size,
        lines: text.split(/\r?\n/).length,
        bloated: st.size > ROOT_DOC_BLOAT_BYTES,
      });
    } catch {
      // Ignore unreadable docs.
    }
  }
  return docs;
}

const HOOK_DIRS = [".githooks", "githooks", ".hooks"];
const HOOK_NAMES = ["pre-commit", "pre-push", "commit-msg"];

/** Committed hook folders that `core.hooksPath` does not point at, so their hooks never run. */
function findDisabledHookDirs(repoRoot) {
  let hooksPath = "";
  try {
    hooksPath = execFileSync("git", ["-C", repoRoot, "config", "--get", "core.hooksPath"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // Not set.
  }
  const enabled = hooksPath ? resolve(repoRoot, hooksPath) : null;
  return HOOK_DIRS.filter(
    (dir) =>
      HOOK_NAMES.some((name) => existsSync(join(repoRoot, dir, name))) && resolve(repoRoot, dir) !== enabled,
  );
}

function collectGitFriction(repoRoot, { since = null, maxCommits = 30 } = {}) {
  const args = ["-C", repoRoot, "log", `-n`, String(maxCommits), "--pretty=format:%H%x1f%s%x1f%aI"];
  if (since) args.push(`--since=${since}`);
  let raw = "";
  try {
    raw = execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return { totalScanned: 0, reverts: [], fixCommits: [] };
  }

  const lines = raw.split("\n").filter(Boolean);
  const reverts = [];
  const fixCommits = [];

  for (const line of lines) {
    const [sha, subject, date] = line.split("\x1f");
    if (!sha || !subject) continue;
    const entry = { sha: sha.slice(0, 7), subject, date };
    if (/^revert\b/i.test(subject)) {
      reverts.push(entry);
    } else if (/^(fix|fixup|hotfix)\b|fix\s+(ci|lint|test|build|merge)/i.test(subject)) {
      fixCommits.push(entry);
    }
  }

  return { totalScanned: lines.length, reverts, fixCommits };
}

export function collectDebriefEvidence(
  repoRoot,
  { stateDir = null, since = null, maxCommits = 30, home, env } = {},
) {
  const detected = detectRepo(repoRoot, { home, env });
  const root = detected.repoRoot;
  const effective = resolveEffectiveConfig(root, { home, env });
  const resolvedStateDir = resolveQueueStateDir(root, { home, env, stateDir });
  const store = new QueueStore(resolvedStateDir, root);

  const tickets = store.listTickets();
  const failedCheckCounts = {};
  const frictionTickets = [];
  const summaryCounts = {
    total: tickets.length,
    merged: 0,
    readyForHuman: 0,
    needsHuman: 0,
    retried: 0,
    inFlight: 0,
  };

  for (const t of tickets) {
    if (t.status === "merged") summaryCounts.merged++;
    else if (t.status === "ready_for_human") summaryCounts.readyForHuman++;
    else if (t.status === "needs_human") summaryCounts.needsHuman++;
    else summaryCounts.inFlight++;

    if (t.attempt > 1) summaryCounts.retried++;

    const hadFriction = t.status === "needs_human" || t.attempt > 1 || Boolean(t.lastError);
    if (hadFriction) {
      if (t.lastFailedCheck) {
        failedCheckCounts[t.lastFailedCheck] = (failedCheckCounts[t.lastFailedCheck] || 0) + 1;
      }
      frictionTickets.push({
        id: t.id,
        specId: t.specId,
        title: t.title,
        status: t.status,
        attempt: t.attempt,
        maxRetries: t.maxRetries,
        prUrl: t.prUrl,
        lastFailedCheck: t.lastFailedCheck,
        lastError: t.lastError,
        logPath: t.logPath,
        logTail: readTail(t.logPath),
      });
    }
  }

  const ciWorkflows = hasCiWorkflows(root);
  const rootAgentDocs = inspectRootAgentDocs(root);
  // A command counts when the root or any package defines it.
  const commandSets = [
    effective.config.commands || {},
    ...Object.values(effective.config.packages || {}).map((pkg) => pkg?.commands || {}),
  ];
  const missingCommands = ["test", "lint", "typecheck", "build"].filter(
    (k) => !commandSets.some((commands) => typeof commands[k] === "string" && commands[k].trim()),
  );
  const disabledHookDirs = findDisabledHookDirs(root);

  const guardrailGaps = [];
  if (!effective.sources.project) {
    guardrailGaps.push("Missing .agents/toolkit.json (run /setup)");
  }
  if (detected.gitHooks.length === 0 && ciWorkflows.length === 0) {
    guardrailGaps.push("No Git hooks and no CI workflow files detected");
  }
  if (missingCommands.includes("test")) {
    guardrailGaps.push("No test command configured in .agents/toolkit.json");
  }
  for (const dir of disabledHookDirs) {
    guardrailGaps.push(`Git hooks in ${dir}/ are not enabled in this clone (git config core.hooksPath ${dir})`);
  }
  for (const doc of rootAgentDocs) {
    if (doc.bloated) {
      guardrailGaps.push(`${doc.file} is ${doc.bytes} bytes (> ${ROOT_DOC_BLOAT_BYTES} bytes); candidate for /no-prose`);
    }
  }

  const gitFriction = collectGitFriction(root, { since, maxCommits });

  const hasEvidence =
    frictionTickets.length > 0 ||
    guardrailGaps.length > 0 ||
    gitFriction.reverts.length > 0 ||
    gitFriction.fixCommits.length >= 2;

  return {
    repoRoot: root,
    stateDir: resolvedStateDir,
    hasEvidence,
    queue: {
      counts: summaryCounts,
      failedCheckCounts,
      frictionTickets,
    },
    repo: {
      hasToolkit: Boolean(effective.sources.project),
      gitHooks: detected.gitHooks,
      disabledHookDirs,
      ciWorkflows,
      missingCommands,
      rootAgentDocs,
      guardrailGaps,
    },
    git: gitFriction,
  };
}

function parseArgs(argv) {
  const opts = {
    repo: process.cwd(),
    stateDir: null,
    since: null,
    maxCommits: 30,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--repo") opts.repo = argv[++i];
    else if (arg === "--state-dir") opts.stateDir = argv[++i];
    else if (arg === "--since") opts.since = argv[++i];
    else if (arg === "--max-commits") opts.maxCommits = Number(argv[++i]);
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

const USAGE = `Usage: node collect-evidence.mjs [options]

Collect verifiable friction evidence from queue state, worker logs, repo guardrails, and recent git history.

Options:
  --repo <path>        Target repository path (defaults to current directory)
  --state-dir <path>   Override queue state directory
  --since <spec>       Git log --since filter (e.g. "24 hours ago", "2026-12-01")
  --max-commits <n>    Maximum recent commits to inspect (default: 30)
  --help               Show this help
`;

export function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  const bundle = collectDebriefEvidence(opts.repo, {
    stateDir: opts.stateDir,
    since: opts.since,
    maxCommits: opts.maxCommits,
  });
  console.log(JSON.stringify(bundle, null, 2));
  return 0;
}

const isEntrypoint = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
