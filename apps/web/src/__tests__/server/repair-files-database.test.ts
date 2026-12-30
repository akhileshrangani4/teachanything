/**
 * @jest-environment node
 *
 * The repair job against a real Postgres, since most of it is SQL: which files
 * and pages it picks, which it leaves alone, and when it gives up. Needs
 * TEST_DATABASE_URL pointing at a local database with the migrations applied;
 * skipped without it. Run from apps/web: `TEST_DATABASE_URL=... npm test`.
 *
 * Only the web, the AI provider and QStash are stubbed.
 */
import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterAll,
} from "@jest/globals";

// eslint-disable-next-line turbo/no-undeclared-env-vars
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL =
  TEST_DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";

const VECTOR = new Array(1536).fill(0.01);
let isProviderUp: boolean;
let isSiteUp: boolean;
let queued: string[];

async function embed(): Promise<number[]> {
  if (!isProviderUp) throw new Error("You have no credits remaining.");
  return VECTOR;
}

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
jest.unstable_mockModule("@teachanything/ai", () => ({
  createOpenRouterClient: () => ({ generateEmbedding: embed }),
  createRAGService: () => ({
    chunkText: async (text: string) => [text],
    generateEmbeddingsForChunks: async () => [await embed()],
    countTokens: async () => 3,
  }),
}));
jest.unstable_mockModule("@teachanything/ai/crawler", () => ({
  isUrlSafeWithDns: async () => true,
  fetchRobots: async () => null,
  fetchRobotsText: async () => "",
  parseRobots: () => null,
  isRobotsAllowed: () => true,
  discoverPages: async () => [],
  verifyUrlReachable: async () => {},
  UrlNotAllowedError: class extends Error {},
  UrlUnreachableError: class extends Error {},
  fetchAndExtractPage: async () =>
    isSiteUp
      ? { title: "Page", content: "page text", contentHash: "h", wordCount: 2 }
      : null,
}));

const { eq, like, sql } = await import("drizzle-orm");
const { user, userFiles, fileChunks, crawlSources, crawledPages } =
  await import("@teachanything/db/schema");
const { db } = await import("@teachanything/db");
const { repairFiles, MAX_REPAIR_ATTEMPTS } =
  await import("@/server/repair-files");
const { AI_QUOTA_ERROR } = await import("@/lib/processing-error");
const { AI_UNAVAILABLE_PAGE_ERROR } =
  await import("@/server/crawl-processor/errors");

/** New for each test: the stale sweep runs at most once a minute per owner. */
let ownerId = "";
let ownerCount = 0;
const describeWithDatabase = TEST_DATABASE_URL ? describe : describe.skip;

type FileValues = Partial<typeof userFiles.$inferInsert>;

async function upload(values: FileValues): Promise<string> {
  const [row] = await db
    .insert(userFiles)
    .values({
      userId: ownerId,
      fileName: "reading.pdf",
      fileType: "application/pdf",
      fileSize: 4,
      storagePath: `${ownerId}/reading`,
      // Not the column default, which follows the server's time zone.
      createdAt: new Date(),
      ...values,
    })
    .returning({ id: userFiles.id });
  return row!.id;
}

async function page(params: {
  sourceStatus?: "completed" | "crawling";
  file?: FileValues["processingStatus"];
  status?: "completed" | "failed";
  error?: string;
}): Promise<{ pageId: string; fileId: string | null }> {
  const { sourceStatus = "completed", file, status = "completed" } = params;
  const url = "https://example.edu/page";
  const [source] = await db
    .insert(crawlSources)
    .values({ userId: ownerId, rootUrl: url, status: sourceStatus })
    .returning({ id: crawlSources.id });
  const fileId = file
    ? await upload({ processingStatus: file, storagePath: url })
    : null;
  const [row] = await db
    .insert(crawledPages)
    .values({
      crawlSourceId: source!.id,
      userFileId: fileId,
      url,
      status,
      contentHash: file ? "h" : null,
      metadata: params.error ? { error: params.error } : {},
    })
    .returning({ id: crawledPages.id });
  return { pageId: row!.id, fileId };
}

async function getFile(id: string) {
  const [row] = await db.select().from(userFiles).where(eq(userFiles.id, id));
  return row!;
}

async function getPage(id: string) {
  const [row] = await db
    .select()
    .from(crawledPages)
    .where(eq(crawledPages.id, id));
  return row!;
}

async function chunksOf(fileId: string): Promise<string[]> {
  const rows = await db
    .select({ content: fileChunks.content })
    .from(fileChunks)
    .where(eq(fileChunks.fileId, fileId));
  return rows.map((row) => row.content);
}

async function removeOwners(): Promise<void> {
  await db.delete(user).where(like(user.id, "repair-db-test-%"));
}

