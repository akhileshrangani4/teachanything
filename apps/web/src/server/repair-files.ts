import { db } from "@teachanything/db";
import {
  crawledPages,
  crawlSources,
  userFiles,
} from "@teachanything/db/schema";
import { createOpenRouterClient } from "@teachanything/ai";
import {
  and,
  eq,
  inArray,
  lt,
  ne,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import { env } from "@/lib/env";
import { logError, logInfo, logWarn } from "@/lib/logger";
import {
  AI_BUSY_ERROR,
  AI_QUOTA_ERROR,
  PROCESSING_TIMED_OUT_ERROR,
} from "@/lib/processing-error";
import { finalizeCrawlSource, processCrawlPage } from "./crawl-processor";
import { AI_UNAVAILABLE_PAGE_ERROR } from "./crawl-processor/errors";
import { mergeCrawledPageMetadata } from "./crawler-metadata-sql";
import { excludeCrawledPages } from "./crawled-page-files";
import {
  STALE_PENDING_ERROR,
  STALE_PENDING_MS,
  STALE_PROCESSING_ERROR,
  sweepStaleFiles,
} from "./file-stale";
import { publishFileProcessingJob } from "./qstash";

/*
 * Brings back text that was lost through no fault of the file: an outage of the
 * AI provider, a worker that died, a crawled page that was emptied. Runs on a
 * schedule (see api/jobs/repair-files), so owners have nothing to retry.
 */

/** Attempts per file or page, so one that can never work is left alone. */
export const MAX_REPAIR_ATTEMPTS = 5;
const RETRY_AFTER = "6 hours";

/**
 * Low, because they all run at once: 16 together saturated the database, so
 * most hit the job's time limit and the page repairs stalled with them.
 */
const UPLOADS_PER_RUN = 3;
const PAGES_PER_RUN = 300;
/** Same as one crawl's share of the queue, to go easy on the database. */
const PAGES_AT_ONCE = 3;
/** Pages stop starting here, which leaves the last ones time to finish. */
const PAGE_TIME_BUDGET_MS = 200_000;

const HOUR_MS = 60 * 60 * 1000;

/** Failures worth another try. Any other needs the owner to change the file. */
const RETRYABLE_UPLOAD_ERRORS = [
  AI_QUOTA_ERROR,
  AI_BUSY_ERROR,
  PROCESSING_TIMED_OUT_ERROR,
  STALE_PENDING_ERROR,
  STALE_PROCESSING_ERROR,
];

const uploadRepair = sql`${userFiles.metadata} -> 'repair'`;
const pageRepair = sql`${crawledPages.metadata} -> 'repair'`;

function isRepairDue(record: SQL): SQL {
  return sql`(coalesce((${record} ->> 'attempts')::int, 0) < ${MAX_REPAIR_ATTEMPTS}
    and coalesce((${record} ->> 'at')::timestamptz, 'epoch') < now() - ${RETRY_AFTER}::interval)`;
}

function nextAttempt(record: SQL): SQL {
  return sql`jsonb_build_object('attempts', coalesce((${record} ->> 'attempts')::int, 0) + 1, 'at', now())`;
}

export async function repairFiles(): Promise<{
  uploads: number;
  pages: number;
}> {
  // During an outage every repair would fail and use up an attempt.
  if (!(await isEmbeddingAvailable())) return { uploads: 0, pages: 0 };

  const uploads = await repairUploads();
  const pages = await repairCrawledPages();
  if (uploads + pages > 0) logInfo("Repaired lost files", { uploads, pages });
  return { uploads, pages };
}

async function isEmbeddingAvailable(): Promise<boolean> {
  try {
    await createOpenRouterClient(
      env.OPENROUTER_API_KEY,
      env.OPENAI_API_KEY,
    ).generateEmbedding("ping");
    return true;
  } catch (error) {
    logWarn("Skipping file repair, embeddings are unavailable", {
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

/** Queue failed uploads again. Returns how many were queued. */
async function repairUploads(): Promise<number> {
  await settleStaleUploads();

  const isRepairable = and(
    eq(userFiles.processingStatus, "failed"),
    excludeCrawledPages,
    inArray(sql`${userFiles.metadata} ->> 'error'`, RETRYABLE_UPLOAD_ERRORS),
    isRepairDue(uploadRepair),
  );
  const candidates = await db
    .select({ id: userFiles.id })
    .from(userFiles)
    .where(isRepairable)
    .limit(UPLOADS_PER_RUN);
  if (candidates.length === 0) return 0;

  // The progress stamp tells the stale sweep when this wait began.
  const claimed = await db
    .update(userFiles)
    .set({
      processingStatus: "pending",
      metadata: sql`jsonb_build_object(
        'repair', ${nextAttempt(uploadRepair)},
        'processingProgress', jsonb_build_object(
          'stage', 'downloading', 'percentage', 0, 'startedAt', now(), 'lastUpdatedAt', now()))
        || jsonb_strip_nulls(jsonb_build_object('staged', ${userFiles.metadata} -> 'staged'))`,
    })
    .where(
      and(
        inArray(
          userFiles.id,
          candidates.map(({ id }) => id),
        ),
        isRepairable,
      ),
    )
    .returning({ fileId: userFiles.id, userId: userFiles.userId });

  for (const job of claimed) {
    try {
      await publishFileProcessingJob(job);
    } catch (error) {
      // Left `pending`: the stale sweep fails it and a later run picks it up.
      logError(error, "Failed to queue a file repair", { fileId: job.fileId });
    }
  }
  return claimed.length;
}

/** The sweep otherwise waits for each owner to open their Files page. */
async function settleStaleUploads(): Promise<void> {
  const owners = await db
    .selectDistinct({ userId: userFiles.userId })
    .from(userFiles)
    .where(
      and(
        inArray(userFiles.processingStatus, ["pending", "processing"]),
        excludeCrawledPages,
        lt(userFiles.createdAt, new Date(Date.now() - STALE_PENDING_MS)),
      ),
    );
  for (const { userId } of owners) await sweepStaleFiles({ db, userId });
}

/** Fetch emptied and unsaved pages again. Returns how many were attempted. */
async function repairCrawledPages(): Promise<number> {
  const deadline = Date.now() + PAGE_TIME_BUDGET_MS;
  const queue = await findBrokenPages();
  let attempted = 0;

  async function work(): Promise<void> {
    while (Date.now() < deadline) {
      const page = queue.shift();
      if (!page) return;
      if (await repairPage(page)) attempted++;
    }
  }
  await Promise.all(Array.from({ length: PAGES_AT_ONCE }, work));
  return attempted;
}

function findBrokenPages() {
  const hourAgo = new Date(Date.now() - HOUR_MS);
  const dayAgo = new Date(Date.now() - 24 * HOUR_MS);
  return (
    db
      .select({
        id: crawledPages.id,
        crawlSourceId: crawledPages.crawlSourceId,
      })
      .from(crawledPages)
      .innerJoin(crawlSources, eq(crawledPages.crawlSourceId, crawlSources.id))
      .leftJoin(userFiles, eq(crawledPages.userFileId, userFiles.id))
      .where(
        and(
          or(
            // A crawl only ever commits a `completed` file, so any other status
            // means the page lost its text afterwards.
            ne(userFiles.processingStatus, "completed"),
            and(
              eq(crawledPages.status, "failed"),
              eq(
                sql`${crawledPages.metadata} ->> 'error'`,
                AI_UNAVAILABLE_PAGE_ERROR,
              ),
            ),
          ),
          // Not while a crawl is at work on it. One that old is dead.
          or(
            notInArray(crawlSources.status, [
              "pending",
              "discovering",
              "crawling",
            ]),
            lt(crawlSources.updatedAt, dayAgo),
          ),
          or(
            ne(crawledPages.status, "processing"),
            lt(crawledPages.updatedAt, hourAgo),
          ),
          isRepairDue(pageRepair),
        ),
      )
      // Spreads the requests over the sites instead of taking one at a time.
      .orderBy(sql`random()`)
      .limit(PAGES_PER_RUN)
  );
}

async function repairPage(page: {
  id: string;
  crawlSourceId: string;
}): Promise<boolean> {
  try {
    const claimed = await db
      .update(crawledPages)
      .set({
        status: "pending",
        metadata: sql`${mergeCrawledPageMetadata({})} || jsonb_build_object('repair', ${nextAttempt(pageRepair)})`,
        updatedAt: new Date(),
      })
      .where(and(eq(crawledPages.id, page.id), isRepairDue(pageRepair)))
      .returning({ id: crawledPages.id });
    if (claimed.length === 0) return false;

    await processCrawlPage({ crawledPageId: page.id, isRepair: true });
    await finalizeCrawlSource(page.crawlSourceId);
    return true;
  } catch (error) {
    logError(error, "Failed to repair a crawled page", {
      crawledPageId: page.id,
    });
    return false;
  }
}
