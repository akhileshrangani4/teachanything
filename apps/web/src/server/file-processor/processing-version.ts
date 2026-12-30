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

/** Reprocess attempts per processing version before a file is left as it is. */
export const MAX_REPROCESS_ATTEMPTS = 3;
/**
 * Wait between attempts. Longer than the 24 h vision cache, so it does not
 * help: the cap above is what bounds the spend.
 */
export const REPROCESS_RETRY_AFTER = "1 day";

/**
 * A reprocess of a file that already worked did not finish: put it back as it
 * was. Its chunks are untouched (the swap is one transaction that never
 * committed), and so is its old processing version, so the lazy reprocess
 * tries again after `REPROCESS_RETRY_AFTER`, up to `MAX_REPROCESS_ATTEMPTS`
 * times for this version. `isFinal` (a file too big to read, which will fail
 * the same way again) uses up the attempts at once. The reason is kept, and so
 * are the chunks the run had staged: the next one carries on from them, and
 * search must know which to leave out.
 */
export async function restoreAfterFailedReprocess(
  db: typeof DbType,
  fileIds: string[],
  reason: string,
  { isFinal = false }: { isFinal?: boolean } = {},
): Promise<void> {
  if (fileIds.length === 0) return;
  const previous = sql`coalesce(${userFiles.metadata} -> 'previous', '{}'::jsonb)`;
  const earlier = sql`${previous} -> 'reprocessFailure'`;
  // QStash retries one job several times within minutes; those count as one
  // attempt, or one outage would use them all up. Only a failure after the
  // back-off (a new attempt by the lazy reprocess) counts again.
  const attempts = isFinal
    ? sql`${MAX_REPROCESS_ATTEMPTS}::int`
    : sql`CASE
        WHEN (${earlier} ->> 'version')::int IS DISTINCT FROM ${CURRENT_PROCESSING_VERSION}::int THEN 1
        WHEN (${earlier} ->> 'at')::timestamptz > now() - ${REPROCESS_RETRY_AFTER}::interval
          THEN greatest(coalesce((${earlier} ->> 'attempts')::int, 1), 1)
        ELSE coalesce((${earlier} ->> 'attempts')::int, 0) + 1 END`;
  await db
    .update(userFiles)
    .set({
      processingStatus: "completed",
      metadata: sql`${previous} || jsonb_build_object(
        'reprocessError', ${reason}::text,
        'reprocessFailure', jsonb_build_object(
          'version', ${CURRENT_PROCESSING_VERSION}::int,
          'attempts', ${attempts},
          'at', now()))
        || jsonb_strip_nulls(jsonb_build_object('staged', ${userFiles.metadata} -> 'staged'))`,
    })
    .where(
      and(
        inArray(userFiles.id, fileIds),
        eq(userFiles.processingStatus, "processing"),
        isReprocessing,
      ),
    );
}
