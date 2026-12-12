import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCOPE = "@zephren/";
const DEFAULT_LOCAL_PACKAGES_DIR = path.join(os.homedir(), "code", "packages");

export type LinkMode = "link" | "unlink" | "status";

interface PackageJson {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface ProjectNode {
  label: string;
  dir: string;
  deps: string[];
}

export interface ZephrenLinksOptions {
  rootDir?: string;
  localPackagesDir?: string;
}

/**
 * Reads package.json in the given directory and returns its name and unscoped @zephren/* dependencies.
 */
export function readProjectZephrenDeps(projectDir: string): ProjectNode | null {
  const pkgJsonPath = path.join(projectDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    return null;
  }

  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as PackageJson;
  const allDeps = {
    ...pkgJson.dependencies,
    ...pkgJson.devDependencies,
  };

  const deps = Object.keys(allDeps)
    .filter((name) => name.startsWith(SCOPE))
    .map((name) => name.slice(SCOPE.length))
    .sort();

  return {
    label: pkgJson.name ?? path.basename(projectDir),
    dir: projectDir,
    deps,
  };
}

/**
 * Traverses the root project and all reachable local @zephren/* packages in ~/code/packages
 * so link/unlink/status operate across the full dependency graph in one command.
 */
export function collectProjects(
  rootDir: string,
  localPackagesDir: string = DEFAULT_LOCAL_PACKAGES_DIR
): ProjectNode[] {
  const projects: ProjectNode[] = [];
  const visited = new Set<string>();
  const queue: string[] = [path.resolve(rootDir)];

  while (queue.length > 0) {
    const currentDir = queue.shift()!;
    if (visited.has(currentDir)) {
      continue;
    }
    visited.add(currentDir);

    const project = readProjectZephrenDeps(currentDir);
    if (!project) {
      continue;
    }

    projects.push(project);

    for (const depName of project.deps) {
      const localDepDir = path.resolve(localPackagesDir, depName);
      if (!visited.has(localDepDir) && fs.existsSync(path.join(localDepDir, "package.json"))) {
        queue.push(localDepDir);
      }
    }
  }

  return projects;
}

/**
 * Returns lstat info for a path without throwing if the path does not exist.
 */
function safeLstat(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Replaces installed @zephren/* packages in a project's node_modules with symlinks to ~/code/packages/<name>.
 */
export function linkProject(
  project: ProjectNode,
  names: string[],
  localPackagesDir: string = DEFAULT_LOCAL_PACKAGES_DIR
): void {
  const scopeNodeModulesDir = path.join(project.dir, "node_modules", "@zephren");
  fs.mkdirSync(scopeNodeModulesDir, { recursive: true });

  console.log(`${project.label} (${project.dir}):`);
  for (const name of names) {
    const localPath = path.join(localPackagesDir, name);
    const targetPath = path.join(scopeNodeModulesDir, name);

    if (!fs.existsSync(localPath)) {
      console.warn(`  [skip] @zephren/${name}: local directory not found at ${localPath}`);
      continue;
    }

    // Use a relative symlink target (e.g. ../../../packages/<name>) to match existing repo convention
    const relativeTarget = path.relative(scopeNodeModulesDir, localPath);
    const existing = safeLstat(targetPath);

    if (existing?.isSymbolicLink()) {
      const currentResolved = path.resolve(scopeNodeModulesDir, fs.readlinkSync(targetPath));
      if (currentResolved === path.resolve(localPath)) {
        console.log(`  [ok]   @zephren/${name}: already linked -> ${relativeTarget}`);
        continue;
      }
    }

    if (existing) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    }

    fs.symlinkSync(relativeTarget, targetPath, "dir");
    console.log(`  [link] @zephren/${name} -> ${relativeTarget}`);
  }
}

/**
 * Removes @zephren/* symlinks in a project and runs `bun install` there to restore registry-installed versions.
 */
export function unlinkProject(project: ProjectNode, names: string[]): void {
  const scopeNodeModulesDir = path.join(project.dir, "node_modules", "@zephren");
  let removedCount = 0;

  console.log(`${project.label} (${project.dir}):`);
  for (const name of names) {
    const targetPath = path.join(scopeNodeModulesDir, name);
    const existing = safeLstat(targetPath);

    if (!existing) {
      console.log(`  [skip] @zephren/${name}: not present in node_modules`);
      continue;
    }

    if (!existing.isSymbolicLink()) {
      console.log(`  [ok]   @zephren/${name}: already using registry install`);
      continue;
    }

    fs.unlinkSync(targetPath);
    removedCount += 1;
    console.log(`  [unlink] @zephren/${name}`);
  }

  if (removedCount === 0) {
    console.log("  No @zephren symlinks found; skipping bun install.");
    return;
  }

  // Reinstall in this project so Bun restores the registry copies for the unlinked packages
  console.log(`  Running \`bun install\` in ${project.label} to restore registry packages...`);
  const result = Bun.spawnSync(["bun", "install"], {
    cwd: project.dir,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  if (result.exitCode !== 0) {
    process.exit(result.exitCode ?? 1);
  }
}

/**
 * Prints whether each @zephren/* package in a project is symlinked, registry-installed, or missing.
 */
export function printProjectStatus(project: ProjectNode, names: string[]): void {
  const scopeNodeModulesDir = path.join(project.dir, "node_modules", "@zephren");

  console.log(`${project.label} (${project.dir}):`);
  for (const name of names) {
    const targetPath = path.join(scopeNodeModulesDir, name);
    const existing = safeLstat(targetPath);

    if (!existing) {
      console.log(`  @zephren/${name}: missing`);
    } else if (existing.isSymbolicLink()) {
      console.log(`  @zephren/${name}: linked -> ${fs.readlinkSync(targetPath)}`);
    } else {
      console.log(`  @zephren/${name}: registry`);
    }
  }
}

/**
 * CLI entrypoint for linking, unlinking, or checking status of @zephren/* packages in a project.
 */
export function runZephrenLinks(args: string[], options: ZephrenLinksOptions = {}): void {
  const [rawMode, ...filterArgs] = args;
  const mode = rawMode as LinkMode | undefined;

  if (mode !== "link" && mode !== "unlink" && mode !== "status") {
    console.error("Usage: zephren-links <link|unlink|status> [package...]");
    process.exit(1);
  }

  const rootDir = options.rootDir ?? process.cwd();
  const localPackagesDir = options.localPackagesDir ?? DEFAULT_LOCAL_PACKAGES_DIR;
  const projects = collectProjects(rootDir, localPackagesDir);
  const allNames = Array.from(new Set(projects.flatMap((project) => project.deps))).sort();
  const requestedNames = filterArgs.map((arg) => (arg.startsWith(SCOPE) ? arg.slice(SCOPE.length) : arg));

  // Validate explicitly requested package names against all discovered @zephren dependencies
  const unknown = requestedNames.filter((name) => !allNames.includes(name));
  if (unknown.length > 0) {
    console.error(`Unknown @zephren package(s) in dependency graph: ${unknown.join(", ")}`);
    console.error(`Available: ${allNames.join(", ")}`);
    process.exit(1);
  }

  const filterSet = requestedNames.length > 0 ? new Set(requestedNames) : null;

  for (const project of projects) {
    const targetNames = filterSet
      ? project.deps.filter((name) => filterSet.has(name))
      : project.deps;

    if (targetNames.length === 0) {
      continue;
    }

    if (mode === "link") {
      linkProject(project, targetNames, localPackagesDir);
    } else if (mode === "unlink") {
      unlinkProject(project, targetNames);
    } else {
      printProjectStatus(project, targetNames);
    }
  }
}
