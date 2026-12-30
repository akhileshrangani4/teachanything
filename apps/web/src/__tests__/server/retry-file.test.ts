/**
 * @jest-environment node
 *
 * Retry is offered on any file that is processing, including one that already
 * worked and is only being reprocessed. Restarting that one must not cost the
 * chunks it is still serving.
 */
import { jest, describe, it, expect, beforeEach } from "@jest/globals";
import { initTRPC } from "@trpc/server";

process.env.SKIP_ENV_VALIDATION = "1";
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/test";

const FILE_ID = "6f1c1d8e-2b4a-4c1e-9a43-0f2d6c9b7a11";

// Stand-in for the real procedure, minus the session/approval middleware.
const t = initTRPC.context<{ db: unknown; session: unknown }>().create();
const mockPublish = jest.fn<() => Promise<{ messageId: string }>>();

jest.unstable_mockModule("@/server/trpc", () => ({
  protectedProcedure: t.procedure,
}));
jest.unstable_mockModule("@/lib/env", () => ({
  env: { NODE_ENV: "production" },
}));
jest.unstable_mockModule("@/server/qstash", () => ({
  publishFileProcessingJob: mockPublish,
}));
jest.unstable_mockModule("@/server/file-processor", () => ({
  processFile: jest.fn(),
}));
jest.unstable_mockModule("@/lib/logger", () => ({
  logInfo: jest.fn(),
  logError: jest.fn(),
}));

const { retryProcedure } =
  await import("@/server/routers/files/procedures/retry");
const createCaller = t.createCallerFactory(t.router({ retry: retryProcedure }));

/** Retry `file` and report what was written. */
async function retry(file: Record<string, unknown>) {
  const updates: Record<string, unknown>[] = [];
  const deleteChunks = jest.fn(async () => {});
  const db = {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [file] }) }),
    }),
    update: () => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => void updates.push(values),
      }),
    }),
    delete: () => ({ where: deleteChunks }),
  };
  const caller = createCaller({ db, session: { user: { id: "user-1" } } });
  await caller.retry({ fileId: FILE_ID });
  return { updates, deleteChunks };
}

beforeEach(() => {
  mockPublish.mockReset().mockResolvedValue({ messageId: "m-1" });
});

describe("files.retry", () => {
  it("keeps a reprocessing file's chunks and puts it back before running again", async () => {
    const previous = { processingVersion: 1, chunkCount: 4 };
    // Lost, search would read the unfinished chunks too.
    const staged = { from: 4, total: 900, version: 2 };
    const { updates, deleteChunks } = await retry({
      id: FILE_ID,
      processingStatus: "processing",
      metadata: { reprocessing: true, previous, staged },
    });

    expect(deleteChunks).not.toHaveBeenCalled();
    expect(updates).toEqual([
      { processingStatus: "completed", metadata: { ...previous, staged } },
    ]);
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });

  it("clears a failed file and queues it from scratch", async () => {
    const { updates, deleteChunks } = await retry({
      id: FILE_ID,
      processingStatus: "failed",
      metadata: { error: "boom" },
    });

    expect(deleteChunks).toHaveBeenCalledTimes(1);
    expect(updates).toEqual([
      expect.objectContaining({ processingStatus: "pending" }),
    ]);
    expect(mockPublish).toHaveBeenCalledTimes(1);
  });
});
