import { eq, and, isNotNull } from "drizzle-orm";
import {
  chatbotFileAssociations,
  chatbotCrawlSourceAssociations,
  userFiles,
  crawledPages,
  crawlSources,
} from "@teachanything/db/schema";
import { hybridSearch } from "./hybrid-search";
import { embedQuery } from "./query-embedding";
import { sourceDisplayName } from "@/lib/message-sources";
import { formatPassage } from "./format-passage";
import {
  createOpenRouterClient,
  type OpenRouterClient,
} from "@teachanything/ai";
import { logInfo } from "@/lib/logger";
import type { db as dbType } from "@teachanything/db";
import type { RagTiming } from "@/server/chat/turn-timing";
import { isSearchableFile } from "@/server/searchable-files";

export interface BuildRAGContextParams {
  chatbotId: string;
  message: string;
  db: typeof dbType;
  openrouterApiKey: string;
  openaiApiKey: string;
  /** Budget-derived chunk limit. Falls back to min(fileCount * 2, 30) when omitted. */
  chunkLimit?: number;
  /** Reuse an existing client instead of creating a new one per call. */
  aiClient?: OpenRouterClient;
  /** Receives per-step durations as they finish (see turn-timing.ts). */
  timing?: RagTiming;
}

export interface RAGContextResult {
  contextText: string;
  sources: Array<{
    fileName: string;
    chunkIndex: number;
    similarity: number;
    // Present when the chunk carries page metadata (page-aware PDF ingestion).
    pageNumber?: number | null;
  }>;
  ragUsed: boolean;
  fileManifest: string;
  /** Set when this turn can only search by keyword, empty otherwise. */
  ragFailureNote: string;
  // File IDs the chat router needs to build retrieval tools for the agentic
  // path. Empty when the chatbot has no completed (enabled) files.
  fileIds: string[];
  // Ids of the chunks in `contextText`. `sources` cannot stand in for these:
  // every crawled page of a site shares one display name there.
  chunkIds: string[];
}

/**
 * Tells the model what a keyword-only search can and cannot show, so that it
 * neither ignores the passages it has nor reads a miss as "not in the files".
 */
const KEYWORD_ONLY_NOTE =
  "[SYSTEM NOTICE: Document search is limited right now because of a technical issue. " +
  "It only matches the words used, so it can miss passages that say the same thing " +
  "differently, and some passages it finds may be unrelated. Use the ones that answer " +
  "the question. If none do, you MUST tell the user that document search is limited at " +
  "the moment and may have missed it, and suggest asking with a specific term from the " +
  "document or trying again later. Do not claim the documents do not cover it, and do " +
  "not guess what they say.]\n\n";

/**
 * Build RAG context for a chatbot message.
 *
 * Queries completed files, builds a file manifest with anti-hallucination
 * instructions, generates a query embedding, runs the same hybrid search
 * (vector + full-text, RRF-fused) the agentic tools use, and formats
 * chunk context with source attribution.
 *
 * When the query cannot be embedded, it searches by keyword only and says so in
 * `ragFailureNote`.
 */
