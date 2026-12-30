import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { updateCheckResultSchema } from "@dxc/contracts";
import cliPackage from "../package.json" with { type: "json" };
import { runCli, type CliContext } from "../src/program.js";
import { checkForUpdate } from "../src/update-check.js";

const roots: string[] = [];
const day = 86_400_000;
const start = 1_800_000_000_000;
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "dxc-update-check-"));
  roots.push(home);
  let now = start;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ version: "99.0.0", scripts: "untrusted, ignored" })),
    );
  return {
    home,
    cache: path.join(home, ".dxc-self-hosted/update-check.json"),
    fetch,
    advance: (duration: number) => (now += duration),
    dependencies: { fetch, now: () => now },
  };
}

it("checks only npmjs latest, returns one strict JSON/frame and never runs an upgrade", async () => {
  const f = await fixture();
  const stdout: string[] = [];
  const frames: string[] = [];
  const context: CliContext = {
    currentDirectory: f.home,
    homeDirectory: f.home,
    nodeVersion: process.version,
    updateDependencies: f.dependencies,
    setExitCode: () => undefined,
    writeStdout: (text) => stdout.push(text),
    writeStderr: () => {
      throw new Error("unexpected human output");
    },
    writeMachineFrame: (text) => frames.push(text),
  };
  await runCli(["node", "dxc", "update", "check", "--json"], context);
  const result = updateCheckResultSchema.parse(JSON.parse(stdout.join("")));
  expect(result.data).toEqual({
    currentVersion: cliPackage.version,
    latestVersion: "99.0.0",
    status: "update-available",
    notify: true,
    cached: false,
  });
  expect(frames).toEqual([`DXC_RESULT ${stdout.join("").trim()}\n`]);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(f.fetch.mock.calls[0]?.[0]).toBe(
    "https://registry.npmjs.org/@deployxai%2fdxc-self-hosted/latest",
  );
  expect(f.fetch.mock.calls[0]?.[1]?.redirect).toBe("error");
  expect(f.fetch.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
  expect(await readdir(path.join(f.home, ".dxc-self-hosted"))).toEqual(["update-check.json"]);
});

it("throttles network and reminders for 24 hours, including concurrent entries", async () => {
  const f = await fixture();
  const results = await Promise.all([
    checkForUpdate(f.home, f.dependencies),
    checkForUpdate(f.home, f.dependencies),
  ]);
  expect(results.map((result) => result.data.notify)).toEqual([true, false]);
  expect(f.fetch).toHaveBeenCalledTimes(1);
  expect(results[1]?.data.cached).toBe(true);
  f.advance(day - 1);
  expect((await checkForUpdate(f.home, f.dependencies)).data.notify).toBe(false);
  f.advance(1);
  f.fetch.mockResolvedValueOnce(new Response('{"version":"99.0.0"}'));
  expect((await checkForUpdate(f.home, f.dependencies)).data.notify).toBe(true);
  expect(f.fetch).toHaveBeenCalledTimes(2);
});

it.each([cliPackage.version, "0.0.1"])("does not suggest a downgrade for %s", async (version) => {
  const f = await fixture();
  f.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ version })));
  expect((await checkForUpdate(f.home, f.dependencies)).data).toMatchObject({
    status: "up-to-date",
    notify: false,
  });
});

it.each([
  "not-json",
  '{"version":"99.0.0-beta.1"}',
  '{"version":"99.0.0; run something"}',
  '{"version":"099.0.0"}',
  '{"version":"9999999999999999999.0.0"}',
  '{"version":"99.0.0","padding":"' + "x".repeat(65_536) + '"}',
])("silently rejects invalid or oversized metadata", async (body) => {
  const f = await fixture();
  f.fetch.mockResolvedValueOnce(new Response(body));
  expect((await checkForUpdate(f.home, f.dependencies)).data.status).toBe("unavailable");
  expect((await checkForUpdate(f.home, f.dependencies)).data.cached).toBe(true);
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it.each([new DOMException("timed out", "TimeoutError"), new Error("private failure text")])(
  "keeps network failures nonblocking and cached",
  async (error) => {
    const f = await fixture();
    f.fetch.mockRejectedValueOnce(error);
    const result = await checkForUpdate(f.home, f.dependencies);
    expect(updateCheckResultSchema.parse(result).data).toMatchObject({
      status: "unavailable",
      notify: false,
      latestVersion: null,
    });
    expect(JSON.stringify(result)).not.toContain(error.message);
    await checkForUpdate(f.home, f.dependencies);
    expect(f.fetch).toHaveBeenCalledTimes(1);
  },
);

it.each([302, 404, 500])("ignores registry HTTP %s without retry", async (status) => {
  const f = await fixture();
  f.fetch.mockResolvedValueOnce(new Response('{"version":"99.0.0"}', { status }));
  expect((await checkForUpdate(f.home, f.dependencies)).data.status).toBe("unavailable");
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it("bounds an actual pending request with the two-second abort signal", async () => {
  const f = await fixture();
  f.fetch.mockImplementationOnce(
    (_input, options) =>
      new Promise((_resolve, reject) => {
        const signal = options!.signal!;
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      }),
  );
  expect((await checkForUpdate(f.home, f.dependencies)).data.status).toBe("unavailable");
  expect(f.fetch).toHaveBeenCalledTimes(1);
});

it.each(["not-json", '{"version":1}', "other-cli", "future"])(
  "self-heals an unusable %s cache without using stale data",
  async (kind) => {
    const f = await fixture();
    await checkForUpdate(f.home, f.dependencies);
    const record = JSON.parse(await readFile(f.cache, "utf8")) as Record<string, unknown>;
    await writeFile(
      f.cache,
      kind === "other-cli"
        ? JSON.stringify({ ...record, currentVersion: "0.0.1" })
        : kind === "future"
          ? JSON.stringify({ ...record, checkedAt: start + day })
          : kind,
    );
    f.fetch.mockResolvedValueOnce(new Response('{"version":"99.0.1"}'));
    expect((await checkForUpdate(f.home, f.dependencies)).data).toMatchObject({
      status: "update-available",
      latestVersion: "99.0.1",
      notify: true,
      cached: false,
    });
    expect(f.fetch).toHaveBeenCalledTimes(2);
  },
);

it("does not access the network or notify when its cache directory is unwritable", async () => {
  const f = await fixture();
  await writeFile(path.join(f.home, ".dxc-self-hosted"), "a file blocks directory creation");
  expect((await checkForUpdate(f.home, f.dependencies)).data).toMatchObject({
    status: "unavailable",
    notify: false,
  });
  expect(f.fetch).not.toHaveBeenCalled();
});

it("does not check for updates during ordinary connector CLI calls", async () => {
  const f = await fixture();
  const context: CliContext = {
    currentDirectory: f.home,
    homeDirectory: f.home,
    nodeVersion: process.version,
    updateDependencies: f.dependencies,
    setExitCode: () => undefined,
    writeStdout: () => undefined,
    writeStderr: () => undefined,
  };
  await runCli(["node", "dxc", "version", "--json"], context);
  await runCli(["node", "dxc", "doctor", "--runtime-only", "--json"], context);
  expect(f.fetch).not.toHaveBeenCalled();
  expect(await readdir(f.home)).toEqual([]);
});
