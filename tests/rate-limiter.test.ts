import { describe, it, expect, beforeEach } from "vitest";
import { CabinetRateLimiterStore, RateLimiter, RateLimiterPool } from "../src/rate-limiter.js";

describe("RateLimiter", () => {
  let limiter: RateLimiter;

  beforeEach(() => {
    limiter = new RateLimiter(300, 200);
  });

  it("should start with full tokens", () => {
    expect(limiter.availableTokens).toBeGreaterThanOrEqual(299);
  });

  it("should deduct one token per acquire", async () => {
    const before = limiter.availableTokens;
    await limiter.acquire();
    const after = limiter.availableTokens;
    expect(after).toBeLessThan(before);
  });

  it("should enforce 200ms minimum interval", async () => {
    const fastLimiter = new RateLimiter(10000, 200);
    const start = Date.now();
    await fastLimiter.acquire();
    await fastLimiter.acquire();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(190); // small tolerance
  });

  it("should handle 409 penalty - parse headers", () => {
    const headers = new Headers({
      "x-ratelimit-remaining": "42",
      "x-ratelimit-retry-after": "2.5",
    });

    const waitMs = limiter.handlePenalty(headers);
    expect(waitMs).toBe(2500);
    // Allow small tolerance for token refill between handlePenalty and availableTokens check
    expect(limiter.availableTokens).toBeLessThanOrEqual(43);
  });

  it("should handle 409 penalty - missing headers", () => {
    const headers = new Headers({});
    const waitMs = limiter.handlePenalty(headers);
    expect(waitMs).toBe(1000);
  });

  it("should deduct penalty tokens", () => {
    const before = limiter.availableTokens;
    limiter.applyPenalty(5);
    const after = limiter.availableTokens;
    expect(after).toBeLessThanOrEqual(before - 5);
  });

  it("should not go below 0 tokens on penalty", () => {
    limiter.applyPenalty(1000);
    expect(limiter.availableTokens).toBeGreaterThanOrEqual(0);
  });
});

describe("RateLimiterPool", () => {
  it("returns the same limiter instance for the same key", () => {
    const pool = new RateLimiterPool();
    expect(pool.for("a")).toBe(pool.for("a"));
  });

  it("isolates limiters per key", () => {
    const pool = new RateLimiterPool();
    expect(pool.for("a")).not.toBe(pool.for("b"));
    expect(pool.size).toBe(2);
  });

  it("applies per-key config and falls back for unknown keys", () => {
    const pool = new RateLimiterPool(
      { strict: { rpm: 1, minIntervalMs: 1000 } },
      { rpm: 300, minIntervalMs: 200 },
    );
    expect(pool.for("strict").availableTokens).toBeLessThanOrEqual(1);
    expect(pool.for("unknown").availableTokens).toBeGreaterThanOrEqual(299);
  });

  it("isolates a 409 penalty to a single key's bucket", () => {
    const pool = new RateLimiterPool();
    const a = pool.for("a");
    const b = pool.for("b");
    const bBefore = b.availableTokens;
    a.applyPenalty(50);
    expect(a.availableTokens).toBeLessThan(bBefore);
    expect(b.availableTokens).toBeGreaterThanOrEqual(bBefore - 1); // tolerate refill jitter
  });
});

describe("CabinetRateLimiterStore", () => {
  it("keeps host buckets and 409 penalties isolated per cabinet", () => {
    const store = new CabinetRateLimiterStore();
    const a = store.poolFor("cabinet-a").for("statistics-api.wildberries.ru");
    const b = store.poolFor("cabinet-b").for("statistics-api.wildberries.ru");
    expect(a).not.toBe(b);
    const bBefore = b.availableTokens;
    a.applyPenalty(80);
    a.handlePenalty(new Headers({ "x-ratelimit-remaining": "2", "x-ratelimit-retry-after": "1" }));
    expect(a.availableTokens).toBeLessThanOrEqual(3);
    expect(b.availableTokens).toBeGreaterThanOrEqual(bBefore - 1);
    // Same cabinet reuses the penalized pool.
    expect(store.poolFor("cabinet-a").for("statistics-api.wildberries.ru")).toBe(a);
  });

  it("evicts least-recently-used cabinets past the cap and expires idle ones", () => {
    let now = 1_000_000;
    const store = new CabinetRateLimiterStore({ maxCabinets: 2, ttlMs: 1_000, now: () => now });
    store.poolFor("a");
    store.poolFor("b");
    store.poolFor("a");
    store.poolFor("c");
    expect(store.has("b")).toBe(false);
    expect(store.keys()).toEqual(["a", "c"]);

    now += 1_001;
    expect(store.size).toBe(0);
    expect(store.has("a")).toBe(false);
  });
});
