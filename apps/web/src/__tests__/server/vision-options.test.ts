import { jest, describe, it, expect, beforeEach } from "@jest/globals";

const reserveVisionCalls =
  jest.fn<
    (client: unknown, userId: string, calls: number) => Promise<boolean>
  >();
const updateProgress = jest.fn<(...args: unknown[]) => Promise<void>>();
const redisGet = jest.fn<(key: string) => Promise<unknown>>();
const redisSet =
  jest.fn<(key: string, value: unknown, options: unknown) => Promise<void>>();

jest.unstable_mockModule("@/lib/env", () => ({
  env: { OPENROUTER_API_KEY: "or-key" },
}));
const redis = { get: redisGet, set: redisSet };
jest.unstable_mockModule("@/server/rate-limit", () => ({ redis }));
jest.unstable_mockModule("@/server/file-processor/vision-budget", () => ({
  reserveVisionCalls,
}));
jest.unstable_mockModule("@/server/file-processor/file-status", () => ({
  updateProgress,
}));

const { visionOptions } =
  await import("@/server/file-processor/vision-options");

const required = { scansRequired: true };

describe("visionOptions", () => {
  beforeEach(() => {
    reserveVisionCalls.mockReset();
    updateProgress.mockReset().mockResolvedValue(undefined);
  });

  it("charges every call to the file's owner, in one request", async () => {
    reserveVisionCalls.mockResolvedValue(true);
    const options = visionOptions("file-1", "user-1", required);

    await expect(options.reserveCalls!(12)).resolves.toBe(true);
    expect(reserveVisionCalls).toHaveBeenCalledWith(redis, "user-1", 12);
    expect(options.apiKey).toBe("or-key");
  });

  it("says no once the owner's daily limit is spent", async () => {
    reserveVisionCalls.mockResolvedValue(false);

    await expect(
      visionOptions("f", "u", required).reserveCalls!(1),
    ).resolves.toBe(false);
  });

  it("saves each result per file for a day, so a QStash retry can reuse it", async () => {
    const { cache } = visionOptions("file-1", "u", required);
    const result = { text: "page", costUsd: 0.002 };
    redisGet.mockResolvedValue(result);

    await cache!.set("page-3", result);
    await expect(cache!.get("page-3")).resolves.toEqual(result);

    expect(redisSet).toHaveBeenCalledWith(
      "vision-result:file-1:page-3",
      result,
      {
        ex: 86_400,
      },
    );
    expect(redisGet).toHaveBeenCalledWith("vision-result:file-1:page-3");
  });

  it("passes on whether scans are required", () => {
    expect(visionOptions("f", "u", required).scansRequired).toBe(true);
    expect(
      visionOptions("f", "u", { scansRequired: false }).scansRequired,
    ).toBe(false);
  });

  it("moves the extracting bar from 10% to 30%, once per step", () => {
    const { onProgress } = visionOptions("file-1", "u", required);

    for (let done = 1; done <= 40; done++) onProgress!(done, 40);

    const percentages = updateProgress.mock.calls.map((call) => call[2]);
    expect(percentages).toEqual(Array.from({ length: 20 }, (_, i) => 11 + i));
    expect(updateProgress.mock.calls[0]!.slice(0, 2)).toEqual([
      "file-1",
      "extracting",
    ]);
  });
});
