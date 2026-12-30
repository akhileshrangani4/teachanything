/**
 * @jest-environment node
 *
 * Every chat can reprocess a file that already works. These pin down that a
 * reprocess which fails, for example because the embedding provider is out of
 * credit, leaves the file exactly as searchable as it was.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";

process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";

const { fileChunks } = await import("@teachanything/db/schema");

type Row = Record<string, unknown>;

/** The one file and its chunks, standing in for the database. */
let file: Row;
let chunks: Row[];
let failChunkInsert: boolean;

/** Awaiting it, or calling a builder method, runs `effect` once. */
function query(effect: () => Row[]) {
  let result: Promise<Row[]> | undefined;
  const builder: Record<string, unknown> = {
    then: (resolve: never, reject: never) =>
      (result ??= (async () => effect())()).then(resolve, reject),
  };
  for (const method of ["where", "limit", "returning"]) {
    builder[method] = () => builder;
  }
  return builder;
}

const db = {
  select: () => ({ from: () => query(() => [{ ...file }]) }),
  update: () => ({
    set: (values: Row) =>
      query(() => {
        file = { ...file, ...values };
        return [{ id: file.id }];
      }),
  }),
  delete: (table: unknown) =>
    query(() => {
      if (table === fileChunks) chunks = [];
      return [];
    }),
  insert: () => ({
    values: (values: Row[]) =>
      query(() => {
        if (failChunkInsert) throw new Error("connection lost");
        chunks = [...chunks, ...values];
        return [];
      }),
  }),
  transaction: async (run: (tx: unknown) => Promise<void>) => {
    const before = { file, chunks };
    try {
      await run(db);
    } catch (error) {
      ({ file, chunks } = before);
      throw error;
    }
  },
};

const mockDownload =
  jest.fn<() => Promise<{ ok: true; buffer: Buffer } | { ok: false }>>();
const mockEmbed = jest.fn<() => Promise<number[][]>>();

jest.unstable_mockModule("@teachanything/db", () => ({ db }));
jest.unstable_mockModule("@/lib/env", () => ({ env: {} }));
jest.unstable_mockModule("@/lib/logger", () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
}));
jest.unstable_mockModule("@/server/file-processor/storage-download", () => ({
  downloadFileBuffer: mockDownload,
}));
jest.unstable_mockModule("@/server/file-processor/embedding", () => ({
  embedChunksInBatches: mockEmbed,
}));
jest.unstable_mockModule("@teachanything/ai", () => ({
  createOpenRouterClient: () => ({}),
  createRAGService: () => ({
    extractAndChunk: async () => [{ content: "new text", pageNumber: 3 }],
    countTokens: async () => 2,
  }),
}));

const { processFile } = await import("@/server/file-processor/pipeline");

const OLD_CHUNKS = [{ fileId: "file-1", chunkIndex: 0, content: "old text" }];
const OLD_METADATA = {
  chunkCount: 1,
  reprocessQueuedAt: "2026-12-01T00:00:00.000Z",
};

beforeEach(() => {
  file = {
    id: "file-1",
    processingStatus: "completed",
    metadata: OLD_METADATA,
    storagePath: "user-1/file-1",
    fileType: "application/pdf",
  };
  chunks = OLD_CHUNKS;
  failChunkInsert = false;
  mockDownload.mockReset().mockResolvedValue({
    ok: true,
    buffer: Buffer.from("pdf"),
  });
  mockEmbed.mockReset().mockResolvedValue([[0.1]]);
});

function expectFileUnchanged() {
  expect(file.processingStatus).toBe("completed");
  expect(file.metadata).toEqual(OLD_METADATA);
  expect(chunks).toEqual(OLD_CHUNKS);
}

describe("reprocessing a file that already works", () => {
  it("replaces the old chunks when it succeeds", async () => {
    await expect(processFile({ fileId: "file-1" })).resolves.toEqual({
      success: true,
      chunkCount: 1,
    });

    expect(file.processingStatus).toBe("completed");
    expect(file.metadata).toMatchObject({ processingVersion: 2 });
    expect(chunks).toEqual([
      expect.objectContaining({
        content: "new text",
        metadata: { pageNumber: 3 },
      }),
    ]);
  });

  it("leaves the old chunks for search to read while it runs", async () => {
    let during: { file: Row; chunks: Row[] } | undefined;
    mockEmbed.mockImplementation(async () => {
      during = { file, chunks };
      return [[0.1]];
    });

    await processFile({ fileId: "file-1" });

    expect(during?.chunks).toEqual(OLD_CHUNKS);
    expect(during?.file).toMatchObject({
      processingStatus: "processing",
      metadata: { reprocessing: true, previous: OLD_METADATA },
    });
    expect(file.metadata).not.toHaveProperty("reprocessing");
  });

  it("keeps the file as it was when the embedding provider refuses", async () => {
    mockEmbed.mockRejectedValue(new Error("You have no credits remaining"));

    await expect(processFile({ fileId: "file-1" })).rejects.toThrow(
      "no credits",
    );

    expectFileUnchanged();
  });

  it("keeps the file as it was when saving the new chunks fails", async () => {
    failChunkInsert = true;

    await expect(processFile({ fileId: "file-1" })).rejects.toThrow(
      "connection lost",
    );

    expectFileUnchanged();
  });

  it("keeps the file as it was when the original is gone from storage", async () => {
    mockDownload.mockResolvedValue({ ok: false });

    await expect(processFile({ fileId: "file-1" })).resolves.toEqual({
      success: false,
      chunkCount: 0,
    });

    expectFileUnchanged();
  });
});

describe("processing a new upload", () => {
  it("marks it failed with a reason when it cannot finish", async () => {
    file = { ...file, processingStatus: "pending", metadata: {} };
    chunks = [];
    mockEmbed.mockImplementation(async () => {
      // Nothing to search yet, so it must not be marked as reprocessing.
      expect(file.metadata).not.toHaveProperty("reprocessing");
      throw new Error("You have no credits remaining");
    });

    await expect(processFile({ fileId: "file-1" })).rejects.toThrow(
      "no credits",
    );

    expect(file.processingStatus).toBe("failed");
    expect(file.metadata).toEqual({ error: expect.any(String) });
    expect(chunks).toEqual([]);
  });
});
