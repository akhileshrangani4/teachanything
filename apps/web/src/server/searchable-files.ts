import { fileChunks, userFiles } from "@teachanything/db/schema";
import { and, eq, or, sql } from "drizzle-orm";

/** Marked by the processing guard on a file that had already completed. */
export const isReprocessing = sql`coalesce((${userFiles.metadata} ->> 'reprocessing')::boolean, false)`;

/**
 * Files whose chunks search may read: finished ones, and ones being
 * reprocessed. A reprocess keeps the previous chunks in place and swaps in the
 * new ones in a single transaction (see file-processor/staged-chunks.ts), so a
 * course does not lose a file from its answers while it is reprocessed.
 *
 * Always together with `isLiveChunk`, which leaves out the unfinished ones.
 */
export const isSearchableFile = or(
  eq(userFiles.processingStatus, "completed"),
  and(eq(userFiles.processingStatus, "processing"), isReprocessing),
)!;

/**
 * Not one of the chunks a run is still working on. Those outlive the run if it
 * stops, so this holds whatever the file's status is.
 */
export const isLiveChunk = sql`${fileChunks.chunkIndex} < coalesce((${userFiles.metadata} -> 'staged' ->> 'from')::int, 2147483647)`;
