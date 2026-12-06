import type {
  VisionCache,
  VisionOptions,
  VisionResult,
} from "@teachanything/ai";
import { env } from "@/lib/env";
import { logWarn } from "@/lib/logger";
import { fileVisionRateLimit, redis } from "@/server/rate-limit";
import { updateProgress } from "./file-status";

/** Long enough to cover every QStash retry of one upload. */
const CACHE_TTL_SECONDS = 24 * 60 * 60;

/** Saved vision results of one file, so a retry does not pay for them again. */
function visionCache(fileId: string): VisionCache | undefined {
  if (!redis) return undefined;
  const client = redis;
  const key = (job: string) => `vision-result:${fileId}:${job}`;
  return {
    get: (job) => client.get<VisionResult>(key(job)),
    set: async (job, result) => {
      await client.set(key(job), result, { ex: CACHE_TTL_SECONDS });
    },
  };
}

/**
 * Spend is charged to the file owner's daily limit. `wasCompleted` marks a
 * reprocess of a file that already worked, which must not fail on its scans.
 */
export function visionOptions(
  fileId: string,
  userId: string,
  { wasCompleted }: { wasCompleted: boolean },
): VisionOptions {
  let reported = 10;
  return {
    apiKey: env.OPENROUTER_API_KEY,
    cache: visionCache(fileId),
    scansRequired: !wasCompleted,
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