export async function buildRAGContext(
  params: BuildRAGContextParams,
): Promise<RAGContextResult> {
  // 1. Query completed files first (needed for manifest and to decide if embedding is needed)
  const completedFiles = await params.db
    .select({
      fileId: chatbotFileAssociations.fileId,
      fileName: userFiles.fileName,
    })
    .from(chatbotFileAssociations)
    .innerJoin(userFiles, eq(chatbotFileAssociations.fileId, userFiles.id))
    .where(
      and(
        eq(chatbotFileAssociations.chatbotId, params.chatbotId),
        isSearchableFile,
      ),
    );

  const fileNames = completedFiles.map((f) => f.fileName);
  let fileIds = completedFiles.map((f) => f.fileId);

  // Filter out files belonging to disabled crawl sources. Drive the query
  // from crawl_sources (which has idx_crawl_sources_chatbot_id) scoped to
  // this chatbot -- usually returns 0 rows, letting us skip the filter.
  // Avoids a seq-scan on the unindexed crawled_pages.user_file_id column
  // on every chat message.
  if (fileIds.length > 0) {
    const disabledCrawledFiles = await params.db
      .select({ userFileId: crawledPages.userFileId })
      .from(chatbotCrawlSourceAssociations)
      .innerJoin(
        crawlSources,
        eq(crawlSources.id, chatbotCrawlSourceAssociations.crawlSourceId),
      )
      .innerJoin(crawledPages, eq(crawledPages.crawlSourceId, crawlSources.id))
      .where(
        and(
          eq(chatbotCrawlSourceAssociations.chatbotId, params.chatbotId),
          eq(crawlSources.enabled, false),
          isNotNull(crawledPages.userFileId),
        ),
      );
    if (disabledCrawledFiles.length > 0) {
      const disabled = new Set(
        disabledCrawledFiles
          .map((r) => r.userFileId)
          .filter((id): id is string => id !== null),
      );
      fileIds = fileIds.filter((id) => !disabled.has(id));
    }
  }

  // 2. Build file manifest (D-01, D-03: anti-hallucination instruction).
  // Cap the listed names so chatbots with many files don't bloat the system
  // prompt (it is re-sent on every agentic step). The model can always discover
  // the full set via the list_documents tool / search.
  const MANIFEST_FILE_LIMIT = 20;
  const fileManifest =
    fileNames.length > 0
      ? `\n\nYou have access to ${fileNames.length} document${fileNames.length === 1 ? "" : "s"}, including: [${fileNames
          .slice(0, MANIFEST_FILE_LIMIT)
          .join(", ")}${
          fileNames.length > MANIFEST_FILE_LIMIT
            ? `, and ${fileNames.length - MANIFEST_FILE_LIMIT} more`
            : ""
        }]. When asked about files, refer only to documents that actually exist. Do not invent or guess file names.`
      : "";

  // 3. Short-circuit if no completed files (skip embedding API call entirely)
  if (fileIds.length === 0) {
    return {
      contextText: "",
      sources: [],
      ragUsed: false,
      fileManifest,
      ragFailureNote: "",
      fileIds: [],
      chunkIds: [],
    };
  }

  // 4. Generate embedding (only when files exist to search)
  const aiClient =
    params.aiClient ??
    createOpenRouterClient(params.openrouterApiKey, params.openaiApiKey);

  const embeddingStart = Date.now();
  const queryEmbedding = await embedQuery(aiClient, params.message, {
    chatbotId: params.chatbotId,
  });
  if (params.timing) params.timing.embeddingMs = Date.now() - embeddingStart;
  const ragFailureNote = queryEmbedding ? "" : KEYWORD_ONLY_NOTE;

  // 5. Hybrid retrieval (vector + FTS, RRF-fused). Same retriever
  // the agentic search_documents tool uses, so both chat paths share one
  // embedding and one search implementation.
  const effectiveChunkLimit =
    params.chunkLimit ?? Math.min(fileIds.length * 2, 30);

  const searchStart = Date.now();
  const relevantChunks = await hybridSearch({
    db: params.db,
    fileIds,
    query: params.message,
    queryEmbedding,
    limit: effectiveChunkLimit,
  });
  if (params.timing) params.timing.searchMs = Date.now() - searchStart;

  // 6. Format chunks with source attribution (D-04)
  const sources: RAGContextResult["sources"] = [];

  if (relevantChunks.length === 0) {
    return {
      contextText: "",
      sources: [],
      ragUsed: false,
      fileManifest,
      ragFailureNote,
      fileIds,
      chunkIds: [],
    };
  }

  const contextText =
    "\n\nRelevant context from uploaded documents:\n\n" +
    relevantChunks
      .map((chunk) => {
        const rawName = chunk.fileName || "Unknown";
        sources.push({
          // Crawler-sourced files collapse to "Web: <hostname>" so many pages
          // from one site dedupe into a single source badge in the UI.
          fileName: sourceDisplayName(chunk.fileName, chunk.storagePath),
          chunkIndex: chunk.chunkIndex,
          // D-05: real similarity in metadata only. Chunks surfaced by the
          // lexical retriever (FTS) but outside the vector top-k have
          // no vector similarity -- record 0 rather than a fake score.
          similarity: chunk.vectorSimilarity ?? 0,
          pageNumber: chunk.pageNumber,
        });
        // D-04: give the LLM the actual page title/URL for accurate citations
        return formatPassage(rawName, chunk.chunkIndex, chunk.content);
      })
      .join("\n\n");

  logInfo("RAG context built", {
    chatbotId: params.chatbotId,
    fileCount: fileIds.length,
    chunkCount: relevantChunks.length,
    chunkLimit: effectiveChunkLimit,
    isKeywordOnly: queryEmbedding === null,
  });

  // 7. Return result
  return {
    contextText,
    sources,
    ragUsed: true,
    fileManifest,
    ragFailureNote,
    fileIds,
    chunkIds: relevantChunks.map((chunk) => chunk.chunkId),
  };
}
