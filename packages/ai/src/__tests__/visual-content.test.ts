import { jest, describe, it, expect, beforeEach } from "@jest/globals";

/**
 * The vision step's decisions, with the model, the PDF engine and OCR mocked:
 * which pages are scans and which have figures, what fails a file and what
 * only skips a picture, and the caps on calls, budget and time.
 */

type Task = "scannedPage" | "pageFigures" | "embeddedImage";
type VisionArgs = { task: Task; image: Buffer; signal?: AbortSignal };
const readWithVision =
  jest.fn<(args: VisionArgs) => Promise<{ text: string; costUsd: number }>>();
const recognizeImageText = jest.fn<(image: Buffer) => Promise<string>>();
const extractOfficeImages =
  jest.fn<() => Array<{ data: Buffer; mimeType: string; location: string }>>();

/** Per page: a number is one picture that big; an object is the full coverage. */
let coverage: Array<number | { total: number; largest: number }> = [];
let openError: Error | null = null;
const destroy = jest.fn(async () => {});

jest.unstable_mockModule("../vision", () => ({ readWithVision }));
jest.unstable_mockModule("../image-ocr", () => ({ recognizeImageText }));
jest.unstable_mockModule("../office-images", () => ({ extractOfficeImages }));
jest.unstable_mockModule("../pdf-pages", () => ({
  openPdfPages: async () => {
    if (openError) throw openError;
    return {
      numPages: coverage.length,
      pictureCoverage: async (n: number) => {
        const c = coverage[n - 1]!;
        return typeof c === "number" ? { total: c, largest: c } : c;
      },
      // The "image" of page n is the page number, so mocks can tell pages apart.
      renderJpeg: async (n: number) => Buffer.from(String(n)),
      destroy,
    };
  },
}));

const {
  pageTask,
  MAX_OCR_FALLBACK_PAGES,
  readPdfVisuals,
  readOfficeVisuals,
  VisionLimitError,
  VISION_LIMIT_MESSAGES,
  MAX_VISION_CALLS_PER_FILE,
} = await import("../visual-content");

const TEXT = "This page has a real text layer with plenty of words on it.";
const pdf = Buffer.from("%PDF");
const page = (args: VisionArgs) => Number(args.image.toString());

/** Answers like the model: transcribes scans, describes figures. */
function modelAnswers() {
  readWithVision.mockImplementation(async (args) => ({
    text:
      args.task === "scannedPage"
        ? `transcribed page ${page(args)}`
        : `Figure: diagram on page ${page(args)}`,
    costUsd: 0.002,
  }));
}

describe("pageTask", () => {
  const STAMP = "Copyright 1987, reproduced by the University Library.";
  const picture = (total: number, largest = total) => ({ total, largest });

  it.each([
    ["a blank page", "", picture(0), null],
    ["a page that is only a picture", "", picture(1), "scannedPage"],
    ["a blank page with a small logo", "", picture(0.01), null],
    ["a scan with a stamped notice on it", STAMP, picture(1), "maybeScanned"],
    [
      "a slide of a few words on a background (read like a scan)",
      "Week 3: Kinship",
      picture(1),
      "scannedPage",
    ],
    [
      "a slide with a short title on a background",
      "Week 3: Kinship, Marriage and the Family",
      picture(1),
      "maybeScanned",
    ],
    ["a scan in strips", "", picture(1, 0.02), "scannedPage"],
    ["a text page with a figure", TEXT.repeat(5), picture(0.3), "pageFigures"],
    ["a text page with a logo", TEXT.repeat(5), picture(0.03), null],
    ["a searchable scan", TEXT.repeat(5), picture(1), null],
    [
      "a slide with a chart on a full-page background",
      TEXT.repeat(5),
      picture(1, 0.85),
      "pageFigures",
    ],
  ] as const)("%s: %s", (_name, text, coverage, task) => {
    expect(pageTask(text, coverage)).toBe(task);
  });
});

