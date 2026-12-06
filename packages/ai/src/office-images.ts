import { createHash } from "node:crypto";
import { posix } from "node:path";
import { unzipSync } from "fflate";
import { readImageInfo } from "./image-dimensions";

/**
 * Pull the pictures a Word (.docx) or PowerPoint (.pptx) file actually shows,
 * so the vision step can describe them. Adapted from #550.
 *
 * Both formats are ZIP archives: pictures live under `word/media/` or
 * `ppt/media/`, and a slide or the document body points at them through an
 * `r:embed` id resolved by its `.rels` file. Only referenced pictures are kept:
 * an edited deck often carries media no slide uses any more.
 */

const PPTX_MIME =
  "application/vnd.openxmlformats-officedocument.presentationml.presentation";

const IMAGE_MIME_BY_EXTENSION: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
};

/**
 * Icons, bullets and logos are small; figures are not. Judged on area so a
 * wide, short picture (an equation, a timeline) still counts: 640 x 130 is
 * about 83,000 pixels, a 64 x 64 icon about 4,000.
 */
const MIN_PICTURE_PIXELS = 20_000;
const MIN_SIDE_PX = 48;
/** The vision model's own per-image limit is higher; nothing useful is this big. */
const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
/** Decompression guard: stop before inflating an archive's media into memory. */
const MAX_ARCHIVE_MEDIA_BYTES = 128 * 1024 * 1024;

export interface OfficeImage {
  data: Buffer;
  mimeType: string;
  /** Where the picture appears, for the chunk label: "slide 3", "image 2". */
  location: string;
}

function mimeFor(path: string): string | undefined {
  return IMAGE_MIME_BY_EXTENSION[path.split(".").pop()?.toLowerCase() ?? ""];
}

function decode(entry?: Uint8Array): string {
  return entry ? Buffer.from(entry).toString("utf8") : "";
}

/** Relationship id to archive path, from a `.rels` file. */
function parseRelationships(xml: string, sourcePart: string) {
  const relationships = new Map<string, string>();
  for (const [tag] of xml.matchAll(/<Relationship\b[^>]*>/g)) {
    const id = tag.match(/\bId=["']([^"']+)["']/)?.[1];
    const target = tag.match(/\bTarget=["']([^"']+)["']/)?.[1];
    if (!id || !target) continue;
    relationships.set(
      id,
      target.startsWith("/")
        ? target.slice(1)
        : posix.normalize(posix.join(posix.dirname(sourcePart), target)),
    );
  }
  return relationships;
}

function embeddedIds(xml: string): string[] {
  return [...xml.matchAll(/\br:embed=["']([^"']+)["']/g)].map((m) => m[1]!);
}

/** The parts that reference pictures, in reading order, with their labels. */
function sourceParts(
  entries: Record<string, Uint8Array>,
  mimeType: string,
): Array<{ part: string; rels: string; label?: string }> {
  if (mimeType !== PPTX_MIME) {
    return [
      { part: "word/document.xml", rels: "word/_rels/document.xml.rels" },
    ];
  }
  return Object.keys(entries)
    .map((path) => ({ path, n: Number(path.match(/slide(\d+)\.xml$/)?.[1]) }))
    .filter(({ path }) => /^ppt\/slides\/slide\d+\.xml$/.test(path))
    .sort((a, b) => a.n - b.n)
    .map(({ path, n }) => ({
      part: path,
      rels: `ppt/slides/_rels/slide${n}.xml.rels`,
      label: `slide ${n}`,
    }));
}

function isWanted(name: string): boolean {
  return (
    /^ppt\/slides\/(_rels\/)?slide\d+\.xml(\.rels)?$/.test(name) ||
    name === "word/document.xml" ||
    name === "word/_rels/document.xml.rels"
  );
}

/**
 * Referenced pictures in reading order, deduplicated (a logo repeated on every
 * slide is described once), without icons, and at most `limit` of them.
 */
export function extractOfficeImages(
  buffer: Buffer,
  mimeType: string,
  limit: number,
): OfficeImage[] {
  let mediaBytes = 0;
  const entries = unzipSync(new Uint8Array(buffer), {
    filter: (file) => {
      if (mimeFor(file.name)) {
        mediaBytes += file.originalSize;
        if (mediaBytes > MAX_ARCHIVE_MEDIA_BYTES) {
          throw new Error("The images in this file are too large to read");
        }
        return true;
      }
      return isWanted(file.name);
    },
  });

  const seen = new Set<string>();
  const images: OfficeImage[] = [];
  for (const { part, rels, label } of sourceParts(entries, mimeType)) {
    const targets = parseRelationships(decode(entries[rels]), part);
    for (const id of embeddedIds(decode(entries[part]))) {
      if (images.length >= limit) return images;
      const path = targets.get(id);
      const imageMime = path ? mimeFor(path) : undefined;
      const entry = path ? entries[path] : undefined;
      if (!path || !imageMime || !entry || entry.length > MAX_IMAGE_BYTES) {
        continue;
      }
      const data = Buffer.from(entry);
      const digest = createHash("sha256").update(data).digest("hex");
      if (seen.has(digest)) continue;
      seen.add(digest);
      const info = readImageInfo(data, imageMime);
      if (
        !info ||
        Math.min(info.width, info.height) < MIN_SIDE_PX ||
        info.width * info.height < MIN_PICTURE_PIXELS
      ) {
        continue;
      }
      images.push({
        data,
        mimeType: imageMime,
        location: label ?? `image ${images.length + 1}`,
      });
    }
  }
  return images;
}
