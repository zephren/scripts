import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCOPE = "@zephren/";
const PUBLISH_SCRIPT = "package:publish";
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies"] as const;
const POLL_TIMEOUT_MS = 60_000;
const POLL_INTERVAL_MS = 5_000;
const DEFAULT_LOCAL_PACKAGES_DIR = path.join(os.homedir(), "code", "packages");

interface PackageJson {
  name?: string;
  version?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  [key: string]: unknown;
}

export interface ZephrenPackage {
  name: string;
  label: string;
  dir: string;
  exists: boolean;
  hasPublishScript: boolean;
  deps: string[];
}

export interface ZephrenPublishOptions {
  rootDir?: string;
  localPackagesDir?: string;
}

/**
 * Reads and parses package.json in the given directory, returning null if it does not exist.
 */
function readPackageJson(dir: string): PackageJson | null {
  const pkgJsonPath = path.join(dir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    return null;
  }

  return JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as PackageJson;
}

/**
 * Returns sorted unscoped @zephren/* dependency names declared in a package.json.
 */
export function extractZephrenDeps(pkgJson: PackageJson): string[] {
  const allDeps = {
    ...pkgJson.dependencies,
    ...pkgJson.devDependencies,
    ...pkgJson.peerDependencies,
  };

  return Object.keys(allDeps)
    .filter((name) => name.startsWith(SCOPE))
    .map((name) => name.slice(SCOPE.length))
    .sort();
}

/**
 * Traverses all reachable local @zephren/* packages from the root project in
 * dependency-first (post-order) order so dependencies publish before dependents.
 */
export function collectZephrenPackages(
  rootDir: string,
  localPackagesDir: string = DEFAULT_LOCAL_PACKAGES_DIR
): ZephrenPackage[] {
  const rootPkg = readPackageJson(rootDir);
  if (!rootPkg) {
    return [];
  }

  const ordered: ZephrenPackage[] = [];
  const visited = new Set<string>();

  function visit(name: string): void {
    if (visited.has(name)) {
      return;
    }
    visited.add(name);

    const dir = path.resolve(localPackagesDir, name);
    const pkgJson = readPackageJson(dir);

    if (!pkgJson) {
      ordered.push({
        name,
        label: `${SCOPE}${name}`,
        dir,
        exists: false,
        hasPublishScript: false,
        deps: [],
      });
      return;
    }

    const deps = extractZephrenDeps(pkgJson);

    // Visit transitive @zephren/* dependencies first
    for (const depName of deps) {
      visit(depName);
    }

    ordered.push({
      name,
      label: pkgJson.name ?? `${SCOPE}${name}`,
      dir,
      exists: true,
      hasPublishScript: Boolean(pkgJson.scripts?.[PUBLISH_SCRIPT]),
      deps,
    });
  }

  for (const depName of extractZephrenDeps(rootPkg)) {
    visit(depName);
  }

  return ordered;
}

/**
 * Returns true if a local package git repository has uncommitted changes
 * or unpushed commits ahead of its upstream branch.
 */
export function hasPackageChanges(dir: string): boolean {
  const statusResult = Bun.spawnSync(["git", "status", "--porcelain"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });

  if (statusResult.exitCode !== 0) {
    return false;
  }

  if (statusResult.stdout.toString().trim().length > 0) {
    return true;
  }

  // Also detect local commits that have not yet been pushed to the remote
  const aheadResult = Bun.spawnSync(["git", "rev-list", "--count", "@{u}..HEAD"], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
  });

  if (aheadResult.exitCode === 0) {
    const aheadCount = Number.parseInt(aheadResult.stdout.toString().trim(), 10);
    if (aheadCount > 0) {
      return true;
    }
  }

  return false;
}

/**
 * Selects packages in dependency-first order that either have local changes
 * or depend (directly or transitively) on another selected package.
 */
