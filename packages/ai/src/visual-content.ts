import { logWarn } from "@teachanything/logger";
import { recognizeImageText } from "./image-ocr";
import { VISION_MODEL } from "./models";
import { extractOfficeImages } from "./office-images";
import { openPdfPages, type PdfPages } from "./pdf-pages";
import { readWithVision, type VisionTask } from "./vision";

/**
 * Scanned pages are required content: if they cannot be read, the file fails
 * with a message saying why. Picture descriptions are extras: when they fail,
 * time out, or the budget says no, the file still finishes with its text.
 */

/** Vision calls per file, scanned pages first. */
export const MAX_VISION_CALLS_PER_FILE = 60;
const CONCURRENCY = 6;
/** Wall-clock budget for the whole step, leaving room for embedding within the job's 300 s. */
export const VISION_DEADLINE_MS = 120_000;
/** A page with fewer non-space characters than this has no real text layer. */
const MIN_PAGE_TEXT_CHARS = 25;
/** A text page needs pictures over at least this share of it to be worth describing. */
const MIN_FIGURE_COVERAGE = 0.1;
const OCR_FALLBACK_TIMEOUT_MS = 30_000;

export interface VisionOptions {
  apiKey: string;
  deadlineMs?: number;
  /**
   * Ask the caller's spending limit for `count` calls. Resolves false when the
   * limit is reached; nothing is called then.
   */
  reserveCalls?: (count: number) => Promise<boolean>;
  onProgress?: (done: number, total: number) => void;
}

export interface VisualStats {
  model: string;
  scannedPages: number;
  figures: number;
  /** Pictures found but not described (failed, over a cap, or over budget). */
  skipped: number;
  costUsd: number;
}

/**
 * A failure the file owner has to act on (split the file, wait for tomorrow's
 * limit). Retrying the job would fail the same way and pay again, so the
 * pipeline marks the file failed without retrying.
 */
export class VisionLimitError extends Error {
  override name = "VisionLimitError";
}

/**
 * The owner-facing messages of `VisionLimitError`. Fixed sentences on purpose:
 * the web app stores them and translates them by exact match against its
 * `files.errors` catalog, so keep the two in sync.
 */
export const VISION_LIMIT_MESSAGES = {
  tooManyScannedPages: `This PDF has more scanned pages than can be read in one file (up to ${MAX_VISION_CALLS_PER_FILE}). Split it into smaller PDFs and upload them separately.`,
  dailyLimit:
    "Today's limit for reading scanned pages has been reached. Try uploading this file again tomorrow.",
  tooSlow:
    "Reading the scanned pages of this PDF took too long. Split it into smaller PDFs and upload them separately.",
} as const;

interface Job {
  task: VisionTask;
  image: () => Promise<{ data: Buffer; mimeType: string }>;
}

