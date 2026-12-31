import { existsSync } from "node:fs";
import { win32 } from "node:path";
import process from "node:process";
import { setTimeout as pause } from "node:timers/promises";

const macApps = [
  {
    name: "OrbStack",
    app: "/Applications/OrbStack.app",
    bin: "/Applications/OrbStack.app/Contents/MacOS/xbin/docker",
  },
  {
    name: "Docker Desktop",
    app: "/Applications/Docker.app",
    bin: "/Applications/Docker.app/Contents/Resources/bin/docker",
  },
];
function desktopApps(platform, env) {
  if (platform === "darwin") return macApps;
  if (platform !== "win32") return [];
  return [
    ...(env.LOCALAPPDATA ? [win32.join(env.LOCALAPPDATA, "Programs", "DockerDesktop")] : []),
    win32.join(env.ProgramFiles ?? "C:\\Program Files", "Docker", "Docker"),
  ].map((root) => ({
    name: "Docker Desktop",
    app: win32.join(root, "Docker Desktop.exe"),
    bin: win32.join(root, "resources", "bin", "docker.exe"),
  }));
}
function stop(code, stage = "docker", info = {}) {
  throw Object.assign(new Error(code), { code, stage, ...info });
}
function local(endpoint) {
  if (!/^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/u.test(endpoint))
    stop("LOCAL_ENGINE_REQUIRED", "context");
}
export async function prepareEngine({
  invoke,
  env,
  dir,
  action,
  allowInstall,
  log,
  platform = process.platform,
  exists = existsSync,
  wait = pause,
}) {
  const apps = desktopApps(platform, env);
  const known = () => apps.filter(({ app }) => exists(app));
  const launchAllowed = action !== "ip";
  const call = (file, args, timeout = 20000) => invoke(file, args, { cwd: dir, env, timeout });
  if (env.BUILDX_BUILDER || env.BUILDKIT_HOST) stop("LOCAL_ENGINE_REQUIRED", "context");
  if (env.DOCKER_HOST) local(env.DOCKER_HOST);
  let bin = "docker";
  let stage = "context";
  const probe = async () => {
    stage = "context";
    const endpoint =
      env.DOCKER_HOST && !env.DOCKER_CONTEXT
        ? env.DOCKER_HOST
        : await call(bin, ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], 5000);
    local(endpoint);
    stage = "docker";
    await call(bin, ["version", "--format", "{{.Server.Version}}"], 5000);
    stage = "compose";
    await call(bin, ["compose", "version"], 5000);
  };
  const check = async () => {
    try {
      await probe();
      return "ready";
    } catch (error) {
      const missing = stage === "context" && error.code === "ENOENT";
      const stopped =
        stage === "docker" &&
        error.code === 1 &&
        !/permission denied|access is denied|forbidden/iu.test(error.stderr ?? "");
      if (!launchAllowed || (!missing && !stopped)) throw Object.assign(error, { stage });
      log(stage, error);
      return missing ? "missing" : "stopped";
    }
  };
  let state = await check();
  if (state === "ready") return { bin };
  if (env.DOCKER_HOST || env.DOCKER_CONTEXT) stop("EXPLICIT_DOCKER_TARGET", "context");
  let installed = known();
  if (installed.length > 1) stop("SELECT_DESKTOP", "select");
  if (state === "missing" && installed.length && exists(installed[0].bin)) {
    bin = installed[0].bin;
    state = await check();
    if (state === "ready") return { bin };
  }
  let added = false;
  if (!installed.length) {
    if (state !== "missing") stop("ENGINE_UNAVAILABLE");
    if (!apps.length) stop("UNSUPPORTED_INSTALL", "manual");
    const name = apps[0].name;
    if (!allowInstall) stop("RUNTIME_CONSENT", "consent", { runtime: name });
    try {
      if (platform === "darwin") {
        const brew = ["/opt/homebrew/bin/brew", "/usr/local/bin/brew"].find(exists);
        if (!brew) stop("HOMEBREW_MISSING", "macInstall");
        await call(brew, ["install", "--cask", "orbstack"], 1200000);
      } else {
        // Override the manifest's unattended license switches. The user handles the first-launch agreement.
        await call(
          "winget.exe",
          [
            "install",
            "--id",
            "Docker.DockerDesktop",
            "--exact",
            "--source",
            "winget",
            "--interactive",
            "--override",
            "install --user",
          ],
          1200000,
        );
      }
    } catch (error) {
      throw Object.assign(error, { stage: platform === "darwin" ? "macInstall" : "winInstall" });
    }
    added = true;
    installed = known();
    if (installed.length !== 1) stop("REOPEN_DESKTOP", "launch");
  }
  const desktop = installed[0];
  if (exists(desktop.bin)) bin = desktop.bin;
  try {
    if (platform === "darwin") await call("/usr/bin/open", ["-a", desktop.app]);
    else {
      if (!exists(desktop.bin)) stop("MISSING_DESKTOP_CLI", "launch");
      await call(bin, ["desktop", "start", "--detach"]);
    }
  } catch (error) {
    throw Object.assign(error, { stage: "launch", runtime: desktop.name, added });
  }
  // Bounded readiness polling only. Never repeat installation, startup, or a deployment.
  for (let attempt = 0; attempt < 45; attempt++) {
    await wait(2000);
    if ((await check()) === "ready") return { bin, runtime: desktop.name, added };
  }
  stop("ENGINE_START_TIMEOUT", "launch", { runtime: desktop.name, added });
}
