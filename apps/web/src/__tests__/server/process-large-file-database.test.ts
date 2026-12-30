/**
 * @jest-environment node
 *
 * A file too large for one job, against a real Postgres: it is embedded over
 * several runs, and search never sees it half done. Needs TEST_DATABASE_URL
 * pointing at a local database with the migrations applied; skipped without it.
 * Run from apps/web: `TEST_DATABASE_URL=... npm test`.
 *
 * Only storage, the AI provider, QStash and the clock are stubbed.
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  afterAll,
} from "@jest/globals";

// eslint-disable-next-line turbo/no-undeclared-env-vars
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL =
  TEST_DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";

const VECTOR = new Array(1536).fill(0.01);
/** One batch is 50 chunks, so this takes three. */
const TOTAL = 120;
/** Two batches fit in one run's time budget. */
const BATCH_MS = 150_000;

let clock: number;
let queued: string[];
let embeddedTexts: string[];
/** Runs before a batch is embedded; throw to fail it. */
let onBatch: () => Promise<void>;
const mockExtract =
  jest.fn<() => Promise<Array<{ content: string; pageNumber: number }>>>();

jest.unstable_mockModule("@/lib/env", () => ({
  env: { NODE_ENV: "production" },
}));
jest.unstable_mockModule("@/lib/logger", () => ({
  logInfo: jest.fn(),
  logWarn: jest.fn(),
  logError: jest.fn(),
}));
jest.unstable_mockModule("@/server/qstash", () => ({
  publishQStashJob: jest.fn(),
  crawlPageFlow: jest.fn(),
  publishFileProcessingJob: async ({ fileId }: { fileId: string }) => {
    queued.push(fileId);
  },
}));
jest.unstable_mockModule("@/server/file-processor/storage-download", () => ({
  downloadFileBuffer: async () => ({ ok: true, buffer: Buffer.from("pdf") }),
}));
jest.unstable_mockModule("@teachanything/ai", () => ({
  createOpenRouterClient: () => ({ generateEmbedding: async () => VECTOR }),
  createRAGService: () => ({
    extractAndChunk: mockExtract,
    countTokens: async () => 3,
    generateEmbeddingsForChunks: async (texts: string[]) => {
      await onBatch();
      clock += BATCH_MS;
      embeddedTexts.push(...texts);
      return texts.map(() => VECTOR);
    },
  }),
}));

const { asc, eq, like } = await import("drizzle-orm");
const { user, userFiles, fileChunks } =
  await import("@teachanything/db/schema");
const { db } = await import("@teachanything/db");
const { processFile } = await import("@/server/file-processor");
const { hybridSearch } = await import("@/server/hybrid-search");
const { createRetrievalTools } = await import("@/server/retrieval-tools");
const { sweepStaleFiles, STALE_PROCESSING_ERROR } =
  await import("@/server/file-stale");

let ownerId = "";
let ownerCount = 0;
let fileId = "";
const describeWithDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const newTexts = Array.from({ length: TOTAL }, (_, i) => `new passage ${i}`);

async function upload(values: Partial<typeof userFiles.$inferInsert> = {}) {
  const [row] = await db
    .insert(userFiles)
    .values({
      userId: ownerId,
      fileName: "book.pdf",
      fileType: "application/pdf",
      fileSize: 4,
      storagePath: `${ownerId}/book`,
      createdAt: new Date(),
      ...values,
    })
    .returning({ id: userFiles.id });
  fileId = row!.id;
}

const OLD_METADATA = { processingVersion: 1, chunkCount: 2 };

async function uploadWithOldChunks() {
  await upload({ processingStatus: "completed", metadata: OLD_METADATA });
  await db.insert(fileChunks).values(
    ["old passage 0", "old passage 1"].map((content, chunkIndex) => ({
      fileId,
      chunkIndex,
      content,
      embedding: VECTOR,
      metadata: { pageNumber: 1 },
    })),
  );
}

async function getFile() {
  const [row] = await db
    .select()
    .from(userFiles)
    .where(eq(userFiles.id, fileId));
  return row!;
}

async function storedTexts() {
  const rows = await db
    .select({ content: fileChunks.content })
    .from(fileChunks)
    .where(eq(fileChunks.fileId, fileId))
    .orderBy(asc(fileChunks.chunkIndex));
  return rows.map((row) => row.content);
}

/** Every passage search can return, by meaning and by keyword. */
async function searchable() {
  const found = await hybridSearch({
    db,
    fileIds: [fileId],
    query: "passage",
    queryEmbedding: VECTOR,
    limit: 60,
  });
  return found.map((chunk) => chunk.content).sort();
}

async function readPage(pageNumber: number): Promise<string> {
  const { tools } = createRetrievalTools({
    db,
    fileIds: [fileId],
    aiClient: {} as never,
  });
  const page = (await tools.get_page.execute!({ fileId, pageNumber }, {
    toolCallId: "t",
    messages: [],
  } as never)) as { text: string };
  return page.text;
}

async function removeOwners(): Promise<void> {
  await db.delete(user).where(like(user.id, "large-file-db-test-%"));
}

