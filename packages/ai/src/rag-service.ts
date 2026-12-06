import { RecursiveCharacterTextSplitter } from "@langchain/textsplitters";
import { logWarn, logError } from "@teachanything/logger";
import { assertFileSignature } from "./file-signature";
import { recognizeImageText } from "./image-ocr";
import type { OpenRouterClient } from "./openrouter-client";
import { extractPdfPages } from "./pdf-text";
import { CHARS_PER_TOKEN } from "./token-budget";
import {
  readOfficeVisuals,
  readPdfVisuals,
  type VisionOptions,
  type VisualStats,
} from "./visual-content";

export interface PagedChunk {
  content: string;
  pageNumber?: number;
}

export interface ExtractedFile {
  chunks: PagedChunk[];
  /** Present when the vision step ran; what it read and what it cost. */
  visual?: VisualStats;
}

const OFFICE_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

/** Recursive node type for officeparser AST */
interface OfficeparserNode {
  text?: string;
  children?: OfficeparserNode[];
}

/**
 * RAG Service for file processing, chunking, and semantic search
 */
export class RAGService {
  private textSplitter: RecursiveCharacterTextSplitter;
  private encoder: {
    encode: (text: string) => number[];
    free?: () => void;
  } | null;
  private encoderInitialized: boolean = false;

  constructor() {
    // Chunk size tuned for citation precision (~250 tokens). Smaller chunks keep a
    // single claim per embedding, improving close-reading recall (issue #271).
    this.textSplitter = new RecursiveCharacterTextSplitter({
      chunkSize: 1000,
      chunkOverlap: 150,
      separators: ["\n\n", "\n", ".", " ", ""],
    });

    // Don't initialize encoder here - do it lazily when needed
    this.encoder = null;
  }

  /**
   * Lazily initialize tiktoken encoder
   */
  private async initializeEncoder() {
    if (this.encoderInitialized) {
      return;
    }

    try {
      // Use js-tiktoken for better serverless compatibility (pure JS, no WASM)
      // Use encoding name directly instead of model name to avoid deprecation issues
      const { getEncoding } = await import("js-tiktoken");
      this.encoder = getEncoding("o200k_base");
    } catch (error) {
      logWarn("Failed to initialize tiktoken, using fallback token counter");
      this.encoder = null;
    }
    this.encoderInitialized = true;
  }

  /**
   * Sanitize text to remove null bytes and control characters
   * PostgreSQL text fields cannot store null bytes (0x00)
   */
  private sanitizeText(text: string): string {
    return text
      .replace(/\0/g, "") // Remove null bytes
      .replace(/[\x01-\x08\x0B-\x0C\x0E-\x1F\x7F]/g, " ") // Replace control characters with spaces (excluding null byte)
      .trim();
  }

