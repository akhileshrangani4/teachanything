import { db } from "@teachanything/db";
import { userFiles } from "@teachanything/db/schema";
import { and, eq } from "drizzle-orm";
import { logInfo, logError } from "@/lib/logger";

/**
 * Bump when ingestion logic changes (chunking, page metadata, etc.). Files with
 * userFiles.metadata.processingVersion < this are reprocessed lazily on access.
 * v1 = pre-page flat chunks @2500; v2 = page-aware @1000 with pageNumber.
 */
export const CURRENT_PROCESSING_VERSION = 2;

/**
 * Settle a run that did not finish. The atomic guard has already flipped the row
 * to `processing`, so it needs a terminal status: otherwise it stays claimed, and
 * every QStash retry bounces off it, until the stale sweep times it out.
 *
 * `file` is the row as it was before the claim. A file that was `completed` was
 * being reprocessed and its chunks are untouched, so it goes back to how it was
 * and stays searchable. Its old version and `reprocessQueuedAt` come back too, so
 * the lazy reprocess tries again later. Any other file is marked `failed`.
 */
export async function settleFailure(
  file: Pick<
    typeof userFiles.$inferSelect,
    "id" | "processingStatus" | "metadata"
  >,
  reason: string,
): Promise<{ success: false; chunkCount: 0 }> {
  const wasCompleted = file.processingStatus === "completed";
  try {
    await db
      .update(userFiles)
      .set(
        wasCompleted
          ? { processingStatus: "completed", metadata: file.metadata }
          : {
              processingStatus: "failed",
              metadata: { error: reason, repair: file.metadata?.repair },
            },
      )
      .where(eq(userFiles.id, file.id));
    if (wasCompleted) {
      logInfo("Reprocess failed, kept the existing chunks", {
        fileId: file.id,
        reason,
      });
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
