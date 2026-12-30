export class FixedWindowRateLimiter {
  readonly #buckets = new Map<string, { readonly count: number; readonly resetAt: number }>();
  readonly #limit: number;
  readonly #maxBuckets: number;
  readonly #windowMilliseconds: number;

  constructor(input: {
    readonly limit: number;
    readonly maxBuckets?: number;
    readonly windowMilliseconds: number;
  }) {
    this.#limit = input.limit;
    this.#maxBuckets = input.maxBuckets ?? 10_000;
    this.#windowMilliseconds = input.windowMilliseconds;
  }

  get bucketCount(): number {
    return this.#buckets.size;
  }

  allow(key: string, now = Date.now()): boolean {
    const current = this.#buckets.get(key);
    if (current === undefined || current.resetAt <= now) {
      if (current === undefined) {
        this.#prune(now);
        if (this.#buckets.size >= this.#maxBuckets) {
          return false;
        }
      }
      this.#buckets.set(key, {
        count: 1,
        resetAt: now + this.#windowMilliseconds,
      });
      return true;
    }
    if (current.count >= this.#limit) {
      return false;
    }
    this.#buckets.set(key, {
      count: current.count + 1,
      resetAt: current.resetAt,
    });
    return true;
  }

  #prune(now: number): void {
    if (this.#buckets.size < Math.min(1_000, this.#maxBuckets)) {
      return;
    }
    for (const [key, bucket] of this.#buckets) {
      if (bucket.resetAt <= now) {
        this.#buckets.delete(key);
      }
    }
  }
}