describeWithDatabase("a large file (needs TEST_DATABASE_URL)", () => {
  beforeEach(async () => {
    clock = Date.now();
    jest.spyOn(Date, "now").mockImplementation(() => clock);
    queued = [];
    embeddedTexts = [];
    onBatch = async () => {};
    mockExtract
      .mockReset()
      .mockResolvedValue(
        newTexts.map((content) => ({ content, pageNumber: 1 })),
      );
    await removeOwners();
    ownerId = `large-file-db-test-${++ownerCount}`;
    await db.insert(user).values({
      id: ownerId,
      email: "large-file-db-test@example.edu",
      status: "approved",
    });
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(removeOwners);

  it("is finished by a second job, reading and embedding everything once", async () => {
    await upload();

    await processFile({ fileId });

    expect(queued).toEqual([fileId]);
    expect(await getFile()).toMatchObject({
      processingStatus: "pending",
      metadata: { processingProgress: { currentChunk: 100, totalChunks: 120 } },
    });
    expect(await searchable()).toEqual([]);
    expect(await readPage(1)).toBe("");

    await processFile({ fileId });

    expect(queued).toEqual([fileId]);
    expect(mockExtract).toHaveBeenCalledTimes(1);
    expect(embeddedTexts).toEqual(newTexts);
    const file = await getFile();
    expect(file).toMatchObject({
      processingStatus: "completed",
      metadata: { processingVersion: 2, chunkCount: TOTAL },
    });
    expect(file.metadata).not.toHaveProperty("staged");
    expect(await storedTexts()).toEqual(newTexts);
    expect(await searchable()).toHaveLength(60);
  });

  it("answers from its old chunks until the new ones are all there", async () => {
    await uploadWithOldChunks();
    const old = ["old passage 0", "old passage 1"];
    const seen: string[][] = [];
    onBatch = async () => {
      seen.push(await searchable());
    };

    await processFile({ fileId });
    seen.push(await searchable());
    expect((await getFile()).processingStatus).toBe("completed");
    expect(await readPage(1)).toBe(old.join("\n"));
    expect(queued).toEqual([fileId]);

    await processFile({ fileId });

    expect(seen).toEqual([old, old, old, old]);
    expect(await storedTexts()).toEqual(newTexts);
    expect(await readPage(1)).toBe(newTexts.join("\n"));
  });

  it("carries on after an outage, keeping a working file as it was", async () => {
    await uploadWithOldChunks();
    let batches = 0;
    onBatch = async () => {
      if (++batches === 2) throw new Error("You have no credits remaining.");
    };

    await expect(processFile({ fileId })).rejects.toThrow("no credits");

    expect(await getFile()).toMatchObject({
      processingStatus: "completed",
      metadata: OLD_METADATA,
    });
    expect(await searchable()).toEqual(["old passage 0", "old passage 1"]);

    await processFile({ fileId });

    expect(embeddedTexts).toEqual(newTexts);
    expect(await storedTexts()).toEqual(newTexts);
  });

  it("carries on after its worker died", async () => {
    await upload();
    await processFile({ fileId });
    const { metadata } = await getFile();
    const longAgo = new Date(clock - 60 * 60 * 1000).toISOString();
    await db
      .update(userFiles)
      .set({
        processingStatus: "processing",
        metadata: {
          ...metadata,
          // Used up, so a repair suite sharing the database leaves it alone.
          repair: { attempts: 99, at: longAgo },
          processingProgress: {
            ...metadata!.processingProgress!,
            lastUpdatedAt: longAgo,
          },
        },
      })
      .where(eq(userFiles.id, fileId));

    await sweepStaleFiles({ db, userId: ownerId });
    expect(await getFile()).toMatchObject({
      processingStatus: "failed",
      metadata: { error: STALE_PROCESSING_ERROR, staged: { total: TOTAL } },
    });
    await processFile({ fileId });

    expect(mockExtract).toHaveBeenCalledTimes(1);
    expect(embeddedTexts).toEqual(newTexts);
    expect((await getFile()).processingStatus).toBe("completed");
  });

  it("starts over when its saved chunks are gone", async () => {
    await upload();
    await processFile({ fileId });
    await db.delete(fileChunks).where(eq(fileChunks.fileId, fileId));

    await processFile({ fileId });
    await processFile({ fileId });

    expect(mockExtract).toHaveBeenCalledTimes(2);
    expect(await storedTexts()).toEqual(newTexts);
    expect((await getFile()).processingStatus).toBe("completed");
  });

  it("stops quietly when it is deleted halfway", async () => {
    await upload();
    onBatch = async () => {
      await db.delete(userFiles).where(eq(userFiles.id, fileId));
    };

    await expect(processFile({ fileId })).resolves.toMatchObject({
      success: false,
    });
    expect(queued).toEqual([]);
  });

  it("stores more chunks than fit in one insert", async () => {
    const many = Array.from({ length: 510 }, (_, i) => `passage ${i}`);
    mockExtract.mockResolvedValue(
      many.map((content) => ({ content, pageNumber: 1 })),
    );
    await upload();

    for (let run = 0; run < 6; run++) await processFile({ fileId });

    expect((await getFile()).processingStatus).toBe("completed");
    expect(await storedTexts()).toEqual(many);
  });
});
