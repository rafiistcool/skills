import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LINEAR_ENDPOINT = "https://api.linear.app/graphql";

/** A setting only the user can fix, so trying again does not help. */
export class ConfigError extends Error {}

async function linearGraphQL(apiKey, query, variables = {}, fetchImpl = globalThis.fetch) {
  const response = await fetchImpl(LINEAR_ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: apiKey,
    },
    body: JSON.stringify({ query, variables }),
  });
  if (response.status === 401) {
    throw new ConfigError("Linear rejected LINEAR_API_KEY (HTTP 401). Export a valid key.");
  }
  if (!response.ok) {
    throw new Error(`Linear API HTTP ${response.status}: ${await response.text()}`);
  }
  const payload = await response.json();
  if (payload.errors?.length) {
    throw new Error(`Linear GraphQL error: ${payload.errors.map((e) => e.message).join("; ")}`);
  }
  return payload.data;
}

const NOT_STARTED_STATES = new Set(["triage", "backlog", "unstarted"]);

export function normalizeLinearIssues(nodes) {
  const blockedByMap = new Map();
  for (const node of nodes) {
    blockedByMap.set(node.identifier, new Set());
  }

  for (const node of nodes) {
    for (const rel of node.relations?.nodes || []) {
      if (rel.type === "blocks" && rel.relatedIssue?.identifier) {
        const target = rel.relatedIssue.identifier;
        if (!blockedByMap.has(target)) blockedByMap.set(target, new Set());
        blockedByMap.get(target).add(node.identifier);
      }
    }
    for (const inv of node.inverseRelations?.nodes || []) {
      if (inv.type === "blocks" && inv.issue?.identifier) {
        blockedByMap.get(node.identifier).add(inv.issue.identifier);
      }
    }
  }

  return nodes.map((node) => ({
    id: node.identifier,
    internalId: node.id,
    teamId: node.team?.id || null,
    specId: node.parent?.identifier || null,
    specTitle: node.parent?.title || null,
    title: node.title,
    description: node.description || "",
    url: node.url || null,
    stateType: node.state?.type || "unstarted",
    priority: typeof node.priority === "number" ? node.priority : 0,
    createdAt: node.createdAt || "",
    labels: (node.labels?.nodes || []).map((l) => l.name),
    labelIds: Object.fromEntries((node.labels?.nodes || []).map((l) => [l.name, l.id])),
    blockedBy: [...(blockedByMap.get(node.identifier) || [])].sort(),
  }));
}

