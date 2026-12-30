import { EMBEDDING_MODEL } from "@teachanything/ai/models";
import type { OpenRouterClient } from "@teachanything/ai/openrouter";
import { logError, logWarn } from "@/lib/logger";

/**
 * Longest a student waits for the query embedding before the search goes ahead
 * on keywords alone. A healthy call took 1.2 s at p95 in Dec 2026.
 */
const QUERY_EMBEDDING_TIMEOUT_MS = 5_000;

/**
 * Embed a search query, or return null when that is not possible right now.
 *
 * Null is not an error for the caller: `hybridSearch` takes it and searches by
 * keyword only, so an embedding outage costs search quality, not the answer.
 *
 * The AI SDK's own retries are off here. They cannot tell an empty OpenAI
 * balance (also a 429) from backpressure, and spent about 6 s per query on it
 * while a student was waiting.
 */
export async function embedQuery(
  aiClient: OpenRouterClient,
  query: string,
  logContext: Record<string, unknown> = {},
): Promise<number[] | null> {
  let embedding: number[];
  try {
    embedding = await aiClient.generateEmbedding(query, {
      retries: 2,
      sdkRetries: 0,
      abortSignal: AbortSignal.timeout(QUERY_EMBEDDING_TIMEOUT_MS),
    });
  } catch (error) {
    logError(
      error,
      "Failed to embed the search query - searching by keyword only",
      logContext,
    );
    return null;
  }

  if (
    embedding.length !== EMBEDDING_MODEL.dimensions ||
    embedding.some((v) => !Number.isFinite(v))
  ) {
    logWarn("Invalid query embedding received - searching by keyword only", {
      ...logContext,
      dimensions: embedding.length,
      expectedDimensions: EMBEDDING_MODEL.dimensions,
    });
    return null;
  }

  return embedding;
}
