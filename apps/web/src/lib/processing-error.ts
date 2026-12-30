import {
  isPermanentProviderError,
  isTransientError,
} from "@teachanything/ai/error-utils";

/**
 * Owner-facing messages for a failed file-processing run.
 *
 * Split out from `file-processor.ts` so it can be tested without pulling in
 * the database, storage, and env singletons that module needs at import time.
 */

/** Shown when the upload is gone from storage but the row still exists. */
export const STORAGE_MISSING_ERROR =
  "The uploaded file could not be found in storage. Upload it again.";

export const PROCESSING_TIMED_OUT_ERROR = "File processing timed out";

export const AI_QUOTA_ERROR =
  "The AI service is out of quota or its key was rejected, so this file could not be indexed. This is a platform issue, not a problem with your file.";

export const AI_BUSY_ERROR =
  "The AI service was busy or unavailable and did not recover after retrying. Try again in a few minutes.";

/**
 * Turn an internal error into something the file owner can act on.
 *
 * The catch-all matters more than it looks: a professor who sees only "failed
 * due to an internal error" cannot tell a scanned PDF from a corrupt one from
 * an outage, so every failure looks like a platform bug and none of them get
 * reported usefully. Each branch below names a real, observed failure and says
 * what to do about it.
 */
export function sanitizeProcessingError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && error.name === "VisionLimitError") return msg;
  // Thrown by readPdfVisuals when neither the model nor OCR read a page.
  // Retried by the queue first, so by now it has failed several times.
  if (msg.includes("scanned page(s) of this PDF")) {
    return "Some scanned pages of this PDF could not be read. Try uploading it again later.";
  }
  // Image (OCR) failures come first: two of them also match generic branches
  // below ("timed out", "no readable text") whose advice is wrong for images.
  const imageMessage = sanitizeImageError(msg);
  if (imageMessage) return imageMessage;
  if (msg.includes("timed out")) return PROCESSING_TIMED_OUT_ERROR;
  if (msg.includes("Unsupported file type")) return msg;
  if (msg.includes("no readable text")) {
    return (
      "No readable text was found in this file. Check that it opens and " +
      "shows text or pictures on your computer, then upload it again."
    );
  }
  // Both thrown by `assertFileSignature`, before any parser runs. Named ahead of
  // the PDF branch because the message for a mislabelled PDF matches both.
  if (msg.includes("do not match the file type")) {
    return "This file is not the format it says it is. That usually means it was renamed, for example a PDF saved as a .pptx. Open it, save it again in the format its name says, and upload it once more.";
  }
  if (msg.includes("Empty file")) {
    return "This file is empty. Check that it opens on your computer, then upload it again.";
  }
  if (msg.includes("Invalid PDF") || msg.includes("Empty buffer")) {
    return "This file is not a readable PDF -- it may be truncated or corrupt. Try re-exporting or re-downloading it.";
  }
  // Word-bounded and case-insensitive: the signal here comes from pdf.js's
  // `PasswordException`, wrapped by `RAGService.extractPDF`, and its wording
  // varies by cause and by version ("No password given", "Incorrect Password").
  // A bare `includes("password")` missed the capitalized one outright, and
  // matched unrelated messages that merely contained the letters.
  if (/\bpasswords?\b|\bencrypted\b/i.test(msg)) {
    return "This file is password-protected. Remove the protection and upload it again.";
  }
  if (msg.includes("embedding") && msg.includes("dimension"))
    return "Embedding dimension mismatch";
  // Catch-alls keyed on OUR OWN wrapper text rather than on the parser's
  // internals. pdf.js reports structural damage a dozen different ways ("bad
  // XRef entry", "invalid top-level pages dictionary", ...) and that vocabulary
  // shifts between versions, but the wrapper messages thrown by
  // `RAGService.extract*` do not. Anything that failed inside extraction is,
  // from the file owner's point of view, a file that could not be read.
  if (msg.includes("Failed to extract PDF content")) {
    return "This PDF could not be read -- it may be damaged, truncated, or protected. Try re-saving or re-downloading it from the original source.";
  }
  if (
    msg.includes("Word document") ||
    msg.includes("Failed to extract Word document content")
  ) {
    return "This Word document could not be read. If it is an older .doc file, save it as .docx and upload again.";
  }
  if (msg.includes("Failed to extract content")) {
    return "This file could not be read. Try re-saving it in its native application and uploading again.";
  }
  // Provider failures are classified LAST, after every extraction-specific
  // branch above. The patterns include bare status numbers, and a parser message
  // can legitimately contain one ("bad object 500"), so letting these run first
  // would relabel a corrupt PDF as an outage.
  //
  // Both branches exist because the generic catch-all below is actively harmful
  // here: an exhausted API balance takes out EVERY file at once, and reporting
  // that as "an internal error" is what made a billing problem look like a
  // platform bug. It cost hours of diagnosis twice.
  if (isPermanentProviderError(msg)) {
    return AI_QUOTA_ERROR;
  }
  if (isTransientError(msg)) {
    return AI_BUSY_ERROR;
  }
  return "File processing failed due to an internal error";
}

/**
 * Owner-facing messages for image uploads, keyed on the wording thrown by
 * `recognizeImageText` and `RAGService.extractImage` in @teachanything/ai.
 * Returns null for anything that is not an image failure.
 */
function sanitizeImageError(msg: string): string | null {
  if (msg.includes("OCR language data not found")) {
    // A deployment problem, not the file: say so, as the provider branches
    // below do, and keep the server path out of the message.
    return "Text recognition is unavailable because of a platform problem, so this image could not be read. This is not a problem with your file.";
  }
  if (msg.includes("Image contains no readable text")) {
    // The generic "no readable text" advice says to run the file through OCR,
    // which is exactly what just happened.
    return (
      "No readable text was found in this image. Text recognition works best " +
      "on clear, well-lit photos or scans of printed or typed text; " +
      "handwriting, very small text, and blurry or low-contrast photos often " +
      "cannot be read."
    );
  }
  if (msg.includes("Image text recognition timed out")) {
    return "Reading the text in this image took too long. Try a smaller or cropped image, or split it into several images.";
  }
  if (msg.includes("Image too large for text recognition")) {
    return "This image is too large to read. Resize it (for example, to 4000 pixels on the longest side) and upload it again.";
  }
  if (msg.includes("Multi-page TIFF")) {
    return "This TIFF file has more than one page, and only single images are supported. Save each page as its own image and upload those instead.";
  }
  if (
    msg.includes("Invalid image") ||
    msg.includes("Error attempting to read image")
  ) {
    return "This image could not be read -- it may be damaged or in an unusual format. Open it, save it again as PNG or JPEG, and upload it once more.";
  }
  return null;
}