describeWithDatabase("repairFiles (needs TEST_DATABASE_URL)", () => {
  beforeEach(async () => {
    isProviderUp = true;
    isSiteUp = true;
    queued = [];
    await removeOwners();
    ownerId = `repair-db-test-${++ownerCount}`;
    await db.insert(user).values({
      id: ownerId,
      email: "repair-db-test@example.edu",
      status: "approved",
    });
  });
  afterAll(removeOwners);

  it("changes nothing while the AI provider is down", async () => {
    isProviderUp = false;
    const fileId = await upload({
      processingStatus: "failed",
      metadata: { error: AI_QUOTA_ERROR },
    });
    const { pageId } = await page({ file: "failed" });

    await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 0 });

    expect((await getFile(fileId)).metadata).toEqual({ error: AI_QUOTA_ERROR });
    expect((await getPage(pageId)).metadata).toEqual({});
  });

  it("queues an upload that an outage failed, once", async () => {
    const fileId = await upload({
      processingStatus: "failed",
      metadata: { error: AI_QUOTA_ERROR },
    });

    await repairFiles();
    await repairFiles();

    expect(queued).toEqual([fileId]);
    expect(await getFile(fileId)).toMatchObject({
      processingStatus: "pending",
      metadata: { repair: { attempts: 1 } },
    });
  });

  it("lets an upload carry on from the chunks it had saved", async () => {
    const staged = { from: 0, total: 900, version: 2 };
    const fileId = await upload({
      processingStatus: "failed",
      metadata: { error: AI_QUOTA_ERROR, staged },
    });

    await repairFiles();

    expect((await getFile(fileId)).metadata).toMatchObject({
      repair: { attempts: 1 },
      staged,
    });
  });

  it("picks up an upload whose worker died, without its owner around", async () => {
    const fileId = await upload({
      processingStatus: "processing",
      createdAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
    });

    await repairFiles();

    expect(queued).toEqual([fileId]);
  });

  it("leaves uploads it cannot help alone", async () => {
    await upload({
      processingStatus: "failed",
      metadata: { error: "This file is password-protected." },
    });
    await upload({
      processingStatus: "failed",
      metadata: {
        error: AI_QUOTA_ERROR,
        repair: { attempts: MAX_REPAIR_ATTEMPTS, at: "2026-01-01T00:00:00Z" },
      },
    });
    await upload({
      processingStatus: "failed",
      metadata: {
        error: AI_QUOTA_ERROR,
        repair: { attempts: 1, at: new Date().toISOString() },
      },
    });
    await upload({ processingStatus: "completed" });
    await upload({ processingStatus: "pending" });

    await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 0 });
  });

  it.each(["failed", "processing"] as const)(
    "fetches an emptied page again when its file is %s",
    async (status) => {
      const { pageId, fileId } = await page({ file: status });

      await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 1 });

      expect((await getPage(pageId)).status).toBe("completed");
      expect((await getFile(fileId!)).processingStatus).toBe("completed");
      expect(await chunksOf(fileId!)).toEqual(["page text"]);
      // Repaired, so there is nothing left to do.
      await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 0 });
    },
  );

  it("saves a new page that an outage kept from being saved", async () => {
    const { pageId } = await page({
      status: "failed",
      error: AI_UNAVAILABLE_PAGE_ERROR,
    });

    await repairFiles();

    const saved = await getPage(pageId);
    expect(saved.status).toBe("completed");
    expect(await chunksOf(saved.userFileId!)).toEqual(["page text"]);
  });

  it("leaves pages it should not touch alone", async () => {
    await page({ file: "completed" });
    await page({ status: "failed", error: "Page not found (404)." });
    await page({ file: "failed", sourceStatus: "crawling" });

    await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 0 });
  });

  it("repairs a page whose crawl died long ago, and settles the crawl", async () => {
    const { pageId } = await page({ file: "failed", sourceStatus: "crawling" });
    await db
      .update(crawlSources)
      .set({ updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000) })
      .where(eq(crawlSources.userId, ownerId));

    await repairFiles();

    expect((await getPage(pageId)).status).toBe("completed");
    const [source] = await db
      .select()
      .from(crawlSources)
      .where(eq(crawlSources.userId, ownerId));
    expect(source!.status).toBe("completed");
  });

  it("waits between attempts at a page that is gone, then gives up", async () => {
    isSiteUp = false;
    const { pageId } = await page({ file: "failed" });

    for (let attempt = 1; attempt <= MAX_REPAIR_ATTEMPTS; attempt++) {
      await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 1 });
      await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 0 });
      expect((await getPage(pageId)).metadata?.repair?.attempts).toBe(attempt);
      await db
        .update(crawledPages)
        .set({
          metadata: sql`jsonb_set(${crawledPages.metadata}, '{repair,at}', to_jsonb(now() - interval '7 hours'))`,
        })
        .where(eq(crawledPages.id, pageId));
    }

    await expect(repairFiles()).resolves.toEqual({ uploads: 0, pages: 0 });
  });
});
