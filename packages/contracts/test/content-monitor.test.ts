import { describe, expect, it } from "vitest";

import {
  contentMonitorRunResultSchema,
  contentMonitorSourceSchema,
  contentMonitorStatusResultSchema,
} from "../src/index.js";

const source = {
  bearerEnvironment: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  enabled: true,
  headerEnvironments: [],
  id: "00000000-0000-4000-8000-000000000001",
  kind: "rss",
  name: "示例订阅",
  rssLimit: 20,
  url: "https://example.com/feed.xml",
};

describe("content monitor contract", () => {
  it("accepts a local source definition without credential values", () => {
    expect(contentMonitorSourceSchema.safeParse(source).success).toBe(true);
  });

  it("requires a user-readable summary for a completed run", () => {
    expect(
      contentMonitorRunResultSchema.safeParse({
        command: "monitor.run",
        data: {
          failedSourceCount: 0,
          finishedAt: "2026-08-01T00:00:01.000Z",
          results: [
            {
              failureMessage: null,
              monitoredItemCount: 2,
              newItemCount: 1,
              sourceId: source.id,
              sourceName: source.name,
              summary: "示例订阅：发现 1 条新内容，更新 0 条，已有 1 条保持不变。",
              unchangedItemCount: 1,
              updatedItemCount: 0,
            },
          ],
          startedAt: "2026-08-01T00:00:00.000Z",
          summary: "本次已完成 1 个来源的本地检查。",
        },
        ok: true,
      }).success,
    ).toBe(true);
  });

  it("does not permit an ambiguous monitor status", () => {
    expect(
      contentMonitorStatusResultSchema.safeParse({
        command: "monitor.status",
        data: {
          databasePath: "~/.dxc/source-monitor.sqlite",
          enabledSourceCount: 1,
          latestRunAt: null,
          latestRunSummary: "",
          sourceCount: 1,
          summary: "已有 1 个来源，尚未进行首次检查。",
        },
        ok: true,
      }).success,
    ).toBe(false);
  });
});
