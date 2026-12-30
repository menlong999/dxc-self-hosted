import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import { sourceFetchResultSchema, type SourceFetchResult } from "@dxc/contracts";

import { MonitorCli } from "../src/monitor.js";
import { runCli, type CliContext } from "../src/program.js";

function rssCapture(
  items: readonly Record<string, unknown>[],
  capturedAt: string,
): SourceFetchResult {
  return sourceFetchResultSchema.parse({
    command: "source.fetch",
    data: {
      capture: {
        capturedAt,
        contentHash: "a".repeat(64),
        dataTransit: "local-only",
        executionLocation: "local-device",
        extractor: "rss-atom@1",
        finalUrl: "https://example.com/feed.xml",
        mediaType: "application/rss+xml",
        sourceUrl: "https://example.com/feed.xml",
      },
      items,
      kind: "rss",
    },
    ok: true,
  });
}

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
}

function notUsed(): Promise<never> {
  return Promise.reject(new Error("not used"));
}

describe("dxc local source monitor", () => {
  it("records RSS items once and reports subsequent changes without duplicating them", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dxc-monitor-test-"));
    let invocation = 0;
    let identifier = 0;
    const monitor = new MonitorCli({
      databasePath: path.join(directory, "source-monitor.sqlite"),
      homeDirectory: directory,
      now: () => new Date(`2026-08-01T00:00:0${Math.min(invocation, 9)}.000Z`),
      randomUUID: () => uuid((identifier += 1)),
      sourceCli: {
        fetchApi: notUsed,
        fetchHtml: notUsed,
        fetchRss: () => {
          invocation += 1;
          return Promise.resolve(
            rssCapture(
              [
                {
                  id: "one",
                  summary: invocation >= 3 ? "已修订摘要" : "原始摘要",
                  title: "第一条",
                  url: "https://example.com/one",
                },
                { id: "two", title: "第二条", url: "https://example.com/two" },
              ],
              "2026-08-01T00:00:00.000Z",
            ),
          );
        },
      },
    });

    try {
      const added = await monitor.add({
        headerEnvironments: [],
        kind: "rss",
        name: "示例订阅",
        url: "https://example.com/feed.xml",
      });
      const first = await monitor.run(added.data.source.id);
      const second = await monitor.run(added.data.source.id);
      const third = await monitor.run(added.data.source.id);
      const listed = await monitor.list();

      expect(first.data.results[0]).toMatchObject({ newItemCount: 2, updatedItemCount: 0 });
      expect(second.data.results[0]).toMatchObject({ newItemCount: 0, unchangedItemCount: 2 });
      expect(third.data.results[0]).toMatchObject({
        newItemCount: 0,
        unchangedItemCount: 1,
        updatedItemCount: 1,
      });
      expect(listed.data.sources).toMatchObject([{ name: "示例订阅", observedItemCount: 2 }]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("stores API credential references but never their values", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dxc-monitor-test-"));
    let identifier = 20;
    const calls: unknown[] = [];
    const monitor = new MonitorCli({
      databasePath: path.join(directory, "source-monitor.sqlite"),
      homeDirectory: directory,
      randomUUID: () => uuid((identifier += 1)),
      sourceCli: {
        fetchApi: (input) => {
          calls.push(input);
          return Promise.resolve(
            sourceFetchResultSchema.parse({
              command: "source.fetch",
              data: {
                capture: {
                  capturedAt: "2026-08-01T00:00:00.000Z",
                  contentHash: "b".repeat(64),
                  dataTransit: "local-only",
                  executionLocation: "local-device",
                  extractor: "http-api@1",
                  finalUrl: "https://api.example.com/trending",
                  mediaType: "application/json",
                  sourceUrl: "https://api.example.com/trending",
                },
                kind: "api",
                payload: { entries: [] },
              },
              ok: true,
            }),
          );
        },
        fetchHtml: notUsed,
        fetchRss: notUsed,
      },
    });

    try {
      const added = await monitor.add({
        bearerEnvironment: "DXC_API_TOKEN",
        headerEnvironments: ["X-Workspace=DXC_WORKSPACE"],
        kind: "api",
        name: "公开榜单 API",
        url: "https://api.example.com/trending",
      });
      const listed = await monitor.list();
      await monitor.run(added.data.source.id);

      expect(listed.data.sources[0]).toMatchObject({
        bearerEnvironment: "DXC_API_TOKEN",
        headerEnvironments: [{ environment: "DXC_WORKSPACE", header: "X-Workspace" }],
      });
      expect(JSON.stringify(listed)).not.toContain("test-secret");
      expect(calls).toEqual([
        {
          bearerEnvironment: "DXC_API_TOKEN",
          headerEnvironments: ["X-Workspace=DXC_WORKSPACE"],
          url: "https://api.example.com/trending",
        },
      ]);
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("keeps monitor primitives out of the public CLI", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "dxc-monitor-test-"));
    const stdout: string[] = [];
    let exitCode = 0;
    const context: CliContext = {
      currentDirectory: directory,
      homeDirectory: directory,
      nodeVersion: "v24.0.0",
      setExitCode(code) {
        exitCode = code;
      },
      writeStderr() {},
      writeStdout(value) {
        stdout.push(value);
      },
    };

    try {
      await runCli(
        [
          "node",
          "dxc",
          "monitor",
          "add",
          "https://example.com/feed.xml",
          "--kind",
          "rss",
          "--json",
        ],
        context,
      );
      expect(exitCode).toBe(1);
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        error: { code: "commander.unknownCommand" },
      });
    } finally {
      await rm(directory, { force: true, recursive: true });
    }
  });
});
