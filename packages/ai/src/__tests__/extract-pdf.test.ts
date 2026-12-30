import { jest, describe, it, expect, beforeEach } from "@jest/globals";

/**
 * Mock the IMPLEMENTATION subpath, not the package root.
 *
 * pdf-parse@1.1.1's index.js runs `!module.parent` debug code at import time,
 * which under ESM tries to read a fixture relative to the process CWD and
 * throws ENOENT before touching the upload. `extractPdfPages` imports
 * `pdf-parse/lib/pdf-parse.js` to skip it. Because this mock is keyed to that
 * exact specifier, a revert to `import("pdf-parse")` makes these tests load the
 * real (crashing) module rather than passing quietly.
 *
 * The fake parser behaves like the real one: it renders each page through the
 * `pagerender` hook, in page order, and swallows a page that fails.
 */
type FakePage = { text?: string; fails?: boolean };
type PageRender = (page: {
  pageNumber: number;
  getTextContent: () => Promise<{
    items: Array<{ str: string; transform: number[] }>;
  }>;
}) => Promise<string>;

let pages: FakePage[] = [];
let parseError: Error | null = null;
const fakeParse = async (
  _buffer: Buffer,
  options: { pagerender: PageRender },
) => {
  if (parseError) throw parseError;
  for (const [index, page] of pages.entries()) {
    await options
      .pagerender({
        pageNumber: index + 1,
        getTextContent: async () => {
          if (page.fails) throw new Error("bad page");
          // One item per line, each on its own baseline.
          return {
            items: (page.text ?? "").split("\n").map((str, line) => ({
              str,
              transform: [1, 0, 0, 1, 0, 700 - line * 12],
            })),
          };
        },
      })
      .catch(() => "");
  }
  return { numpages: pages.length, text: "" };
};
const mockPdfParse = jest.fn(fakeParse);

jest.unstable_mockModule("pdf-parse/lib/pdf-parse.js", () => ({
  default: mockPdfParse,
}));

const { RAGService } = await import("../rag-service");

const service = new RAGService();
const pdf = (body = "body") => Buffer.from(`%PDF-1.7\n${body}`);
const extract = (buffer: Buffer) =>
  service.extractContent(buffer, "application/pdf");

describe("RAGService PDF extraction", () => {
  beforeEach(() => {
    // The jest config resets mock implementations between tests.
    mockPdfParse.mockReset().mockImplementation(fakeParse);
    pages = [];
    parseError = null;
  });

  it("parses through the implementation subpath", async () => {
    pages = [{ text: "Photosynthesis converts light." }];

    await expect(extract(pdf())).resolves.toBe(
      "Photosynthesis converts light.",
    );
    expect(mockPdfParse).toHaveBeenCalledTimes(1);
    expect(Buffer.isBuffer(mockPdfParse.mock.calls[0]![0])).toBe(true);
  });

  it("separates pages with form feeds so chunks get page numbers", async () => {
    pages = [{ text: "page one" }, { text: "page two\nsecond line" }];

    await expect(extract(pdf())).resolves.toBe(
      "page one\fpage two\nsecond line",
    );
  });

  it("keeps a failed or empty page's slot so later pages keep their numbers", async () => {
    pages = [{ text: "" }, { fails: true }, { text: "page three" }];

    await expect(extract(pdf())).resolves.toBe("\f\fpage three");
    const { chunks } = await service.extractAndChunk(pdf(), "application/pdf");
    expect(chunks).toEqual([{ content: "page three", pageNumber: 3 }]);
  });

  it("rejects an empty upload before reaching the parser", async () => {
    await expect(extract(Buffer.alloc(0))).rejects.toThrow("Empty file");
    expect(mockPdfParse).not.toHaveBeenCalled();
  });

  it("rejects a non-PDF renamed .pdf before reaching the parser", async () => {
    await expect(extract(Buffer.from("This is a text file"))).rejects.toThrow(
      "Invalid PDF file",
    );
    expect(mockPdfParse).not.toHaveBeenCalled();
  });

  it("wraps a parser failure in the message the sanitizer keys on", async () => {
    // `sanitizeProcessingError` matches this wrapper text rather than pdf.js's
    // own vocabulary, which shifts between versions.
    parseError = new Error("bad XRef entry");

    await expect(extract(pdf())).rejects.toThrow(
      "Failed to extract PDF content: bad XRef entry",
    );
  });

  it("surfaces an encrypted PDF as a password failure", async () => {
    parseError = new Error("No password given");

    await expect(extract(pdf())).rejects.toThrow("No password given");
  });

  it("reports a PDF with no text layer as having no readable text", async () => {
    pages = [{ text: "  " }, { text: "" }];

    await expect(extract(pdf())).rejects.toThrow(
      "PDF contains no readable text content",
    );
    await expect(
      service.extractAndChunk(pdf(), "application/pdf"),
    ).rejects.toThrow("PDF contains no readable text content");
  });
});
