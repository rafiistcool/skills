#!/usr/bin/env node
// Zero-dependency Node (>=20) build & contract validator for rafistack.
// Checks manifests, versions, licenses, sources.json provenance, skill frontmatter,
// markdown links, prose paths, plugin layout, hooks, and Antigravity staging.
//
// Usage:
//   node tools/build-check.mjs [--stamp-versions] [--skip-agy-cli]

import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { stagePlugin } from "../installer/lib/bundle.mjs";
import { isMain, PLUGIN, PLUGIN_NAME, repoRelative, SKILLS } from "./plugin.mjs";
import { validateProsePaths, validateSkillsTree, walk } from "./validate-skills.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

const VERSIONED_MANIFESTS = [
  ".claude-plugin/marketplace.json",
  `${PLUGIN}/.claude-plugin/plugin.json`,
  `${PLUGIN}/.antigravity-plugin/plugin.json`,
  `${PLUGIN}/.codex-plugin/plugin.json`,
  "installer/package.json",
];

const REQUIRED_LICENSES = [
  "LICENSE",
  "LICENSE-PSTACK",
  "LICENSE-PSTACK-CLAUDE",
  "LICENSE-MATT-POCOCK",
  "LICENSE-cursor-team-kit",
  "LICENSE-thermos",
  "NOTICE.md",
  "NOTICE-skills.md",
];

const AGY_EXCLUDES = ["agents", "hooks/hooks.json", "hooks/codex-hooks.json"];

// Minimal YAML frontmatter parser for flat key-value scalars (including quoted
// strings and folded/literal blocks) used by Agent Skills SKILL.md files.
export function parseFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { data: null, body: text };
  const lines = match[1].split(/\r?\n/);
  const data = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const [, key, rawVal] = kv;
    const val = rawVal.trim();
    if (val === "|" || val === ">" || val === "|-" || val === ">-") {
      const folded = val.startsWith(">");
      const block = [];
      let baseIndent = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (!next.trim()) {
          block.push("");
          i++;
          continue;
        }
        const indent = next.match(/^( +)/)?.[1].length ?? 0;
        if (indent === 0) break;
        if (baseIndent === null) baseIndent = indent;
        block.push(next.slice(Math.min(indent, baseIndent)));
        i++;
      }
      data[key] = (folded ? block.join(" ") : block.join("\n")).trim();
    } else if (val === "true") {
      data[key] = true;
    } else if (val === "false") {
      data[key] = false;
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      data[key] = val.startsWith('"') ? JSON.parse(val) : val.slice(1, -1).replace(/''/g, "'");
    } else {
      data[key] = val;
    }
  }
  return { data, body: text.slice(match[0].length) };
}

function stampVersion(text, version, file) {
  const fields = text.match(/"version"\s*:\s*"[^"]*"/g) ?? [];
  if (fields.length !== 1) {
    throw new Error(`${file}: expected exactly 1 "version" field, found ${fields.length}`);
  }
  return text.replace(/("version"\s*:\s*)"[^"]*"/, `$1"${version}"`);
}

function readJson(rel) {
  const full = join(repo, rel);
  if (!existsSync(full)) throw new Error(`missing required file: ${rel}`);
  return JSON.parse(readFileSync(full, "utf8"));
}

function assertExecutable(rel) {
  const full = join(repo, PLUGIN, rel);
  if (!existsSync(full)) throw new Error(`${PLUGIN}/${rel} is missing`);
  const st = statSync(full);
  if (!st.isFile()) throw new Error(`${PLUGIN}/${rel} is not a file`);
  if (process.platform !== "win32" && !(st.mode & 0o111)) {
    throw new Error(`${PLUGIN}/${rel} is not executable`);
  }
}

