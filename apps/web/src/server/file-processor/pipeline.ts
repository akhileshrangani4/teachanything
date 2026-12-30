import { db } from "@teachanything/db";
import { userFiles } from "@teachanything/db/schema";
import { eq, ne, and } from "drizzle-orm";
import {
  createOpenRouterClient,
  createRAGService,
  VISION_DEADLINE_MS,
  VisionLimitError,
} from "@teachanything/ai";
import { env } from "@/lib/env";
import { logInfo, logError } from "@/lib/logger";
import {
  sanitizeProcessingError,
  STORAGE_MISSING_ERROR,
} from "@/lib/processing-error";
import { publishFileProcessingJob } from "@/server/qstash";
import {
  pauseRun,
  settleFailure,
  updateProgress,
  CURRENT_PROCESSING_VERSION,
  type FileMetadata,
} from "./file-status";
import { downloadFileBuffer } from "./storage-download";
import { embedStagedChunks } from "./embedding";
import {
  findResumable,
  publishStagedChunks,
  stageChunks,
  type NewChunk,
  type StagedChunks,
} from "./staged-chunks";
import { visionOptions } from "./vision-options";

type UserFile = typeof userFiles.$inferSelect;
type RagService = ReturnType<typeof createRAGService>;
type ExtractedChunks = {
  chunks: NewChunk[];
  visual?: StagedChunks["visual"];
};

/**
 * Text extraction plus the vision step. The vision step aborts its own calls
 * at its deadline; this outer limit only stops waiting, so it sits a minute
 * above that and still leaves the 300 s job room to save and embed.
 */
const EXTRACTION_TIMEOUT_MS = VISION_DEADLINE_MS + 60_000;

/**
 * How long one run embeds before it leaves the rest to a new job. The job is
 * killed at 300 s (maxDuration in api/jobs/process-file), and a batch that
 * starts just before the deadline still has to finish.
 */
const RUN_BUDGET_MS = 200_000;

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() =>
    clearTimeout(timeoutId),
  );
}

/**
 * Process a file: extract content, chunk, generate embeddings, and store
 * This function is used both by the QStash job handler (production) and inline processing (development)
 *
 * One call may not finish a large file. It then queues another job, which
 * carries on from the chunks this one saved (see staged-chunks.ts).
 */
export async function processFile(params: {
  fileId: string;
}): Promise<{ success: boolean; chunkCount: number }> {
  const { fileId } = params;
  const startedAt = Date.now();
  logInfo("File processing started", { fileId });

  const file = await claimFile(fileId);
  if (!file) return { success: false, chunkCount: 0 };

  // Kept if the run fails, so the next one does not start over.
  let staged = file.metadata?.staged;
  let embedded = 0;
  try {
    const ragService = createRAGService();
    const resumable = await findResumable(fileId, staged);
    if (resumable) {
      staged = resumable;
    } else {
      const extracted = await extractChunks(file, ragService);
      if (!extracted) return settleFailure(file, STORAGE_MISSING_ERROR, staged);
      const saved = await stageChunks({
        fileId,
        ...extracted,
        keepsCurrent: file.processingStatus === "completed",
      });
      if (!saved) return stopTakenOver(fileId);
      staged = saved;
    }

    // Generate embeddings (40-90%), the slowest part.
    embedded = await embedStagedChunks({
      fileId,
      staged,
      // QStash cannot reach localhost, so development finishes in one run.
      deadline:
        env.NODE_ENV === "development" ? Infinity : startedAt + RUN_BUDGET_MS,
      ragService,
      openrouterClient: createOpenRouterClient(
        env.OPENROUTER_API_KEY,
        env.OPENAI_API_KEY,
      ),
    });

    if (embedded >= staged.total) {
      await updateProgress(fileId, "storing", 95, embedded, staged.total);
      const isPublished = await publishStagedChunks(
        fileId,
        completedMetadata(staged, startedAt),
      );
      if (!isPublished) return stopTakenOver(fileId);

      logInfo("File processing completed", {
        fileId,
        chunkCount: staged.total,
      });
      return { success: true, chunkCount: staged.total };
    }
  } catch (error) {
    logError(error, "File processing failed", { fileId });

    const isFinal = error instanceof VisionLimitError;
    const settled = await settleFailure(
      file,
      sanitizeProcessingError(error),
      staged,
      { isFinal },
    );
    // Not retried; see VisionLimitError.
    if (isFinal) return settled;
    throw error;
  }

  // Outside the `try`: the file is waiting, not failed. If queueing throws,
  // QStash delivers this job again, and that carries on instead.
  if (!(await pauseRun(file, staged))) return stopTakenOver(fileId);
  await publishFileProcessingJob({ fileId, userId: file.userId });
  return { success: true, chunkCount: embedded };
}

