import { describe, it, expect } from "@jest/globals";
import { strToU8, zipSync } from "fflate";
import { extractOfficeImages } from "../office-images";

const DOCX =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PPTX =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/**
 * A PNG that is only a signature and an IHDR chunk: enough for the header
 * reader to see its size. The tag makes two pictures of one size differ.
 */
function png(width: number, height: number, tag = 0): Uint8Array {
  const buf = Buffer.alloc(34);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf.writeUInt8(tag, 33);
  return new Uint8Array(buf);
}

function rels(targets: Record<string, string>): Uint8Array {
  const items = Object.entries(targets)
    .map(([id, target]) => `<Relationship Id="${id}" Target="${target}"/>`)
    .join("");
  return strToU8(`<Relationships>${items}</Relationships>`);
}

function body(ids: string[]): Uint8Array {
  return strToU8(ids.map((id) => `<a:blip r:embed="${id}"/>`).join(""));
}

function docx(
  ids: string[],
  targets: Record<string, string>,
  media: Record<string, Uint8Array>,
): Buffer {
  return Buffer.from(
    zipSync({
      "word/document.xml": body(ids),
      "word/_rels/document.xml.rels": rels(targets),
      ...media,
    }),
  );
}

describe("extractOfficeImages", () => {
  it("returns the pictures a Word document shows, in order", () => {
    const file = docx(
      ["rId1", "rId2"],
      { rId1: "media/b.png", rId2: "media/a.png" },
      {
        "word/media/a.png": png(400, 300, 1),
        "word/media/b.png": png(400, 300, 2),
      },
    );

    const images = extractOfficeImages(file, DOCX, 10);
    expect(images.map((i) => i.location)).toEqual(["image 1", "image 2"]);
    expect(images[0]!.data.readUInt8(33)).toBe(2); // b.png first
    expect(images[0]!.mimeType).toBe("image/png");
  });

  it("skips media no part references, icons, repeats and unsupported types", () => {
    const file = docx(
      ["rId1", "rId2", "rId3", "rId4", "rId5"],
      {
        rId1: "media/figure.png",
        rId2: "media/icon.png",
        rId3: "media/figure-copy.png",
        rId4: "media/drawing.emf",
        rId5: "media/banner.png",
      },
      {
        "word/media/figure.png": png(400, 300),
        "word/media/icon.png": png(64, 64),
        "word/media/figure-copy.png": png(400, 300),
        "word/media/drawing.emf": strToU8("emf"),
        // Wide and short, like an equation: kept.
        "word/media/banner.png": png(640, 130),
        "word/media/unused.png": png(800, 600),
      },
    );

    const images = extractOfficeImages(file, DOCX, 10);
    expect(images).toHaveLength(2);
    expect(images.map((i) => i.data.readUInt32BE(16))).toEqual([400, 640]);
  });

  it("labels PowerPoint pictures by slide, in slide order", () => {
    const file = Buffer.from(
      zipSync({
        "ppt/slides/slide10.xml": body(["rId1"]),
        "ppt/slides/_rels/slide10.xml.rels": rels({
          rId1: "../media/image2.png",
        }),
        "ppt/slides/slide2.xml": body(["rId1"]),
        "ppt/slides/_rels/slide2.xml.rels": rels({
          rId1: "../media/image1.png",
        }),
        "ppt/media/image1.png": png(400, 300, 1),
        "ppt/media/image2.png": png(400, 300, 2),
      }),
    );

    expect(extractOfficeImages(file, PPTX, 10).map((i) => i.location)).toEqual([
      "slide 2",
      "slide 10",
    ]);
  });

  it("stops at the limit", () => {
    const ids = ["rId1", "rId2", "rId3"];
    const file = docx(
      ids,
      Object.fromEntries(ids.map((id, n) => [id, `media/${n}.png`])),
      Object.fromEntries(
        ids.map((_, n) => [`word/media/${n}.png`, png(400, 300, n)]),
      ),
    );

    expect(extractOfficeImages(file, DOCX, 2)).toHaveLength(2);
  });
});
