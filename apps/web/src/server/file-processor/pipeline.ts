import { db } from "@teachanything/db";
import { userFiles, fileChunks } from "@teachanything/db/schema";
import { eq, ne, and, sql } from "drizzle-orm";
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
import {
  settleFailure,
  updateProgress,
  CURRENT_PROCESSING_VERSION,
} from "./file-status";
import { downloadFileBuffer } from "./storage-download";
import { embedChunksInBatches } from "./embedding";
import { visionOptions } from "./vision-options";

/**
 * Text extraction plus the vision step. The vision step aborts its own calls
 * at its deadline; this outer limit only stops waiting, so it sits a minute
 * above that and still leaves the 300 s job room to embed and store.
 */
const EXTRACTION_TIMEOUT_MS = VISION_DEADLINE_MS + 60_000;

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

/** Whether a file's earlier run transcribed scanned pages a reprocess could lose. */
function hadTranscribedScans(previous: Record<string, unknown> | undefined) {
  const visual = previous?.visual as { scannedPages?: number } | undefined;
  return (visual?.scannedPages ?? 0) > 0;
}

/**
 * Process a file: extract content, chunk, generate embeddings, and store
 * This function is used both by the QStash job handler (production) and inline processing (development)
 */
export async function processFile(params: {
  fileId: string;
}): Promise<{ success: boolean; chunkCount: number }> {
  const { fileId } = params;
  const startTime = new Date().toISOString();
  logInfo("File processing started", { fileId });

  // Atomic status guard: only proceed if not already processing (per D-04, D-05).
  // A file that already worked is marked as reprocessing, judged on the row's
  // old status in the same statement, and keeps its old metadata: its chunks
  // stay searchable until the new ones replace them, and it is restored if
  // the run fails. Outside the `try`, so a claim that fails changes nothing.
  const progress = {
    stage: "downloading",
    percentage: 0,
    startedAt: startTime,
    lastUpdatedAt: startTime,
  };
  const [file] = await db
    .update(userFiles)
    .set({
      processingStatus: "processing",
      metadata: sql`jsonb_build_object('processingProgress', ${JSON.stringify(progress)}::jsonb)
        || jsonb_strip_nulls(jsonb_build_object('repair', ${userFiles.metadata} -> 'repair'))
        || CASE WHEN ${userFiles.processingStatus} = 'completed'
          THEN jsonb_build_object('reprocessing', true, 'previous', coalesce(${userFiles.metadata}, '{}'::jsonb))
          ELSE '{}'::jsonb END`,
    })
    .where(
      and(
        eq(userFiles.id, fileId),
        ne(userFiles.processingStatus, "processing"),
      ),
    )
    .returning();

  if (!file) {
    logInfo("File deleted or already being processed, skipping", { fileId });
    return { success: false, chunkCount: 0 };
  }
  const scansRequired =
    !file.metadata?.reprocessing || hadTranscribedScans(file.metadata.previous);

  try {
    // Stage 1: Download file from storage (0-10%)
    await updateProgress(fileId, "downloading", 5);

    const downloaded = await downloadFileBuffer({
      fileId,
      storagePath: file.storagePath,
    });
    if (!downloaded.ok) {
      return settleFailure(file, STORAGE_MISSING_ERROR);
    }
    const buffer = downloaded.buffer;

    await updateProgress(fileId, "downloading", 10);

    // Stage 2: Extract text content (10-30%)
    await updateProgress(fileId, "extracting", 10);
    const ragService = createRAGService();
    const { chunks: pagedChunks, visual } = await withTimeout(
      ragService.extractAndChunk(buffer, file.fileType, {
        vision: visionOptions(fileId, file.userId, { scansRequired }),
      }),
      EXTRACTION_TIMEOUT_MS,
      `File extraction timed out after ${EXTRACTION_TIMEOUT_MS / 1000}s`,
    );
    if (visual) logInfo("File vision step finished", { fileId, ...visual });
    await updateProgress(fileId, "extracting", 30);

    // Stage 3: Chunk text (30-40%)
    await updateProgress(fileId, "chunking", 30);
    const chunks = pagedChunks.map((c) => c.content);
    await updateProgress(fileId, "chunking", 40, 0, pagedChunks.length);

    // Stage 4: Generate embeddings (40-90%)
    // This is the slowest part, so batch process and report progress
    await updateProgress(fileId, "embedding", 40, 0, chunks.length);
    const openrouterClient = createOpenRouterClient(
      env.OPENROUTER_API_KEY,
      env.OPENAI_API_KEY,
    );

    const embeddings = await embedChunksInBatches({
      fileId,
      chunks,
      ragService,
      openrouterClient,
    });

    // Stage 5: Store chunks with embeddings in database (90-100%)
    await updateProgress(fileId, "storing", 90, chunks.length, chunks.length);
    const chunkRecords = await Promise.all(
      chunks.map(async (chunk, index) => {
        const embedding = embeddings[index];
        if (!embedding) {
          throw new Error(`Missing embedding for chunk ${index}`);
        }
        return {
          fileId,
          chunkIndex: index,
          content: chunk,
          embedding,
          tokenCount: await ragService.countTokens(chunk),
          metadata:
            pagedChunks[index]?.pageNumber != null
              ? { pageNumber: pagedChunks[index]!.pageNumber }
              : {},
        };
      }),
    );

    await updateProgress(fileId, "storing", 95, chunks.length, chunks.length);

    // One transaction: search sees the old chunks or the new ones, never a
    // file with none (or both). The file row goes first: its lock makes
    // overlapping runs swap one at a time.
    await db.transaction(async (tx) => {
      await tx
        .update(userFiles)
        .set({
          processingStatus: "completed",
          metadata: {
            chunkCount: chunks.length,
            processedAt: new Date().toISOString(),
            processingVersion: CURRENT_PROCESSING_VERSION,
            ...(visual ? { visual } : {}),
            processingProgress: {
              stage: "storing",
              percentage: 100,
              currentChunk: chunks.length,
              totalChunks: chunks.length,
              startedAt: startTime,
              lastUpdatedAt: new Date().toISOString(),
            },
          },
        })
        .where(eq(userFiles.id, fileId));
      await tx.delete(fileChunks).where(eq(fileChunks.fileId, fileId));
      await tx.insert(fileChunks).values(chunkRecords);
    });

    logInfo("File processing completed", {
      fileId,
      chunkCount: chunks.length,
    });

    return {
      success: true,
      chunkCount: chunks.length,
    };
  } catch (error) {
    logError(error, "File processing failed", { fileId });

    const isFinal = error instanceof VisionLimitError;
    const settled = await settleFailure(file, sanitizeProcessingError(error), {
      isFinal,
    });
    // Not retried; see VisionLimitError.
    if (isFinal) return settled;
    throw error;
  }
}
