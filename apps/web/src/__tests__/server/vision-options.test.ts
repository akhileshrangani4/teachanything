import { jest, describe, it, expect, beforeEach } from "@jest/globals";

const limit =
  jest.fn<
    (id: string, options: { rate: number }) => Promise<{ success: boolean }>
  >();
const updateProgress = jest.fn<(...args: unknown[]) => Promise<void>>();

jest.unstable_mockModule("@/lib/env", () => ({
  env: { OPENROUTER_API_KEY: "or-key" },
}));
jest.unstable_mockModule("@/server/rate-limit", () => ({
  fileVisionRateLimit: { limit },
}));
jest.unstable_mockModule("@/server/file-processor/file-status", () => ({
  updateProgress,
}));

const { visionOptions } =
  await import("@/server/file-processor/vision-options");

describe("visionOptions", () => {
  beforeEach(() => {
    limit.mockReset();
    updateProgress.mockReset().mockResolvedValue(undefined);
  });

  it("charges every call to the file's owner, in one request", async () => {
    limit.mockResolvedValue({ success: true });
    const options = visionOptions("file-1", "user-1");

    await expect(options.reserveCalls!(12)).resolves.toBe(true);
    expect(limit).toHaveBeenCalledWith("user-1", { rate: 12 });
    expect(options.apiKey).toBe("or-key");
  });

  it("says no once the owner's daily limit is spent", async () => {
    limit.mockResolvedValue({ success: false });

    await expect(visionOptions("f", "u").reserveCalls!(1)).resolves.toBe(false);
  });

  it("moves the extracting bar from 10% to 30%, once per step", () => {
    const { onProgress } = visionOptions("file-1", "u");

    for (let done = 1; done <= 40; done++) onProgress!(done, 40);

    const percentages = updateProgress.mock.calls.map((call) => call[2]);
    expect(percentages).toEqual(Array.from({ length: 20 }, (_, i) => 11 + i));
    expect(updateProgress.mock.calls[0]!.slice(0, 2)).toEqual([
      "file-1",
      "extracting",
    ]);
  });
});