function completedMetadata(
  { total: chunkCount, visual }: StagedChunks,
  startedAt: number,
): FileMetadata {
  const now = new Date().toISOString();
  return {
    chunkCount,
    processedAt: now,
    processingVersion: CURRENT_PROCESSING_VERSION,
    ...(visual && { visual }),
    processingProgress: {
      stage: "storing",
      percentage: 100,
      currentChunk: chunkCount,
      totalChunks: chunkCount,
      startedAt: new Date(startedAt).toISOString(),
      lastUpdatedAt: now,
    },
  };
}

function stopTakenOver(fileId: string): { success: false; chunkCount: 0 } {
  logInfo("File was deleted or taken over, stopping", { fileId });
  return { success: false, chunkCount: 0 };
}

/**
 * Mark the file as processing and return it as it was before, so a failed
 * reprocess can put it back. Returns null when there is nothing to do.
 */
async function claimFile(fileId: string): Promise<UserFile | null> {
  const [file] = await db
    .select()
    .from(userFiles)
    .where(eq(userFiles.id, fileId))
    .limit(1);

  if (!file) {
    // File was deleted while job was queued - exit gracefully
    logInfo("File not found (likely deleted), skipping processing", {
      fileId,
    });
    return null;
  }

  const { metadata } = file;
  const isUpToDate =
    file.processingStatus === "completed" &&
    metadata?.processingVersion === CURRENT_PROCESSING_VERSION;
  if (isUpToDate) {
    // QStash can deliver a job twice; the second must not start over.
    logInfo("File already processed, skipping", { fileId });
    return null;
  }

  // Atomic status guard: only proceed if not already processing (per D-04, D-05).
  // A file that already worked is marked as reprocessing, so search keeps reading
  // its chunks, and keeps its old metadata, so it can be put back if the run dies.
  const now = new Date().toISOString();
  const claimed = await db
    .update(userFiles)
    .set({
      processingStatus: "processing",
      metadata: {
        processingProgress: {
          stage: "downloading",
          percentage: 0,
          startedAt: now,
          // A new file between two runs: do not send its progress bar back to 0.
          ...(file.processingStatus === "pending" &&
            metadata?.staged &&
            metadata.processingProgress),
          lastUpdatedAt: now,
        },
        ...(file.processingStatus === "completed" && {
          reprocessing: true,
          previous: metadata ?? {},
        }),
        ...(metadata?.repair && { repair: metadata.repair }),
        ...(metadata?.staged && { staged: metadata.staged }),
      },
    })
    .where(
      and(
        eq(userFiles.id, fileId),
        ne(userFiles.processingStatus, "processing"),
        // Unchanged since the read above, so what a failure restores is current.
        eq(userFiles.processingStatus, file.processingStatus),
      ),
    )
    .returning({ id: userFiles.id });

  if (claimed.length === 0) {
    // Another job is already processing this file -- exit early
    logInfo("File already being processed by another job, skipping", {
      fileId,
    });
    return null;
  }
  return file;
}

/** Download the file and split its text. Null when it is gone from storage. */
async function extractChunks(
  file: UserFile,
  ragService: RagService,
): Promise<ExtractedChunks | null> {
  // Stage 1: Download file from storage (0-10%)
  await updateProgress(file.id, "downloading", 5);
  const downloaded = await downloadFileBuffer({
    fileId: file.id,
    storagePath: file.storagePath,
  });
  if (!downloaded.ok) return null;

  // Stage 2: Extract text content (10-30%)
  await updateProgress(file.id, "extracting", 10);
  // A reprocess may leave a scan unread only if no earlier run transcribed one.
  const scansRequired =
    file.processingStatus !== "completed" ||
    (file.metadata?.visual?.scannedPages ?? 0) > 0;
  const { chunks: pagedChunks, visual } = await withTimeout(
    ragService.extractAndChunk(downloaded.buffer, file.fileType, {
      vision: visionOptions(file.id, file.userId, { scansRequired }),
    }),
    EXTRACTION_TIMEOUT_MS,
    `File extraction timed out after ${EXTRACTION_TIMEOUT_MS / 1000}s`,
  );

  if (visual) {
    logInfo("File vision step finished", { fileId: file.id, ...visual });
  }

  // Stage 3: Prepare the chunks (30-40%)
  await updateProgress(file.id, "chunking", 30, 0, pagedChunks.length);
  const chunks = await Promise.all(
    pagedChunks.map(async ({ content, pageNumber }) => ({
      content,
      tokenCount: await ragService.countTokens(content),
      metadata: pageNumber != null ? { pageNumber } : {},
    })),
  );
  return { chunks, visual };
}
