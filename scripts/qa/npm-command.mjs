// Spawn options for running npm. On Windows npm is a `.cmd` shim, which
// Node cannot spawn directly (ENOENT for "npm", EINVAL for "npm.cmd"
// on Node >= 18.20/20.12), so run it via cmd.exe /c without shell:true (which warns
// DEP0190). Callers must pass only fixed, trusted arguments: cmd re-parses them.
export function npmInvocation(args, platform = process.platform) {
  if (platform === "win32")
    return { command: "cmd.exe", args: ["/d", "/s", "/c", "npm", ...args], shell: false };
  return { command: "npm", args, shell: false };
}
