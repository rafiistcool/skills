import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const installerRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

const entryExists = (path) => {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
};

export function repoRootDir() {
  const candidate = join(installerRoot, "..");
  if (existsSync(join(candidate, "plugins", "rafistack", ".claude-plugin", "plugin.json"))) {
    return candidate;
  }
  return null;
}

// The tarball carries installer/plugin; a repo checkout carries plugins/rafistack beside installer/.
export function bundledPluginSource() {
  for (const dir of [join(installerRoot, "plugin"), join(installerRoot, "..", "plugins", "rafistack")]) {
    if (existsSync(join(dir, ".claude-plugin", "plugin.json"))) return dir;
  }
  throw new Error("bundled rafistack plugin not found next to this installer");
}

export const stableDir = ({ home, env }) =>
  join(env.XDG_DATA_HOME || join(home, ".local", "share"), "rafistack", "rafistack");

// Filter for cpSync from `root`: judge the path below root, because root itself
// sits under node_modules when the installer runs from an npm install.
export const withoutNodeModules = (root) => (src) =>
  !relative(root, src).split(sep).includes("node_modules");

const SCRATCH_NAME = /^\.rafistack-stage-(?:(\d+)-(.+)-)?[A-Za-z0-9]{6}$/;

const running = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

// Copy into a scratch directory beside the destination, then swap, so a rerun
// converges and a crash leaves the previous copy whole. `exclude` accepts either
// top-level names (e.g. "agents") or posix relative paths (e.g. "hooks/hooks.json").
export function stagePlugin(source, dest, { exclude = [], add = [] } = {}) {
  const keep = withoutNodeModules(source);
  const topExcludes = new Set(exclude.filter((e) => !e.includes("/")));
  const pathExcludes = exclude.filter((e) => e.includes("/"));
  const filter = (src) => {
    if (!keep(src)) return false;
    const relPosix = relative(source, src).split(sep).join("/");
    if (!relPosix) return true;
    const top = relPosix.split("/")[0];
    if (topExcludes.has(top)) return false;
    if (pathExcludes.some((ex) => relPosix === ex || relPosix.startsWith(`${ex}/`))) return false;
    return true;
  };
  mkdirSync(dirname(dest), { recursive: true });
  const scratch = mkdtempSync(join(dirname(dest), `.rafistack-stage-${process.pid}-${basename(dest)}-`));
  const fresh = join(scratch, "new");
  const old = join(scratch, "old");
  try {
    cpSync(source, fresh, { recursive: true, filter });
    for (const { from, to } of add) {
      const entry = join(source, from);
      mkdirSync(dirname(join(fresh, to)), { recursive: true });
      cpSync(entry, join(fresh, to), { recursive: true, filter: withoutNodeModules(entry) });
    }
    if (entryExists(dest)) renameSync(dest, old);
    renameSync(fresh, dest);
  } catch (error) {
    if (!entryExists(dest) && entryExists(old)) renameSync(old, dest);
    throw error;
  } finally {
    if (entryExists(dest) || !entryExists(old)) rmSync(scratch, { recursive: true, force: true });
  }
  return removeEarlierScratch(dest);
}

function removeEarlierScratch(dest) {
  const parent = dirname(dest);
  let names;
  try {
    names = readdirSync(parent);
  } catch (error) {
    return [`could not list ${parent}: ${error.code ?? error.message}`];
  }
  const warnings = [];
  for (const name of names) {
    const match = SCRATCH_NAME.exec(name);
    if (!match) continue;
    const [, pid, owner] = match;
    if (pid && (owner !== basename(dest) || running(Number(pid)))) continue;
    const path = join(parent, name);
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      warnings.push(`could not remove ${path}: ${error.code ?? error.message}`);
    }
  }
  return warnings;
}
