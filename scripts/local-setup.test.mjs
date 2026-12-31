import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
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
function init(dir, ttl) {
  let ready;
  const url = new Promise((resolve) => (ready = resolve));
  const report = vi.fn();
  const done = provision({ dir, image, ttl, report, open: async (url) => ready(url) });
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
    if (line.startsWith("ps ")) return options.foreign ? "/elsewhere" : options.existing ? dir : "";
    if (line.includes(" ps "))
      return options.unhealthy
        ? "worker starting"
        : "mongo healthy\nworker healthy\nserver healthy";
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
    expect(f.calls.at(-1)).toContain("exec -T worker node wechat-ip.mjs --installer");
  });
  it("checks and reuses existing deployment without rebuilding or provisioning", async () => {
    const f = fixture({ existing: true });
    expect(await f.run("start-ip")).toMatchObject({ healthy: true, ipv4: "1.1.1.1" });
    expect(f.calls.join(" ")).not.toMatch(/ down | build |local-config/u);
    expect(f.calls.join(" ")).toContain("--no-recreate");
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
