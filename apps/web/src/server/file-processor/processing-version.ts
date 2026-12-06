import type { db as DbType } from "@teachanything/db";
import { userFiles } from "@teachanything/db/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { isReprocessing } from "@/server/searchable-files";

/*
 * No database connection is opened here (`db` is passed in), so the stale
 * sweep can use this module and still be tested without one.
 */

/**
 * Bump when ingestion logic changes (chunking, page metadata, etc.). Files with
 * userFiles.metadata.processingVersion < this are reprocessed lazily on access.
 * v1 = pre-page flat chunks @2500; v2 = page-aware @1000 with pageNumber.
 * v3 = real page numbers for PDFs (v2 cited every PDF chunk as page 1), plus
 * scanned-page transcription and figure descriptions from the vision step.
 */
export const CURRENT_PROCESSING_VERSION = 3;

/**
 * A reprocess of a file that already worked did not finish: put it back as it
 * was. Its chunks are untouched (the swap is one transaction that never
 * committed). The version is set to current so the lazy reprocess does not
 * keep re-queuing a file that fails the same way; the reason is kept.
 */
export async function restoreAfterFailedReprocess(
  db: typeof DbType,
  fileIds: string[],
  reason: string,
): Promise<void> {
  if (fileIds.length === 0) return;
  await db
    .update(userFiles)
    .set({
      processingStatus: "completed",
      metadata: sql`coalesce(${userFiles.metadata} -> 'previous', '{}'::jsonb)
        || jsonb_build_object('processingVersion', ${CURRENT_PROCESSING_VERSION}::int, 'reprocessError', ${reason}::text)`,
    })
    .where(
      and(
        inArray(userFiles.id, fileIds),
        eq(userFiles.processingStatus, "processing"),
        isReprocessing,
      ),
    );
}
