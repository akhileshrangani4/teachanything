/**
 * @jest-environment node
 *
 * How the new chunks of a file are saved, embedded and published, with the
 * database's answers scripted. The same code runs against a real Postgres in
 * process-large-file-database.test.ts, which CI skips.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";

type Row = Record<string, unknown>;
type Write = { kind: "update" | "insert" | "delete"; values?: unknown };

/** What each select returns, in order. */
let answers: Row[][];
let writes: Write[];
let executed: SQL[];

function chain(result: () => Row[]) {
  const builder: Record<string, unknown> = {
    then: (resolve: never, reject: never) =>
      (async () => result())().then(resolve, reject),
  };
  for (const method of ["from", "where", "orderBy", "limit", "for"]) {
    builder[method] = () => builder;
  }
  return builder;
}

function write(kind: Write["kind"], values?: unknown) {
  writes.push({ kind, values });
  return chain(() => []);
}

const db = {
  select: () => chain(() => answers.shift() ?? []),
  update: () => ({ set: (values: unknown) => write("update", values) }),
  insert: () => ({ values: (values: unknown) => write("insert", values) }),
  delete: () => write("delete"),
  execute: async (query: SQL) => {
    executed.push(query);
  },
  transaction: (run: (tx: unknown) => Promise<unknown>) => run(db),
};

const mockProgress = jest.fn<(...args: unknown[]) => Promise<void>>();
jest.unstable_mockModule("@teachanything/db", () => ({ db }));
jest.unstable_mockModule("@/lib/logger", () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
}));
jest.unstable_mockModule("@/server/file-processor/file-status", () => ({
  CURRENT_PROCESSING_VERSION: 2,
  updateProgress: mockProgress,
}));

const { findResumable, stageChunks, publishStagedChunks, saveEmbeddings } =
  await import("@/server/file-processor/staged-chunks");
const { embedStagedChunks } = await import("@/server/file-processor/embedding");

const VECTOR = new Array(1536).fill(0.5);
const STAGED = { from: 4, total: 3, version: 2 };

beforeEach(() => {
  answers = [];
  writes = [];
  executed = [];
  mockProgress.mockReset().mockResolvedValue(undefined);
});

describe("findResumable", () => {
  it("carries on only when every saved chunk is still there", async () => {
    answers = [[{ count: 3 }], [{ count: 2 }]];
    await expect(findResumable("f", STAGED)).resolves.toEqual(STAGED);
    await expect(findResumable("f", STAGED)).resolves.toBeNull();
  });

  it("starts over without saved chunks, or with an older version's", async () => {
    await expect(findResumable("f", undefined)).resolves.toBeNull();
    await expect(
      findResumable("f", { ...STAGED, version: 1 }),
    ).resolves.toBeNull();
  });
});

describe("stageChunks", () => {
  const chunks = (length: number) =>
    Array.from({ length }, (_, i) => ({
      content: `text ${i}`,
      tokenCount: 1,
      metadata: {},
    }));
  const inserted = () =>
    writes
      .filter(({ kind }) => kind === "insert")
      .map(({ values }) => (values as Row[]).map((row) => row.chunkIndex));

  it("numbers them after the chunks a working file has", async () => {
    answers = [[{ metadata: { reprocessing: true } }], [{ index: 3 }]];

    await expect(
      stageChunks({ fileId: "f", chunks: chunks(3), keepsCurrent: true }),
    ).resolves.toEqual(STAGED);

    expect(inserted()).toEqual([[4, 5, 6]]);
    expect(writes[0]).toEqual({
      kind: "update",
      values: { metadata: { reprocessing: true, staged: STAGED } },
    });
  });

  it("replaces what an earlier run saved instead of numbering after it", async () => {
    answers = [[{ metadata: { staged: { ...STAGED, version: 1 } } }]];

    await stageChunks({ fileId: "f", chunks: chunks(1), keepsCurrent: true });

    expect(inserted()).toEqual([[4]]);
  });

  it("starts at 0 for a new file, in inserts Postgres accepts", async () => {
    answers = [[{ metadata: {} }]];

    await stageChunks({
      fileId: "f",
      chunks: chunks(1201),
      keepsCurrent: false,
    });

    expect(inserted().map((batch) => batch.length)).toEqual([500, 500, 201]);
    expect(inserted().flat()).toEqual(
      Array.from({ length: 1201 }, (_, i) => i),
    );
  });

  it("writes nothing when the file was taken off this run", async () => {
    answers = [[]];
    await expect(
      stageChunks({ fileId: "f", chunks: chunks(1), keepsCurrent: false }),
    ).resolves.toBeNull();
    expect(writes).toEqual([]);
  });

  it("refuses a file without any text", async () => {
    await expect(
      stageChunks({ fileId: "f", chunks: [], keepsCurrent: true }),
    ).rejects.toThrow("No chunks to store");
  });
});

