import { logWarn } from "@teachanything/logger";
import { recognizeImageText } from "./image-ocr";
import { readWithVision, type VisionResult, type VisionTask } from "./vision";
import type { VisionOptions } from "./visual-content";

/**
 * Running the vision step's calls: bounded concurrency, results saved for a
 * retry, the spending limit, and the OCR fallback for scanned pages.
 */

const CONCURRENCY = 6;
const OCR_FALLBACK_TIMEOUT_MS = 30_000;

export interface Job {
  key: string;
  task: VisionTask;
  image: () => Promise<{ data: Buffer; mimeType: string }>;
  /** Paid for by an earlier attempt; not called again. */
  cached?: VisionResult | null;
  /** The spending limit said no; not called. */
  refused?: boolean;
}

type Outcome = { ok: true; text: string } | { ok: false; error: unknown };

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runJobs(
  jobs: Job[],
  options: VisionOptions,
  signal: AbortSignal,
): Promise<{ outcomes: Outcome[]; costUsd: number }> {
  const outcomes: Outcome[] = new Array(jobs.length);
  let next = 0;
  let done = 0;
  let costUsd = 0;

  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      const job = jobs[index]!;
      try {
        const result = job.cached ?? (await callJob(job, options, signal));
        costUsd += result.costUsd;
        outcomes[index] = { ok: true, text: result.text };
      } catch (error) {
        outcomes[index] = { ok: false, error };
      }
      options.onProgress?.(++done, jobs.length);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, jobs.length) }, worker),
  );
  return { outcomes, costUsd };
}

async function callJob(
  job: Job,
  options: VisionOptions,
  signal: AbortSignal,
): Promise<VisionResult> {
  if (job.refused) throw new Error("Over the daily vision limit");
  signal.throwIfAborted();
  const { data, mimeType } = await job.image();
  const read = { apiKey: options.apiKey, image: data, mimeType, signal };
  const result =
    job.task === "scannedPage"
      ? await readScannedPage(read)
      : await readWithVision({ ...read, task: job.task });
  await options.cache
    ?.set(job.key, result)
    .catch((error) =>
      logWarn("Could not save a vision result", { error: errorMessage(error) }),
    );
  return result;
}

/** Attach what an earlier attempt already read; a cache outage just means paying again. */
export async function withCachedResults(
  jobs: Job[],
  options: VisionOptions,
): Promise<Job[]> {
  const { cache } = options;
  if (!cache) return jobs;
  try {
    const cached = await Promise.all(jobs.map((job) => cache.get(job.key)));
    return jobs.map((job, index) => ({ ...job, cached: cached[index] }));
  } catch (error) {
    logWarn("Could not read saved vision results", {
      error: errorMessage(error),
    });
    return jobs;
  }
}

/**
 * Reserve calls for the jobs nobody has paid for yet. Returns false, with
 * those jobs marked refused, when the limit says no.
 */
export async function reserveUncached(
  jobs: Job[],
  options: VisionOptions,
): Promise<boolean> {
  const uncached = jobs.filter((job) => !job.cached);
  if (uncached.length === 0 || !options.reserveCalls) return true;
  if (await options.reserveCalls(uncached.length)) return true;
  for (const job of uncached) job.refused = true;
  return false;
}

let ocrQueue: Promise<unknown> = Promise.resolve();

/**
 * Each OCR call starts its own tesseract worker, so fallbacks run one at a
 * time: six at once during a provider outage would starve each other into
 * their timeouts.
 */
function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
  const run = ocrQueue.then(task, task);
  ocrQueue = run.catch(() => {});
  return run;
}

/**
 * Vision failures on a required scan (an outage, a truncated answer, a
 * refusal) fall back to local OCR, which gets the text but not figure
 * descriptions. Not tried after the deadline.
 */
async function readScannedPage(params: {
  apiKey: string;
  image: Buffer;
  mimeType: string;
  signal: AbortSignal;
}) {
  try {
    return await readWithVision({ ...params, task: "scannedPage" });
  } catch (error) {
    if (params.signal.aborted) throw error;
    logWarn("Vision model could not read a scanned page; using OCR", {
      error: errorMessage(error),
    });
    const text = await oneAtATime(() => {
      params.signal.throwIfAborted();
      return recognizeImageText(params.image, params.mimeType, {
        timeoutMs: OCR_FALLBACK_TIMEOUT_MS,
      });
    });
    return { text, costUsd: 0 };
  }
}
