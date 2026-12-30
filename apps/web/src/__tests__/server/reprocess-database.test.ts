/**
 * @jest-environment node
 *
 * The reprocess flow against a real Postgres: the processing guard, the chunk
 * swap, the restore after a failed run, the retry back-off, and that a file
 * stays searchable throughout. Needs TEST_DATABASE_URL pointing at a database
 * with the Drizzle schema applied (`db:migrate`); skipped without it.
 *
 * Only what lies outside the database is stubbed: storage, text extraction,
 * embeddings and QStash. Rows are committed under one test owner, deleted
 * (with everything they cascade to) before and after the suite.
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
} from "@jest/globals";

// Opt-in and local only: run from apps/web (`TEST_DATABASE_URL=... npm test`),
// since Turbo's strict env mode does not pass undeclared vars through.
// eslint-disable-next-line turbo/no-undeclared-env-vars
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL =
  TEST_DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";

class VisionLimitError extends Error {
  override name = "VisionLimitError";
}

type Chunk = { content: string; pageNumber?: number };

/**
 * What the next extraction does. A plain function, not a mock implementation:
 * the jest config resets those between tests.
 */
let extract: () => Promise<{ chunks: Chunk[] }> = async () => ({ chunks: [] });
let isStored = true;
const publishFileProcessingJob = jest.fn(async () => ({ messageId: "m" }));

jest.unstable_mockModule("@/lib/env", () => ({
  env: { NODE_ENV: "production", OPENROUTER_API_KEY: "", OPENAI_API_KEY: "" },
  isServiceAvailable: () => false,
}));
jest.unstable_mockModule("@teachanything/ai", () => ({
  VISION_DEADLINE_MS: 1_000,
  VisionLimitError,
  createOpenRouterClient: () => ({}),
  createRAGService: () => ({
    extractAndChunk: () => extract(),
    countTokens: async () => 3,
  }),
}));
jest.unstable_mockModule("@/server/file-processor/storage-download", () => ({
  downloadFileBuffer: async () =>
    isStored ? { ok: true, buffer: Buffer.from("%PDF") } : { ok: false },
}));
jest.unstable_mockModule("@/server/file-processor/embedding", () => ({
  embedChunksInBatches: async ({ chunks }: { chunks: string[] }) =>
    chunks.map(() => new Array(1536).fill(0.01)),
}));
jest.unstable_mockModule("@/server/file-processor/vision-options", () => ({
  visionOptions: () => ({}),
}));
jest.unstable_mockModule("@/server/qstash", () => ({
  publishFileProcessingJob,
}));

const { and, eq, sql } = await import("drizzle-orm");
const schema = await import("@teachanything/db/schema");
const { db } = await import("@teachanything/db");
const { processFile } = await import("@/server/file-processor/pipeline");
const { CURRENT_PROCESSING_VERSION, MAX_REPROCESS_ATTEMPTS } =
  await import("@/server/file-processor/processing-version");
const { isSearchableFile } = await import("@/server/searchable-files");
const { maybeEnqueueReprocess } = await import("@/server/reprocess");

const OWNER_ID = "reprocess-db-test-owner";
const OLD_VERSION = CURRENT_PROCESSING_VERSION - 1;
const describeWithDatabase = TEST_DATABASE_URL ? describe : describe.skip;