describe("publishStagedChunks", () => {
  const metadata = { chunkCount: 3 };

  it("completes the file and removes the old chunks", async () => {
    answers = [[{ metadata: { staged: STAGED } }], [{ count: 3 }]];

    await expect(publishStagedChunks("f", metadata)).resolves.toBe(true);

    expect(writes).toEqual([
      { kind: "update", values: { processingStatus: "completed", metadata } },
      { kind: "delete", values: undefined },
    ]);
  });

  it.each([
    ["a chunk has no embedding yet", [{ metadata: { staged: STAGED } }]],
    ["the file was taken off this run", []],
    ["a retry cleared the saved chunks", [{ metadata: {} }]],
  ])("changes nothing when %s", async (_reason, file) => {
    answers = [file, [{ count: 2 }]];

    await expect(publishStagedChunks("f", metadata)).resolves.toBe(false);

    expect(writes).toEqual([]);
  });
});

it("saves a batch of embeddings in one statement", async () => {
  await saveEmbeddings([
    { id: "a", embedding: [1, 2] },
    { id: "b", embedding: [3, 4] },
  ]);

  expect(executed).toHaveLength(1);
  const { sql, params } = new PgDialect().sqlToQuery(executed[0]!);
  expect(sql).toContain('update "file_chunks" set embedding');
  expect(params).toEqual(["a", "[1,2]", "b", "[3,4]"]);
});

describe("embedStagedChunks", () => {
  const embed = jest.fn<(texts: string[]) => Promise<number[][]>>();
  const chunk = (chunkIndex: number) => ({
    id: `id-${chunkIndex}`,
    chunkIndex,
    content: `text ${chunkIndex}`,
  });
  const run = (deadline: number) =>
    embedStagedChunks({
      fileId: "f",
      staged: STAGED,
      deadline,
      ragService: { generateEmbeddingsForChunks: embed } as never,
      openrouterClient: {} as never,
    });

  beforeEach(() => {
    embed
      .mockReset()
      .mockImplementation(async (texts) => texts.map(() => VECTOR));
  });

  it("embeds what is left and counts what earlier runs did", async () => {
    answers = [[{ count: 2 }], [chunk(5)], [chunk(6)]];

    await expect(run(Infinity)).resolves.toBe(3);

    expect(embed.mock.calls.map(([texts]) => texts)).toEqual([
      ["text 5"],
      ["text 6"],
    ]);
    expect(executed).toHaveLength(2);
    expect(mockProgress).toHaveBeenLastCalledWith("f", "embedding", 90, 3, 3);
  });

  it("stops at the deadline, but not before one batch", async () => {
    answers = [[{ count: 3 }], [chunk(4)], [chunk(5)]];

    await expect(run(0)).resolves.toBe(1);

    expect(embed).toHaveBeenCalledTimes(1);
  });

  it("stops when the chunks disappear", async () => {
    answers = [[{ count: 3 }], []];
    await expect(run(Infinity)).resolves.toBe(0);
    expect(embed).not.toHaveBeenCalled();
  });

  it.each([
    ["is missing", [], "Failed to generate embedding for chunk 4"],
    ["has the wrong size", [[1]], "dimension mismatch for chunk 4"],
  ])("saves nothing when an embedding %s", async (_case, result, message) => {
    answers = [[{ count: 3 }], [chunk(4)]];
    embed.mockResolvedValue(result);

    await expect(run(Infinity)).rejects.toThrow(message);

    expect(executed).toEqual([]);
  });
});
