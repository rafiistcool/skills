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
    "## Workspace and delivery contract (Merge Level A)",
    `- Work directly inside this isolated worktree: ${worktreePath}`,
    `- You are already on branch \`${branch}\`. Do not create nested git worktrees.`,
    "- Do not ask questions. Make reversible decisions and document tradeoffs in the PR body.",
    formatVerificationBlock(config),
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
    "- Focus on real bugs, regressions, security issues, missing edge cases, and violations of the ticket intent.",
    "- Ignore pure style nits or speculative future risks.",
    "- Verify any non-trivial concern against the actual code (or run a read-only check/test).",
    "- End your final response with an exact verdict line:",
    "  - `REVIEW_VERDICT=APPROVE` when no blocking issues exist",
    "  - `REVIEW_VERDICT=CHANGES_REQUESTED` followed by concise bullet findings with file paths and line numbers when blocking issues exist.",
  ]
    .filter(Boolean)
    .join("\n");
}

export function parseReviewVerdict(text) {
  if (!text) return { verdict: "UNKNOWN", summary: "Empty reviewer output" };
  const matches = [...String(text).matchAll(/REVIEW_VERDICT=(APPROVE|CHANGES_REQUESTED)/g)];
  if (!matches.length) {
    return { verdict: "UNKNOWN", summary: String(text).trim().slice(-500) };
  }
  const last = matches[matches.length - 1];
  const verdict = last[1];
  const tail = String(text).slice(last.index + last[0].length).trim();
  const summary = tail || String(text).trim().slice(-500);
  return { verdict, summary: summary.slice(0, 800) };
}

export function buildRuntimeInvocation({ harness, model = "", effort = "", prompt, worktreePath }) {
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

export function spawnWorkerProcess({ harness, model = "", effort = "", prompt, worktreePath, logPath, env = process.env }) {
  mkdirSync(dirname(logPath), { recursive: true });
  const { bin, args } = buildRuntimeInvocation({ harness, model, effort, prompt, worktreePath });
  const logFd = openSync(logPath, "w");
  const child = spawn(bin, args, {
    cwd: worktreePath,
    env,
    stdio: ["ignore", logFd, logFd],
  });

  const done = new Promise((resolveDone) => {
    child.once("error", (error) => {
      closeSync(logFd);
      resolveDone({ exitCode: 127, signal: null, spawnError: error.message });
    });
    child.once("exit", (code, signal) => {
      closeSync(logFd);
      resolveDone({ exitCode: code ?? 1, signal: signal ?? null, spawnError: null });
    });
  });

  return {
    pid: child.pid,
    done,
    readLog: () => (existsSync(logPath) ? readFileSync(logPath, "utf8") : ""),
  };
}