describeWithDatabase("reprocess flow (needs TEST_DATABASE_URL)", () => {
  let chatbotId: string;

  async function removeTestOwner() {
    await db.delete(schema.user).where(eq(schema.user.id, OWNER_ID));
  }

  beforeAll(async () => {
    await removeTestOwner();
    await db.insert(schema.user).values({
      id: OWNER_ID,
      email: "reprocess-db-test@example.edu",
      status: "approved",
    });
    const [chatbot] = await db
      .insert(schema.chatbots)
      .values({ userId: OWNER_ID, name: "Reprocess", systemPrompt: "Teach." })
      .returning({ id: schema.chatbots.id });
    chatbotId = chatbot!.id;
  });

  afterAll(async () => {
    await removeTestOwner();
  });

  beforeEach(() => {
    publishFileProcessingJob.mockClear();
    isStored = true;
    extract = async () => ({
      chunks: [
        { content: "new page one", pageNumber: 1 },
        { content: "new page two", pageNumber: 2 },
      ],
    });
  });

  type Metadata = typeof schema.userFiles.$inferInsert.metadata;

  /** A file attached to the test chatbot, with chunks if it completed. */
  async function file(
    status: "pending" | "completed",
    metadata: Metadata = {},
  ): Promise<string> {
    const [row] = await db
      .insert(schema.userFiles)
      .values({
        userId: OWNER_ID,
        fileName: "reading.pdf",
        fileType: "application/pdf",
        fileSize: 4,
        storagePath: `${OWNER_ID}/reading.pdf`,
        processingStatus: status,
        metadata,
      })
      .returning({ id: schema.userFiles.id });
    const fileId = row!.id;
    await db.insert(schema.chatbotFileAssociations).values({
      chatbotId,
      fileId,
    });
    if (status === "completed") {
      await db.insert(schema.fileChunks).values({
        fileId,
        chunkIndex: 0,
        content: "old chunk",
        embedding: new Array(1536).fill(0.02),
        tokenCount: 2,
        metadata: { pageNumber: 1 },
      });
    }
    return fileId;
  }

  const oldFile = () =>
    file("completed", { processingVersion: OLD_VERSION, chunkCount: 1 });

  async function row(fileId: string) {
    const [found] = await db
      .select()
      .from(schema.userFiles)
      .where(eq(schema.userFiles.id, fileId));
    return found!;
  }

  async function chunkContents(fileId: string): Promise<string[]> {
    const rows = await db
      .select({ content: schema.fileChunks.content })
      .from(schema.fileChunks)
      .where(eq(schema.fileChunks.fileId, fileId))
      .orderBy(schema.fileChunks.chunkIndex);
    return rows.map((r) => r.content);
  }

  async function isSearchable(fileId: string): Promise<boolean> {
    const found = await db
      .select({ id: schema.userFiles.id })
      .from(schema.userFiles)
      .where(and(eq(schema.userFiles.id, fileId), isSearchableFile));
    return found.length === 1;
  }

  /** Make a recorded failure old enough for the back-off to have passed. */
  async function ageFailure(fileId: string) {
    await db
      .update(schema.userFiles)
      .set({
        metadata: sql`jsonb_set(${schema.userFiles.metadata}, '{reprocessFailure,at}', to_jsonb(now() - interval '2 days'))`,
      })
      .where(eq(schema.userFiles.id, fileId));
  }

  async function isQueuedByChat(fileId: string): Promise<boolean> {
    publishFileProcessingJob.mockClear();
    await maybeEnqueueReprocess(db, chatbotId);
    const queued = publishFileProcessingJob.mock.calls.some(
      (call) =>
        (call as unknown[] as [{ fileId: string }])[0].fileId === fileId,
    );
    // Undo the claim marker, so the next check sees only the retry rules.
    await db
      .update(schema.userFiles)
      .set({
        metadata: sql`${schema.userFiles.metadata} - 'reprocessQueuedAt'`,
      })
      .where(eq(schema.userFiles.id, fileId));
    return queued;
  }

  it("processes a new file: chunks with page numbers, current version", async () => {
    const fileId = await file("pending");

    await processFile({ fileId });

    const done = await row(fileId);
    expect(done.processingStatus).toBe("completed");
    expect(done.metadata?.processingVersion).toBe(CURRENT_PROCESSING_VERSION);
    expect(done.metadata?.reprocessing).toBeUndefined();
    expect(await chunkContents(fileId)).toEqual([
      "new page one",
      "new page two",
    ]);
  });

  it("swaps a reprocessed file's chunks, and keeps it searchable meanwhile", async () => {
    const fileId = await oldFile();
    let searchableDuringRun: boolean | undefined;
    let chunksDuringRun: string[] = [];
    extract = async () => {
      searchableDuringRun = await isSearchable(fileId);
      chunksDuringRun = await chunkContents(fileId);
      return { chunks: [{ content: "new page one", pageNumber: 1 }] };
    };

    await processFile({ fileId });

    expect(searchableDuringRun).toBe(true);
    expect(chunksDuringRun).toEqual(["old chunk"]);
    expect(await chunkContents(fileId)).toEqual(["new page one"]);
    const done = await row(fileId);
    expect(done.metadata?.processingVersion).toBe(CURRENT_PROCESSING_VERSION);
    expect(done.metadata?.previous).toBeUndefined();
  });

  it("keeps the old chunks and version when a reprocess fails, and records the attempt", async () => {
    const fileId = await oldFile();
    extract = async () => {
      throw new Error("Could not read 1 scanned page(s) of this PDF");
    };

    await expect(processFile({ fileId })).rejects.toThrow();

    const restored = await row(fileId);
    expect(restored.processingStatus).toBe("completed");
    expect(await chunkContents(fileId)).toEqual(["old chunk"]);
    expect(await isSearchable(fileId)).toBe(true);
    expect(restored.metadata?.processingVersion).toBe(OLD_VERSION);
    expect(restored.metadata?.reprocessFailure).toMatchObject({
      version: CURRENT_PROCESSING_VERSION,
      attempts: 1,
    });
    expect(restored.metadata?.reprocessError).toBeTruthy();
  });

  it("keeps the old chunks when saving the new ones fails", async () => {
    const fileId = await oldFile();
    // Postgres refuses a NUL byte, which fails the insert inside the swap.
    extract = async () => ({ chunks: [{ content: "bad \u0000 text" }] });

    await expect(processFile({ fileId })).rejects.toThrow();

    expect((await row(fileId)).processingStatus).toBe("completed");
    expect(await chunkContents(fileId)).toEqual(["old chunk"]);
  });

  it("keeps the old chunks when the original is gone from storage", async () => {
    const fileId = await oldFile();
    isStored = false;

    await expect(processFile({ fileId })).resolves.toMatchObject({
      success: false,
    });

    expect((await row(fileId)).processingStatus).toBe("completed");
    expect(await chunkContents(fileId)).toEqual(["old chunk"]);
  });

  it("keeps a new file's repair attempts when it fails again", async () => {
    const repair = { attempts: 2, at: "2026-01-01T00:00:00.000Z" };
    const fileId = await file("pending", { repair });
    extract = async () => {
      throw new Error("embedding outage");
    };

    await expect(processFile({ fileId })).rejects.toThrow();

    expect((await row(fileId)).metadata?.repair).toEqual(repair);
  });

  it("retries a failed reprocess after the back-off, up to the cap", async () => {
    const fileId = await oldFile();
    extract = async () => {
      throw new Error("embedding outage");
    };

    for (let attempt = 1; attempt <= MAX_REPROCESS_ATTEMPTS; attempt++) {
      await expect(processFile({ fileId })).rejects.toThrow();
      expect((await row(fileId)).metadata?.reprocessFailure?.attempts).toBe(
        attempt,
      );
      // Not before the back-off has passed.
      expect(await isQueuedByChat(fileId)).toBe(false);
      await ageFailure(fileId);
      expect(await isQueuedByChat(fileId)).toBe(
        attempt < MAX_REPROCESS_ATTEMPTS,
      );
    }
  });

  it("counts QStash's quick retries of one job as a single attempt", async () => {
    const fileId = await oldFile();
    extract = async () => {
      throw new Error("embedding outage");
    };

    for (let delivery = 0; delivery < 4; delivery++) {
      await expect(processFile({ fileId })).rejects.toThrow();
    }

    expect((await row(fileId)).metadata?.reprocessFailure?.attempts).toBe(1);
  });

  it("does not retry a file too big to read", async () => {
    const fileId = await oldFile();
    extract = async () => {
      throw new VisionLimitError("too many scanned pages");
    };

    await expect(processFile({ fileId })).resolves.toMatchObject({
      success: false,
    });

    const restored = await row(fileId);
    expect(restored.metadata?.reprocessFailure?.attempts).toBe(
      MAX_REPROCESS_ATTEMPTS,
    );
    await ageFailure(fileId);
    expect(await isQueuedByChat(fileId)).toBe(false);
  });

  it("clears the failure record once a retry succeeds", async () => {
    const fileId = await oldFile();
    extract = async () => {
      throw new Error("embedding outage");
    };
    await expect(processFile({ fileId })).rejects.toThrow();
    extract = async () => ({ chunks: [{ content: "finally", pageNumber: 1 }] });

    await processFile({ fileId });

    const done = await row(fileId);
    expect(done.metadata?.reprocessFailure).toBeUndefined();
    expect(done.metadata?.processingVersion).toBe(CURRENT_PROCESSING_VERSION);
    expect(await chunkContents(fileId)).toEqual(["finally"]);
  });

  it("fails a new file that cannot be read, with no chunks left behind", async () => {
    const fileId = await file("pending");
    extract = async () => {
      throw new Error("Could not read 1 scanned page(s) of this PDF");
    };

    await expect(processFile({ fileId })).rejects.toThrow();

    expect((await row(fileId)).processingStatus).toBe("failed");
    expect(await chunkContents(fileId)).toEqual([]);
    expect(await isSearchable(fileId)).toBe(false);
  });
});
