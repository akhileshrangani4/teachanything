import type { PageCoverage } from "./pdf-pages";

/**
 * Which pages of a PDF the vision step reads, from each page's text layer and
 * how much of it pictures cover.
 */

/** A page with fewer non-space characters than this has no real text layer. */
const MIN_PAGE_TEXT_CHARS = 25;
/** A page with no text needs pictures over this share of it to be a scan, not a blank page with a logo. */
const MIN_SCAN_COVERAGE = 0.02;
/**
 * A picture covering this much of a page is the page itself: a scan, or a
 * slide's full-page background.
 */
const FULL_PAGE_PICTURE_SHARE = 0.8;
/**
 * Under a full-page picture, a text layer shorter than this may be a stamp (a
 * library or copyright notice) on a scan, or a slide's title on its
 * background. Either way the page is transcribed when the caps allow, but it
 * never fails a file: it already has its text layer to fall back on.
 */
const MAX_STAMP_TEXT_CHARS = 200;
/** A text page needs pictures over at least this share of it to be worth describing. */
const MIN_FIGURE_COVERAGE = 0.1;

function textLength(page: string): number {
  return page.replace(/\s/g, "").length;
}

export function hasText(page: string): boolean {
  return textLength(page) >= MIN_PAGE_TEXT_CHARS;
}

/**
 * What a page needs from the vision model. A searchable scan (an OCR text
 * layer over the picture) and a slide on a full-page background already have
 * their text, and the background is not a figure: only pictures on top of it
 * are worth describing.
 */
export function pageTask(
  text: string,
  coverage: PageCoverage,
): "scannedPage" | "maybeScanned" | "pageFigures" | null {
  const length = textLength(text);
  const isFullPage = coverage.largest >= FULL_PAGE_PICTURE_SHARE;
  if (length < MIN_PAGE_TEXT_CHARS) {
    return coverage.total >= MIN_SCAN_COVERAGE ? "scannedPage" : null;
  }
  if (isFullPage && length < MAX_STAMP_TEXT_CHARS) return "maybeScanned";
  const figures = isFullPage
    ? coverage.total - coverage.largest
    : coverage.total;
  return figures >= MIN_FIGURE_COVERAGE ? "pageFigures" : null;
}
