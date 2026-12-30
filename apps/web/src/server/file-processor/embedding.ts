import { logInfo } from "@/lib/logger";
import { db } from "@teachanything/db";
import { fileChunks } from "@teachanything/db/schema";
import { and, asc, count, gt, isNull } from "drizzle-orm";
import { EMBEDDING_MODEL } from "@teachanything/ai/models";
import { createRAGService, createOpenRouterClient } from "@teachanything/ai";
import { updateProgress } from "./file-status";
import {
  isStagedChunk,
  saveEmbeddings,
  type StagedChunks,
} from "./staged-chunks";

type RagService = ReturnType<typeof createRAGService>;
type OpenRouterClient = ReturnType<typeof createOpenRouterClient>;

/** Small enough to stay clear of the provider's rate limits. */
const BATCH_SIZE = 50;
/** Embedding is 40% to 90% of the progress bar. */
const PROGRESS_START = 40;
const PROGRESS_RANGE = 50;

/**
 * Embed the staged chunks that have no embedding yet, saving each batch as it
 * completes. Stops at the deadline, but never before one batch, so every run
 * gets further. Returns how many are embedded, those of earlier runs included.
 */
export async function embedStagedChunks(params: {
  fileId: string;
  staged: StagedChunks;
  /** Epoch milliseconds. */
  deadline: number;
  ragService: RagService;
  openrouterClient: OpenRouterClient;
}): Promise<number> {
  const { fileId, staged, deadline, ragService, openrouterClient } = params;
  const isWaiting = and(
    isStagedChunk(fileId, staged),
    isNull(fileChunks.embedding),
  );

  const [waiting] = await db
    .select({ count: count() })
    .from(fileChunks)
    .where(isWaiting);
  let embedded = staged.total - (waiting?.count ?? 0);
  let lastIndex = staged.from - 1;

  while (embedded < staged.total) {
    const batch = await db
      .select({
        id: fileChunks.id,
        chunkIndex: fileChunks.chunkIndex,
        content: fileChunks.content,
      })
      .from(fileChunks)
      .where(and(isWaiting, gt(fileChunks.chunkIndex, lastIndex)))
      .orderBy(asc(fileChunks.chunkIndex))
      .limit(BATCH_SIZE);
    // Deleted, or embedded by another run in the meantime.
    if (batch.length === 0) break;

    const embeddings = await ragService.generateEmbeddingsForChunks(
      batch.map((chunk) => chunk.content),
      openrouterClient,
    );
    await saveEmbeddings(
      batch.map(({ id, chunkIndex }, i) => ({
        id,
        embedding: validEmbedding(embeddings[i], chunkIndex),
      })),
    );

    embedded += batch.length;
    lastIndex = batch[batch.length - 1]!.chunkIndex;
    await updateProgress(
      fileId,
      "embedding",
      PROGRESS_START + (embedded / staged.total) * PROGRESS_RANGE,
      embedded,
      staged.total,
    );

    if (Date.now() >= deadline) break;
  }

  logInfo("Embedded file chunks", { fileId, embedded, total: staged.total });
  return embedded;
}

function validEmbedding(
  embedding: number[] | undefined,
  chunkIndex: number,
): number[] {
  if (!embedding) {
    throw new Error(`Failed to generate embedding for chunk ${chunkIndex}`);
  }
  if (embedding.length !== EMBEDDING_MODEL.dimensions) {
    throw new Error(
      `Embedding dimension mismatch for chunk ${chunkIndex}: got ${embedding.length}, expected ${EMBEDDING_MODEL.dimensions}`,
    );
  }
  return embedding;
}