export function createLinearTracker({ team, apiKey = process.env.LINEAR_API_KEY, fetchImpl = globalThis.fetch }) {
  if (!team) {
    throw new Error("tracker.team is required for the Linear tracker. Run /setup to configure it.");
  }

  if (!apiKey) {
    throw new Error("LINEAR_API_KEY is not set. Export LINEAR_API_KEY to use the Linear tracker.");
  }

  let cachedTeamMeta = null;

  async function getTeamMeta() {
    if (cachedTeamMeta) return cachedTeamMeta;
    const data = await linearGraphQL(
      apiKey,
      `query TeamMeta($key: String!) {
        teams(filter: { key: { eq: $key } }) {
          nodes {
            id
            key
            labels { nodes { id name } }
            states { nodes { id name type position } }
          }
        }
      }`,
      { key: team },
      fetchImpl,
    );
    const node = data.teams?.nodes?.[0];
    if (!node) throw new Error(`Linear team "${team}" not found`);
    cachedTeamMeta = node;
    return node;
  }

  async function ensureLabelId(labelName) {
    const meta = await getTeamMeta();
    const existing = meta.labels.nodes.find((l) => l.name === labelName);
    if (existing) return existing.id;
    const created = await linearGraphQL(
      apiKey,
      `mutation CreateLabel($input: IssueLabelCreateInput!) {
        issueLabelCreate(input: $input) {
          success
          issueLabel { id name }
        }
      }`,
      { input: { name: labelName, teamId: meta.id } },
      fetchImpl,
    );
    const label = created.issueLabelCreate?.issueLabel;
    if (!label?.id) throw new Error(`Failed to create Linear label "${labelName}"`);
    meta.labels.nodes.push(label);
    return label.id;
  }

  return {
    provider: "linear",

    async fetchIssues() {
      const allNodes = [];
      let after = null;
      let hasNextPage = true;
      while (hasNextPage) {
        const data = await linearGraphQL(
          apiKey,
          `query TeamIssues($team: String!, $after: String) {
            issues(
              first: 100
              after: $after
              filter: { team: { key: { eq: $team } } }
            ) {
              pageInfo { hasNextPage endCursor }
              nodes {
                id
                identifier
                title
                description
                url
                priority
                createdAt
                team { id }
                state { name type }
                parent { id identifier title }
                labels { nodes { id name } }
                relations { nodes { type relatedIssue { identifier } } }
                inverseRelations { nodes { type issue { identifier } } }
              }
            }
          }`,
          { team, after },
          fetchImpl,
        );
        allNodes.push(...(data.issues?.nodes || []));
        hasNextPage = Boolean(data.issues?.pageInfo?.hasNextPage);
        after = data.issues?.pageInfo?.endCursor || null;
      }
      return normalizeLinearIssues(allNodes);
    },

    async markNeedsHuman(issue, { readyLabel, blockedLabel, comment }) {
      const blockedId = await ensureLabelId(blockedLabel);
      const nextLabelIds = new Set(
        Object.entries(issue.labelIds || {})
          .filter(([name]) => name !== readyLabel)
          .map(([, id]) => id),
      );
      nextLabelIds.add(blockedId);

      await linearGraphQL(
        apiKey,
        `mutation EscalateIssue($id: String!, $labelIds: [String!]!) {
          issueUpdate(id: $id, input: { labelIds: $labelIds }) { success }
        }`,
        { id: issue.internalId, labelIds: [...nextLabelIds] },
        fetchImpl,
      );

      if (comment) {
        await linearGraphQL(
          apiKey,
          `mutation AddComment($issueId: String!, $body: String!) {
            commentCreate(input: { issueId: $issueId, body: $body }) { success }
          }`,
          { issueId: issue.internalId, body: comment },
          fetchImpl,
        );
      }
    },

    /** Undoes markNeedsHuman: the ticket carries the ready label again. */
    async markResumed(issue, { readyLabel, blockedLabel }) {
      const readyId = await ensureLabelId(readyLabel);
      const nextLabelIds = new Set(
        Object.entries(issue.labelIds || {})
          .filter(([name]) => name !== blockedLabel)
          .map(([, id]) => id),
      );
      nextLabelIds.add(readyId);
      await linearGraphQL(
        apiKey,
        `mutation ResumeIssue($id: String!, $labelIds: [String!]!) {
          issueUpdate(id: $id, input: { labelIds: $labelIds }) { success }
        }`,
        { id: issue.internalId, labelIds: [...nextLabelIds] },
        fetchImpl,
      );
    },

    /** Moves an issue that has not started yet to the team's first started state (In Progress). */
    async markStarted(issue) {
      if (!NOT_STARTED_STATES.has(String(issue.stateType || "").toLowerCase())) return;
      const meta = await getTeamMeta();
      const [startedState] = meta.states.nodes
        .filter((s) => s.type === "started")
        .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      if (!startedState) return;
      await linearGraphQL(
        apiKey,
        `mutation StartIssue($id: String!, $stateId: String!) {
          issueUpdate(id: $id, input: { stateId: $stateId }) { success }
        }`,
        { id: issue.internalId, stateId: startedState.id },
        fetchImpl,
      );
    },

    async markMerged(issue, { readyLabel, comment }) {
      const meta = await getTeamMeta();
      const completedState = meta.states.nodes.find((s) => s.type === "completed");
      const nextLabelIds = Object.entries(issue.labelIds || {})
        .filter(([name]) => name !== readyLabel)
        .map(([, id]) => id);
      const input = { labelIds: nextLabelIds };
      if (completedState) input.stateId = completedState.id;

      await linearGraphQL(
        apiKey,
        `mutation CompleteIssue($id: String!, $input: IssueUpdateInput!) {
          issueUpdate(id: $id, input: $input) { success }
        }`,
        { id: issue.internalId, input },
        fetchImpl,
      );

      if (comment) {
        await linearGraphQL(
          apiKey,
          `mutation AddComment($issueId: String!, $body: String!) {
            commentCreate(input: { issueId: $issueId, body: $body }) { success }
          }`,
          { issueId: issue.internalId, body: comment },
          fetchImpl,
        );
      }
    },
  };
}

