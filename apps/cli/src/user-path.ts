import path from "node:path";

export interface ResolveUserPathOptions {
  readonly currentDirectory: string;
  readonly homeDirectory: string;
  readonly input: string;
  readonly platform?: NodeJS.Platform;
}

function expandHome(input: string, homeDirectory: string, pathApi: typeof path.posix): string {
  if (input === "~") {
    return homeDirectory;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return pathApi.join(homeDirectory, input.slice(2));
  }
  return input;
}

function windowsShellPath(input: string): string {
  const msys = /^\/([a-z])(?:\/(.*))?$/iu.exec(input);
  if (msys !== null) {
    return `${msys[1]?.toUpperCase()}:\\${(msys[2] ?? "").replaceAll("/", "\\")}`;
  }

  const mounted = /^\/(?:cygdrive|mnt)\/([a-z])(?:\/(.*))?$/iu.exec(input);
  if (mounted !== null) {
    return `${mounted[1]?.toUpperCase()}:\\${(mounted[2] ?? "").replaceAll("/", "\\")}`;
  }

  return input;
}

/**
 * Resolves a path supplied by a user or Agent without assuming one shell syntax.
 * Windows accepts native drive paths plus Git Bash/MSYS, Cygwin, and WSL-style
 * drive mounts. macOS and Linux retain normal POSIX semantics.
 */
export function resolveUserPath(options: ResolveUserPathOptions): string {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const expanded = expandHome(options.input, options.homeDirectory, pathApi);
  if (platform === "win32") {
    return pathApi.resolve(options.currentDirectory, windowsShellPath(expanded));
  }
  return pathApi.resolve(options.currentDirectory, expanded);
}
