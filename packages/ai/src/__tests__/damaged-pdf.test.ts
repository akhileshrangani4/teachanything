import { jest, describe, it, expect } from "@jest/globals";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * bitonal-scan.pdf has a bad cross-reference table, which pdf-parse's 2017
 * pdf.js refuses ("bad XRef entry") and the current pdf.js reads. Scanner
 * output often looks like this, so the whole path is pinned here: the text
 * fallback opens it, the vision step finds the scan, and OCR reads it.
 * Only OCR is mocked; the budget refuses, so no model is called.
 */
jest.setTimeout(30_000);

// A plain function: the jest config resets mock implementations between tests.
let ocrCalls = 0;
jest.unstable_mockModule("../image-ocr", () => ({
  recognizeImageText: async () => {
    ocrCalls++;
    return "Transcribed by OCR.";
  },
}));

const { extractPdfPages } = await import("../pdf-text");
const { createRAGService } = await import("../rag-service");

const damagedScan = readFileSync(
  fileURLToPath(new URL("./fixtures/pdf/bitonal-scan.pdf", import.meta.url)),
);

describe("a PDF pdf-parse cannot open", () => {
  it("is read with pdfjs-dist: one page, with no text layer", async () => {
    expect(await extractPdfPages(damagedScan)).toEqual([""]);
  });

  it("still reaches the vision step and gets its scanned page read", async () => {
    const { chunks } = await createRAGService().extractAndChunk(
      damagedScan,
      "application/pdf",
      { vision: { apiKey: "k", reserveCalls: async () => false } },
    );

    expect(chunks.map((chunk) => chunk.content).join(" ")).toContain(
      "Transcribed by OCR.",
    );
    expect(chunks[0]!.pageNumber).toBe(1);
    expect(ocrCalls).toBe(1);
  });

  it("reports pdf-parse's error when neither parser can open the file", async () => {
    await expect(
      extractPdfPages(Buffer.from("%PDF-1.4 not really a pdf")),
    ).rejects.toThrow();
  });
});
