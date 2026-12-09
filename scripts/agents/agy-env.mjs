// Shared path and agy discovery for the agent-team scripts. Works on Windows, macOS and Linux;
// no hard-coded user paths. Pure functions take `platform`/`homedir`/`env` so they can be tested.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

// The owner's main checkout, even when this script runs from a linked worktree.
export function resolveOwnerCheckout(fromDir = here) {
  const r = spawnSync(
    "git",
    ["-C", fromDir, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    {
      encoding: "utf8",
    }
  );
  const common = r.status === 0 ? r.stdout.trim() : "";
  if (common) return path.dirname(path.resolve(common));
  return path.resolve(fromDir, "../..");
}

// Worktree root: MUHASIB_WT, else <home>/muhasib-wt.
export function resolveWorktreeRoot({ env = process.env, homedir = os.homedir() } = {}) {
  return env.MUHASIB_WT || path.join(homedir, "muhasib-wt");
}

export const lessonsDir = (ownerCheckout) => path.join(ownerCheckout, ".claude", "team");

// Candidate agy install locations, in order, for a platform (after PATH and AGY_BIN).
export function agyFallbacks({
  platform = process.platform,
  homedir = os.homedir(),
  env = process.env,
} = {}) {
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.win32.join(homedir, "AppData", "Local");
    return [path.win32.join(local, "agy", "bin", "agy.exe")];
  }
  return [
    path.posix.join(homedir, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
}

// AGY_BIN override, then PATH, then the platform fallbacks. Returns a command/path or null.
export function findAgy({
  platform = process.platform,
  homedir = os.homedir(),
  env = process.env,
  exists = existsSync,
  which,
} = {}) {
  if (env.AGY_BIN) return env.AGY_BIN;
  const finder =
    which ??
    ((cmd) =>
      spawnSync(platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8" }).status ===
      0);
  if (finder("agy")) return "agy";
  return agyFallbacks({ platform, homedir, env }).find((p) => exists(p)) ?? null;
}

export const agyInstallHint =
  "agy (Antigravity CLI) was not found (AGY_BIN, PATH, or the platform default install dir). " +
  "Windows: irm https://antigravity.google/cli/install.ps1 | iex . macOS: use the official macOS install from antigravity.google. " +
  "Then run `agy` once interactively to sign in and verify with `agy --version`. See docs/agents/GEMINI-BUILDER-SETUP.md.";
