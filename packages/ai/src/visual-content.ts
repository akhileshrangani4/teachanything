import { logWarn } from "@teachanything/logger";
import { VISION_MODEL } from "./models";
import { extractOfficeImages } from "./office-images";
import { openPdfPages, type PdfPages } from "./pdf-pages";
import type { VisionResult } from "./vision";
import {
  errorMessage,
  reserveUncached,
  runJobs,
  withCachedResults,
} from "./vision-jobs";

export type { VisionResult } from "./vision";

/**
 * Scanned pages are required content: if they cannot be read, the file fails
 * with a message saying why. Picture descriptions are extras: when they fail,
 * time out, or the budget says no, the file still finishes with its text.
 */

/** Vision calls per file, scanned pages first. */
export const MAX_VISION_CALLS_PER_FILE = 60;
/** Wall-clock budget for the whole step, leaving room for embedding within the job's 300 s. */
export const VISION_DEADLINE_MS = 120_000;
/** A page with fewer non-space characters than this has no real text layer. */
const MIN_PAGE_TEXT_CHARS = 25;
/** A text page needs pictures over at least this share of it to be worth describing. */
const MIN_FIGURE_COVERAGE = 0.1;

export interface VisionOptions {
  apiKey: string;
  deadlineMs?: number;
  /**
   * Ask the caller's spending limit for `count` calls. Resolves false when the
   * limit is reached; nothing is called then.
   */
  reserveCalls?: (count: number) => Promise<boolean>;
  onProgress?: (done: number, total: number) => void;
  /**
   * Results saved by an earlier attempt at the same file. A retry reuses them,
   * so it neither pays for nor counts against the limit for those calls again.
   */
  cache?: VisionCache;
  /**
   * False when the file already worked before (a reprocess): a scanned page
   * that cannot be read keeps its old text instead of failing a working file.
   * Defaults to true.
   */
  scansRequired?: boolean;
}

/** Keys are stable for one file: a page number or a picture's position. */
export interface VisionCache {
  get(key: string): Promise<VisionResult | null>;
  set(key: string, result: VisionResult): Promise<void>;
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
  scansRequired: boolean,
): Promise<{ scanned: number[]; figures: number[] }> {
  const scanned: number[] = [];
  const figures: number[] = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    if (signal.aborted) {
      if (scansRequired && !pages.slice(pageNumber - 1).every(hasText)) {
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
    const scansRequired = options.scansRequired ?? true;
    const found = await classifyPages(pdf, pages, signal, scansRequired);
    if (scansRequired && found.scanned.length > MAX_VISION_CALLS_PER_FILE) {
      throw new VisionLimitError(VISION_LIMIT_MESSAGES.tooManyScannedPages);
    }
    const scanned = found.scanned.slice(0, MAX_VISION_CALLS_PER_FILE);
    const described = found.figures.slice(
      0,
      MAX_VISION_CALLS_PER_FILE - scanned.length,
    );
    const pageNumbers = [...scanned, ...described];
    let skipped =
      found.scanned.length + found.figures.length - pageNumbers.length;
    if (pageNumbers.length === 0) {
      return { pages, figures: [], stats: emptyStats(skipped) };
    }

    const jobs = await withCachedResults(
      pageNumbers.map((pageNumber, index) => ({
        key: `page-${pageNumber}`,
        task: index < scanned.length ? "scannedPage" : "pageFigures",
        image: async () => ({
          data: await pdf.renderJpeg(pageNumber),
          mimeType: "image/jpeg",
        }),
      })),
      options,
    );
    const isFunded = await reserveUncached(jobs, options);
    const hasRefusedScan = jobs
      .slice(0, scanned.length)
      .some((job) => job.refused);
    if (!isFunded && scansRequired && hasRefusedScan) {
      throw new VisionLimitError(VISION_LIMIT_MESSAGES.dailyLimit);
    }

    const { outcomes, costUsd } = await runJobs(jobs, options, signal);

    const scanOutcomes = outcomes.slice(0, scanned.length);
    const failedScans = scanOutcomes.flatMap((outcome) =>
      outcome.ok ? [] : [outcome.error],
    );
    if (scansRequired && failedScans.length > 0) {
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
    pageNumbers.forEach((pageNumber, index) => {
      const outcome = outcomes[index]!;
      if (!outcome.ok) {
        skipped++;
        logWarn("Could not read a page for the vision step", {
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
        scannedPages: scanOutcomes.filter((outcome) => outcome.ok).length,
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

  const jobs = await withCachedResults(
    images.map((image, index) => ({
      key: `image-${index + 1}`,
      task: "embeddedImage",
      image: async () => image,
    })),
    options,
  );
  await reserveUncached(jobs, options);
  const { outcomes, costUsd } = await runJobs(
    jobs,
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
