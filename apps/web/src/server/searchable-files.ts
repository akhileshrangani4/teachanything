import { userFiles } from "@teachanything/db/schema";
import { and, eq, or, sql } from "drizzle-orm";

/** Marked by the processing guard on a file that had already completed. */
export const isReprocessing = sql`coalesce((${userFiles.metadata} ->> 'reprocessing')::boolean, false)`;

/**
 * Files whose chunks search may read: finished ones, and ones being
 * reprocessed. A reprocess keeps the previous chunks in place and swaps in the
 * new ones in a single transaction (see file-processor/pipeline.ts), so a
 * course does not lose a file from its answers while it is reprocessed.
 */
export const isSearchableFile = or(
  eq(userFiles.processingStatus, "completed"),
  and(eq(userFiles.processingStatus, "processing"), isReprocessing),
)!;