  /**
   * Extract text content from various file types
   */
  async extractContent(buffer: Buffer, mimeType: string): Promise<string> {
    try {
      // Nothing upstream has checked that these bytes are the type they were
      // uploaded as, and the extractors below do not all take the MIME type's
      // word for it. See file-signature.ts.
      assertFileSignature(buffer, mimeType);

      switch (mimeType) {
        case "application/pdf":
          return await this.extractPDF(buffer);

        case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        case "application/msword":
          return await this.extractWord(buffer);

        case "application/vnd.openxmlformats-officedocument.presentationml.presentation":
          return await this.extractPowerPoint(buffer);

        case "image/jpeg":
        case "image/png":
        case "image/webp":
        case "image/tiff":
          return await this.extractImage(buffer, mimeType);

        case "application/vnd.ms-powerpoint":
          throw new Error(
            "Legacy .ppt format is not supported. Please save your presentation as .pptx (PowerPoint 2007+) and upload again.",
          );

        case "text/plain":
        case "text/markdown":
        case "text/csv":
        case "application/json":
          // Sanitize text files as well
          return this.sanitizeText(buffer.toString("utf-8"));

        default:
          throw new Error(`Unsupported file type: ${mimeType}`);
      }
    } catch (error: unknown) {
      logError(error, "Content extraction error");
      throw new Error(
        `Failed to extract content: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Sanitized text of each PDF page, in page order. */
  private async readPdfPages(buffer: Buffer): Promise<string[]> {
    try {
      const pages = await extractPdfPages(buffer);
      return pages.map((page) => this.sanitizeText(page));
    } catch (error) {
      logError(error, "PDF extraction error");
      throw new Error(
        `Failed to extract PDF content: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Text of a PDF's text layer, pages separated by form feeds (\f) so
   * page-aware chunking can find the boundaries.
   */
  private async extractPDF(buffer: Buffer): Promise<string> {
    const pages = await this.readPdfPages(buffer);
    if (pages.every((page) => !page)) {
      throw new Error("PDF contains no readable text content");
    }
    return pages.join("\f");
  }

  /**
   * Extract text from Word documents
   */
  private async extractWord(buffer: Buffer): Promise<string> {
    let sanitizedText: string;

    try {
      // Dynamic import to avoid build-time execution
      const mammoth = await import("mammoth");
      const result = await mammoth.extractRawText({ buffer });

      // Sanitize the text to remove null bytes and other problematic characters
      sanitizedText = this.sanitizeText(result.value);
    } catch (error) {
      throw new Error(
        `Failed to extract Word document content: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!sanitizedText) {
      throw new Error("Word document contains no readable text content");
    }

    return sanitizedText;
  }

  /**
   * Extract text from an image with OCR. Images are one "page" with no page
   * boundaries, so they are chunked like Word documents (no pageNumber).
   */
  private async extractImage(
    buffer: Buffer,
    mimeType: string,
  ): Promise<string> {
    const sanitizedText = this.sanitizeText(
      await recognizeImageText(buffer, mimeType),
    );

    if (!sanitizedText) {
      throw new Error("Image contains no readable text content");
    }

    return sanitizedText;
  }

  /**
   * Recursively extract text from an officeparser AST node
   */
  private extractNodeText(node: OfficeparserNode): string {
    if (node.text) {
      return node.text;
    }
    if (node.children) {
      return node.children
        .map((child) => this.extractNodeText(child))
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }

  /**
   * Extract text from PowerPoint presentations with slide boundaries and speaker notes
   */
  private async extractPowerPoint(buffer: Buffer): Promise<string> {
    let sanitizedText: string;

    try {
      // Dynamic import to avoid build-time execution
      // @ts-expect-error -- officeparser has no type declarations
      const { parseOffice } = (await import("officeparser")) as {
        parseOffice: (buffer: Buffer) => Promise<{
          content: Array<{
            type: string;
            children: OfficeparserNode[];
            metadata: Record<string, unknown>;
          }>;
          toText: () => string;
        }>;
      };
      const ast = await parseOffice(buffer);

      // Group content by slide number
      const slides = new Map<
        number,
        { slideText: string; notesText: string }
      >();

      for (const node of ast.content) {
        const slideNumber = (node.metadata as { slideNumber?: number })
          ?.slideNumber;
        if (slideNumber == null) continue;

        if (!slides.has(slideNumber)) {
          slides.set(slideNumber, { slideText: "", notesText: "" });
        }
        const entry = slides.get(slideNumber)!;

        const text = this.extractNodeText(node);
        if (!text) continue;

        if (node.type === "note") {
          entry.notesText = text;
        } else {
          entry.slideText = text;
        }
      }

      // Build output ordered by slide number
      const sortedSlides = [...slides.entries()].sort(([a], [b]) => a - b);
      const parts: string[] = [];

      for (const [slideNumber, { slideText, notesText }] of sortedSlides) {
        let section = `--- Slide ${slideNumber} ---\n${slideText}`;
        if (notesText) {
          section += `\n\n[Speaker Notes]\n${notesText}`;
        }
        parts.push(section);
      }

      const text = parts.join("\n\n");

      // Sanitize the text to remove null bytes and other problematic characters
      sanitizedText = this.sanitizeText(text);
    } catch (error) {
      throw new Error(
        `Failed to extract PowerPoint content: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (!sanitizedText) {
      throw new Error(
        "PowerPoint presentation contains no readable text content",
      );
    }

    return sanitizedText;
  }

  /**
   * Process and chunk file content
   */
  async chunkText(content: string): Promise<string[]> {
    if (!content || content.trim().length === 0) {
      throw new Error("No content to process");
    }

    const chunks = await this.textSplitter.splitText(content);
    return chunks;
  }

  /**
   * Split text into pages on form-feed (\f) boundaries, then chunk WITHIN each
   * page so no chunk spans a page. pageNumber is 1-based by position; empty pages
   * produce no chunks but still consume a page number (preserves citation accuracy).
   */
  async chunkPagedText(
    text: string,
  ): Promise<Array<{ content: string; pageNumber: number }>> {
    const pages = text.split("\f");
    const result: Array<{ content: string; pageNumber: number }> = [];

    for (let i = 0; i < pages.length; i++) {
      const pageText = this.sanitizeText(pages[i] ?? "");
      if (!pageText) continue;
      const pageChunks = await this.textSplitter.splitText(pageText);
      for (const content of pageChunks) {
        if (content.trim().length === 0) continue;
        result.push({ content, pageNumber: i + 1 });
      }
    }

    return result;
  }

  /**
   * Extract + chunk a file. PDFs get page-aware chunks (pageNumber set); all other
   * types get plain chunks (pageNumber undefined).
   *
   * With `vision`, adds scan transcriptions and figure-description chunks.
   */
  async extractAndChunk(
    buffer: Buffer,
    mimeType: string,
    options: { vision?: VisionOptions } = {},
  ): Promise<ExtractedFile> {
    if (mimeType === "application/pdf") {
      return this.extractAndChunkPdf(buffer, options.vision);
    }
    if (!options.vision || !OFFICE_MIME_TYPES.has(mimeType)) {
      const content = await this.extractContent(buffer, mimeType);
      return {
        chunks: (await this.chunkText(content)).map((c) => ({ content: c })),
      };
    }
    return this.extractAndChunkOffice(buffer, mimeType, options.vision);
  }

  /**
   * A deck or document can be all pictures, so "no readable text" only fails
   * the file once its pictures turn out to have nothing to say either.
   */
  private async extractAndChunkOffice(
    buffer: Buffer,
    mimeType: string,
    vision: VisionOptions,
  ): Promise<ExtractedFile> {
    let content = "";
    let noTextError: unknown;
    try {
      content = await this.extractContent(buffer, mimeType);
    } catch (error) {
      if (!String(error).includes("no readable text content")) throw error;
      noTextError = error;
    }
    const { figures, stats } = await readOfficeVisuals(
      buffer,
      mimeType,
      vision,
    );
    if (noTextError && figures.length === 0) throw noTextError;
    const chunks: PagedChunk[] = content
      ? (await this.chunkText(content)).map((c) => ({ content: c }))
      : [];
    for (const figure of figures) {
      for (const content of await this.figureChunks(
        figure.location,
        figure.text,
      )) {
        chunks.push({ content });
      }
    }
    return { chunks, visual: stats };
  }

  private async extractAndChunkPdf(
    buffer: Buffer,
    vision: VisionOptions | undefined,
  ): Promise<ExtractedFile> {
    let pages = await this.readPdfPages(buffer);
    let figures: Array<{ pageNumber: number; text: string }> = [];
    let visual: VisualStats | undefined;
    if (vision) {
      ({
        pages,
        figures,
        stats: visual,
      } = await readPdfVisuals(buffer, pages, vision));
      pages = pages.map((page) => this.sanitizeText(page));
    }
    if (pages.every((page) => !page) && figures.length === 0) {
      throw new Error(
        "Failed to extract PDF content: PDF contains no readable text content",
      );
    }

    const chunks = await this.chunkPagedText(pages.join("\f"));
    for (const figure of figures) {
      for (const content of await this.figureChunks(
        `page ${figure.pageNumber}`,
        figure.text,
      )) {
        chunks.push({ content, pageNumber: figure.pageNumber });
      }
    }
    chunks.sort((a, b) => a.pageNumber - b.pageNumber);
    return { chunks, visual };
  }

  /**
   * A picture description, labelled so a search hit (and the model reading it)
   * knows it describes a figure rather than quoting the document.
   */
  private async figureChunks(location: string, text: string) {
    const label = `[Figure description, ${location}]`;
    const parts = await this.textSplitter.splitText(this.sanitizeText(text));
    return parts.map((part) => `${label}\n${part}`);
  }

  /**
   * Generate embeddings for chunks using OpenRouter client
   */
  async generateEmbeddingsForChunks(
    chunks: string[],
    openrouterClient: OpenRouterClient,
  ): Promise<number[][]> {
    return await openrouterClient.generateEmbeddings(chunks);
  }

  /**
   * Count tokens in text
   */
  async countTokens(text: string): Promise<number> {
    // Initialize encoder if not already done
    await this.initializeEncoder();

    if (this.encoder) {
      try {
        const tokens = this.encoder.encode(text);
        return tokens.length;
      } catch (error) {
        // Fallback to approximate count
        return Math.ceil(text.length / CHARS_PER_TOKEN);
      }
    }
    // Fallback: approximate 1 token per 4 characters
    return Math.ceil(text.length / CHARS_PER_TOKEN);
  }

  /**
   * Build context from relevant chunks for the AI
   */
  buildContext(
    chunks: Array<{
      content: string;
      fileName: string;
      chunkIndex: number;
      similarity?: number;
    }>,
  ): string {
    if (chunks.length === 0) {
      return "";
    }

    const context = chunks
      .map((chunk) => {
        return `[Source: ${chunk.fileName} - Part ${chunk.chunkIndex + 1}]\n${chunk.content}`;
      })
      .join("\n\n---\n\n");

    return `Based on the following context from uploaded documents:\n\n${context}\n\n`;
  }

  /**
   * Calculate cosine similarity between two vectors
   */
  cosineSimilarity(a: number[], b: number[]): number {
    if (a.length !== b.length) {
      throw new Error("Vectors must have the same length");
    }

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < a.length; i++) {
      dotProduct += (a[i] ?? 0) * (b[i] ?? 0);
      normA += (a[i] ?? 0) * (a[i] ?? 0);
      normB += (b[i] ?? 0) * (b[i] ?? 0);
    }

    const denominator = Math.sqrt(normA) * Math.sqrt(normB);
    if (denominator === 0) {
      return 0;
    }
    return dotProduct / denominator;
  }

  /**
   * Simple keyword matching as fallback
   */
  keywordMatch(query: string, text: string): number {
    const queryWords = query.toLowerCase().split(/\s+/);
    const textLower = text.toLowerCase();
    let matches = 0;

    for (const word of queryWords) {
      if (word.length > 3 && textLower.includes(word)) {
        matches++;
      }
    }

    return matches / queryWords.length;
  }

  /**
   * Re-rank chunks by similarity score
   */
  rerank<T extends { content: string; similarity: number }>(
    chunks: T[],
    topK: number = 5,
  ): T[] {
    return chunks.sort((a, b) => b.similarity - a.similarity).slice(0, topK);
  }

  /**
   * Free up resources
   */
  cleanup() {
    if (this.encoder && typeof this.encoder.free === "function") {
      this.encoder.free();
    }
    this.encoder = null;
    this.encoderInitialized = false;
  }
}

/**
 * Create RAG service instance
 */
export function createRAGService(): RAGService {
  return new RAGService();
}
