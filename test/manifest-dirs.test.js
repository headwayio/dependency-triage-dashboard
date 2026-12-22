"use strict";

// Advisories are updated in the directory of the manifest Dependabot reported them against.
//
// A repo can hold several independent projects — a Rails app at the root, an Electron app in
// desktop/electron/ with its own package.json and lockfile. Running every step at the clone
// root meant `npm audit fix` never touched the nested lockfile and the overrides fallback
// wrote inert entries into the ROOT package.json: a PR that looked like a fix and fixed
// nothing. These pin the pieces that route each advisory to its own project.

const { test } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { groupPackagesByDir, applyJsOverrides, isIntendedFile, prBody } = require("../lib/updater");
const { manifestDir, packageDirs, annotatePackages } = require("../lib/github");

const ELECTRON = "desktop/electron/package-lock.json";

test("a manifest path maps to the project directory that owns it", () => {
  assert.equal(manifestDir(ELECTRON), "desktop/electron");
  assert.equal(manifestDir("package-lock.json"), ".");
  assert.equal(manifestDir("/Gemfile.lock"), ".");
  assert.equal(manifestDir(null), ".", "an alert with no manifest stays at the root, as before");
});

test("groups flagged packages by manifest directory, root first", () => {
  const groups = groupPackagesByDir([
    { pkg: "fast-uri", ecosystem: "npm", manifest: ELECTRON },
    { pkg: "rack", ecosystem: "rubygems", manifest: "Gemfile.lock" },
    { pkg: "nanoid", ecosystem: "npm", manifest: null },
    // One advisory reported in two manifests is one row per project.
    { pkg: "brace-expansion", ecosystem: "npm", manifest: "package-lock.json", manifests: ["package-lock.json", ELECTRON] },
  ]);

  assert.deepEqual([...groups.keys()], [".", "desktop/electron"]);
  assert.deepEqual(groups.get(".").map((p) => p.pkg), ["rack", "nanoid", "brace-expansion"]);
  assert.deepEqual(groups.get("desktop/electron").map((p) => p.pkg), ["fast-uri", "brace-expansion"]);
  assert.ok(groups.get("desktop/electron").every((p) => p.dir === "desktop/electron"));
});

test("a repo whose alerts all live in a nested project never touches the root", () => {
  const groups = groupPackagesByDir([{ pkg: "electron", ecosystem: "npm", manifest: ELECTRON }]);
  assert.deepEqual([...groups.keys()], ["desktop/electron"]);
  assert.deepEqual([...groupPackagesByDir([]).keys()], ["."], "no packages still yields the root");
});

test("overrides land in the nested package.json and leave the root untouched", (t) => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "deps-dashboard-manifest-"));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const rootPkg = JSON.stringify({ name: "app", overrides: { glob: "13.0.6" } }, null, 2) + "\n";
  fs.writeFileSync(path.join(repo, "package.json"), rootPkg);
  fs.writeFileSync(path.join(repo, "package-lock.json"), "{}\n");
  const nested = path.join(repo, "desktop", "electron");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "package.json"), JSON.stringify({ name: "desktop" }, null, 2) + "\n");
  fs.writeFileSync(path.join(nested, "package-lock.json"), "{}\n");

  const [rel] = groupPackagesByDir([{ pkg: "fast-uri", ecosystem: "npm", manifest: ELECTRON }]).keys();
  const field = applyJsOverrides(path.join(repo, rel), new Map([["fast-uri", "3.1.8"]]));

  assert.equal(field, "overrides");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(nested, "package.json"), "utf8")).overrides, {
    "fast-uri": ">=3.1.8 <4",
  });
  assert.equal(fs.readFileSync(path.join(repo, "package.json"), "utf8"), rootPkg);
});

test("the staging allowlist accepts a nested project lockfile and manifest", () => {
  assert.ok(isIntendedFile(ELECTRON));
  assert.ok(isIntendedFile("desktop/electron/package.json"));
  assert.ok(!isIntendedFile("desktop/electron/src/main.ts"));
  assert.ok(!isIntendedFile(".beads/issues.jsonl"));
});

test("a nested package is classified against its own lockfile, not the root one", () => {
  // The root resolves brace-expansion 5.0.12; the Electron app still ships 1.1.18. Reading the
  // root lockfile reported this advisory as "already satisfied" when it was not.
  const pkg = { pkg: "brace-expansion", ecosystem: "npm", patched: "1.1.21", manifest: ELECTRON };
  annotatePackages([pkg], null, {
    ".": { "brace-expansion": "5.0.12" },
    "desktop/electron": { "brace-expansion": "1.1.18" },
  });
  assert.equal(pkg.installed, "1.1.18");
  assert.equal(pkg.majorRequired, false);

  // Reported in both projects: the lowest copy is the one the advisory is about.
  const both = { pkg: "brace-expansion", ecosystem: "npm", patched: "1.1.21", manifests: ["package-lock.json", ELECTRON] };
  assert.deepEqual(packageDirs(both), [".", "desktop/electron"]);
  annotatePackages([both], null, { ".": { "brace-expansion": "1.1.25" }, "desktop/electron": { "brace-expansion": "1.1.18" } });
  assert.equal(both.installed, "1.1.18");
});

test("the PR body names each row's directory only when a nested project is involved", () => {
  const repo = { defaultBranch: "main" };
  const row = (dir) => ({ severity: "high", ecosystem: "npm", pkg: "fast-uri", installed: "3.1.5", patched: "3.1.8", target: "3.1.8", bump: "patch", ghsa: "GHSA-x", dir });

  const nested = prBody(repo, [], [{ ecosystem: "npm", pkg: "electron", resolved: "42.4.0", floor: "42.10.0", reason: "capped", dir: "desktop/electron" }], [row("desktop/electron")]);
  assert.match(nested, /\| Directory \| Severity \|/);
  assert.match(nested, /\| `desktop\/electron\/` \| high \| npm \| `fast-uri` \|/);
  assert.match(nested, /\| `desktop\/electron\/` \| npm \| `electron` \| 42\.4\.0 \|/);

  const rootOnly = prBody(repo, [], [], [row(".")]);
  assert.doesNotMatch(rootOnly, /Directory/);
  assert.match(rootOnly, /^\| high \| npm \| `fast-uri` \|/m);
});
