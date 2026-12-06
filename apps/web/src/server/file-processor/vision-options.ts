import type { VisionOptions } from "@teachanything/ai";
import { env } from "@/lib/env";
import { fileVisionRateLimit } from "@/server/rate-limit";
import { updateProgress } from "./file-status";

/**
 * Vision settings for one file: spend is charged to the file's owner against
 * the daily limit, and progress moves the "extracting" bar from 10% to 30%.
 */
export function visionOptions(fileId: string, userId: string): VisionOptions {
  let reported = 10;
  return {
    apiKey: env.OPENROUTER_API_KEY,
    reserveCalls: async (count) => {
      if (!fileVisionRateLimit) return true;
      const { success } = await fileVisionRateLimit.limit(userId, {
        rate: count,
      });
      return success;
    },
    onProgress: (done, total) => {
      const percentage = 10 + Math.floor((done / total) * 20);
      if (percentage === reported) return;
      reported = percentage;
      updateProgress(fileId, "extracting", percentage).catch(() => {});
    },
  };
}
