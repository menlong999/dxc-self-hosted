import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import process from "node:process";
import { URL, URLSearchParams } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configured, install } from "./local-setup.mjs";
import { provision } from "./local-config.mjs";

const temporary = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "dxc-test-local-"));
  temporary.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const image = "dxc-self-hosted:local-1234567890123456";
function init(dir, ttl, preferredPort) {
  let ready;
  const url = new Promise((resolve) => (ready = resolve));
  const report = vi.fn();
  const done = provision({
    dir,
    image,
    ttl,
    preferredPort,
    report,
    open: async (url) => ready(url),
  });
  return { url, done, report };
}
const fields = { id: "wx1111111111111111", secret: "x".repeat(32), name: "测试公众号" };
function submit(url, values = fields, origin = new URL(url).origin) {
  return globalThis.fetch(url, {
    method: "POST",
    headers: { origin },
    body: new URLSearchParams(values),
  });
}
describe("private provisioning page", () => {
  it("requires exact URL, origin, sizes and valid input, creates once without echoing secrets", async () => {
    const dir = temp(),
      flow = init(dir);
    const url = await flow.url;
    const page = await globalThis.fetch(url);
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('type="password"');
    expect((await submit(url + "x")).status).toBe(404);
    expect((await submit(url, fields, "https://example.com")).status).toBe(403);
    expect((await submit(url, { ...fields, secret: "x".repeat(2100) })).status).toBe(413);
    for (const invalid of [
      { secret: "short" },
      { name: "a\nb" },
      { id: "wx0000000000000000" },
      { name: "'" },
    ])
      expect((await submit(url, { ...fields, ...invalid })).status).toBe(400);
    expect(configured(dir)).toBe(false);
    const r = await submit(url);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain(fields.secret);
    expect(text).toContain("配对码");
    await flow.done;
    expect(configured(dir)).toBe(true);
    expect(JSON.stringify(flow.report.mock.calls)).not.toContain(fields.secret);
    expect(JSON.stringify(flow.report.mock.calls)).not.toContain(url);
    if (process.platform !== "win32")
      expect(statSync(join(dir, "secrets")).mode & 0o777).toBe(0o700);
    await expect(submit(url)).rejects.toThrow();
    const again = init(dir);
    const stopped = expect(again.done).rejects.toMatchObject({ code: "EEXIST" });
    expect((await submit(await again.url)).status).toBe(500);
    await stopped;
  });
  it("uses one alternative address in both Docker and pairing links when the port is busy", async () => {
    const listener = createServer();
    await once(listener.listen(0, "127.0.0.1"), "listening");
    try {
      const busy = listener.address().port;
      const dir = temp();
      const flow = init(dir, 10000, busy);
      expect((await submit(await flow.url)).status).toBe(200);
      await flow.done;
      const config = readFileSync(join(dir, ".env"), "utf8");
      const port = Number(config.match(/^DXC_HOST_PORT=(\d+)$/mu)?.[1]);
      expect(port).toBeGreaterThan(0);
      expect(port).not.toBe(busy);
      expect(config).toContain("DXC_PUBLIC_BASE_URL=http://127.0.0.1:" + port + "\n");
      expect(flow.report).toHaveBeenCalledWith(
        expect.objectContaining({ code: "EADDRINUSE", stage: "listen" }),
      );
      expect(listener.listening).toBe(true);
    } finally {
      listener.close();
    }
  });
  it("expires without writing config", async () => {
    const dir = temp(),
      flow = init(dir, 40);
    await expect(flow.done).rejects.toThrow("timed out");
    expect(configured(dir)).toBe(false);
  });
  it("refuses incomplete configuration and symbolic links", () => {
    const dir = temp();
    writeFileSync(join(dir, ".env"), "fake");
    expect(() => configured(dir)).toThrow("UNSAFE_CONFIG");
    symlinkSync(temp(), join(dir, "secrets"), "junction");
    expect(() => configured(dir)).toThrow("UNSAFE_CONFIG");
  });
});
function fixture(options = {}) {
  const calls = [],
    dir = temp();
  const config = (folder) => {
    mkdirSync(join(folder, "secrets"), { mode: 0o700 });
    writeFileSync(join(folder, ".env"), "fake");
    for (const file of ["pairing-code", "wechat-app-secret"])
      writeFileSync(join(folder, "secrets", file), "test");
  };
  if (options.existing) config(dir);
  const invoke = vi.fn(async (command, args, { cwd, env }) => {
    const line = args.join(" ");
    calls.push(line);
    expect(env.DXC_WECHAT_APP_ID).toBeUndefined();
    expect(env.COMPOSE_FILE).toBeUndefined();
    if (options.failure && line.includes(options.failure)) throw new Error("test");
    if (command === process.execPath) config(cwd);
    if (line.startsWith("context")) return "unix:///test";
    if (line.startsWith("volume ls ") && options.orphanVolume) return "dxc-self-hosted_instance";
    if (line.startsWith("ps ")) return options.foreign ? "/elsewhere" : options.existing ? dir : "";
    if (line.includes(" ps ")) return options.unhealthy ? "dxc starting" : "dxc healthy";
    if (line.includes(" port ")) return "127.0.0.1:12345";
    if (line.includes(" exec ")) return options.ip ?? '{"ipv4":"1.1.1.1","virtualDns":false}';
    return "";
  });
  const log = vi.fn();
  const request = vi.fn(async () => ({ status: 200 }));
  const run = (action) =>
    install(action, {
      dir,
      invoke,
      request,
      log,
      environment: { DXC_WECHAT_APP_ID: "ignore", COMPOSE_FILE: "ignore", ...options.env },
    });
  return { calls, run, request, log, dir, invoke };
}
describe("source installer", () => {
  it("launches once and does not query IP without consent", async () => {
    const f = fixture();
    expect(await f.run("start")).toMatchObject({
      healthy: true,
      ok: true,
      url: "http://127.0.0.1:12345",
    });
    expect(f.calls.filter((v) => v.includes(" up "))).toHaveLength(1);
    expect(f.calls.some((v) => v.includes("local-config"))).toBe(true);
    expect(f.calls.join(" ")).not.toMatch(/ exec | down /u);
    expect(f.request).toHaveBeenCalledWith(
      "http://127.0.0.1:12345/health/ready",
      expect.objectContaining({ redirect: "error" }),
    );
  });
  it("checks only the existing Worker for ip", async () => {
    const f = fixture({ existing: true });
    expect(await f.run("ip")).toMatchObject({ healthy: true, ipv4: "1.1.1.1" });
    expect(f.calls.join(" ")).not.toMatch(/ up | down | build |local-config/u);
    expect(f.calls.at(-1)).toContain(
      "exec -T --user 10001:1000 dxc node wechat-ip.mjs --installer",
    );
  });
  it("checks and reuses existing deployment without rebuilding or provisioning", async () => {
    const f = fixture({ existing: true });
    expect(await f.run("start-ip")).toMatchObject({ healthy: true, ipv4: "1.1.1.1" });
    expect(f.calls.join(" ")).not.toMatch(/ down | build |local-config/u);
    expect(f.calls.join(" ")).toContain("--no-recreate");
  });
  it("does not overwrite a data volume without its owning container", async () => {
    const f = fixture({ orphanVolume: true });
    expect(await f.run("start-ip")).toMatchObject({ ok: false, stage: "owner" });
    expect(f.calls.join(" ")).not.toMatch(/ up |build |local-config| exec | down | rm /u);
  });
  it.each([{ foreign: true }, { env: { DOCKER_HOST: "ssh://remote" } }, { failure: "version" }])(
    "stops before changes for %j",
    async (opts) => {
      const f = fixture(opts);
      expect((await f.run("start-ip")).ok).toBe(false);
      expect(f.calls.join(" ")).not.toMatch(/ up |build |local-config| exec /u);
    },
  );
  it("releases only its new image if the administrator cancels", async () => {
    const f = fixture({ failure: "local-config" });
    expect(await f.run("start-ip")).toMatchObject({ ok: false, stage: "provision" });
    expect(f.calls.at(-1)).toMatch(/^image rm dxc-self-hosted:local-[0-9a-f]{16}$/u);
    expect(f.calls.join(" ")).not.toMatch(/ up | down | exec /u);
  });
  it("does not query a worker that is not ready", async () => {
    const f = fixture({ unhealthy: true, existing: true });
    expect(await f.run("ip")).toMatchObject({ ok: false, stage: "health" });
    expect(f.calls.join(" ")).not.toContain(" exec ");
  });
  it.each([undefined, " up ", " exec "])(
    "cleans only the temporary project, including on failure %s",
    async (failure) => {
      const f = fixture({ failure });
      const result = await f.run("trial-ip");
      expect(result).toMatchObject({
        ok: !failure,
        cleaned: true,
        project: expect.stringMatching(/^dxc-try-/u),
      });
      expect(f.calls.filter((v) => v.includes(" down "))[0]).toContain(
        "--project-name " + result.project + " ",
      );
      expect(existsSync(f.invoke.mock.calls.find((call) => call[1].includes("up"))[2].cwd)).toBe(
        false,
      );
      expect(configured(f.dir)).toBe(false);
    },
  );
  it("separates lookup failure from readiness, never exposing unsafe output", async () => {
    const f = fixture({ existing: true, ip: '{"ipv4":"198.18.0.1","virtualDns":false}' });
    const value = await f.run("start-ip");
    expect(value).toMatchObject({ ok: false, healthy: true, stage: "ip" });
    expect(JSON.stringify(value)).not.toContain("198.18");
    expect(f.log).toHaveBeenCalled();
  });
  it("reports exactly one result on invalid arguments and offers help offline", () => {
    const entry = join(import.meta.dirname, "local-setup.mjs");
    const bad = spawnSync(process.execPath, [entry, "trial", "injected"], { encoding: "utf8" });
    expect(bad.status).toBe(1);
    expect(JSON.parse(bad.stdout).stage).toBe("input");
    expect(bad.stderr.match(/DXC_RESULT /gu)).toHaveLength(1);
    expect(bad.stderr).not.toContain("injected");
    expect(
      execFileSync(process.execPath, [join(import.meta.dirname, "wechat-ip.mjs"), "--help"], {
        stdio: "pipe",
      }).length,
    ).toBe(0);
  });
});

