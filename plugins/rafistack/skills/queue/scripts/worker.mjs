import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const potetoModeDir = resolve(scriptsDir, "..", "..", "poteto-mode");

export function resolvePotetoModeDir() {
  return potetoModeDir;
}

export function detectDefaultBranch(repoRoot) {
  try {
    const ref = execFileSync("git", ["-C", repoRoot, "symbolic-ref", "refs/remotes/origin/HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const prefix = "refs/remotes/origin/";
    if (ref.startsWith(prefix)) return ref.slice(prefix.length);
  } catch {
    // Fall back to checking local branches.
  }
  for (const candidate of ["main", "master"]) {
    try {
      execFileSync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${candidate}`], {
        stdio: "ignore",
      });
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return "main";
}

export function resolveEffectiveBaseBranch(repoRoot, config, detectFn = detectDefaultBranch) {
  const configured = typeof config?.queue?.baseBranch === "string" ? config.queue.baseBranch.trim() : "";
  return configured || detectFn(repoRoot);
}

export function resolveBaseRef(repoRoot, defaultBranch) {
  const remoteRef = `origin/${defaultBranch}`;
  try {
    execFileSync("git", ["-C", repoRoot, "fetch", "origin", defaultBranch], {
      stdio: "ignore",
    });
    execFileSync("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/remotes/${remoteRef}`], {
      stdio: "ignore",
    });
    return remoteRef;
  } catch {
    return defaultBranch;
  }
}

export function prepareWorktree({ repoRoot, worktreePath, branch, baseRef }) {
  mkdirSync(dirname(worktreePath), { recursive: true });
  if (existsSync(worktreePath)) {
    try {
      execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", worktreePath], {
        stdio: "ignore",
      });
    } catch {
      // Fall through to prune.
    }
    execFileSync("git", ["-C", repoRoot, "worktree", "prune"], { stdio: "ignore" });
  }
  execFileSync("git", ["-C", repoRoot, "worktree", "add", "-B", branch, worktreePath, baseRef], {
    stdio: "pipe",
  });
  return worktreePath;
}

/**
 * Removes a worktree and its local branch. T3 refuses to create a worktree for
 * a branch that already exists locally, so a retry on the `t3` harness frees
 * the ticket branch first. Deleting it matches `worktree add -B`, which resets
 * the branch to the base on every attempt.
 */
export function removeWorktreeAndBranch({ repoRoot, worktreePath, branch }) {
  cleanupWorktree({ repoRoot, worktreePath });
  if (!branch) return;
  // After a crash the ticket may not know the T3 worktree that still holds the branch.
  cleanupWorktree({ repoRoot, worktreePath: findWorktreeForBranch({ repoRoot, branch }) });
  try {
    execFileSync("git", ["-C", repoRoot, "branch", "-D", branch], { stdio: "ignore" });
  } catch {
    // The branch does not exist locally.
  }
}

