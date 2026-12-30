/**
 * @jest-environment node
 *
 * The reservation script runs inside Redis, so the cases that matter (a
 * refused reservation leaves the count alone) need a real server. Opt-in and
 * local only, like the database suites: run from apps/web with
 * `TEST_REDIS_URL=redis://localhost:6379 npm test`. Needs `redis-cli`.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import { execFileSync } from "node:child_process";

jest.unstable_mockModule("@/server/rate-limit", () => ({
  easternDateKey: () => "2026-12-18",
}));

const {
  RESERVE_SCRIPT,
  VISION_CALLS_PER_DAY,
  reserveVisionCalls,
  visionBudgetKey,
} = await import("@/server/file-processor/vision-budget");

// Turbo's strict env mode does not pass undeclared vars through, hence opt-in.
// eslint-disable-next-line turbo/no-undeclared-env-vars
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
const describeWithRedis = TEST_REDIS_URL ? describe : describe.skip;
const KEY = "test:file-vision-daily:owner-1:2026-12-18";

function redisCli(...args: string[]): string {
  return execFileSync("redis-cli", ["-u", TEST_REDIS_URL!, ...args], {
    encoding: "utf8",
  }).trim();
}

/** Run the reservation script for `calls` against the test key. */
function reserve(calls: number): boolean {
  const reply = redisCli(
    "EVAL",
    RESERVE_SCRIPT,
    "1",
    KEY,
    String(calls),
    String(VISION_CALLS_PER_DAY),
    "60",
  );
  return reply === "1";
}

function used(): number {
  return Number(redisCli("GET", KEY) || "0");
}

describeWithRedis("RESERVE_SCRIPT on a real Redis", () => {
  beforeEach(() => {
    redisCli("DEL", KEY);
  });

  it("reserves calls that fit and counts them", () => {
    expect(reserve(60)).toBe(true);
    expect(reserve(60)).toBe(true);
    expect(used()).toBe(120);
  });

  it("refuses a reservation that does not fit, without counting it", () => {
    expect(reserve(150)).toBe(true);
    expect(reserve(60)).toBe(false);
    expect(used()).toBe(150);
  });

  it("still admits a smaller reservation after refusing a large one", () => {
    expect(reserve(150)).toBe(true);
    expect(reserve(60)).toBe(false);
    expect(reserve(50)).toBe(true);
    expect(used()).toBe(VISION_CALLS_PER_DAY);
  });

  it("admits a reservation that lands exactly on the limit", () => {
    expect(reserve(VISION_CALLS_PER_DAY)).toBe(true);
    expect(reserve(1)).toBe(false);
  });

  it("expires the count, so it never outlives its day by much", () => {
    reserve(1);
    expect(Number(redisCli("TTL", KEY))).toBeGreaterThan(0);
  });
});

describe("reserveVisionCalls", () => {
  it("runs the script on the owner's count for the Eastern day", async () => {
    const evalScript = jest.fn<(...args: unknown[]) => Promise<number>>();
    evalScript.mockResolvedValue(1);

    const reserved = await reserveVisionCalls(
      { eval: evalScript } as never,
      "owner-1",
      12,
    );

    expect(reserved).toBe(true);
    expect(evalScript).toHaveBeenCalledWith(
      RESERVE_SCRIPT,
      [visionBudgetKey("owner-1", new Date())],
      [12, VISION_CALLS_PER_DAY, 48 * 60 * 60],
    );
    expect(visionBudgetKey("owner-1", new Date())).toBe(
      "@ratelimit/file-vision-daily:owner-1:2026-12-18",
    );
  });

  it("is false when the script refuses", async () => {
    const evalScript = jest.fn<(...args: unknown[]) => Promise<number>>();
    evalScript.mockResolvedValue(0);

    await expect(
      reserveVisionCalls({ eval: evalScript } as never, "owner-1", 300),
    ).resolves.toBe(false);
  });
});
