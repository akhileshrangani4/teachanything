import { jest, describe, it, expect, beforeEach } from "@jest/globals";

/**
 * When the query cannot be embedded (OpenAI down or out of credit), chat must
 * still search the documents by keyword, and must tell the model that the
 * search is limited. It used to skip the search and the search tools entirely.
 */

const hybridSearch =
  jest.fn<
    (args: Record<string, unknown>) => Promise<Array<Record<string, unknown>>>
  >();
jest.unstable_mockModule("@/server/hybrid-search", () => ({ hybridSearch }));

process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";

const { buildRAGContext } = await import("@/server/rag-context");
const { createRetrievalTools } = await import("@/server/retrieval-tools");
const { embedQuery } = await import("@/server/query-embedding");
const { EMBEDDING_MODEL } = await import("@teachanything/ai/models");

const FILE_ID = "550e8400-e29b-41d4-a716-446655440000";
const EMBEDDING = Array.from({ length: EMBEDDING_MODEL.dimensions }, () => 0.1);

const generateEmbedding = jest.fn<() => Promise<number[]>>();
const aiClient = { generateEmbedding } as never;

const HIT = {
  chunkId: "c1",
  fileId: FILE_ID,
  fileName: "Syllabus.pdf",
  storagePath: "owner/file",
  chunkIndex: 0,
  pageNumber: 1,
  content: "Late work loses ten percent per day.",
  vectorSimilarity: null,
};

/** Resolves each query, in order, to the next set of rows. */
function mockDb(...results: unknown[][]) {
  const chain: unknown = new Proxy(
    {},
    {
      get: (_target, prop) =>
        prop === "then"
          ? (resolve: (rows: unknown) => void) => resolve(results.shift() ?? [])
          : () => chain,
    },
  );
  return chain as never;
}

const buildContext = () =>
  buildRAGContext({
    chatbotId: "cb1",
    message: "what is the late work policy",
    db: mockDb([{ fileId: FILE_ID, fileName: "Syllabus.pdf" }], []),
    openrouterApiKey: "k",
    openaiApiKey: "k",
    aiClient,
  });

const search = (tools: ReturnType<typeof createRetrievalTools>["tools"]) =>
  tools.search_documents.execute?.(
    { query: "late work" } as never,
    {} as never,
  );

beforeEach(() => {
  hybridSearch.mockReset().mockResolvedValue([HIT]);
  generateEmbedding.mockReset().mockResolvedValue(EMBEDDING);
});

describe("embedQuery", () => {
  it("returns the embedding when it is usable", async () => {
    await expect(embedQuery(aiClient, "q")).resolves.toBe(EMBEDDING);
  });

  it.each([
    ["the wrong size", [0.1, 0.2]],
    ["not a number", [...EMBEDDING.slice(1), Number.NaN]],
  ])("returns null when the embedding is %s", async (_label, embedding) => {
    generateEmbedding.mockResolvedValue(embedding);
    await expect(embedQuery(aiClient, "q")).resolves.toBeNull();
  });

  it("returns null instead of throwing when the provider fails", async () => {
    generateEmbedding.mockRejectedValue(new Error("no credits remaining"));
    await expect(embedQuery(aiClient, "q")).resolves.toBeNull();
  });
});

describe("buildRAGContext", () => {
  it("searches with the embedding and adds no note when all is well", async () => {
    const result = await buildContext();
    expect(hybridSearch.mock.calls[0]?.[0].queryEmbedding).toBe(EMBEDDING);
    expect(result.ragFailureNote).toBe("");
  });

  it("still returns passages, with the note, when embedding fails", async () => {
    generateEmbedding.mockRejectedValue(new Error("no credits remaining"));
    const result = await buildContext();
    expect(hybridSearch.mock.calls[0]?.[0].queryEmbedding).toBeNull();
    expect(result.contextText).toContain(HIT.content);
    expect(result.ragUsed).toBe(true);
    expect(result.ragFailureNote).toContain("search is limited");
  });

  it("keeps the note when the keyword search finds nothing", async () => {
    generateEmbedding.mockRejectedValue(new Error("no credits remaining"));
    hybridSearch.mockResolvedValue([]);
    const result = await buildContext();
    expect(result.ragUsed).toBe(false);
    expect(result.ragFailureNote).toContain("search is limited");
    expect(result.fileIds).toEqual([FILE_ID]);
  });
});

describe("search_documents", () => {
  it("falls back to keywords and stops trying to embed for the turn", async () => {
    generateEmbedding.mockRejectedValue(new Error("no credits remaining"));
    const { tools } = createRetrievalTools({
      db: mockDb(),
      fileIds: [FILE_ID],
      aiClient,
    });
    await expect(search(tools)).resolves.toMatchObject([
      { content: HIT.content },
    ]);
    await search(tools);
    expect(generateEmbedding).toHaveBeenCalledTimes(1);
    expect(hybridSearch.mock.calls.map(([a]) => a.queryEmbedding)).toEqual([
      null,
      null,
    ]);
  });

  it("never tries to embed when the turn already failed to", async () => {
    const { tools } = createRetrievalTools({
      db: mockDb(),
      fileIds: [FILE_ID],
      aiClient,
      isKeywordOnly: true,
    });
    await search(tools);
    expect(generateEmbedding).not.toHaveBeenCalled();
  });
});
