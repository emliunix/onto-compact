#!/usr/bin/env node
// Pinned doc-verify runner. The pin is a full commit hash of emliunix/home.conf.
//
// Why this exists: `npm exec --package=github:emliunix/home.conf#<rev>` is not a
// trustworthy pin. npm caches git deps in ways that let a stale build serve a newer
// rev's spec (observed 2026-12-02: a build predating the pinned rev answered for it,
// missing the module-* libraries), and the repo's `prepare` script exits 128 inside
// npm's git-clone tempdir for newer revs, so the exec fails silently with no output.
// A gate that depends on cache state is a gate that lies. This runner makes the pin
// physical: clone the exact rev once into .doc-verify-engine/<rev>/, build it there,
// and exec its cli.js directly.
import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const PINNED_REV = "9435cdd1bd67849d2bd6917a494303a1c3a183a7";
const REPO = "git@github.com:emliunix/home.conf";
const ROOT = execSync("git rev-parse --show-toplevel", { encoding: "utf8" }).trim();
const engineDir = join(ROOT, ".doc-verify-engine", PINNED_REV);
const cli = join(engineDir, "doc-verify", "dist", "cli.js");

if (!existsSync(cli)) {
  mkdirSync(join(ROOT, ".doc-verify-engine"), { recursive: true });
  if (!existsSync(join(engineDir, ".git"))) {
    execFileSync("git", ["clone", "--quiet", REPO, engineDir], { stdio: "inherit" });
  }
  execFileSync("git", ["-C", engineDir, "checkout", "--quiet", PINNED_REV], { stdio: "inherit" });
  execFileSync("npm", ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: engineDir, stdio: "inherit",
  });
  // tsc build only — the repo's `build` script is what npm prepare runs, minus the
  // git-dir dance that fails outside a real checkout.
  execFileSync("npm", ["run", "build"], { cwd: engineDir, stdio: "inherit" });
}
execFileSync(process.execPath, [cli, ...process.argv.slice(2)], {
  cwd: ROOT, stdio: "inherit",
});
