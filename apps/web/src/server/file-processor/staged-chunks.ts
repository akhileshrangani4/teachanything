import { db } from "@teachanything/db";
import { userFiles, fileChunks } from "@teachanything/db/schema";
import { and, count, eq, gte, lt, max, sql } from "drizzle-orm";
import { CURRENT_PROCESSING_VERSION, type FileMetadata } from "./file-status";

/*
 * A large file takes longer to embed than one job may run, so its new chunks
 * are saved first, without embeddings, and filled in over as many jobs as it
 * takes. Until the last one is done they are "staged": numbered after the
 * file's current chunks and hidden from search (see `isLiveChunk`).
 */

export type StagedChunks = NonNullable<FileMetadata["staged"]>;

export type NewChunk = {
  content: string;
  tokenCount: number;
  metadata: { pageNumber?: number };
};

/** Keeps one insert well under Postgres's 65,535 parameters. */
const INSERT_BATCH_SIZE = 500;

/**
 * What an earlier run saved, if a new one can carry on from it: the same
 * processing version, and every chunk still there.
 */
export async function findResumable(
  fileId: string,
  staged: StagedChunks | undefined,
): Promise<StagedChunks | null> {
  if (staged?.version !== CURRENT_PROCESSING_VERSION) return null;
  const [saved] = await db
    .select({ count: count() })
    .from(fileChunks)
    .where(isStagedChunk(fileId, staged));
  return saved?.count === staged.total ? staged : null;
}

/**
 * Save the text of a file's new chunks, replacing any an earlier run staged.
 * Returns null when the file was taken off this run.
 */
export async function stageChunks(params: {
  fileId: string;
  chunks: NewChunk[];
  /** What the vision step did, kept for the run that completes the file. */
  visual?: StagedChunks["visual"];
  /** The file already works, so its current chunks must stay. */
  keepsCurrent: boolean;
}): Promise<StagedChunks | null> {
  const { fileId, chunks, visual, keepsCurrent } = params;
  if (chunks.length === 0) throw new Error("No chunks to store");

  return db.transaction(async (tx) => {
    const file = await lockProcessingFile(tx, fileId);
    if (!file) return null;

    const from = keepsCurrent
      ? (file.metadata?.staged?.from ?? (await nextChunkIndex(tx, fileId)))
      : 0;
    const staged = {
      from,
      total: chunks.length,
      version: CURRENT_PROCESSING_VERSION,
      ...(visual && { visual }),
    };

    await tx
      .update(userFiles)
      .set({ metadata: { ...file.metadata, staged } })
      .where(eq(userFiles.id, fileId));
    await tx.delete(fileChunks).where(isStagedChunk(fileId, staged));
    for (let i = 0; i < chunks.length; i += INSERT_BATCH_SIZE) {
      await tx.insert(fileChunks).values(
        chunks.slice(i, i + INSERT_BATCH_SIZE).map((chunk, offset) => ({
          ...chunk,
          fileId,
          chunkIndex: from + i + offset,
        })),
      );
    }
    return staged;
  });
}

/**
 * Put the staged chunks in place of the current ones and complete the file, in
 * one transaction. Returns false, changing nothing, when the file was taken off
 * this run or another run still has chunks to embed.
 */
export async function publishStagedChunks(
  fileId: string,
  metadata: FileMetadata,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const staged = (await lockProcessingFile(tx, fileId))?.metadata?.staged;
    if (!staged) return false;

    // count(column) skips the chunks that have no embedding yet.
    const [ready] = await tx
      .select({ count: count(fileChunks.embedding) })
      .from(fileChunks)
      .where(isStagedChunk(fileId, staged));
    if (ready?.count !== staged.total) return false;

    await tx
      .update(userFiles)
      .set({ processingStatus: "completed", metadata })
      .where(eq(userFiles.id, fileId));
    await tx
      .delete(fileChunks)
      .where(
        and(
          eq(fileChunks.fileId, fileId),
          lt(fileChunks.chunkIndex, staged.from),
        ),
      );
    return true;
  });
}

export function isStagedChunk(fileId: string, staged: StagedChunks) {
  return and(
    eq(fileChunks.fileId, fileId),
    gte(fileChunks.chunkIndex, staged.from),
  );
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The lock makes overlapping runs of one file take turns. */
async function lockProcessingFile(tx: Transaction, fileId: string) {
  const [file] = await tx
    .select({ metadata: userFiles.metadata })
    .from(userFiles)
    .where(
      and(
        eq(userFiles.id, fileId),
        eq(userFiles.processingStatus, "processing"),
      ),
    )
    .for("update");
  return file;
}

async function nextChunkIndex(
  tx: Transaction,
  fileId: string,
): Promise<number> {
  const [last] = await tx
    .select({ index: max(fileChunks.chunkIndex) })
    .from(fileChunks)
    .where(eq(fileChunks.fileId, fileId));
  return (last?.index ?? -1) + 1;
}

/** Fill in the embeddings of saved chunks, all in one statement. */
export async function saveEmbeddings(
  rows: Array<{ id: string; embedding: number[] }>,
): Promise<void> {
  const values = sql.join(
    rows.map(
      ({ id, embedding }) =>
        sql`(${id}::uuid, ${JSON.stringify(embedding)}::vector)`,
    ),
    sql`, `,
  );
  await db.execute(sql`
    update ${fileChunks} set embedding = batch.embedding
    from (values ${values}) as batch(id, embedding)
    where ${fileChunks.id} = batch.id`);
}
