export function resolveNpmExecutable(platform) {
  return platform === "win32" ? "npm.cmd" : "npm";
}

export function resolveNpmInvocation(platform) {
  return {
    executable: resolveNpmExecutable(platform),
    shell: platform === "win32",
  };
}

export function resolveGlobalInstallInvocation(platform, packageSpec) {
  return {
    ...resolveNpmInvocation(platform),
    arguments: ["install", "--global", "--registry=https://registry.npmjs.org/", packageSpec],
  };
}
