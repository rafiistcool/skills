import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

export function buildWorkerPrompt({ issue, branch, worktreePath, config, attempt, previousError }) {
  const commands = config.commands || {};
  const cmdLines = Object.entries(commands)
    .filter(([, cmd]) => typeof cmd === "string" && cmd.trim().length > 0)
    .map(([name, cmd]) => `- ${name}: \`${cmd}\``);

  const retryBlock = previousError
    ? [
        "",
        `## Previous attempt (${attempt - 1}) failed`,
        previousError,
        "Fix the root cause before opening or updating the PR.",
      ]
    : [];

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
    cmdLines.length
      ? `- Run all configured verification commands before pushing:\n${cmdLines.join("\n")}`
      : "- Run the repository's real test and build commands before pushing.",
    `- Push \`${branch}\` and open one ready-for-review pull request (never draft) referencing ${issue.id}.`,
    "- Do not merge the pull request. The queue runner handles serial merging.",
    "- End your final response with a line in the exact form: `PR_URL=<pull-request-url>`.",
  ]
    .filter((line) => line !== undefined)
    .join("\n");
}

export function buildRuntimeInvocation({ harness, prompt, worktreePath }) {
  switch (harness) {
    case "antigravity":
      return {
        bin: "agy",
        args: ["-p", prompt, "--mode", "auto", "--output-format", "json", "--dangerously-skip-permissions"],
      };
    case "claude":
      return {
        bin: "claude",
        args: ["-p", prompt, "--output-format", "json", "--no-session-persistence", "--dangerously-skip-permissions"],
      };
    case "codex":
      return {
        bin: "codex",
        args: [
          "exec",
          "-C",
          worktreePath,
          "--json",
          "--ephemeral",
          "--sandbox",
          "workspace-write",
          "--approve-for-me",
          prompt,
        ],
      };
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

export function spawnWorkerProcess({ harness, prompt, worktreePath, logPath, env = process.env }) {
  mkdirSync(dirname(logPath), { recursive: true });
  const { bin, args } = buildRuntimeInvocation({ harness, prompt, worktreePath });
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
