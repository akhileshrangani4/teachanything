import type { VisionOptions } from "@teachanything/ai";
import { env } from "@/lib/env";
import { logWarn } from "@/lib/logger";
import { fileVisionRateLimit } from "@/server/rate-limit";
import { updateProgress } from "./file-status";

/** Spend is charged to the file owner's daily limit. */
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
      updateProgress(fileId, "extracting", percentage).catch((error) =>
        logWarn("Could not record vision progress", {
          fileId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    },
  };
}
