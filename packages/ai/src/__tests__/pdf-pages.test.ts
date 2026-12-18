import { describe, it, expect, jest } from "@jest/globals";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { openPdfPages, pictureCoverage, type PictureOps } from "../pdf-pages";
import { extractPdfPages } from "../pdf-text";

/**
 * The real parsers on real files: pdf-parse for each page's text and pdf.js
 * (with @napi-rs/canvas) for picture coverage and rendering. No network.
 *
 * text.pdf: three pages of text. scan.pdf: one page that is only a picture of
 * text. bitonal-scan.pdf: a full-page 1-bit image mask, the way CCITT/JBIG2
 * scanners write pages. figure.pdf: one page of text with a diagram across
 * most of it.
 */
jest.setTimeout(30_000);

const fixture = (name: string) =>
  readFileSync(
    fileURLToPath(new URL(`./fixtures/pdf/${name}`, import.meta.url)),
  );

describe("extractPdfPages", () => {
  it("returns one entry per page, in page order", async () => {
    const pages = await extractPdfPages(fixture("text.pdf"));

    expect(pages).toHaveLength(3);
    expect(pages[0]).toContain("Sample PDF");
    for (const page of pages) expect(page.trim().length).toBeGreaterThan(100);
  });

  it("returns an empty page for a scan", async () => {
    expect(await extractPdfPages(fixture("scan.pdf"))).toEqual([""]);
  });
});

describe("openPdfPages", () => {
  it("measures how much of each page is pictures", async () => {
    const coverage = async (name: string) => {
      const pdf = await openPdfPages(fixture(name));
      try {
        return await Promise.all(
          Array.from({ length: pdf.numPages }, (_, i) =>
            pdf.pictureCoverage(i + 1),
          ),
        );
      } finally {
        await pdf.destroy();
      }
    };

    const none = { total: 0, largest: 0 };
    expect(await coverage("text.pdf")).toEqual([none, none, none]);
    expect((await coverage("scan.pdf"))[0]!.largest).toBeCloseTo(1, 2);
    expect(await coverage("bitonal-scan.pdf")).toEqual([
      { total: 1, largest: 1 },
    ]);
    const [figure] = await coverage("figure.pdf");
    expect(figure!.total).toBeGreaterThan(0.1);
    expect(figure!.total).toBeLessThan(1);
  });

  it("renders a page to a JPEG no larger than the size cap", async () => {
    const pdf = await openPdfPages(fixture("scan.pdf"));
    const jpeg = await pdf.renderJpeg(1);
    await pdf.destroy();

    expect(jpeg.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    // SOF0 marker: height then width, big-endian.
    const sof = jpeg.indexOf(Buffer.from([0xff, 0xc0]));
    const height = jpeg.readUInt16BE(sof + 5);
    const width = jpeg.readUInt16BE(sof + 7);
    expect(Math.max(width, height)).toBeLessThanOrEqual(1600);
    expect(Math.max(width, height)).toBeGreaterThan(1000);
  });

  it("leaves the caller's buffer usable", async () => {
    const buffer = fixture("scan.pdf");
    const pdf = await openPdfPages(buffer);
    await pdf.destroy();

    expect(buffer.subarray(0, 4).toString()).toBe("%PDF");
  });
});

describe("pictureCoverage", () => {
  const ops: PictureOps = {
    save: 1,
    restore: 2,
    transform: 3,
    paintFormXObjectBegin: 4,
    paintFormXObjectEnd: 5,
    paintImageXObject: 6,
    paintInlineImageXObject: 7,
    paintImageMaskXObject: 8,
    paintImageXObjectRepeat: 9,
    paintImageMaskXObjectRepeat: 10,
    paintInlineImageXObjectGroup: 11,
    paintImageMaskXObjectGroup: 12,
  };
  const page = 100 * 100;
  const total = (fn: number[], args: unknown[]) =>
    pictureCoverage(fn, args, page, ops).total;

  it("is the image's area under the current transform", () => {
    // q 50 0 0 50 0 0 cm /Im Do Q: a 50 x 50 picture on a 100 x 100 page.
    expect(
      pictureCoverage(
        [1, 3, 6, 2],
        [null, [50, 0, 0, 50, 0, 0], null, null],
        page,
        ops,
      ),
    ).toEqual({ total: 0.25, largest: 0.25 });
  });

  it("restores the transform after Q and form XObjects", () => {
    const fn = [1, 3, 2, 4, 6, 5, 6];
    const args = [
      null,
      [100, 0, 0, 100, 0, 0], // undone by the restore
      null,
      [[40, 0, 0, 50, 0, 0], null], // form matrix, undone by its end
      null,
      null,
      null, // painted at identity: one point, ignored as decoration
    ];
    expect(total(fn, args)).toBeCloseTo(0.2);
  });

  it("counts a full-page image mask, which is how bitonal scans are painted", () => {
    expect(
      total([1, 3, 8, 2], [null, [100, 0, 0, 100, 0, 0], null, null]),
    ).toBe(1);
  });

  it("ignores glyph-sized pictures, and caps the total at 1", () => {
    // 5 x 5 is 0.25% of the page.
    expect(total([3, 6], [[5, 0, 0, 5, 0, 0], null])).toBe(0);
    expect(total([3, 6, 6], [[100, 0, 0, 100, 0, 0], null, null])).toBe(1);
  });

  it("adds up a scan stored as 60 thin strips", () => {
    // Each strip is the page's width and 1/60 of its height: 1.7% of the page.
    const fn = [3, ...new Array(60).fill(6)];
    const args = [[100, 0, 0, 100 / 60, 0, 0], ...new Array(60).fill(null)];

    const coverage = pictureCoverage(fn, args, page, ops);

    expect(coverage.total).toBeCloseTo(1);
    expect(coverage.largest).toBeCloseTo(1 / 60);
  });

  it("counts every copy of a repeated image", () => {
    // Four 25 x 25 tiles: each 6.25%, a quarter of the page together.
    const positions = [0, 0, 25, 0, 50, 0, 75, 0];
    expect(total([9], [["img", 25, 25, positions]])).toBeCloseTo(0.25);
    expect(total([10], [[{}, 25, 0, 0, 25, positions]])).toBeCloseTo(0.25);
  });

  it("counts each image of a group under the current transform", () => {
    const tile = { transform: [10, 0, 0, 10, 0, 0] };
    // Scaled by 2 first: each tile is 20 x 20, 4% of the page.
    expect(
      total(
        [3, 11],
        [
          [2, 0, 0, 2, 0, 0],
          [{}, [tile, tile, tile]],
        ],
      ),
    ).toBeCloseTo(0.12);
    expect(total([3, 12], [[2, 0, 0, 2, 0, 0], [[tile, tile]]])).toBeCloseTo(
      0.08,
    );
  });
});
