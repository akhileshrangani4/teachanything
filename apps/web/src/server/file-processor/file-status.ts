import { db } from "@teachanything/db";
import { userFiles } from "@teachanything/db/schema";
import { and, eq } from "drizzle-orm";
import { logInfo, logError } from "@/lib/logger";
import { restoreAfterFailedReprocess } from "./processing-version";

export { CURRENT_PROCESSING_VERSION } from "./processing-version";

/**
 * Settle a run that did not finish. The atomic guard has already flipped the row
 * to `processing`, so it needs a terminal status: otherwise it stays claimed, and
 * every QStash retry bounces off it, until the stale sweep times it out.
 *
 * `file` is the claimed row. One that was being reprocessed still has its old
 * chunks and goes back to how it was (see `restoreAfterFailedReprocess`, also for
 * `isFinal`). Any other file is marked `failed`.
 */
export async function settleFailure(
  file: Pick<typeof userFiles.$inferSelect, "id" | "metadata">,
  reason: string,
  options: { isFinal?: boolean } = {},
): Promise<{ success: false; chunkCount: 0 }> {
  try {
    if (file.metadata?.reprocessing) {
      await restoreAfterFailedReprocess(db, [file.id], reason, options);
      logInfo("Reprocess failed, kept the existing chunks", {
        fileId: file.id,
        reason,
      });
    } else {
      await db
        .update(userFiles)
        .set({
          processingStatus: "failed",
          metadata: { error: reason, repair: file.metadata?.repair },
        })
        .where(eq(userFiles.id, file.id));
    }
  } catch (statusError) {
    // Never mask the error that stopped the run.
    logError(statusError, "Failed to settle file after processing error", {
      fileId: file.id,
    });
  }
  return { success: false, chunkCount: 0 };
}

/**
 * Helper to update file processing progress
 */
export async function updateProgress(
  fileId: string,
  stage: "downloading" | "extracting" | "chunking" | "embedding" | "storing",
  percentage: number,
  currentChunk?: number,
  totalChunks?: number,
) {
  const now = new Date().toISOString();

  // Get current file to preserve existing metadata
  const [currentFile] = await db
    .select()
    .from(userFiles)
    .where(eq(userFiles.id, fileId))
    .limit(1);

  const existingMetadata = currentFile?.metadata || {};
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { error: _prevError, ...cleanMetadata } = existingMetadata;
  const startedAt = existingMetadata?.processingProgress?.startedAt || now;

  await db
    .update(userFiles)
    .set({
      processingStatus: "processing",
      metadata: {
        ...cleanMetadata,
        processingProgress: {
          stage,
          percentage: Math.min(100, Math.max(0, percentage)),
          currentChunk,
          totalChunks,
          startedAt,
          lastUpdatedAt: now,
        },
      },
    })
    // Not once a retry or the stale sweep has taken the file off this run.
    .where(
      and(
        eq(userFiles.id, fileId),
        eq(userFiles.processingStatus, "processing"),
      ),
    );

  logInfo(`File processing progress: ${stage} ${percentage}%`, {
    fileId,
    stage,
    percentage,
    currentChunk,
    totalChunks,
  });
}
