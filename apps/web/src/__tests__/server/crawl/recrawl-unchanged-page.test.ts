/**
 * @jest-environment node
 *
 * A re-crawl skips a page whose content has not changed. That is only safe
 * while the page's file still has its chunks: a page whose file failed keeps
 * its content hash, and skipping it would leave the chatbot unable to answer
 * from it no matter how often the professor re-crawls.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";

process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";

const { crawledPages, crawlSources, userFiles, fileChunks } =
  await import("@teachanything/db/schema");

type Row = Record<string, unknown>;

/** Rows each table's selects resolve to. */
let rows: Map<unknown, Row[]>;
let updates: { table: unknown; values: Row }[];
let inserts: { table: unknown; values: unknown }[];

/** A query builder: every method chains, awaiting it gives `result`. */
function query(result: Row[]) {
  const builder: Record<string, unknown> = {
    then: (resolve: (value: Row[]) => unknown) => resolve(result),
  };
  for (const method of ["where", "limit", "for", "returning"]) {
    builder[method] = () => builder;
  }
  return builder;
}

const db = {
  select: () => ({ from: (table: unknown) => query(rows.get(table) ?? []) }),
  update: (table: unknown) => ({
    set: (values: Row) => {
      updates.push({ table, values });
      return query([{ userFileId: "file-1", title: "Syllabus" }]);
    },
  }),
  insert: (table: unknown) => ({
    values: (values: unknown) => {
      inserts.push({ table, values });
      return query([]);
    },
  }),
  delete: () => query([]),
  transaction: (run: (tx: unknown) => Promise<unknown>) => run(db),
};

jest.unstable_mockModule("@teachanything/db", () => ({ db }));
jest.unstable_mockModule("@/lib/env", () => ({ env: {} }));
jest.unstable_mockModule("@/lib/logger", () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
}));
jest.unstable_mockModule("@teachanything/ai/crawler", () => ({
  isUrlSafeWithDns: async () => true,
  fetchRobots: async () => null,
  parseRobots: () => null,
  isRobotsAllowed: () => true,
  fetchAndExtractPage: async () => ({
    title: "Syllabus",
    content: "Week 1: introductions",
    contentHash: "same-hash",
    wordCount: 3,
  }),
}));
jest.unstable_mockModule("@teachanything/ai", () => ({
  createOpenRouterClient: () => ({}),
  createRAGService: () => ({
    chunkText: async (text: string) => [text],
    generateEmbeddingsForChunks: async () => [[0.1]],
    countTokens: async () => 3,
  }),
}));

const { processCrawlPage } =
  await import("@/server/crawl-processor/content-pipeline");

function pageStatuses() {
  return updates
    .filter((u) => u.table === crawledPages && u.values.status)
    .map((u) => u.values.status);
}

beforeEach(() => {
  updates = [];
  inserts = [];
  rows = new Map<unknown, Row[]>([
    [
      crawledPages,
      [
        {
          id: "page-1",
          crawlSourceId: "source-1",
          url: "https://example.edu/syllabus",
          status: "pending",
          contentHash: "same-hash",
          metadata: {},
        },
      ],
    ],
    [
      crawlSources,
      [{ id: "source-1", status: "crawling", metadata: { robotsText: "" } }],
    ],
  ]);
});

describe("re-crawling a page whose content has not changed", () => {
  it("skips it while its file is still searchable", async () => {
    rows.set(userFiles, [{ status: "completed" }]);

    await processCrawlPage({ crawledPageId: "page-1" });

    expect(pageStatuses()).toEqual(["processing", "skipped"]);
    expect(inserts).toEqual([]);
  });

  it.each(["failed", "processing"])(
    "saves it again when its file is stuck as %s",
    async (status) => {
      rows.set(userFiles, [{ status }]);

      await processCrawlPage({ crawledPageId: "page-1" });

      expect(pageStatuses()).toEqual(["processing", "completed"]);
      expect(inserts).toEqual([
        {
          table: fileChunks,
          values: [
            expect.objectContaining({
              fileId: "file-1",
              content: "Week 1: introductions",
            }),
          ],
        },
      ]);
    },
  );
});