function auditSkills() {
  const skillsDir = join(repo, SKILLS);
  const dirs = readdirSync(skillsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const seen = new Set();
  const records = [];
  for (const dir of dirs) {
    const skillPath = join(skillsDir, dir, "SKILL.md");
    if (!existsSync(skillPath)) throw new Error(`${SKILLS}/${dir}: missing SKILL.md`);
    const raw = readFileSync(skillPath, "utf8");
    const { data } = parseFrontmatter(raw);
    if (!data) throw new Error(`${SKILLS}/${dir}/SKILL.md: missing YAML frontmatter`);
    if (data.name !== dir) {
      throw new Error(`${SKILLS}/${dir}/SKILL.md: frontmatter name "${data.name}" != directory "${dir}"`);
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(data.name) || data.name.length > 64) {
      throw new Error(`${SKILLS}/${dir}/SKILL.md: invalid portable Agent Skills name "${data.name}"`);
    }
    if (seen.has(data.name)) throw new Error(`duplicate skill name: ${data.name}`);
    seen.add(data.name);

    if (typeof data.description !== "string" || !data.description.trim()) {
      throw new Error(`${SKILLS}/${dir}/SKILL.md: missing description frontmatter`);
    }
    if (data.description.length > 1024) {
      throw new Error(`${SKILLS}/${dir}/SKILL.md: description exceeds 1024 chars (${data.description.length})`);
    }

    const userInvocable = data["user-invocable"] !== false;
    const modelInvoked = data["disable-model-invocation"] !== true;
    const openaiPath = join(skillsDir, dir, "agents/openai.yaml");
    const openaiNoImplicit =
      existsSync(openaiPath) && /allow_implicit_invocation:\s*false/.test(readFileSync(openaiPath, "utf8"));

    if (dir.startsWith("principle-")) {
      if (userInvocable) throw new Error(`${SKILLS}/${dir}/SKILL.md: principle skill must set user-invocable: false`);
      if (!openaiNoImplicit) {
        throw new Error(`${SKILLS}/${dir}/agents/openai.yaml: principle skill must set allow_implicit_invocation: false`);
      }
    }

    records.push({
      name: dir,
      userInvocable,
      modelInvoked,
      openaiNoImplicit,
      descChars: data.description.length,
      bytes: Buffer.byteLength(raw, "utf8"),
    });
  }
  return records;
}

function validateSources(skillRecords) {
  const sources = readJson("sources.json");
  if (!sources.skills || typeof sources.skills !== "object") {
    throw new Error("sources.json: missing top-level 'skills' map");
  }
  const onDisk = new Set(skillRecords.map((r) => r.name));
  const declared = new Set(Object.keys(sources.skills));
  const missingInSources = [...onDisk].filter((name) => !declared.has(name));
  const missingOnDisk = [...declared].filter((name) => !onDisk.has(name));
  if (missingInSources.length) {
    throw new Error(`skills on disk missing from sources.json: ${missingInSources.join(", ")}`);
  }
  if (missingOnDisk.length) {
    throw new Error(`skills in sources.json missing on disk: ${missingOnDisk.join(", ")}`);
  }
  for (const [name, meta] of Object.entries(sources.skills)) {
    if (typeof meta.source !== "string" || !meta.source) {
      throw new Error(`sources.json[${name}]: missing 'source'`);
    }
    if (meta.source !== PLUGIN_NAME && (typeof meta.commit !== "string" || !/^[0-9a-f]{7,40}$/.test(meta.commit))) {
      throw new Error(`sources.json[${name}]: invalid commit hash "${meta.commit}"`);
    }
    if (typeof meta.modified !== "boolean") {
      throw new Error(`sources.json[${name}]: 'modified' must be boolean`);
    }
  }
  return sources;
}

function validateManifestsAndHooks(version, { stamp }) {
  for (const rel of VERSIONED_MANIFESTS) {
    const full = join(repo, rel);
    const before = readFileSync(full, "utf8");
    const after = stampVersion(before, version, rel);
    if (before !== after) {
      if (stamp) {
        writeFileSync(full, after);
        console.log(`stamped version ${version} -> ${rel}`);
      } else {
        throw new Error(`${rel}: version does not match VERSION (${version}); rerun with --stamp-versions`);
      }
    }
  }

  const claudeMarket = readJson(".claude-plugin/marketplace.json");
  const claudeEntry = claudeMarket.plugins?.find((p) => p.name === PLUGIN_NAME);
  if (!claudeEntry || claudeEntry.source !== `./${PLUGIN}`) {
    throw new Error(`.claude-plugin/marketplace.json: expected plugin "${PLUGIN_NAME}" with source "./${PLUGIN}"`);
  }

  const claudePlugin = readJson(`${PLUGIN}/.claude-plugin/plugin.json`);
  if (claudePlugin.name !== PLUGIN_NAME) {
    throw new Error(`${PLUGIN}/.claude-plugin/plugin.json: expected name "${PLUGIN_NAME}", got "${claudePlugin.name}"`);
  }
  if (Object.hasOwn(claudePlugin, "agents")) {
    throw new Error(`${PLUGIN}/.claude-plugin/plugin.json: omit "agents" so Claude Code loads agents/ by default`);
  }

  const agyPlugin = readJson(`${PLUGIN}/.antigravity-plugin/plugin.json`);
  if (agyPlugin.name !== PLUGIN_NAME) {
    throw new Error(`${PLUGIN}/.antigravity-plugin/plugin.json: expected name "${PLUGIN_NAME}", got "${agyPlugin.name}"`);
  }
  if (agyPlugin.logo && !existsSync(join(repo, PLUGIN, agyPlugin.logo))) {
    throw new Error(`${PLUGIN}/.antigravity-plugin/plugin.json: logo "${agyPlugin.logo}" not found`);
  }
  const agyHooks = readJson(`${PLUGIN}/hooks.json`);
  if (!agyHooks["rafistack-routing"]?.SessionStart?.length) {
    throw new Error(`${PLUGIN}/hooks.json: expected rafistack-routing.SessionStart`);
  }
  assertExecutable("hooks/session-start.sh");

  const codexMarket = readJson(".agents/plugins/marketplace.json");
  const codexEntry = codexMarket.plugins?.find((p) => p.name === PLUGIN_NAME);
  if (!codexEntry || codexEntry.source?.path !== `./${PLUGIN}`) {
    throw new Error(`.agents/plugins/marketplace.json: expected plugin "${PLUGIN_NAME}" with source.path "./${PLUGIN}"`);
  }
  const codexPlugin = readJson(`${PLUGIN}/.codex-plugin/plugin.json`);
  if (codexPlugin.name !== PLUGIN_NAME) {
    throw new Error(`${PLUGIN}/.codex-plugin/plugin.json: expected name "${PLUGIN_NAME}", got "${codexPlugin.name}"`);
  }
  if (!existsSync(join(repo, PLUGIN, codexPlugin.skills))) {
    throw new Error(`${PLUGIN}/.codex-plugin/plugin.json: skills path "${codexPlugin.skills}" not found`);
  }
  if (!existsSync(join(repo, PLUGIN, codexPlugin.hooks))) {
    throw new Error(`${PLUGIN}/.codex-plugin/plugin.json: hooks path "${codexPlugin.hooks}" not found`);
  }
  readJson(`${PLUGIN}/hooks/hooks.json`);
  readJson(`${PLUGIN}/hooks/codex-hooks.json`);
}

function validateLayout() {
  const pluginRoot = join(repo, PLUGIN);
  if (existsSync(join(pluginRoot, "commands"))) {
    throw new Error(`${PLUGIN}/commands/ must not exist (duplicates skill slash commands)`);
  }
  if (existsSync(join(pluginRoot, "plugin.json"))) {
    throw new Error(`${PLUGIN}/plugin.json must not exist (causes Codex to ignore .codex-plugin/plugin.json hooks)`);
  }
  const markers = [];
  for (const file of walk(pluginRoot)) {
    if (!lstatSync(file).isFile()) continue;
    const buf = readFileSync(file);
    if (buf.includes(0)) continue;
    buf
      .toString("utf8")
      .split("\n")
      .forEach((line, i) => {
        if (/^(<{7}|\|{7}|={7}|>{7})( |$)/.test(line)) {
          markers.push(`${repoRelative(repo, file)}:${i + 1}: ${line}`);
        }
      });
  }
  if (markers.length) {
    throw new Error(`unresolved merge conflict markers:\n${markers.join("\n")}`);
  }
  const agentsDir = join(pluginRoot, "agents");
  const pluginAgents = existsSync(agentsDir)
    ? readdirSync(agentsDir)
        .filter((f) => f.endsWith(".md"))
        .map((f) => basename(f, ".md"))
    : [];
  if (pluginAgents.length) {
    const nonTargetRefs = /\/poteto-mode\/references\/(copilot|dsh|grok|kimi|minimax|muse|omp|opencode|pi|vibe)[^/]*\.md$/;
    const badDispatches = [];
    for (const dir of [join(pluginRoot, "skills"), agentsDir]) {
      for (const file of walk(dir)) {
        if (!file.endsWith(".md") || nonTargetRefs.test(file)) continue;
        readFileSync(file, "utf8")
          .split("\n")
          .forEach((line, i) => {
            for (const [, raw] of line.matchAll(/subagent_type[\s"'`*]*[:=][\s"'`*]*([a-z0-9-]+(?::[a-z0-9-]+)?)/g)) {
              const bare = raw.includes(":") ? raw.split(":")[1] : raw;
              if (pluginAgents.includes(bare) && raw !== `${PLUGIN_NAME}:${bare}`) {
                badDispatches.push(`${repoRelative(repo, file)}:${i + 1}: subagent_type "${raw}" (expected "${PLUGIN_NAME}:${bare}")`);
              }
            }
          });
      }
    }
    if (badDispatches.length) {
      throw new Error(`plugin agent dispatches must use the "${PLUGIN_NAME}:" namespace:\n${badDispatches.join("\n")}`);
    }
  }
}

function validateAgyStaging({ skipAgyCli }) {
  const tempRoot = mkdtempSync(join(tmpdir(), "rafistack-agy-check-"));
  const staged = join(tempRoot, "rafistack-agy");
  try {
    stagePlugin(join(repo, PLUGIN), staged, { exclude: AGY_EXCLUDES });
    if (existsSync(join(staged, "agents"))) {
      throw new Error("Antigravity staged bundle must exclude agents/");
    }
    if (existsSync(join(staged, "hooks/hooks.json")) || existsSync(join(staged, "hooks/codex-hooks.json"))) {
      throw new Error("Antigravity staged bundle must exclude hooks/hooks.json and hooks/codex-hooks.json");
    }
    if (skipAgyCli) return "staged (agy CLI check skipped)";

    const which = spawnSync("which", ["agy"], { encoding: "utf8" });
    if (which.status !== 0) return "staged (agy not on PATH)";

    const res = spawnSync("agy", ["plugin", "validate", staged, "--strict"], { encoding: "utf8" });
    if (res.status !== 0) {
      throw new Error(`agy plugin validate --strict failed:\n${res.stdout}${res.stderr}`);
    }
    return `agy plugin validate --strict passed (${res.stdout.trim().split("\n").pop()})`;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function main() {
  const args = new Set(process.argv.slice(2));
  const stamp = args.has("--stamp-versions");
  const skipAgyCli = args.has("--skip-agy-cli");

  const version = readFileSync(join(repo, "VERSION"), "utf8").trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error(`VERSION must be MAJOR.MINOR.PATCH, got "${version}"`);
  }

  for (const license of REQUIRED_LICENSES) {
    if (!existsSync(join(repo, license))) throw new Error(`missing required license/notice file: ${license}`);
  }

  validateManifestsAndHooks(version, { stamp });
  validateLayout();
  const skillRecords = auditSkills();
  const sources = validateSources(skillRecords);
  validateSkillsTree(join(repo, SKILLS));
  validateProsePaths(join(repo, SKILLS));
  const agySummary = validateAgyStaging({ skipAgyCli });

  const modelInvoked = skillRecords.filter((r) => r.modelInvoked);
  const manualOnly = skillRecords.filter((r) => !r.modelInvoked);
  const principles = skillRecords.filter((r) => !r.userInvocable);
  const publicModelInvoked = modelInvoked.filter((r) => r.userInvocable);
  const largest = [...skillRecords].sort((a, b) => b.bytes - a.bytes)[0];
  const modifiedCount = Object.values(sources.skills).filter((s) => s.modified).length;

  console.log(`ok: rafistack v${version} build-check passed`);
  console.log(`  skills: ${skillRecords.length} total (${publicModelInvoked.length} public model-invoked, ${principles.length} principles [user-invocable:false], ${manualOnly.length} manual-only [disable-model-invocation:true])`);
  console.log(`  manual-only: ${manualOnly.map((r) => r.name).join(", ")}`);
  console.log(`  description budget (model-invoked): ${modelInvoked.reduce((a, r) => a + r.descChars, 0)} chars total (${publicModelInvoked.reduce((a, r) => a + r.descChars, 0)} chars excluding principles)`);
  console.log(`  largest SKILL.md: ${largest.name} (${largest.bytes} bytes)`);
  console.log(`  sources.json: ${Object.keys(sources.skills).length} tracked (${modifiedCount} modified)`);
  console.log(`  antigravity: ${agySummary}`);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`FAIL: ${error.message}`);
    process.exit(1);
  }
}