describe("readPdfVisuals", () => {
  beforeEach(() => {
    readWithVision.mockReset();
    recognizeImageText.mockReset();
    destroy.mockClear();
    openError = null;
    modelAnswers();
  });

  it("transcribes scans, describes figures, and leaves plain pages alone", async () => {
    coverage = [1, 0.5, 0, 0, 0.05];
    const pages = ["", TEXT, TEXT, "", TEXT];

    const result = await readPdfVisuals(pdf, pages, { apiKey: "k" });

    expect(result.pages).toEqual(["transcribed page 1", TEXT, TEXT, "", TEXT]);
    expect(result.figures).toEqual([
      { pageNumber: 2, text: "Figure: diagram on page 2" },
    ]);
    expect(result.stats).toMatchObject({
      scannedPages: 1,
      figures: 1,
      skipped: 0,
    });
    expect(result.stats.costUsd).toBeCloseTo(0.004);
    expect(destroy).toHaveBeenCalled();
  });

  it("makes no calls for a text-only PDF", async () => {
    coverage = [0, 0];

    const result = await readPdfVisuals(pdf, [TEXT, TEXT], { apiKey: "k" });

    expect(readWithVision).not.toHaveBeenCalled();
    expect(result.stats).toMatchObject({ scannedPages: 0, figures: 0 });
  });

  it("refuses a scan longer than the per-file cap before calling anything", async () => {
    const pages = MAX_VISION_CALLS_PER_FILE + 1;
    coverage = new Array(pages).fill(1);

    await expect(
      readPdfVisuals(pdf, new Array(pages).fill(""), { apiKey: "k" }),
    ).rejects.toThrow(
      new VisionLimitError(VISION_LIMIT_MESSAGES.tooManyScannedPages),
    );
    expect(readWithVision).not.toHaveBeenCalled();
  });

  it("describes figures only up to the cap, scans first", async () => {
    const figurePages = MAX_VISION_CALLS_PER_FILE;
    coverage = [1, ...new Array(figurePages).fill(0.5)];
    const pages = ["", ...new Array(figurePages).fill(TEXT)];

    const result = await readPdfVisuals(pdf, pages, { apiKey: "k" });

    expect(readWithVision).toHaveBeenCalledTimes(MAX_VISION_CALLS_PER_FILE);
    expect(result.stats).toMatchObject({
      scannedPages: 1,
      figures: MAX_VISION_CALLS_PER_FILE - 1,
      skipped: 1,
    });
  });

  it("asks the budget once for every call", async () => {
    coverage = [1, 0.5];
    const reserveCalls = jest.fn(async () => true);

    await readPdfVisuals(pdf, ["", TEXT], { apiKey: "k", reserveCalls });

    expect(reserveCalls).toHaveBeenCalledWith(2);
  });

  it("reads a scan with OCR, at no cost, when the budget is spent", async () => {
    coverage = [1];
    recognizeImageText.mockResolvedValue("ocr text");

    const result = await readPdfVisuals(pdf, [""], {
      apiKey: "k",
      reserveCalls: async () => false,
    });

    expect(result.pages).toEqual(["ocr text"]);
    expect(result.stats).toMatchObject({ scannedPages: 1, costUsd: 0 });
    expect(readWithVision).not.toHaveBeenCalled();
  });

  it("uses OCR for scans and skips figures when the budget cannot be checked", async () => {
    coverage = [1, 0.5];
    recognizeImageText.mockResolvedValue("ocr text");

    const result = await readPdfVisuals(pdf, ["", TEXT], {
      apiKey: "k",
      reserveCalls: async () => {
        throw new Error("Upstash 503");
      },
    });

    expect(result.pages).toEqual(["ocr text", TEXT]);
    expect(result.stats).toMatchObject({ figures: 0, skipped: 1 });
    expect(readWithVision).not.toHaveBeenCalled();
  });

  it("waits for tomorrow's budget when OCR could not read all the refused scans in time", async () => {
    coverage = new Array(MAX_OCR_FALLBACK_PAGES + 1).fill(1);

    await expect(
      readPdfVisuals(
        pdf,
        coverage.map(() => ""),
        {
          apiKey: "k",
          reserveCalls: async () => false,
        },
      ),
    ).rejects.toThrow(new VisionLimitError(VISION_LIMIT_MESSAGES.dailyLimit));
    expect(recognizeImageText).not.toHaveBeenCalled();
  });

  it("fails rather than drop a scan's text when the budget is spent and OCR fails", async () => {
    coverage = [1];
    recognizeImageText.mockRejectedValue(new Error("ocr down"));

    await expect(
      readPdfVisuals(pdf, [""], {
        apiKey: "k",
        reserveCalls: async () => false,
      }),
    ).rejects.toThrow("Could not read 1 scanned page(s) of this PDF");
  });

  it("skips figures, but keeps the text, when the budget is spent", async () => {
    coverage = [0.5];

    const result = await readPdfVisuals(pdf, [TEXT], {
      apiKey: "k",
      reserveCalls: async () => false,
    });

    expect(result.pages).toEqual([TEXT]);
    expect(result.stats).toMatchObject({ figures: 0, skipped: 1 });
    expect(readWithVision).not.toHaveBeenCalled();
  });

  /** An in-memory stand-in for the Redis cache the web app passes in. */
  function memoryCache() {
    const saved = new Map<string, { text: string; costUsd: number }>();
    return {
      saved,
      get: async (key: string) => saved.get(key) ?? null,
      set: async (key: string, result: { text: string; costUsd: number }) => {
        saved.set(key, result);
      },
    };
  }

  it("lets a retry reuse what the first attempt read, without paying or reserving again", async () => {
    coverage = [1, 0.5];
    const cache = memoryCache();
    const first = await readPdfVisuals(pdf, ["", TEXT], { apiKey: "k", cache });
    readWithVision.mockClear();
    const reserveCalls = jest.fn(async (_count: number) => true);

    const retry = await readPdfVisuals(pdf, ["", TEXT], {
      apiKey: "k",
      cache,
      reserveCalls,
    });

    expect(retry.pages).toEqual(first.pages);
    expect(retry.figures).toEqual(first.figures);
    expect(readWithVision).not.toHaveBeenCalled();
    expect(reserveCalls).not.toHaveBeenCalled();
  });

  it("reserves only the pages an earlier attempt did not read", async () => {
    coverage = [1, 1];
    const cache = memoryCache();
    cache.saved.set("page-1", { text: "saved page 1", costUsd: 0.002 });
    const reserveCalls = jest.fn(async (_count: number) => true);

    const result = await readPdfVisuals(pdf, ["", ""], {
      apiKey: "k",
      cache,
      reserveCalls,
    });

    expect(reserveCalls).toHaveBeenCalledWith(1);
    expect(result.pages).toEqual(["saved page 1", "transcribed page 2"]);
    expect(cache.saved.get("page-2")?.text).toBe("transcribed page 2");
  });

  it("processes normally when the cache is down", async () => {
    coverage = [1];
    const cache = {
      get: async () => {
        throw new Error("redis down");
      },
      set: async () => {
        throw new Error("redis down");
      },
    };

    const result = await readPdfVisuals(pdf, [""], { apiKey: "k", cache });

    expect(result.pages).toEqual(["transcribed page 1"]);
  });

  describe("a page that may be a scan (a full-page picture, short text)", () => {
    const STAMP = "Copyright 1987, reproduced by the University Library.";

    it("is transcribed when the budget allows", async () => {
      coverage = [1];

      const result = await readPdfVisuals(pdf, [STAMP], { apiKey: "k" });

      expect(result.pages).toEqual(["transcribed page 1"]);
      expect(readWithVision.mock.calls[0]![0].task).toBe("scannedPage");
    });

    it("keeps its text layer when the budget refuses, without OCR", async () => {
      coverage = [1];

      const result = await readPdfVisuals(pdf, [STAMP], {
        apiKey: "k",
        reserveCalls: async () => false,
      });

      expect(result.pages).toEqual([STAMP]);
      expect(recognizeImageText).not.toHaveBeenCalled();
    });

    it("keeps its text layer when the model fails, without failing the file", async () => {
      coverage = [1];
      readWithVision.mockRejectedValue(new Error("model down"));
      recognizeImageText.mockRejectedValue(new Error("ocr down"));

      const result = await readPdfVisuals(pdf, [STAMP], { apiKey: "k" });

      expect(result.pages).toEqual([STAMP]);
      expect(result.stats.skipped).toBe(1);
    });

    it("never fails a long deck for being over the cap", async () => {
      coverage = new Array(MAX_VISION_CALLS_PER_FILE + 5).fill(1);

      const result = await readPdfVisuals(
        pdf,
        coverage.map(() => STAMP),
        { apiKey: "k" },
      );

      expect(readWithVision).toHaveBeenCalledTimes(MAX_VISION_CALLS_PER_FILE);
      expect(result.stats.skipped).toBe(5);
    });
  });

  describe("reprocessing a file whose earlier run transcribed no scans", () => {
    const lenient = { apiKey: "k", scansRequired: false };

    it("keeps the text layer of a scan nothing could read", async () => {
      coverage = [1, 1];
      readWithVision.mockImplementation(async (args) => {
        if (page(args) === 2) throw new Error("model down");
        return { text: "page one", costUsd: 0 };
      });
      recognizeImageText.mockRejectedValue(new Error("ocr down"));

      const result = await readPdfVisuals(pdf, ["", ""], lenient);

      expect(result.pages).toEqual(["page one", ""]);
      expect(result.stats).toMatchObject({ scannedPages: 1, skipped: 1 });
    });

    it("reads up to the cap of a long scan instead of failing it", async () => {
      coverage = new Array(MAX_VISION_CALLS_PER_FILE + 5).fill(1);

      const result = await readPdfVisuals(
        pdf,
        coverage.map(() => ""),
        lenient,
      );

      expect(readWithVision).toHaveBeenCalledTimes(MAX_VISION_CALLS_PER_FILE);
      expect(result.stats).toMatchObject({
        scannedPages: MAX_VISION_CALLS_PER_FILE,
        skipped: 5,
      });
    });

    it("reads what OCR can of refused scans, and keeps the rest as they were", async () => {
      coverage = new Array(MAX_OCR_FALLBACK_PAGES + 2).fill(1);
      recognizeImageText.mockResolvedValue("ocr text");

      const result = await readPdfVisuals(
        pdf,
        coverage.map(() => ""),
        { ...lenient, reserveCalls: async () => false },
      );

      expect(recognizeImageText).toHaveBeenCalledTimes(MAX_OCR_FALLBACK_PAGES);
      expect(result.stats).toMatchObject({
        scannedPages: MAX_OCR_FALLBACK_PAGES,
        skipped: 2,
      });
    });
  });

  it("skips a figure the model fails on", async () => {
    coverage = [0.5, 0.5];
    readWithVision.mockImplementation(async (args) => {
      if (page(args) === 1) throw new Error("503");
      return { text: "Figure: ok", costUsd: 0.002 };
    });

    const result = await readPdfVisuals(pdf, [TEXT, TEXT], { apiKey: "k" });

    expect(result.figures).toEqual([{ pageNumber: 2, text: "Figure: ok" }]);
    expect(result.stats.skipped).toBe(1);
  });

  it("reads a scanned page with OCR when the model fails on it", async () => {
    coverage = [1];
    readWithVision.mockRejectedValue(new Error("Vision model stopped early"));
    recognizeImageText.mockResolvedValue("ocr text");

    const result = await readPdfVisuals(pdf, [""], { apiKey: "k" });

    expect(result.pages).toEqual(["ocr text"]);
    expect(recognizeImageText.mock.calls[0]![0].toString()).toBe("1");
  });

  it("fails the file when a scanned page cannot be read at all", async () => {
    coverage = [1, 1];
    readWithVision.mockImplementation(async (args) => {
      if (page(args) === 2) throw new Error("model down");
      return { text: "page", costUsd: 0 };
    });
    recognizeImageText.mockRejectedValue(new Error("ocr down"));

    await expect(
      readPdfVisuals(pdf, ["", ""], { apiKey: "k" }),
    ).rejects.toThrow("Could not read 1 scanned page(s) of this PDF");
    expect(destroy).toHaveBeenCalled();
  });

  /** Page 1 answers; every other page hangs until the deadline aborts it. */
  function onlyFirstPageAnswers() {
    readWithVision.mockImplementation(({ image, signal }) =>
      image.toString() === "1"
        ? Promise.resolve({ text: "page", costUsd: 0 })
        : new Promise((_, reject) =>
            signal!.addEventListener("abort", () => reject(signal!.reason)),
          ),
    );
  }

  it("fails a scan that runs out of time after progress, without OCR or a retry", async () => {
    coverage = [1, 1];
    onlyFirstPageAnswers();

    await expect(
      readPdfVisuals(pdf, ["", ""], { apiKey: "k", deadlineMs: 20 }),
    ).rejects.toThrow(new VisionLimitError(VISION_LIMIT_MESSAGES.tooSlow));
    expect(recognizeImageText).not.toHaveBeenCalled();
  });

  it("leaves a scan retryable when the deadline passes with nothing read (an outage)", async () => {
    coverage = [0, 1];
    onlyFirstPageAnswers();

    const result = readPdfVisuals(pdf, [TEXT, ""], {
      apiKey: "k",
      deadlineMs: 20,
    });

    await expect(result).rejects.toThrow("Could not read 1 scanned page(s)");
    await expect(result).rejects.not.toBeInstanceOf(VisionLimitError);
  });

  it("keeps a text PDF whose pages cannot be opened for pictures", async () => {
    openError = new Error("bad xref");

    const result = await readPdfVisuals(pdf, [TEXT], { apiKey: "k" });

    expect(result.pages).toEqual([TEXT]);
    expect(result.figures).toEqual([]);
  });

  it("keeps the text layer when the PDF cannot be opened, even with blank pages", async () => {
    openError = new Error("bad xref");

    const result = await readPdfVisuals(pdf, [TEXT, ""], { apiKey: "k" });

    expect(result.pages).toEqual([TEXT, ""]);
  });

  it("reports progress after every call", async () => {
    coverage = [1, 0.5];
    const onProgress = jest.fn();

    await readPdfVisuals(pdf, ["", TEXT], { apiKey: "k", onProgress });

    expect(onProgress.mock.calls).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });
});

