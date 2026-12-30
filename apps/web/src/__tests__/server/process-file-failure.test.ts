/**
 * @jest-environment node
 *
 * Every chat can reprocess a file that already works. These pin down that a
 * reprocess which fails, for example because the embedding provider is out of
 * credit, leaves the file exactly as searchable as it was, and that a file too
 * large for one job is handed to the next. The SQL behind the saved chunks and
 * the restore is covered by process-large-file-database.test.ts and
 * reprocess-database.test.ts.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";

process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";

type Row = Record<string, unknown>;

/** The one file and its chunks, standing in for the database. */
let file: Row;
let chunks: Row[];

/** Awaiting it, or calling a builder method, runs `effect` once. */
function query(effect: () => Row[]) {
  let result: Promise<Row[]> | undefined;
  const builder: Record<string, unknown> = {
    then: (resolve: never, reject: never) =>
      (result ??= (async () => effect())()).then(resolve, reject),
  };
  for (const method of ["where", "limit", "for", "returning"]) {
    builder[method] = () => builder;
  }
  return builder;
}

const db: Record<string, unknown> = {
  select: () => ({ from: () => query(() => [{ ...file }]) }),
  update: () => ({
    set: (values: Row) =>
      query(() => {
        file = { ...file, ...values };
        return [{ id: file.id }];
      }),
  }),
  transaction: (run: (tx: unknown) => Promise<unknown>) => run(db),
};

const STAGED = { from: 1, total: 100, version: 3 };
type Staged = typeof STAGED;
type NewChunks = { chunks: Row[]; visual?: Row };

const mockDownload =
  jest.fn<() => Promise<{ ok: true; buffer: Buffer } | { ok: false }>>();
/** Returns how many of the staged chunks are embedded. */
const mockEmbed = jest.fn<(params: { staged: Staged }) => Promise<number>>();
const mockStage = jest.fn<(params: NewChunks) => Promise<Staged | null>>();
const mockFindResumable =
  jest.fn<(fileId: string, staged?: Staged) => Promise<Staged | null>>();
const mockPublish = jest.fn<(id: string, metadata: Row) => Promise<boolean>>();
const mockQueue = jest.fn<(job: Row) => Promise<void>>();
type Extracted = { chunks: Row[]; visual?: Row };
const mockExtract =
  jest.fn<(buffer: Buffer, type: string, options: Row) => Promise<Extracted>>();
const mockRestore =
  jest.fn<
    (db: unknown, ids: string[], reason: string, options?: Row) => Promise<void>
  >();

