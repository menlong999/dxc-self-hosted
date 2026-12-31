import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { promisify } from "node:util";
import { publicAddress } from "./wechat-ip.mjs";

const root = resolve(import.meta.dirname, "..");
const execute = promisify(execFile);
const actions = new Set(["trial", "trial-ip", "start", "start-ip", "ip"]);
const guide =
  "打开 https://developers.weixin.qq.com/platform/ → 我的业务 → 目标公众号 → 基础信息 → 开发密钥 → IP 白名单。确认微信走同一出口后，保留原条目，另起一行填入该 IPv4，保存并完成管理员确认。代理或分流可能使微信看到不同地址。";
const hints = {
  input: "请在安装助手里选择试运行、部署或查出口，不要传入密钥。",
  docker: "请先打开 Docker Desktop 或 OrbStack，等 Docker 就绪，允许本机访问 Docker 后再试。",
  context: "请安装并打开 Docker Desktop 或 OrbStack，选择本机引擎。",
  compose: "请检查本机 Docker Compose v2 或以上版本是否可用。",
  owner: "发现其他目录的同名实例或遗留卷。请从原部署目录继续，不要重建或删除。",
  config: "本机配置不完整或有不安全的文件链接。请管理员检查原目录，助手未覆盖配置。",
  build: "构建未完成。请检查 Docker 拉取基础镜像和依赖的网络、磁盘空间及源码完整性。",
  provision: "请在本机系统浏览器完成初始化。若已超时，请重新发起部署，不要在聊天中发送密钥。",
  start: "服务未全部就绪。请检查本机端口、镜像、磁盘与配置，保留原项目和数据卷。",
  health: "本机实例未通过检查。请确认三个服务都已启动且本机端口可用。",
  ip: "未确认中国大陆公网 IPv4。请检查 Worker 版本、代理分流和 DNS，暂时不要改白名单。",
  cleanup: "试运行清理未完成。请管理员只核对本次临时项目，勿清理其他实例。",
};
function fail(code) {
  throw Object.assign(new Error(code), { code });
}
function diagnostic(stage, error) {
  // Docker errors may contain full configuration or host paths. Never forward the raw buffers.
  const clean = (s) =>
    String(s).replace(
      /https?:\/\/\S+|(?:\/[^\s/]+)+|(?:\d+\.){3}\d+|[A-Za-z0-9_-]{24,}|wx[A-Za-z0-9]{16}/gu,
      "[redacted]",
    );
  const data = {
    event: "self_host.install.failed",
    stage,
    type: error.name,
    code: error.code,
    signal: error.signal,
    message: clean(error.message),
  };
  if (stage === "provision" && error.stderr) {
    try {
      const failure = JSON.parse(error.stderr.trim().split("\n").at(-1));
      if (failure.event === "self_host.provision.failed")
        data.upstream = {
          type: clean(failure.type),
          code: failure.code ? clean(failure.code) : undefined,
          message: clean(failure.message),
        };
    } catch {
      data.upstream = { message: "No structured installer diagnostic" };
    }
  }
  if (stage === "ip" && error.stderr) {
    try {
      const item = JSON.parse(
        error.stderr
          .trim()
          .split("\n")
          .find((line) => line.startsWith('{"event":"self_host.egress_lookup.failed"')),
      );
      if (
        item.event === "self_host.egress_lookup.failed" &&
        ["ipip", "alidns"].includes(item.operation)
      )
        data.upstream = {
          type: clean(item.type),
          operation: item.operation,
          code: item.code ? clean(item.code) : undefined,
          httpStatus: Number(item.httpStatus) || undefined,
          message: clean(item.message),
        };
    } catch {
      data.upstream = { message: "No structured Worker diagnostic" };
    }
  }
  process.stderr.write(JSON.stringify(data) + "\n");
}
function metadata(file) {
  return lstatSync(file, { throwIfNoEntry: false });
}
export function configured(dir) {
  const secrets = join(dir, "secrets");
  const env = metadata(join(dir, ".env")),
    folder = metadata(secrets);
  if (!env && !folder) return false;
  if (
    !env?.isFile() ||
    !folder?.isDirectory() ||
    (process.platform !== "win32" && folder.mode & 0o077)
  )
    fail("UNSAFE_CONFIG");
  for (const file of ["pairing-code", "wechat-app-secret"]) {
    const info = metadata(join(secrets, file));
    if (!info?.isFile() || !info.size || info.nlink !== 1) fail("INCOMPLETE_CONFIG");
  }
  return true;
}
function makeTrial(dir) {
  copyFileSync(join(root, "compose.yaml"), join(dir, "compose.yaml"));
  mkdirSync(join(dir, "secrets"), { mode: 0o700 });
  writeFileSync(join(dir, ".env"), "DXC_WECHAT_APP_ID=wx0000000000000000\nDXC_HOST_PORT=0\n", {
    mode: 0o600,
  });
  for (const [file, size] of [
    ["pairing-code", 32],
    ["wechat-app-secret", 16],
  ])
    writeFileSync(join(dir, "secrets", file), randomBytes(size).toString("hex"), { mode: 0o444 });
}
async function run(cmd, args, opts) {
  try {
    return (
      await execute(cmd, args, {
        ...opts,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      })
    ).stdout.trim();
  } catch (error) {
    // execFile appends arbitrary child output to the message. Keep only the system diagnostic.
    if (error.message.startsWith("Command failed:")) error.message = error.message.split("\n")[0];
    throw error;
  }
}
export async function install(
  action,
  {
    invoke = run,
    request = globalThis.fetch,
    log = diagnostic,
    dir = root,
    environment = process.env,
  } = {},
) {
  const trial = action === "trial" || action === "trial-ip";
  const id = randomBytes(8).toString("hex");
  const project = trial ? "dxc-try-" + id : "dxc-self-hosted";
  const result = { ok: false, project, healthy: false };
  let stage = "input",
    workspace = dir,
    created = false,
    built = false;
  const env = Object.fromEntries(
    Object.entries(environment).filter(([key]) => !/^(DXC_|COMPOSE_)/iu.test(key)),
  );
  const docker = (args, timeout = 20000) =>
    invoke("docker", args, { cwd: workspace, env, timeout });
  const compose = (args, timeout) =>
    docker(
      [
        "compose",
        "--project-name",
        project,
        "--env-file",
        ".env",
        "--file",
        "compose.yaml",
        ...args,
      ],
      timeout,
    );
  try {
    if (!actions.has(action)) fail("INVALID_ACTION");
    stage = "context";
    const endpoint =
      env.DOCKER_HOST && !env.DOCKER_CONTEXT
        ? env.DOCKER_HOST
        : await docker(["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"]);
    if (
      !/^(unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/u.test(endpoint) ||
      env.BUILDX_BUILDER ||
      env.BUILDKIT_HOST
    )
      fail("LOCAL_ENGINE_REQUIRED");
    stage = "docker";
    await docker(["version", "--format", "{{.Server.Version}}"]);
    stage = "compose";
    await docker(["compose", "version"]);
    stage = "config";
    if (trial) {
      workspace = mkdtempSync(join(tmpdir(), project + "-"));
      makeTrial(workspace);
    }
    const ready = configured(workspace);
    if (!ready && action === "ip") fail("NO_LOCAL_INSTANCE");
    stage = "owner";
    const label = "label=com.docker.compose.project=" + project;
    const owners = await docker([
      "ps",
      "-a",
      "--filter",
      label,
      "--format",
      '{{.Label "com.docker.compose.project.working_dir"}}',
    ]);
    if (
      owners &&
      (!ready || trial || owners.split(/\r?\n/u).some((owner) => resolve(owner) !== workspace))
    )
      fail("OTHER_INSTANCE");
    if (!owners && (await docker(["volume", "ls", "--filter", label, "-q"])))
      fail("EXISTING_VOLUME");
    if (action === "ip" && !owners) {
      stage = "health";
      fail("NO_LOCAL_INSTANCE");
    }
    if (action !== "ip") {
      if (!owners) {
        stage = "build";
        env.DXC_IMAGE = "dxc-self-hosted:" + (trial ? "try-" : "local-") + id;
        await invoke(
          "docker",
          ["build", "--file", "deploy/self-host/Dockerfile", "--tag", env.DXC_IMAGE, "."],
          { cwd: dir, env, timeout: 1200000 },
        );
        built = true;
      }
      if (!ready) {
        stage = "provision";
        await invoke(process.execPath, ["scripts/local-config.mjs"], {
          cwd: workspace,
          env,
          timeout: 630000,
        });
        if (!configured(workspace)) fail("CONFIG_NOT_SAVED");
      }
      stage = "start";
      created = true;
      await compose(
        ["up", "-d", "--no-build", "--no-recreate", "--wait", "--wait-timeout", "180"],
        360000,
      );
    }
    stage = "health";
    const services = (await compose(["ps", "--format", "{{.Service}} {{.Health}}"]))
      .split(/\r?\n/u)
      .sort();
    if (services.join(",") !== "mongo healthy,server healthy,worker healthy")
      fail("INCOMPLETE_SERVICES");
    const address = await compose(["port", "server", "8787"]);
    if (!/^127\.0\.0\.1:[1-9]\d{0,4}$/u.test(address)) fail("INVALID_BINDING");
    const url = "http://" + address;
    const response = await request(url + "/health/ready", {
      signal: globalThis.AbortSignal.timeout(5000),
      redirect: "error",
    });
    await response.body?.cancel();
    if (response.status !== 200) fail("HEALTH_HTTP_" + response.status);
    Object.assign(result, { healthy: true, services, ...(!trial ? { url } : {}) });
    if (action === "ip" || action.endsWith("-ip")) {
      stage = "ip";
      const raw = await compose(
        ["exec", "-T", "worker", "node", "wechat-ip.mjs", "--installer"],
        30000,
      );
      if (!/^\{"ipv4":"[0-9.]{7,15}","virtualDns":(?:true|false)\}$/u.test(raw))
        fail("INVALID_WORKER_RESPONSE");
      const { ipv4, virtualDns } = JSON.parse(raw);
      if (!publicAddress(ipv4)) fail("INVALID_PUBLIC_IPV4");
      const source = "myip.ipip.net";
      Object.assign(result, { ipv4, source });
      if (virtualDns) {
        process.stderr.write(
          JSON.stringify({
            event: "self_host.install.virtual_dns",
            stage: "ip",
            code: "VIRTUAL_DNS",
            source,
          }) + "\n",
        );
        result.notice =
          "检测到虚拟 DNS。查询使用阿里公共 DNS 和 myip.ipip.net。请先核实微信是否走同一出口，暂勿直接加入白名单。";
      }
    }
    result.ok = true;
    result.message =
      (trial ? "试运行通过。" : "本机服务已就绪。") +
      (result.ipv4 ? guide : "如要核对出口，可让助手查询 Worker 的公网 IPv4。") +
      "尚未核验微信权限。";
  } catch (error) {
    log(stage, error);
    Object.assign(result, { stage, message: hints[stage] });
  } finally {
    if (!trial && built && stage === "provision") {
      try {
        if (!metadata(join(dir, ".env"))) await docker(["image", "rm", env.DXC_IMAGE], 60000);
      } catch (error) {
        log("cleanup", error);
        result.message += " 首次构建的镜像仍需清理。";
      }
    }
    if (trial && workspace !== dir) {
      stage = "cleanup";
      try {
        if (created) await compose(["down", "--volumes", "--timeout", "12"], 75000);
        if (built) await docker(["image", "rm", env.DXC_IMAGE], 60000);
        rmSync(workspace, { recursive: true, force: true });
        result.cleaned = true;
      } catch (error) {
        log(stage, error);
        Object.assign(result, { ok: false, cleaned: false, stage, message: hints.cleanup });
      }
    }
  }
  return result;
}
if (import.meta.main) {
  const value = await install(process.argv.length === 3 ? process.argv[2] : "");
  const json = JSON.stringify(value);
  process.stdout.write(json + "\n");
  process.stderr.write("DXC_RESULT " + json + "\n");
  process.exitCode = value.ok ? 0 : 1;
}
