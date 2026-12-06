/**
 * Text extraction for PDFs, one string per page.
 *
 * pdf-parse joins pages with "\n\n" and never emits a page break, so its
 * combined `text` cannot be split back into pages. This collects each page's
 * text through the `pagerender` hook instead, keyed by page number, which keeps
 * page N's text at index N-1 even when a page fails to parse (pdf-parse
 * swallows that error and moves on; the slot stays "").
 */

interface PdfParsePage {
  pageNumber: number;
  getTextContent(options: {
    normalizeWhitespace: boolean;
    disableCombineTextItems: boolean;
  }): Promise<{ items: Array<{ str: string; transform: number[] }> }>;
}

/**
 * pdf-parse's own `render_page`: items on the same baseline are joined, a new
 * baseline starts a new line. Kept identical so page text reads the same as it
 * did when pdf-parse produced it.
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
  if (buffer.length === 0) {
    throw new Error("Empty buffer: cannot extract PDF from empty buffer");
  }
  const header = buffer.subarray(0, 4).toString();
  if (header !== "%PDF") {
    throw new Error(`Invalid PDF format: expected PDF header, got "${header}"`);
  }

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
  } as Parameters<typeof pdfParse>[1]);

  return Array.from(
    { length: data.numpages },
    (_, index) => pages.get(index + 1) ?? "",
  );
}