class VisionLimitError extends Error {
  override name = "VisionLimitError";
}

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
  embedStagedChunks: mockEmbed,
}));
jest.unstable_mockModule("@/server/file-processor/staged-chunks", () => ({
  findResumable: mockFindResumable,
  stageChunks: mockStage,
  publishStagedChunks: mockPublish,
}));
jest.unstable_mockModule("@/server/qstash", () => ({
  publishFileProcessingJob: mockQueue,
}));
jest.unstable_mockModule("@/server/file-processor/processing-version", () => ({
  CURRENT_PROCESSING_VERSION: 3,
  restoreAfterFailedReprocess: mockRestore,
}));
jest.unstable_mockModule("@/server/file-processor/vision-options", () => ({
  visionOptions: (_fileId: string, _userId: string, options: Row) => options,
}));
jest.unstable_mockModule("@teachanything/ai", () => ({
  VISION_DEADLINE_MS: 1_000,
  VisionLimitError,
  createOpenRouterClient: () => ({}),
  createRAGService: () => ({
    extractAndChunk: mockExtract,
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
    userId: "user-1",
    storagePath: "user-1/file-1",
    fileType: "application/pdf",
  };
  chunks = OLD_CHUNKS;
  mockDownload.mockReset().mockResolvedValue({
    ok: true,
    buffer: Buffer.from("pdf"),
  });
  mockExtract.mockReset().mockResolvedValue({
    chunks: [{ content: "new text", pageNumber: 3 }],
  });
  mockRestore.mockReset().mockImplementation(async () => {
    const { previous, staged } = file.metadata as Row;
    file = {
      ...file,
      processingStatus: "completed",
      metadata: { ...(previous as Row), staged },
    };
  });
  let saved: Row[] = [];
  mockStage.mockReset().mockImplementation(async (params) => {
    saved = params.chunks;
    file = { ...file, metadata: { ...(file.metadata as Row), staged: STAGED } };
    return STAGED;
  });
  mockFindResumable
    .mockReset()
    .mockImplementation(async (_id, staged) => staged ?? null);
  mockEmbed.mockReset().mockResolvedValue(STAGED.total);
  mockPublish.mockReset().mockImplementation(async (_id, metadata) => {
    file = { ...file, processingStatus: "completed", metadata };
    chunks = saved;
    return true;
  });
  mockQueue.mockReset().mockResolvedValue(undefined);
});

/** `staged` is what the failed run had saved, which search leaves out. */
function expectFileUnchanged(staged?: Staged) {
  expect(file.processingStatus).toBe("completed");
  expect(file.metadata).toEqual({ ...OLD_METADATA, staged });
  expect(chunks).toEqual(OLD_CHUNKS);
}

describe("reprocessing a file that already works", () => {
  it("replaces the old chunks when it succeeds", async () => {
    await expect(processFile({ fileId: "file-1" })).resolves.toEqual({
      success: true,
      chunkCount: STAGED.total,
    });

    expect(mockStage).toHaveBeenCalledWith(
      expect.objectContaining({ keepsCurrent: true }),
    );
    expect(mockQueue).not.toHaveBeenCalled();
    expect(file.processingStatus).toBe("completed");
    expect(file.metadata).toMatchObject({ processingVersion: 3 });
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
      return STAGED.total;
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

    expectFileUnchanged(STAGED);
  });

  it("keeps the file as it was when saving the new chunks fails", async () => {
    mockStage.mockRejectedValue(new Error("connection lost"));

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

describe("the vision step", () => {
  const visual = { model: "m", scannedPages: 4, figures: 1, skipped: 0 };

  it.each([
    ["a new upload", "pending", {}, true],
    ["a file with no scans transcribed yet", "completed", {}, false],
    ["a file with transcribed scans to lose", "completed", { visual }, true],
  ])(
    "for %s, decides whether an unread scan fails the run",
    async (_what, processingStatus, metadata, scansRequired) => {
      file = { ...file, processingStatus, metadata };

      await processFile({ fileId: "file-1" });

      expect(mockExtract.mock.calls[0]![2]).toEqual({
        vision: { scansRequired },
      });
    },
  );

  it("hands what it read to the saved chunks", async () => {
    mockExtract.mockResolvedValue({ chunks: [{ content: "scan" }], visual });

    await processFile({ fileId: "file-1" });

    expect(mockStage).toHaveBeenCalledWith(expect.objectContaining({ visual }));
  });

  it("does not ask for a retry of a file too big to read", async () => {
    mockExtract.mockRejectedValue(new VisionLimitError("too many pages"));

    await expect(processFile({ fileId: "file-1" })).resolves.toEqual({
      success: false,
      chunkCount: 0,
    });

    expect(mockRestore).toHaveBeenCalledWith(db, ["file-1"], "too many pages", {
      isFinal: true,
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
    expect(file.metadata).toEqual({
      error: expect.any(String),
      staged: STAGED,
    });
    expect(chunks).toEqual([]);
  });
});

describe("a file too large for one job", () => {
  beforeEach(() => mockEmbed.mockResolvedValue(60));

  it("queues a new upload's next job and leaves it waiting", async () => {
    file = { ...file, processingStatus: "pending", metadata: {} };

    await expect(processFile({ fileId: "file-1" })).resolves.toEqual({
      success: true,
      chunkCount: 60,
    });

    expect(mockQueue).toHaveBeenCalledWith({
      fileId: "file-1",
      userId: "user-1",
    });
    expect(mockPublish).not.toHaveBeenCalled();
    expect(file).toMatchObject({
      processingStatus: "pending",
      metadata: { staged: STAGED },
    });
  });

  it("keeps a file that already works searchable between jobs", async () => {
    await processFile({ fileId: "file-1" });

    expect(mockQueue).toHaveBeenCalledTimes(1);
    expect(chunks).toEqual(OLD_CHUNKS);
    expect(file.processingStatus).toBe("completed");
    expect(file.metadata).toEqual({
      ...OLD_METADATA,
      staged: STAGED,
      reprocessQueuedAt: expect.not.stringMatching(
        OLD_METADATA.reprocessQueuedAt,
      ),
    });
  });

  it("carries on from the saved chunks without reading the file again", async () => {
    file = {
      ...file,
      processingStatus: "pending",
      metadata: { staged: STAGED },
    };
    mockEmbed.mockResolvedValue(STAGED.total);

    await processFile({ fileId: "file-1" });

    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockStage).not.toHaveBeenCalled();
    expect(file.processingStatus).toBe("completed");
  });

  it("stays waiting, not failed, when the next job cannot be queued", async () => {
    file = { ...file, processingStatus: "pending", metadata: {} };
    mockQueue.mockRejectedValue(new Error("queue is down"));

    // Thrown, so QStash delivers this job again and that one carries on.
    await expect(processFile({ fileId: "file-1" })).rejects.toThrow(
      "queue is down",
    );

    expect(file.processingStatus).toBe("pending");
  });
});

it.each([
  ["before its chunks are saved", () => mockStage.mockResolvedValue(null)],
  ["before they are published", () => mockPublish.mockResolvedValue(false)],
])("stops when the file is taken over %s", async (_when, takeOver) => {
  takeOver();

  await expect(processFile({ fileId: "file-1" })).resolves.toEqual({
    success: false,
    chunkCount: 0,
  });

  expect(mockQueue).not.toHaveBeenCalled();
  expect(chunks).toEqual(OLD_CHUNKS);
});

it("does not start over when a finished file's job is delivered again", async () => {
  file = { ...file, metadata: { processingVersion: 3 } };

  await expect(processFile({ fileId: "file-1" })).resolves.toEqual({
    success: false,
    chunkCount: 0,
  });

  expect(mockDownload).not.toHaveBeenCalled();
});
