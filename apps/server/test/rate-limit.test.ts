import { describe, expect, it } from "vitest";

import { FixedWindowRateLimiter } from "../src/rate-limit.js";

describe("fixed-window rate limiter", () => {
  it("limits one key without affecting another and resets after the window", () => {
    const limiter = new FixedWindowRateLimiter({
      limit: 2,
      windowMilliseconds: 1_000,
    });

    expect(limiter.allow("device-a", 1_000)).toBe(true);
    expect(limiter.allow("device-a", 1_001)).toBe(true);
    expect(limiter.allow("device-a", 1_002)).toBe(false);
    expect(limiter.allow("device-b", 1_002)).toBe(true);
    expect(limiter.allow("device-a", 2_000)).toBe(true);
  });

  it("bounds high-cardinality keys and admits new keys after expired buckets are pruned", () => {
    const limiter = new FixedWindowRateLimiter({
      limit: 1,
      maxBuckets: 2,
      windowMilliseconds: 1_000,
    });

    expect(limiter.allow("random-a", 1_000)).toBe(true);
    expect(limiter.allow("random-b", 1_001)).toBe(true);
    expect(limiter.bucketCount).toBe(2);
    expect(limiter.allow("random-c", 1_002)).toBe(false);
    expect(limiter.bucketCount).toBe(2);
    expect(limiter.allow("random-c", 2_001)).toBe(true);
    expect(limiter.bucketCount).toBe(1);
  });
});