/** Path of the linked worktree that has `branch` checked out, or null. Never the main checkout. */
export function findWorktreeForBranch({ repoRoot, branch }) {
  let out;
  try {
    out = execFileSync("git", ["-C", repoRoot, "worktree", "list", "--porcelain"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
  const entries = out.split("\n\n").map((block) => {
    const lines = block.split("\n");
    return {
      path: lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length) || null,
      branch: lines.find((l) => l.startsWith("branch "))?.slice("branch ".length) || null,
    };
  });
  const match = entries.slice(1).find((e) => e.branch === `refs/heads/${branch}`);
  return match?.path || null;
}

export function cleanupWorktree({ repoRoot, worktreePath }) {
  if (!worktreePath || !existsSync(worktreePath)) return;
  try {
    execFileSync("git", ["-C", repoRoot, "worktree", "remove", "--force", worktreePath], {
      stdio: "ignore",
    });
    execFileSync("git", ["-C", repoRoot, "worktree", "prune"], { stdio: "ignore" });
  } catch {
    // Best-effort cleanup; leave no crash on already-removed trees.
  }
}

function formatVerificationBlock(config) {
  const lines = [];
  const packages = config?.packages && typeof config.packages === "object" ? Object.entries(config.packages) : [];
  if (packages.length > 0) {
    lines.push("- Run verification commands for every modified package (skip `ciOnly` commands locally and leave them to CI):");
    for (const [name, pkg] of packages) {
      if (pkg.skip) {
        lines.push(`  - \`${name}\` (\`${pkg.path}\`): SKIP locally (${pkg.skip})`);
        continue;
      }
      const ciOnly = new Set(Array.isArray(pkg.ciOnly) ? pkg.ciOnly : []);
      const cmds = Object.entries(pkg.commands || {}).filter(
        ([, cmd]) => typeof cmd === "string" && cmd.trim().length > 0,
      );
      if (!cmds.length) continue;
      lines.push(`  - \`${name}\` (\`${pkg.path}\`):`);
      for (const [key, cmd] of cmds) {
        const tag = ciOnly.has(key) ? " [CI-only]" : "";
        lines.push(`    - ${key}${tag}: \`${cmd}\``);
      }
    }
  }

  const commands = config?.commands || {};
  const rootCiOnly = new Set(Array.isArray(commands.ciOnly) ? commands.ciOnly : []);
  const rootCmdLines = ["lint", "typecheck", "testFast", "test", "build"]
    .filter((key) => typeof commands[key] === "string" && commands[key].trim().length > 0)
    .map((key) => {
      const tag = rootCiOnly.has(key) ? " [CI-only]" : "";
      return `  - ${key}${tag}: \`${commands[key]}\``;
    });

  if (rootCmdLines.length > 0) {
    lines.push(
      packages.length > 0
        ? "- Root verification commands:"
        : "- Run all configured local verification commands before pushing (leave `[CI-only]` commands to CI):",
      ...rootCmdLines,
    );
  }

  if (!lines.length) {
    lines.push("- Run the repository's real test and build commands before pushing.");
  }

  return lines.join("\n");
}

// The queue reads a worker's result when its turn ends, so work left running
// in the background after that is lost to it.
const FOREGROUND_RULE =
  "- Run every check and test in the foreground and wait for it. Do not end your turn while anything still runs in the background; push before you end it.";

/** True when a worker reply carries the `PR_URL=` line the prompts ask for. */
// T3 keeps a finished thread in the sidebar until it is settled, and the queue's
// CLI cannot settle one, so the reviewer settles its own thread. A re-review
// message wakes it again.
const SETTLE_RULE =
  "- Before your final response, call the T3 tool `t3_thread_organize` with action `settle` and no threadId. It settles this finished review thread when your turn ends.";

export function hasPrUrlTag(text) {
  return /PR_URL=https?:\/\//.test(String(text || ""));
}

export function buildWorkerPrompt({ issue, branch, baseBranch = "", worktreePath, config, attempt, previousError }) {
  const retryBlock = previousError
    ? [
        "",
        `## Previous attempt (${attempt - 1}) failed`,
        previousError,
        "Fix the root cause before opening or updating the PR.",
      ]
    : [];

  const targetBase = baseBranch || config?.queue?.baseBranch || "";
  const prReference = config?.queue?.prReference
    ? `whose description contains the line \`${config.queue.prReference.replaceAll("{id}", issue.id)}\``
    : `referencing ${issue.id}`;
  const prInstruction = targetBase
    ? `- Push \`${branch}\` and open one ready-for-review pull request (never draft) targeting \`${targetBase}\` ${prReference}.`
    : `- Push \`${branch}\` and open one ready-for-review pull request (never draft) ${prReference}.`;

  return [
    `Read ${potetoModeDir}/worker.md before anything else.`,
    `Also read ${potetoModeDir}/SKILL.md in full and follow poteto-mode.`,
    "",
    `## Goal`,
    `Deliver ticket ${issue.id}: ${issue.title}`,
    "",
    `## Ticket details`,
    issue.specId ? `Spec: ${issue.specId}` : "Spec: standalone",
    issue.url ? `Reference: ${issue.url}` : "",
    "",
    issue.description || "(No description provided.)",
    ...retryBlock,
    "",
    "## Workspace and delivery contract",
    worktreePath
      ? `- Work directly inside this isolated worktree: ${worktreePath}`
      : "- Your working directory is an isolated worktree created for this ticket. Work there.",
    `- You are already on branch \`${branch}\`. Do not create nested git worktrees.`,
    "- Do not ask questions. Make reversible decisions and document tradeoffs in the PR body.",
    formatVerificationBlock(config),
    FOREGROUND_RULE,
    prInstruction,
    "- Do not merge the pull request. The queue runner handles serial merging.",
    "- End your final response with a line in the exact form: `PR_URL=<pull-request-url>`.",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

export function buildReviewPrompt({ ticket, issue, baseRef, pr, reviewer }) {
  const roleLabel = reviewer?.role ? ` (${reviewer.role})` : "";
  return [
    `Read ${potetoModeDir}/worker.md before anything else.`,
    "",
    `## Independent PR Review${roleLabel}`,
    `Review PR #${pr?.number || ticket.prNumber || "unknown"} for ticket ${ticket.id}: ${issue?.title || ticket.title}`,
    pr?.url ? `PR URL: ${pr.url}` : "",
    `Diff range: \`git diff ${baseRef}...HEAD\``,
    "",
    "## Instructions",
    "- Inspect the full diff and changed files. Do not modify tracked files, commit, or merge.",
    "- Read the repository's root agent rules (AGENTS.md, or CLAUDE.md when there is none). A change that breaks one of those rules is blocking, even when it does not crash.",
    "- Focus on real bugs, regressions, security issues, missing edge cases, and violations of the ticket intent.",
    "- Ignore pure style nits or speculative future risks.",
    "- Verify any non-trivial concern against the actual code (or run a read-only check/test).",
    reviewer?.harness === "t3" ? SETTLE_RULE : "",
    "- End your final response with an exact verdict line:",
    "  - `REVIEW_VERDICT=APPROVE` when no blocking issues exist",
    "  - `REVIEW_VERDICT=CHANGES_REQUESTED` followed by concise bullet findings with file paths and line numbers when blocking issues exist.",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The message the review gate sends to the worker thread that owns the ticket:
 * fix the findings on the same branch and push, or decline.
 */
export function buildReviewFixPrompt({ ticket, pr, findings, round, maxRounds }) {
  const heading = (f) => (f.source === "ci" || f.source === "rebase" ? `### ${f.label}` : `### Reviewer ${f.label}`);
  return [
    `## Fix round ${round}/${maxRounds} for ${ticket.id}`,
    `The queue's merge gate sent PR #${pr?.number || ticket.prNumber || "unknown"}${pr?.url ? ` (${pr.url})` : ""} back to you.`,
    "",
    ...findings.flatMap((f) => [heading(f), f.details, ""]),
    "## What to do",
    `- Fix every finding in your worktree on branch \`${ticket.branch}\`, with a test where the finding is a bug, run the checks, and push to the same branch. Do not open a new pull request.`,
    FOREGROUND_RULE,
    "- Verify each finding against the code first. When a finding is wrong, do not change the code for it. Say why in your reply and end it with the line `REVIEW_FIX=DECLINED`; a human then decides.",
    "- Do not merge the pull request. CI and the review gate check the pushed head.",
    "- End your final response with a line in the exact form: `PR_URL=<pull-request-url>`.",
  ].join("\n");
}

/** The message a reviewer gets in its own thread once the worker pushed fixes for its findings. */
export function buildRereviewPrompt({ ticket, baseRef, pr }) {
  return [
    `## Re-review PR #${pr?.number || ticket.prNumber || "unknown"} for ${ticket.id}`,
    `The worker pushed fixes for the findings you requested. Your checkout now is at the new head${pr?.headRefOid ? ` \`${pr.headRefOid.slice(0, 12)}\`` : ""}.`,
    `Diff range: \`git diff ${baseRef}...HEAD\``,
    "",
    "- Check that each of your findings is fixed, and that the fix introduced no new real bug or regression.",
    "- Do not modify tracked files, commit, or merge.",
    SETTLE_RULE,
    "- End your final response with an exact verdict line:",
    "  - `REVIEW_VERDICT=APPROVE` when no blocking issues remain",
    "  - `REVIEW_VERDICT=CHANGES_REQUESTED` followed by concise bullet findings with file paths and line numbers when blocking issues remain.",
  ].join("\n");
}

/**
 * True when the worker's reply to a review fix round declines the findings.
 * Only the marker on its own line counts: a reply that fixed the findings may
 * name it, as in "I am not ending with `REVIEW_FIX=DECLINED`".
 */
export function declinedReviewFix(text) {
  return /^[\s>*_`-]*REVIEW_FIX=DECLINED[\s.*_`]*$/m.test(String(text || ""));
}

/**
 * `summary` is short enough for a ticket's `lastError`. `details` is the full
 * text after the verdict line, which the worker thread gets to fix.
 */
export function parseReviewVerdict(text) {
  if (!text) return { verdict: "UNKNOWN", summary: "Empty reviewer output", details: "" };
  const matches = [...String(text).matchAll(/REVIEW_VERDICT=(APPROVE|CHANGES_REQUESTED)/g)];
  if (!matches.length) {
    const tail = String(text).trim().slice(-500);
    return { verdict: "UNKNOWN", summary: tail, details: tail };
  }
  const last = matches[matches.length - 1];
  const verdict = last[1];
  const tail = String(text).slice(last.index + last[0].length).trim();
  const details = tail || String(text).trim().slice(-2000);
  return { verdict, summary: details.slice(0, 800), details };
}

/**
 * Puts a reviewer's worktree on the PR's current head, so a re-review in the
 * reviewer's own T3 thread reads the fixed code. Re-creates the worktree when
 * it was removed.
 */
export function refreshReviewCheckout({ repoRoot, worktreePath, branch }) {
  execFileSync("git", ["-C", repoRoot, "fetch", "origin", branch], { stdio: "pipe" });
  const head = `refs/remotes/origin/${branch}`;
  if (existsSync(worktreePath)) {
    execFileSync("git", ["-C", worktreePath, "checkout", "--force", "--detach", head], { stdio: "pipe" });
    return;
  }
  execFileSync("git", ["-C", repoRoot, "worktree", "prune"], { stdio: "ignore" });
  mkdirSync(dirname(worktreePath), { recursive: true });
  execFileSync("git", ["-C", repoRoot, "worktree", "add", "--detach", worktreePath, head], { stdio: "pipe" });
}

/**
 * T3 needs a provider instance and a model together, so the `t3` harness takes
 * `queue.model` as `<provider>/<model>` (for example `claudeAgent/claude-opus-5-5`).
 * An empty model runs on the T3 project's default model.
 */
export function parseT3Model(model) {
  if (!model) return null;
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    throw new Error(`t3 harness needs the model as <provider>/<model>, e.g. claudeAgent/claude-opus-5-5 (got "${model}")`);
  }
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

// Each T3 provider names its reasoning-effort option differently.
function t3EffortOptionId(provider) {
  const id = provider.toLowerCase();
  if (id.includes("codex")) return "reasoningEffort";
  if (id.includes("antigravity")) return "thought_level";
  return "effort";
}

export function buildRuntimeInvocation({
  harness,
  model = "",
  effort = "",
  prompt,
  worktreePath,
  repoRoot = "",
  baseRef = "",
  branch = "",
  title = "",
  threadId = "",
}) {
  const trimmedModel = typeof model === "string" ? model.trim() : "";
  const trimmedEffort = typeof effort === "string" ? effort.trim() : "";

  switch (harness) {
    case "antigravity": {
      const args = ["-p", prompt, "--mode", "auto", "--output-format", "json", "--dangerously-skip-permissions"];
      if (trimmedModel) args.push("--model", trimmedModel);
      if (trimmedEffort) args.push("--effort", trimmedEffort);
      return { bin: "agy", args };
    }
    case "claude": {
      const args = ["-p", prompt, "--output-format", "json", "--no-session-persistence", "--dangerously-skip-permissions"];
      if (trimmedModel) args.push("--model", trimmedModel);
      if (trimmedEffort) args.push("--effort", trimmedEffort);
      return { bin: "claude", args };
    }
    case "codex": {
      const args = ["exec", "-C", worktreePath, "--json", "--ephemeral", "--sandbox", "workspace-write", "--approve-for-me"];
      if (trimmedModel) args.push("-m", trimmedModel);
      if (trimmedEffort) args.push("-c", `model_reasoning_effort=${trimmedEffort}`);
      args.push(prompt);
      return { bin: "codex", args };
    }
    case "t3": {
      // A follow-up goes to the thread that already owns the work, in its worktree and model.
      if (threadId) return { bin: "t3", args: ["thread", "send", threadId, prompt, "--wait", "--json"] };
      // T3 creates the worktree itself (`--worktree <base>`), so the thread
      // shows up in the T3 sidebar bound to that checkout.
      const args = ["thread", "start", repoRoot, prompt, "--worktree", baseRef];
      if (title) args.push("--title", title);
      if (branch) args.push("--branch", branch);
      const t3Model = parseT3Model(trimmedModel);
      if (t3Model) {
        args.push("--provider", t3Model.provider, "--model", t3Model.model);
        if (trimmedEffort) {
          args.push("--option", `${t3EffortOptionId(t3Model.provider)}=${trimmedEffort}`);
        }
      }
      args.push("--wait", "--json");
      return { bin: "t3", args };
    }
    default:
      throw new Error(`Unsupported queue harness: ${harness}`);
  }
}

export function extractPrUrl(text) {
  if (!text) return null;
  const tagged = /PR_URL=(https?:\/\/[^\s"'<>]+)/.exec(text);
  if (tagged) return tagged[1];
  const ghMatch = /(https?:\/\/github\.com\/[^\s"'<>]+\/pull\/\d+)/.exec(text);
  if (ghMatch) return ghMatch[1];
  return null;
}

export function parsePrNumber(prUrl) {
  const match = /\/pull\/(\d+)(?:$|[/?#])/.exec(String(prUrl || ""));
  return match ? Number(match[1]) : null;
}

export function lookupPrByBranch({ repoRoot, branch }) {
  try {
    const out = execFileSync(
      "gh",
      ["pr", "list", "--head", branch, "--state", "open", "--json", "url,number,headRefOid,isDraft", "--limit", "1"],
      { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const items = JSON.parse(out);
    if (Array.isArray(items) && items.length > 0) return items[0];
  } catch {
    // gh unavailable or not a GitHub repo.
  }
  return null;
}

/**
 * The newest thread titled `title` created after `since` (ms), as
 * `{ threadId, link }`, or null when T3 lists none within `tries` attempts.
 */
export async function findT3ThreadByTitle({ repoRoot, title, since, tries = 15, delayMs = 2000 }) {
  for (let i = 0; i < tries; i++) {
    try {
      const out = execFileSync("t3", ["thread", "list", "--json"], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const parsed = JSON.parse(out);
      const threads = Array.isArray(parsed) ? parsed : parsed.threads || [];
      const match = threads.find((t) => t.title === title && Date.parse(t.createdAt) >= since);
      if (match?.threadId) return { threadId: match.threadId, link: match.link || null };
    } catch {
      // T3 not reachable this time; try again.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs));
  }
  return null;
}

/** The one-line JSON that `t3 thread start --wait --json` prints. */
export function parseT3Result(text) {
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value.threadId === "string") return value;
    } catch {
      // Not the result line.
    }
  }
  return null;
}

/**
 * Current state of a T3 thread, with its latest assistant message as `reply`.
 * `status` is "missing" when T3 no longer knows the thread, and null when T3
 * could not be asked (server down), so the caller tries again later.
 */
export function readT3Thread({ threadId, repoRoot }) {
  const none = { link: null, worktreePath: null, branch: null, runId: null, reply: "" };
  if (!threadId) return { status: "missing", ...none };
  try {
    const out = execFileSync("t3", ["thread", "show", threadId, "--json", "--messages", "1"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(out);
    const thread = parsed.thread || {};
    const lastAssistant = (parsed.messages || []).filter((m) => m.role === "assistant").at(-1);
    return {
      status: thread.status || null,
      link: thread.link || null,
      worktreePath: thread.worktreePath || null,
      branch: thread.branch || null,
      runId: thread.latestRunId || null,
      reply: lastAssistant?.text || "",
    };
  } catch (error) {
    const missing = /no longer available|not found/i.test(String(error.stderr || ""));
    return { status: missing ? "missing" : null, ...none };
  }
}

const sleepFor = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/**
 * Waits for a process from `spawnWorkerProcess` and returns its `outcome` and
 * `readReply`. A `t3 thread start|send --wait` CLI can exit without its result
 * line while the thread works on (130 when its stream to the T3 server is
 * cut), so then the thread decides, not the exit code:
 * - completed: a success with the thread's reply, as if the CLI had printed it.
 * - still open, or T3 cannot be asked: `outcome.threadOpen`, so the caller
 *   polls the thread instead of starting another attempt. With `follow` (a
 *   reviewer, which has no ticket of its own to poll from) this polls the
 *   thread until it stops running; a thread that then waits counts as a question.
 * - failed, gone, or no thread id: the CLI's failure stands.
 * The thread id comes from `threadId` (a `send`) or `proc.threadStarted`,
 * because `start` prints it only at the end. After a `send`, a completed
 * thread whose run is still `proc.priorRunId` never started the new turn.
 */
export async function settleWorker({ proc, harness, repoRoot, threadId = "", follow = false, deps = {} }) {
  const outcome = await proc.done;
  const readReply = () => proc.readLog();
  if (harness !== "t3" || outcome.spawnError || outcome.exitCode === 0 || outcome.thread) {
    return { outcome, readReply };
  }
  const id = threadId || (await proc.threadStarted)?.threadId || null;
  if (!id) return { outcome, readReply };

  const readThread = deps.readT3Thread || readT3Thread;
  const sleep = deps.sleep || sleepFor;
  let state = readThread({ threadId: id, repoRoot });
  // In `follow` a server that stays unreachable ends the wait instead of holding the merge gate forever.
  for (let unreachable = 0; follow && (state.status === "running" || (state.status === null && unreachable < 10)); ) {
    unreachable = state.status === null ? unreachable + 1 : 0;
    await sleep(deps.t3PollMs ?? 30000);
    state = readThread({ threadId: id, repoRoot });
  }
  const thread = {
    id,
    status: state.status,
    error: null,
    link: state.link || null,
    worktreePath: state.worktreePath || null,
    branch: state.branch || null,
  };
  const newTurn = !(proc.priorRunId && state.runId === proc.priorRunId);
  if (state.status === "completed" && newTurn) {
    return { outcome: { exitCode: 0, signal: null, spawnError: null, thread }, readReply: () => state.reply || "" };
  }
  if (follow && state.status === "waiting") {
    return { outcome: { exitCode: 2, signal: null, spawnError: null, waitingForHuman: true, thread }, readReply: () => state.reply || "" };
  }
  if (!follow && (state.status === "running" || state.status === "waiting" || state.status === null)) {
    return { outcome: { ...outcome, threadOpen: true, thread }, readReply };
  }
  return { outcome: { ...outcome, thread }, readReply };
}

/**
 * Starts a worker or reviewer and resolves `done` when it exits. On the `t3`
 * harness the outcome also carries `thread` ({ id, link, worktreePath, branch,
 * status, error }) and `waitingForHuman` (exit code 2: the thread asked a
 * question), and `readLog` returns the agent's final reply. `thread` is null
 * when the CLI printed no result; `settleWorker` then asks the thread itself.
 */
export function spawnWorkerProcess({
  harness,
  model = "",
  effort = "",
  prompt,
  worktreePath,
  logPath,
  repoRoot = "",
  baseRef = "",
  branch = "",
  title = "",
  threadId = "",
  env = process.env,
}) {
  mkdirSync(dirname(logPath), { recursive: true });
  let invocation;
  try {
    invocation = buildRuntimeInvocation({ harness, model, effort, prompt, worktreePath, repoRoot, baseRef, branch, title, threadId });
  } catch (error) {
    return {
      pid: null,
      done: Promise.resolve({ exitCode: 1, signal: null, spawnError: error.message }),
      readLog: () => "",
    };
  }
  const { bin, args } = invocation;
  const isT3 = harness === "t3";
  // The run a `send` follows on, so `settleWorker` can tell its new turn from the last one.
  const priorRunId = isT3 && threadId ? readT3Thread({ threadId, repoRoot }).runId : null;
  const readRawLog = () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");
  const logFd = openSync(logPath, "w");
  const child = spawn(bin, args, {
    cwd: isT3 ? repoRoot : worktreePath,
    env,
    stdio: ["ignore", logFd, logFd],
    // Its own process group: Ctrl-C on the queue loop stops the loop, which then
    // waits for running workers, instead of killing them mid-work.
    detached: true,
  });

  const done = new Promise((resolveDone) => {
    child.once("error", (error) => {
      closeSync(logFd);
      resolveDone({ exitCode: 127, signal: null, spawnError: error.message });
    });
    child.once("exit", (code, signal) => {
      closeSync(logFd);
      const outcome = { exitCode: code ?? 1, signal: signal ?? null, spawnError: null };
      if (isT3) {
        const result = parseT3Result(readRawLog());
        outcome.waitingForHuman = outcome.exitCode === 2 && result?.status === "waiting";
        if (result) {
          const { link, worktreePath, branch } = readT3Thread({ threadId: result.threadId, repoRoot });
          outcome.thread = {
            id: result.threadId,
            status: result.status || null,
            error: result.error || null,
            link,
            worktreePath,
            branch,
          };
        } else {
          outcome.thread = null;
        }
      }
      resolveDone(outcome);
    });
  });

  return {
    pid: child.pid,
    done,
    priorRunId,
    // `t3 thread start --wait` prints the thread id only at the end. Finding the
    // new thread by title right away lets a later queue loop take it over.
    threadStarted: isT3 && !threadId && title ? findT3ThreadByTitle({ repoRoot, title, since: Date.now() - 5000 }) : null,
    readLog: () => {
      const raw = readRawLog();
      if (!isT3) return raw;
      const result = parseT3Result(raw);
      return typeof result?.reply === "string" ? result.reply : raw;
    },
  };
}