export function selectPackagesToPublish(
  packages: ZephrenPackage[],
  hasChanges: (pkg: ZephrenPackage) => boolean = (pkg) => hasPackageChanges(pkg.dir)
): ZephrenPackage[] {
  const selectedNames = new Set<string>();
  const selected: ZephrenPackage[] = [];

  // Since packages are ordered dependencies-first, a single pass propagates
  // changes transitively to all dependent packages.
  for (const pkg of packages) {
    if (!pkg.exists || !pkg.hasPublishScript) {
      continue;
    }

    const hasChangedDep = pkg.deps.some((dep) => selectedNames.has(dep));
    if (hasChangedDep || hasChanges(pkg)) {
      selectedNames.add(pkg.name);
      selected.push(pkg);
    }
  }

  return selected;
}

/**
 * Checks the configured registry (bypassing Bun's manifest cache) for a specific package version.
 */
function isVersionAvailable(packageName: string, version: string, cwd: string): boolean {
  const result = Bun.spawnSync(
    ["bun", "info", "--no-cache", `${packageName}@${version}`, "version", "--json"],
    {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    }
  );

  if (result.exitCode !== 0) {
    return false;
  }

  const output = result.stdout.toString().trim();
  try {
    return JSON.parse(output) === version;
  } catch {
    return output === version;
  }
}

/**
 * Polls the registry until the newly published version is available, or fails after POLL_TIMEOUT_MS.
 */
async function waitForPublishedVersion(packageName: string, version: string, cwd: string): Promise<void> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  console.log(`[poll] Waiting for ${packageName}@${version} to become available...`);

  while (true) {
    if (isVersionAvailable(packageName, version, cwd)) {
      console.log(`[ready] ${packageName}@${version} is available in the registry.`);
      return;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      console.error(
        `[fail] ${packageName}@${version} was not available in the registry after ${POLL_TIMEOUT_MS / 1000}s.`
      );
      process.exit(1);
    }

    const remainingSec = Math.ceil(remainingMs / 1000);
    console.log(`  still waiting for ${packageName}@${version} (${remainingSec}s remaining)...`);
    await Bun.sleep(Math.min(POLL_INTERVAL_MS, remainingMs));
  }
}

/**
 * Preserves an existing ^ or ~ range prefix when updating a dependency version.
 */
export function formatUpdatedRange(currentRange: string, newVersion: string): string {
  const prefixMatch = currentRange.match(/^([\^~])/);
  return prefixMatch ? `${prefixMatch[1]}${newVersion}` : newVersion;
}

/**
 * Updates @zephren/* dependency versions in a directory's package.json to match
 * versions that were just published in this run, then runs `bun install --no-cache`
 * to install them and update bun.lock.
 */