/**
 * Local file tracker compatible with /to-tickets local format:
 * .scratch/<feature-slug>/issues/<NN>-<slug>.md
 */
export function createLocalTracker({ repoRoot }) {
  const scratchRoot = join(repoRoot, ".scratch");

  function parseTicketFile(specSlug, fileName, filePath) {
    const content = readFileSync(filePath, "utf8");
    const titleMatch = /^#\s+(.+)$/m.exec(content);
    const statusMatch = /^\*\*Status:\*\*\s*(.+)$/m.exec(content);
    const blockedMatch = /^\*\*Blocked by:\*\*\s*(.+)$/m.exec(content);
    const numMatch = /^(\d+)-/.exec(fileName);
    const num = numMatch ? numMatch[1] : fileName.replace(/\.md$/, "");
    const id = `${specSlug}-${num}`;

    const rawStatus = (statusMatch ? statusMatch[1].trim() : "ready-for-agent").toLowerCase();
    const stateType = rawStatus === "merged" || rawStatus === "done" ? "completed" : "unstarted";
    const labels = rawStatus === "merged" || rawStatus === "done" ? [] : [rawStatus];

    const rawBlocked = blockedMatch ? blockedMatch[1].trim() : "";
    const blockedBy = [];
    if (rawBlocked && !/^none\b/i.test(rawBlocked)) {
      for (const match of rawBlocked.matchAll(/\b(\d{2,})\b/g)) {
        blockedBy.push(`${specSlug}-${match[1]}`);
      }
    }

    return {
      id,
      filePath,
      specId: specSlug,
      specTitle: specSlug,
      title: titleMatch ? titleMatch[1].trim() : fileName,
      description: content,
      url: filePath,
      stateType,
      priority: Number(num) || 99,
      createdAt: fileName,
      labels,
      blockedBy,
    };
  }

  function updateLocalStatus(issue, newStatus, note) {
    if (!issue.filePath || !existsSync(issue.filePath)) return;
    let content = readFileSync(issue.filePath, "utf8");
    if (/^\*\*Status:\*\*.*$/m.test(content)) {
      content = content.replace(/^\*\*Status:\*\*.*$/m, `**Status:** ${newStatus}`);
    } else {
      content = `${content.trimEnd()}\n\n**Status:** ${newStatus}\n`;
    }
    if (note) {
      content = `${content.trimEnd()}\n\n<!-- rafistack-queue -->\n${note}\n`;
    }
    writeFileSync(issue.filePath, content, "utf8");
  }

  return {
    provider: "local",

    async fetchIssues() {
      if (!existsSync(scratchRoot)) return [];
      const issues = [];
      for (const specEntry of readdirSync(scratchRoot, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (!specEntry.isDirectory()) continue;
        const issuesDir = join(scratchRoot, specEntry.name, "issues");
        if (!existsSync(issuesDir)) continue;
        for (const file of readdirSync(issuesDir).sort()) {
          if (!file.endsWith(".md")) continue;
          issues.push(parseTicketFile(specEntry.name, file, join(issuesDir, file)));
        }
      }
      return issues;
    },

    async markNeedsHuman(issue, { blockedLabel, comment }) {
      updateLocalStatus(issue, blockedLabel, comment);
    },

    async markMerged(issue, { comment }) {
      updateLocalStatus(issue, "merged", comment);
    },

    async markResumed(issue, { readyLabel }) {
      updateLocalStatus(issue, readyLabel);
    },
  };
}

export function createTracker(config, { repoRoot, env = process.env, fetchImpl = globalThis.fetch }) {
  const provider = config.tracker?.provider || "linear";
  if (provider === "linear") {
    return createLinearTracker({
      team: config.tracker.team,
      apiKey: env.LINEAR_API_KEY,
      fetchImpl,
    });
  }
  if (provider === "local") {
    return createLocalTracker({ repoRoot });
  }
  throw new Error(`Tracker provider "${provider}" is not yet supported by tools/queue (supported: linear, local).`);
}
