import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  collectProjects,
  collectZephrenPackages,
  formatUpdatedRange,
  linkProject,
} from "../src";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zephren-scripts-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@zephren/scripts", () => {
  it("collectProjects traverses root and transitive @zephren dependencies", () => {
    const tmp = createTempDir();
    const rootDir = path.join(tmp, "app");
    const packagesDir = path.join(tmp, "packages");

    writeJson(path.join(rootDir, "package.json"), {
      name: "sample-app",
      dependencies: { "@zephren/feature": "^0.1.0", react: "^18.0.0" },
    });
    writeJson(path.join(packagesDir, "feature", "package.json"), {
      name: "@zephren/feature",
      dependencies: { "@zephren/common": "^0.1.0" },
    });
    writeJson(path.join(packagesDir, "common", "package.json"), {
      name: "@zephren/common",
    });

    const projects = collectProjects(rootDir, packagesDir);
    expect(projects.map((p) => p.label)).toEqual([
      "sample-app",
      "@zephren/feature",
      "@zephren/common",
    ]);
    expect(projects[0]?.deps).toEqual(["feature"]);
    expect(projects[1]?.deps).toEqual(["common"]);
    expect(projects[2]?.deps).toEqual([]);
  });

  it("linkProject creates relative symlinks to local packages", () => {
    const tmp = createTempDir();
    const rootDir = path.join(tmp, "app");
    const packagesDir = path.join(tmp, "packages");
    const commonDir = path.join(packagesDir, "common");

    writeJson(path.join(rootDir, "package.json"), {
      name: "sample-app",
      dependencies: { "@zephren/common": "^0.1.0" },
    });
    writeJson(path.join(commonDir, "package.json"), {
      name: "@zephren/common",
    });

    const [project] = collectProjects(rootDir, packagesDir);
    linkProject(project!, ["common"], packagesDir);

    const symlinkPath = path.join(rootDir, "node_modules", "@zephren", "common");
    expect(fs.lstatSync(symlinkPath).isSymbolicLink()).toBe(true);
    const resolvedTarget = path.resolve(path.dirname(symlinkPath), fs.readlinkSync(symlinkPath));
    expect(resolvedTarget).toBe(path.resolve(commonDir));
  });

  it("collectZephrenPackages orders dependencies before dependents", () => {
    const tmp = createTempDir();
    const rootDir = path.join(tmp, "app");
    const packagesDir = path.join(tmp, "packages");

    writeJson(path.join(rootDir, "package.json"), {
      name: "sample-app",
      dependencies: { "@zephren/feature": "^0.1.0" },
    });
    writeJson(path.join(packagesDir, "feature", "package.json"), {
      name: "@zephren/feature",
      dependencies: { "@zephren/common": "^0.1.0" },
      scripts: { "package:publish": "echo publish" },
    });
    writeJson(path.join(packagesDir, "common", "package.json"), {
      name: "@zephren/common",
      scripts: { "package:publish": "echo publish" },
    });

    const ordered = collectZephrenPackages(rootDir, packagesDir);
    expect(ordered.map((p) => p.name)).toEqual(["common", "feature"]);
    expect(ordered.every((p) => p.exists && p.hasPublishScript)).toBe(true);
  });

  it("formatUpdatedRange preserves range prefixes", () => {
    expect(formatUpdatedRange("^0.1.0", "0.1.1")).toBe("^0.1.1");
    expect(formatUpdatedRange("~0.1.0", "0.1.1")).toBe("~0.1.1");
    expect(formatUpdatedRange("0.1.0", "0.1.1")).toBe("0.1.1");
  });
});