describe("readOfficeVisuals", () => {
  const DOCX =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const image = (location: string) => ({
    data: Buffer.from(location),
    mimeType: "image/png",
    location,
  });

  beforeEach(() => {
    readWithVision.mockReset();
    extractOfficeImages.mockReset();
  });

  it("describes each picture and drops the ones that fail or say NONE", async () => {
    extractOfficeImages.mockReturnValue([
      image("slide 1"),
      image("slide 2"),
      image("slide 3"),
    ]);
    readWithVision.mockImplementation(async ({ image: data }) => {
      const location = data.toString();
      if (location === "slide 2") throw new Error("503");
      return {
        text: location === "slide 3" ? "" : "Figure: chart",
        costUsd: 0.001,
      };
    });

    const result = await readOfficeVisuals(Buffer.from("zip"), DOCX, {
      apiKey: "k",
    });

    expect(result.figures).toEqual([
      { location: "slide 1", text: "Figure: chart" },
    ]);
    expect(result.stats).toMatchObject({ figures: 1, skipped: 1 });
    expect(readWithVision.mock.calls[0]![0].task).toBe("embeddedImage");
  });

  it("keeps the file's text, skipping pictures, when the budget cannot be checked", async () => {
    extractOfficeImages.mockReturnValue([image("slide 1")]);

    const result = await readOfficeVisuals(Buffer.from("zip"), DOCX, {
      apiKey: "k",
      reserveCalls: async () => {
        throw new Error("Upstash 503");
      },
    });

    expect(result.figures).toEqual([]);
    expect(result.stats).toMatchObject({ figures: 0, skipped: 1 });
    expect(readWithVision).not.toHaveBeenCalled();
  });

  it("lets a retry reuse saved descriptions, keyed by each picture's position", async () => {
    extractOfficeImages.mockReturnValue([image("slide 1"), image("slide 1")]);
    readWithVision.mockResolvedValue({ text: "Figure: new", costUsd: 0.001 });
    const saved = new Map([["image-1", { text: "Figure: saved", costUsd: 0 }]]);
    const cache = {
      get: async (key: string) => saved.get(key) ?? null,
      set: async () => {},
    };

    const result = await readOfficeVisuals(Buffer.from("zip"), DOCX, {
      apiKey: "k",
      cache,
    });

    expect(result.figures.map((figure) => figure.text)).toEqual([
      "Figure: saved",
      "Figure: new",
    ]);
    expect(readWithVision).toHaveBeenCalledTimes(1);
  });

  it("never fails the file", async () => {
    extractOfficeImages.mockImplementation(() => {
      throw new Error("bad zip");
    });
    await expect(
      readOfficeVisuals(Buffer.from("zip"), DOCX, { apiKey: "k" }),
    ).resolves.toMatchObject({ figures: [] });

    extractOfficeImages.mockReturnValue([image("image 1")]);
    const overBudget = await readOfficeVisuals(Buffer.from("zip"), DOCX, {
      apiKey: "k",
      reserveCalls: async () => false,
    });
    expect(overBudget.stats.skipped).toBe(1);
    expect(readWithVision).not.toHaveBeenCalled();
  });
});
