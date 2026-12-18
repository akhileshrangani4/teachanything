import { jest, describe, it, expect, beforeEach } from "@jest/globals";

/**
 * How the vision step's output becomes chunks: scans as ordinary page text,
 * pictures as their own labelled chunks next to their page.
 */

const stats = {
  model: "m",
  scannedPages: 1,
  figures: 1,
  skipped: 0,
  costUsd: 0.004,
};
const readPdfVisuals = jest.fn<
  (
    buffer: Buffer,
    pages: string[],
  ) => Promise<{
    pages: string[];
    figures: Array<{ pageNumber: number; text: string }>;
    stats: typeof stats;
  }>
>();
const readOfficeVisuals = jest.fn<
  () => Promise<{
    figures: Array<{ location: string; text: string }>;
    stats: typeof stats;
  }>
>();

let pageTexts: string[] = [];
let wordText = "Week 4 notes";
jest.unstable_mockModule("../visual-content", () => ({
  readPdfVisuals,
  readOfficeVisuals,
}));
jest.unstable_mockModule("../pdf-text", () => ({
  extractPdfPages: async () => pageTexts,
}));
jest.unstable_mockModule("mammoth", () => ({
  extractRawText: async () => ({ value: wordText }),
}));

const { RAGService } = await import("../rag-service");
const service = new RAGService();
const vision = { vision: { apiKey: "k" } };
const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
// The file signature check wants a ZIP header on a .docx.
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);

describe("extractAndChunk with the vision step", () => {
  beforeEach(() => {
    readPdfVisuals.mockReset();
    readOfficeVisuals.mockReset();
    wordText = "Week 4 notes";
  });

  it("chunks scans as page text and figures as labelled chunks on their page", async () => {
    pageTexts = ["", "Page two text.", "Page three text."];
    readPdfVisuals.mockResolvedValue({
      pages: ["Scanned page one.", "Page two text.", "Page three text."],
      figures: [{ pageNumber: 2, text: "Figure: a labelled cell diagram." }],
      stats,
    });

    const result = await service.extractAndChunk(
      Buffer.from("%PDF-1.7"),
      "application/pdf",
      vision,
    );

    expect(result.chunks).toEqual([
      { content: "Scanned page one.", pageNumber: 1 },
      { content: "Page two text.", pageNumber: 2 },
      {
        content:
          "[Figure description, page 2]\nFigure: a labelled cell diagram.",
        pageNumber: 2,
      },
      { content: "Page three text.", pageNumber: 3 },
    ]);
    expect(result.visual).toBe(stats);
  });

  it("indexes a PDF whose only content is a picture", async () => {
    pageTexts = [""];
    readPdfVisuals.mockResolvedValue({
      pages: [""],
      figures: [{ pageNumber: 1, text: "Figure: a map." }],
      stats,
    });

    const { chunks } = await service.extractAndChunk(
      Buffer.from("%PDF-1.7"),
      "application/pdf",
      vision,
    );

    expect(chunks).toEqual([
      {
        content: "[Figure description, page 1]\nFigure: a map.",
        pageNumber: 1,
      },
    ]);
  });

  it("skips the vision step when it is not asked for", async () => {
    pageTexts = ["Text."];

    const result = await service.extractAndChunk(
      Buffer.from("%PDF-1.7"),
      "application/pdf",
    );

    expect(readPdfVisuals).not.toHaveBeenCalled();
    expect(result).toEqual({ chunks: [{ content: "Text.", pageNumber: 1 }] });
  });

  it("appends Office picture descriptions after the document text", async () => {
    readOfficeVisuals.mockResolvedValue({
      figures: [{ location: "image 1", text: "Figure: architecture." }],
      stats,
    });

    const { chunks } = await service.extractAndChunk(zip, DOCX, vision);

    expect(chunks).toEqual([
      { content: "Week 4 notes" },
      { content: "[Figure description, image 1]\nFigure: architecture." },
    ]);
  });

  it("indexes a Word document that is only pictures", async () => {
    wordText = "";
    readOfficeVisuals.mockResolvedValue({
      figures: [{ location: "image 1", text: "Figure: a food web." }],
      stats,
    });

    const { chunks } = await service.extractAndChunk(zip, DOCX, vision);

    expect(chunks).toEqual([
      { content: "[Figure description, image 1]\nFigure: a food web." },
    ]);
  });

  it("still fails a Word document with no text and no usable pictures", async () => {
    wordText = "";
    readOfficeVisuals.mockResolvedValue({ figures: [], stats });

    await expect(service.extractAndChunk(zip, DOCX, vision)).rejects.toThrow(
      "Word document contains no readable text content",
    );
  });

  it("does not run the vision step on plain text files", async () => {
    await service.extractAndChunk(Buffer.from("notes"), "text/plain", vision);

    expect(readOfficeVisuals).not.toHaveBeenCalled();
  });
});