describe("desktop runtime preparation", () => {
  function desktop({
    platform = "darwin",
    app = false,
    brew = true,
    initial = "missing",
    refuse = false,
    stayOffline = false,
    remote = false,
    compose = true,
  } = {}) {
    const dir = temp(),
      calls = [],
      log = vi.fn();
    let running = initial === "ready",
      present = app;
    const env = { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Local" };
    const host = {
      platform,
      wait: vi.fn(async () => {}),
      exists: (file) => {
        if (file === "/opt/homebrew/bin/brew") return brew;
        if (platform === "win32")
          return present && file.startsWith("C:\\Local\\Programs\\DockerDesktop");
        return present && file.startsWith("/Applications/OrbStack.app");
      },
    };
    function fail(code, stderr = "") {
      throw Object.assign(new Error("synthetic"), { code, stderr });
    }
    const invoke = async (file, args) => {
      calls.push([file, ...args]);
      if (file.endsWith("brew") || file === "winget.exe") {
        if (refuse) fail(1);
        present = true;
      } else if (file === "/usr/bin/open" || args[0] === "desktop") running = !stayOffline;
      else if (args[0] === "context") {
        if (file === "docker" && initial === "missing" && !running) fail("ENOENT");
        return remote ? "ssh://remote" : "unix:///test";
      } else if (args[0] === "version" && !running)
        fail(1, initial === "denied" ? "permission denied" : "not running");
      else if (args[0] === "compose" && args[1] === "version" && !compose) fail(1);
      else if (args[0] === "compose" && args.includes("ps")) return "dxc healthy";
      else if (args[0] === "compose" && args.includes("port")) return "127.0.0.1:8787";
      return "";
    };
    const run = (action = "trial", allowInstall = true) =>
      install(action, {
        host,
        invoke,
        dir,
        environment: env,
        allowInstall,
        log,
        request: async () => ({ status: 200 }),
      });
    const installers = () =>
      calls.filter(([cmd]) => cmd.includes("brew") || cmd.includes("winget"));
    return { calls, log, host, run, installers };
  }
  it("offers exactly one install decision before touching a missing runtime", async () => {
    const f = desktop();
    expect(await f.run("trial", false)).toMatchObject({
      ok: false,
      runtime: "OrbStack",
      stage: "consent",
      next: "confirm-runtime-install",
    });
    expect(f.calls).toHaveLength(1);
    expect(f.installers()).toHaveLength(0);
  });
  it("installs OrbStack once with consent, waits and continues the original trial", async () => {
    const f = desktop();
    expect(await f.run()).toMatchObject({
      ok: true,
      healthy: true,
      installed: true,
      runtime: "OrbStack",
      cleaned: true,
    });
    expect(f.installers()).toEqual([["/opt/homebrew/bin/brew", "install", "--cask", "orbstack"]]);
    expect(f.calls).toContainEqual(["/usr/bin/open", "-a", "/Applications/OrbStack.app"]);
    expect(f.calls.filter(([, arg]) => arg === "build")).toHaveLength(1);
    expect(f.log).toHaveBeenCalledWith("context", expect.objectContaining({ code: "ENOENT" }));
  });
  it("uses WinGet's exact package and interactive installation without accepting terms", async () => {
    const f = desktop({ platform: "win32" });
    expect(await f.run()).toMatchObject({ ok: true, installed: true, runtime: "Docker Desktop" });
    expect(f.installers()).toEqual([
      [
        "winget.exe",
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
    ]);
    expect(f.calls).toContainEqual([
      expect.stringMatching(/docker\.exe$/u),
      "desktop",
      "start",
      "--detach",
    ]);
  });
  it.each(["missing", "stopped"])(
    "reuses installed application when the CLI is %s",
    async (initial) => {
      const f = desktop({ app: true, initial });
      expect(await f.run("trial", false)).toMatchObject({ ok: true, installed: false });
      expect(f.installers()).toHaveLength(0);
    },
  );
  it("does not change an existing running engine", async () => {
    const f = desktop({ initial: "ready" });
    expect(await f.run()).toMatchObject({ ok: true });
    expect(f.installers()).toHaveLength(0);
    expect(f.calls.some(([cmd]) => cmd.includes("open"))).toBe(false);
  });
  it.each([
    [{ platform: "linux" }, "manual"],
    [{ brew: false }, "macInstall"],
    [{ initial: "ready", compose: false }, "compose"],
    [{ initial: "ready", remote: true }, "context"],
    [{ initial: "denied", app: true }, "docker"],
    [{ initial: "stopped", app: true, stayOffline: true }, "launch"],
  ])("does not install over an unusable engine or unknown system %j", async (opts, stage) => {
    const f = desktop(opts);
    expect(await f.run()).toMatchObject({ ok: false, stage });
    expect(f.installers()).toHaveLength(0);
    expect(f.calls.some(([, arg]) => arg === "build")).toBe(false);
  });
  it("stops on a cancelled installation without auto-retrying", async () => {
    const f = desktop({ refuse: true });
    expect(await f.run()).toMatchObject({ ok: false, stage: "macInstall" });
    expect(f.installers()).toHaveLength(1);
    expect(f.calls.some(([cmd]) => cmd.includes("open"))).toBe(false);
  });
  it("never installs or starts an engine for an IP-only request", async () => {
    for (const allow of [false, true]) {
      const f = desktop();
      expect((await f.run("ip", allow)).ok).toBe(false);
      expect(f.installers()).toHaveLength(0);
      expect(f.calls.length).toBeLessThan(2);
    }
  });
});
