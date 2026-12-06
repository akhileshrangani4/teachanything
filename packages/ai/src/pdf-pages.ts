import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PDFDocumentProxy } from "pdfjs-dist/types/src/display/api";

/**
 * Page-level access to a PDF for the vision step: how much of each page is
 * covered by pictures, and a JPEG of the page to send to the vision model.
 *
 * Uses pdfjs-dist (with @napi-rs/canvas, which pdfjs-dist picks up on its own
 * in Node) because pdf-parse bundles a 2017 pdf.js that cannot render. Text
 * extraction stays on pdf-parse (see pdf-text.ts), so a rendering problem here
 * can only cost the picture descriptions, never a PDF's text.
 */

/** Enough for the model to read body text off a scan. */
const RENDER_DPI = 150;
/** Longest side of a rendered page, so a poster-size page stays a normal image. */
const MAX_RENDER_SIDE_PX = 1600;
const JPEG_QUALITY = 80;
/**
 * A single picture smaller than this share of the page is treated as
 * decoration (logos, icons, bullets) and does not count toward coverage.
 */
const MIN_PICTURE_SHARE = 0.02;

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

/** pdf.js operator codes this module reads (a subset of pdfjs-dist's `OPS`). */
export interface PictureOps {
  save: number;
  restore: number;
  transform: number;
  paintFormXObjectBegin: number;
  paintFormXObjectEnd: number;
  paintImageXObject: number;
  paintInlineImageXObject: number;
  paintImageMaskXObject: number;
}

/**
 * Share of the page (0 to 1) covered by pictures, from a page's operator list.
 *
 * An image is painted into the unit square of the current transformation
 * matrix, so its area on the page is |det(CTM)|. Tracks the CTM through
 * save/restore, `cm` transforms and form XObjects. Overlapping pictures are
 * double-counted; the result is capped at 1. Image masks count: a bitonal
 * (CCITT or JBIG2) scan is painted as one, and glyph-sized masks fall under
 * `MIN_PICTURE_SHARE` anyway.
 */
export function pictureCoverage(
  fnArray: number[],
  argsArray: unknown[],
  pageArea: number,
  ops: PictureOps,
): number {
  if (pageArea <= 0) return 0;
  let ctm: Matrix = IDENTITY;
  const stack: Matrix[] = [];
  let covered = 0;

  fnArray.forEach((fn, index) => {
    const args = argsArray[index] as unknown[] | null;
    switch (fn) {
      case ops.save:
        stack.push(ctm);
        break;
      case ops.restore:
      case ops.paintFormXObjectEnd:
        ctm = stack.pop() ?? IDENTITY;
        break;
      case ops.transform:
        ctm = multiply(ctm, args as Matrix);
        break;
      case ops.paintFormXObjectBegin: {
        stack.push(ctm);
        const matrix = args?.[0] as Matrix | null | undefined;
        if (matrix) ctm = multiply(ctm, matrix);
        break;
      }
      case ops.paintImageXObject:
      case ops.paintInlineImageXObject:
      case ops.paintImageMaskXObject: {
        const share = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]) / pageArea;
        if (share >= MIN_PICTURE_SHARE) covered += share;
        break;
      }
    }
  });

  return Math.min(1, covered);
}

/**
 * Directory holding pdfjs-dist's fonts and wasm decoders (scans are often
 * JBIG2 or JPEG 2000, which pdf.js decodes with wasm).
 *
 * Found by walking up from the working directory to the nearest
 * node_modules/pdfjs-dist: the repo root in development, the root of the
 * standalone output in production. `require.resolve` would be simpler, but the
 * bundler rewrites it into a module id instead of a path.
 */
function pdfjsAssetsDir(): string {
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", "pdfjs-dist");
    if (existsSync(join(candidate, "package.json"))) return candidate;
    if (dirname(dir) === dir) {
      throw new Error("pdfjs-dist assets not found");
    }
  }
}

/**
 * In Node, pdf.js creates its canvases through @napi-rs/canvas, whose canvas
 * can encode itself. The public types describe the browser factory instead.
 */
interface NodeCanvasDoc {
  canvasFactory: {
    create(
      width: number,
      height: number,
    ): {
      canvas: { toBuffer(type: "image/jpeg", quality: number): Buffer };
      context: CanvasRenderingContext2D;
    };
  };
}

export interface PdfPages {
  numPages: number;
  pictureCoverage(pageNumber: number): Promise<number>;
  renderJpeg(pageNumber: number): Promise<Buffer>;
  destroy(): Promise<void>;
}

export async function openPdfPages(buffer: Buffer): Promise<PdfPages> {
  const { getDocument, OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const assets = pdfjsAssetsDir();
  const doc: PDFDocumentProxy = await getDocument({
    // pdf.js transfers (detaches) the array it is given; copy so the caller's
    // buffer stays usable.
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: false,
    // Trailing separators are required: pdf.js appends file names directly.
    standardFontDataUrl: join(assets, "standard_fonts") + "/",
    wasmUrl: join(assets, "wasm") + "/",
    verbosity: 0,
  }).promise;

  return {
    numPages: doc.numPages,

    async pictureCoverage(pageNumber) {
      const page = await doc.getPage(pageNumber);
      const { width, height } = page.getViewport({ scale: 1 });
      const { fnArray, argsArray } = await page.getOperatorList();
      return pictureCoverage(fnArray, argsArray, width * height, OPS);
    },

    async renderJpeg(pageNumber) {
      const page = await doc.getPage(pageNumber);
      const base = page.getViewport({ scale: 1 });
      const scale = Math.min(
        RENDER_DPI / 72,
        MAX_RENDER_SIDE_PX / Math.max(base.width, base.height),
      );
      const viewport = page.getViewport({ scale });
      const { canvas, context } = (
        doc as unknown as NodeCanvasDoc
      ).canvasFactory.create(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height),
      );
      try {
        await page.render({
          canvasContext: context,
          canvas: canvas as unknown as HTMLCanvasElement,
          viewport,
        }).promise;
      } finally {
        page.cleanup();
      }
      return canvas.toBuffer("image/jpeg", JPEG_QUALITY);
    },

    destroy: () => doc.destroy(),
  };
}
