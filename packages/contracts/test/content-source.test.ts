import { describe, expect, it } from "vitest";

import { sourceFetchErrorResultSchema, sourceFetchResultSchema } from "../src/index.js";

const capture = {
  capturedAt: "2026-07-31T01:02:03.000Z",
  contentHash: "a".repeat(64),
  dataTransit: "local-only",
  executionLocation: "local-device",
  extractor: "rss-atom@1",
  finalUrl: "https://example.com/feed.xml",
  mediaType: "application/rss+xml",
  sourceUrl: "https://example.com/feed.xml",
};

describe("source fetch contract", () => {
  it("accepts an attributable local RSS capture", () => {
    expect(
      sourceFetchResultSchema.safeParse({
        command: "source.fetch",
        data: {
          capture,
          items: [{ id: "one", title: "第一条", url: "https://example.com/one" }],
          kind: "rss",
        },
        ok: true,
      }).success,
    ).toBe(true);
  });

  it("rejects a result that claims cloud transit or omits its capture hash", () => {
    expect(
      sourceFetchResultSchema.safeParse({
        command: "source.fetch",
        data: {
          capture: { ...capture, contentHash: "", dataTransit: "agent-hosted" },
          items: [],
          kind: "rss",
        },
        ok: true,
      }).success,
    ).toBe(false);
  });

  it("keeps source errors in a bounded, secret-free envelope", () => {
    expect(
      sourceFetchErrorResultSchema.safeParse({
        command: "source.fetch",
        error: { code: "DXC_SOURCE_AUTH_MISSING", message: "环境变量未设置，无法读取 API。" },
        ok: false,
      }).success,
    ).toBe(true);
  });
});