export function updateZephrenDependencies(
  dir: string,
  label: string,
  publishedVersions: ReadonlyMap<string, string>
): void {
  if (publishedVersions.size === 0) {
    return;
  }

  const pkgJson = readPackageJson(dir);
  if (!pkgJson) {
    return;
  }

  const updates: string[] = [];

  for (const field of DEPENDENCY_FIELDS) {
    const deps = pkgJson[field];
    if (!deps) {
      continue;
    }

    for (const [depName, newVersion] of publishedVersions) {
      const currentRange = deps[depName];
      if (!currentRange) {
        continue;
      }

      const nextRange = formatUpdatedRange(currentRange, newVersion);
      if (nextRange !== currentRange) {
        deps[depName] = nextRange;
        updates.push(`${depName} (${field}: ${currentRange} -> ${nextRange})`);
      }
    }
  }

  if (updates.length === 0) {
    return;
  }

  const pkgJsonPath = path.join(dir, "package.json");
  fs.writeFileSync(pkgJsonPath, `${JSON.stringify(pkgJson, null, 2)}\n`, "utf8");
  console.log(`[update] ${label}: updated ${updates.join(", ")}`);

  // Install the newly published versions (--no-cache bypasses stale registry manifests)
  // so bun.lock stays in sync with package.json for CI's --frozen-lockfile check.
  console.log(`[install] ${label}: running \`bun install --no-cache\` to update lockfile...`);
  const result = Bun.spawnSync(["bun", "install", "--no-cache"], {
    cwd: dir,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  if (result.exitCode !== 0) {
    console.error(`[fail] ${label}: \`bun install --no-cache\` exited with code ${result.exitCode ?? 1}`);
    process.exit(result.exitCode ?? 1);
  }
}

/**
 * Updates @zephren/* dependency versions, runs `bun run package:publish` in a single
 * local @zephren/* package directory, then polls the registry until the new version is available.
 */
async function publishPackage(
  pkg: ZephrenPackage,
  publishedVersions: Map<string, string>,
  rootDir: string
): Promise<void> {
  if (!pkg.exists) {
    console.warn(`[skip] ${pkg.label}: local directory not found at ${pkg.dir}`);
    return;
  }

  if (!pkg.hasPublishScript) {
    console.log(`[skip] ${pkg.label}: no "${PUBLISH_SCRIPT}" script in package.json`);
    return;
  }

  // Update any @zephren/* dependencies that were just published before running package:publish
  // so the updated package.json is included in the publish commit.
  updateZephrenDependencies(pkg.dir, pkg.label, publishedVersions);

  console.log(`\n[publish] ${pkg.label} (${pkg.dir})`);
  const result = Bun.spawnSync(["bun", "run", PUBLISH_SCRIPT], {
    cwd: pkg.dir,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });

  if (result.exitCode !== 0) {
    console.error(`[fail] ${pkg.label} exited with code ${result.exitCode ?? 1}`);
    process.exit(result.exitCode ?? 1);
  }

  // Re-read package.json after publish to pick up the newly bumped version
  const updatedPkg = readPackageJson(pkg.dir);
  if (!updatedPkg?.version) {
    console.error(`[fail] ${pkg.label}: unable to read version from package.json after publish`);
    process.exit(1);
  }

  await waitForPublishedVersion(pkg.label, updatedPkg.version, rootDir);
  publishedVersions.set(pkg.label, updatedPkg.version);
}

/**
 * CLI entrypoint for publishing local @zephren/* packages in dependency order and updating version ranges.
 */
export async function runZephrenPublish(
  args: string[],
  options: ZephrenPublishOptions = {}
): Promise<void> {
  const rootDir = options.rootDir ?? process.cwd();
  const localPackagesDir = options.localPackagesDir ?? DEFAULT_LOCAL_PACKAGES_DIR;
  const packages = collectZephrenPackages(rootDir, localPackagesDir);
  const allNames = packages.map((pkg) => pkg.name);
  const requestedNames = args.map((arg) => (arg.startsWith(SCOPE) ? arg.slice(SCOPE.length) : arg));

  // Validate explicitly requested package names against discovered @zephren/* packages
  const unknown = requestedNames.filter((name) => !allNames.includes(name));
  if (unknown.length > 0) {
    console.error(`Unknown @zephren package(s) in dependency graph: ${unknown.join(", ")}`);
    console.error(`Available: ${allNames.join(", ")}`);
    process.exit(1);
  }

  const filterSet = requestedNames.length > 0 ? new Set(requestedNames) : null;
  const targets = filterSet
    ? packages.filter((pkg) => filterSet.has(pkg.name))
    : selectPackagesToPublish(packages);

  if (targets.length === 0) {
    console.log("[skip] No @zephren/* packages have changes to publish.");
    return;
  }

  console.log(`[plan] Publishing ${targets.map((pkg) => pkg.label).join(", ")}`);
  const publishedVersions = new Map<string, string>();

  for (const pkg of targets) {
    await publishPackage(pkg, publishedVersions, rootDir);
  }

  // Update the root project's package.json with the newly published @zephren/* versions
  const rootPkg = readPackageJson(rootDir);
  if (rootPkg) {
    updateZephrenDependencies(rootDir, rootPkg.name ?? path.basename(rootDir), publishedVersions);
  }
}