type Outcome = { ok: true; text: string } | { ok: false; error: unknown };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runJobs(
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
      try {
        signal.throwIfAborted();
        const { data, mimeType } = await jobs[index]!.image();
        const read = { apiKey: options.apiKey, image: data, mimeType, signal };
        const result =
          jobs[index]!.task === "scannedPage"
            ? await readScannedPage(read)
            : await readWithVision({ ...read, task: jobs[index]!.task });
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

function deadlineSignal(options: VisionOptions): AbortSignal {
  return AbortSignal.timeout(options.deadlineMs ?? VISION_DEADLINE_MS);
}

function emptyStats(skipped = 0): VisualStats {
  return {
    model: VISION_MODEL,
    scannedPages: 0,
    figures: 0,
    skipped,
    costUsd: 0,
  };
}

function hasText(page: string): boolean {
  return page.replace(/\s/g, "").length >= MIN_PAGE_TEXT_CHARS;
}

/**
 * Shares the step's deadline: a long textbook can take a while to inspect,
 * and running out of time only matters if scans were still unchecked.
 */
async function classifyPages(
  pdf: PdfPages,
  pages: string[],
  signal: AbortSignal,
): Promise<{ scanned: number[]; figures: number[] }> {
  const scanned: number[] = [];
  const figures: number[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    if (signal.aborted) {
      if (!pages.slice(pageNumber - 1).every(hasText)) {
        throw new VisionLimitError(VISION_LIMIT_MESSAGES.tooSlow);
      }
      break;
    }
    const coverage = await pdf.pictureCoverage(pageNumber);
    if (!hasText(pages[pageNumber - 1] ?? "")) {
      if (coverage > 0) scanned.push(pageNumber);
    } else if (coverage >= MIN_FIGURE_COVERAGE) {
      figures.push(pageNumber);
    }
  }
  return { scanned, figures };
}

/**
 * Fill in scanned pages and describe figures in a PDF.
 *
 * `pages` is the sanitized text of each page from the text layer. Returns the
 * pages with scanned ones replaced by their transcription, plus one figure
 * description per page that has pictures.
 */
export async function readPdfVisuals(
  buffer: Buffer,
  pages: string[],
  options: VisionOptions,
): Promise<{
  pages: string[];
  figures: Array<{ pageNumber: number; text: string }>;
  stats: VisualStats;
}> {
  let pdf: PdfPages;
  try {
    pdf = await openPdfPages(buffer);
  } catch (error) {
    // The text layer came through pdf-parse, so keep it. A file with nothing
    // in it fails downstream as "no readable text".
    logWarn("Could not open PDF for the vision step", {
      error: errorMessage(error),
    });
    return { pages, figures: [], stats: emptyStats() };
  }

  try {
    const signal = deadlineSignal(options);
    const { scanned, figures: figurePages } = await classifyPages(
      pdf,
      pages,
      signal,
    );
    if (scanned.length > MAX_VISION_CALLS_PER_FILE) {
      throw new VisionLimitError(VISION_LIMIT_MESSAGES.tooManyScannedPages);
    }
    const described = figurePages.slice(
      0,
      MAX_VISION_CALLS_PER_FILE - scanned.length,
    );
    const pageNumbers = [...scanned, ...described];
    if (pageNumbers.length === 0) {
      return { pages, figures: [], stats: emptyStats() };
    }
    if (
      options.reserveCalls &&
      !(await options.reserveCalls(pageNumbers.length))
    ) {
      if (scanned.length > 0) {
        throw new VisionLimitError(VISION_LIMIT_MESSAGES.dailyLimit);
      }
      return { pages, figures: [], stats: emptyStats(figurePages.length) };
    }

    const { outcomes, costUsd } = await runJobs(
      pageNumbers.map((pageNumber, index) => ({
        task: index < scanned.length ? "scannedPage" : "pageFigures",
        image: async () => ({
          data: await pdf.renderJpeg(pageNumber),
          mimeType: "image/jpeg",
        }),
      })),
      options,
      signal,
    );

    const scanOutcomes = outcomes.slice(0, scanned.length);
    const failedScans = scanOutcomes.flatMap((outcome) =>
      outcome.ok ? [] : [outcome.error],
    );
    if (failedScans.length > 0) {
      // Out of time after real progress means the file is too big to finish.
      // Out of time with nothing read is more likely an outage: retryable.
      if (signal.aborted && scanOutcomes.some((outcome) => outcome.ok)) {
        throw new VisionLimitError(VISION_LIMIT_MESSAGES.tooSlow);
      }
      logWarn("Scanned pages could not be read", {
        failed: failedScans.length,
        error: errorMessage(failedScans[0]),
      });
      throw new Error(
        `Could not read ${failedScans.length} scanned page(s) of this PDF`,
      );
    }

    const filled = [...pages];
    const figures: Array<{ pageNumber: number; text: string }> = [];
    let skipped = figurePages.length - described.length;
    pageNumbers.forEach((pageNumber, index) => {
      const outcome = outcomes[index]!;
      if (!outcome.ok) {
        skipped++;
        logWarn("Picture description failed", {
          pageNumber,
          error: errorMessage(outcome.error),
        });
      } else if (index < scanned.length) {
        filled[pageNumber - 1] = outcome.text;
      } else if (outcome.text) {
        figures.push({ pageNumber, text: outcome.text });
      }
    });

    return {
      pages: filled,
      figures,
      stats: {
        model: VISION_MODEL,
        scannedPages: scanned.length,
        figures: figures.length,
        skipped,
        costUsd,
      },
    };
  } finally {
    await pdf.destroy();
  }
}

/** Describe the pictures in a Word or PowerPoint file. Never fails the file. */
export async function readOfficeVisuals(
  buffer: Buffer,
  mimeType: string,
  options: VisionOptions,
): Promise<{
  figures: Array<{ location: string; text: string }>;
  stats: VisualStats;
}> {
  let images: ReturnType<typeof extractOfficeImages>;
  try {
    images = extractOfficeImages(buffer, mimeType, MAX_VISION_CALLS_PER_FILE);
  } catch (error) {
    logWarn("Could not read the pictures in an Office file", {
      error: errorMessage(error),
    });
    return { figures: [], stats: emptyStats() };
  }
  if (images.length === 0) return { figures: [], stats: emptyStats() };
  if (options.reserveCalls && !(await options.reserveCalls(images.length))) {
    return { figures: [], stats: emptyStats(images.length) };
  }

  const { outcomes, costUsd } = await runJobs(
    images.map((image) => ({
      task: "embeddedImage",
      image: async () => image,
    })),
    options,
    deadlineSignal(options),
  );

  const figures: Array<{ location: string; text: string }> = [];
  let skipped = 0;
  outcomes.forEach((outcome, index) => {
    if (!outcome.ok) {
      skipped++;
      logWarn("Picture description failed", {
        location: images[index]!.location,
        error: errorMessage(outcome.error),
      });
    } else if (outcome.text) {
      figures.push({ location: images[index]!.location, text: outcome.text });
    }
  });

  return {
    figures,
    stats: {
      model: VISION_MODEL,
      scannedPages: 0,
      figures: figures.length,
      skipped,
      costUsd,
    },
  };
}
