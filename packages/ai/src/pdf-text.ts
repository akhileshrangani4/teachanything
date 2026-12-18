/**
 * Text extraction for PDFs, one string per page.
 *
 * pdf-parse joins pages with "\n\n" and never emits a page break, so its
 * combined `text` cannot be split back into pages. This collects each page's
 * text through the `pagerender` hook instead, keyed by page number, which keeps
 * page N's text at index N-1 even when a page fails to parse (pdf-parse
 * swallows that error and moves on; the slot stays "").
 *
 * pdf-parse bundles a 2017 pdf.js, which gives up on structural damage that
 * scanner output often has (a bad cross-reference table). When it cannot open
 * a file, the current pdf.js (pdfjs-dist, already used for the vision step)
 * reads the text instead, so a damaged scan still reaches the vision step.
 */
import { logWarn } from "@teachanything/logger";
import { openPdfDocument } from "./pdf-pages";

interface PdfParsePage {
  pageNumber: number;
  getTextContent(options: {
    normalizeWhitespace: boolean;
    disableCombineTextItems: boolean;
  }): Promise<{ items: Array<{ str: string; transform: number[] }> }>;
}

/**
 * Mirrors pdf-parse's default `render_page`, so page text reads the same as
 * it did before: items on one baseline are joined, a new baseline is a new line.
 */
async function renderPageText(page: PdfParsePage): Promise<string> {
  const content = await page.getTextContent({
    normalizeWhitespace: false,
    disableCombineTextItems: false,
  });
  let lastY: number | undefined;
  let text = "";
  for (const item of content.items) {
    const y = item.transform[5];
    text += lastY === y || lastY === undefined ? item.str : `\n${item.str}`;
    lastY = y;
  }
  return text;
}

/**
 * Return the raw (unsanitized) text of every page, in page order. A page with
 * no text layer, such as a scan, is an empty string.
 */
export async function extractPdfPages(buffer: Buffer): Promise<string[]> {
  checkPdfHeader(buffer);
  try {
    return await extractWithPdfParse(buffer);
  } catch (error) {
    try {
      const pages = await extractWithPdfjs(buffer);
      logWarn("pdf-parse could not open a PDF; read it with pdfjs-dist", {
        error: error instanceof Error ? error.message : String(error),
      });
      return pages;
    } catch {
      // Report pdf-parse's error: the one the error messages are written for
      // (a password-protected file, for example).
      throw error;
    }
  }
}

async function extractWithPdfjs(buffer: Buffer): Promise<string[]> {
  const doc = await openPdfDocument(buffer);
  try {
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber++) {
      const page = await doc.getPage(pageNumber);
      pages.push(await renderPageText(page as unknown as PdfParsePage));
    }
    return pages;
  } finally {
    await doc.destroy();
  }
}

function checkPdfHeader(buffer: Buffer): void {
  if (buffer.length === 0) {
    throw new Error("Empty buffer: cannot extract PDF from empty buffer");
  }
  const header = buffer.subarray(0, 4).toString();
  if (header !== "%PDF") {
    throw new Error(`Invalid PDF format: expected PDF header, got "${header}"`);
  }
}

async function extractWithPdfParse(buffer: Buffer): Promise<string[]> {
  // Import the implementation module directly, NOT the package root.
  //
  // pdf-parse@1.1.1's index.js runs `let isDebugMode = !module.parent` at
  // module scope. Under ESM there is no `module.parent`, so debug mode switches
  // itself on and synchronously reads './test/data/05-versions-space.pdf'
  // relative to the PROCESS CWD. In the standalone build that file never
  // exists, so the import throws ENOENT and every PDF fails. `lib/pdf-parse.js`
  // is the parser index.js re-exports, so importing it skips the debug block.
  // There is a regression test that loads this exact specifier.
  const pdfParse = (await import("pdf-parse/lib/pdf-parse.js")).default;

  const pages = new Map<number, string>();
  const data = await pdfParse(buffer, {
    pagerender: async (page: PdfParsePage) => {
      const text = await renderPageText(page);
      pages.set(page.pageNumber, text);
      return text;
    },
  });

  return Array.from(
    { length: data.numpages },
    (_, index) => pages.get(index + 1) ?? "",
  );
}
