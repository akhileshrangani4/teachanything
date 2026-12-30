import {
  pgTable,
  uuid,
  text,
  jsonb,
  timestamp,
  vector,
  integer,
  boolean,
  pgEnum,
  index,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { relations, sql } from "drizzle-orm";

// Enums
export const userStatusEnum = pgEnum("user_status", [
  "pending",
  "approved",
  "rejected",
]);
export const userRoleEnum = pgEnum("user_role", ["user", "admin"]);
export const processingStatusEnum = pgEnum("processing_status", [
  "pending",
  "processing",
  "completed",
  "failed",
]);

export const emailDeliveryStatusEnum = pgEnum("email_delivery_status", [
  "queued",
  "sent",
  "delivered",
  "delayed",
  "bounced",
  "complained",
  "failed",
]);

export const emailTypeEnum = pgEnum("email_type", [
  "admin_notification",
  "approval",
  "rejection",
  "promote_admin",
  "demote_admin",
  "account_disabled",
  "account_enabled",
  "account_deleted",
  "password_reset",
  "daily_limit_warning",
  "request_more_info",
  "incorrect_info",
  "generic_admin_message",
]);

export const crawlStatusEnum = pgEnum("crawl_status", [
  "pending",
  "discovering",
  "crawling",
  "completed",
  "failed",
]);

export const crawledPageStatusEnum = pgEnum("crawled_page_status", [
  "pending",
  "processing",
  "completed",
  "failed",
  "blocked",
  "skipped",
]);

export interface CrawlSourceMetadata {
  displayName?: string;
  pageCount?: number;
  errorCount?: number;
  errors?: Array<{ url: string; error: string }>;
  robotsText?: string;
}

export interface CrawledPageMetadata {
  customTitle?: string;
  statusCode?: number;
  contentType?: string;
  wordCount?: number;
  error?: string;
  repair?: RepairRecord;
}

/** Automatic attempts to bring lost text back (see server/repair-files.ts). */
export interface RepairRecord {
  attempts: number;
  at: string; // ISO time of the last one
}

/** What the vision step read and what it cost (see ai/visual-content.ts). */
export interface VisualRecord {
  model: string;
  scannedPages: number;
  figures: number;
  skipped: number;
  costUsd: number;
}

// Better Auth: Users table
// Note: Better Auth uses nanoid for IDs, not UUIDs
export const user = pgTable("user", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name"),
  emailVerified: boolean("email_verified").default(false).notNull(),
  image: text("image"),
  title: text("title"), // e.g., Dr, Professor, etc.
  institutionalAffiliation: text("institutional_affiliation"),
  department: text("department"),
  facultyWebpage: text("faculty_webpage"),
  country: text("country"),
  // `enum` only narrows the TypeScript type; Postgres accepts any text. The app
  // validates on write and ignores unknown values on read (`isEnabledLocale`).
  preferredLocale: text("preferred_locale", {
    enum: ["en", "fr", "es", "de"],
  }), // null: follow the browser's language
  // Student messages all of this user's chatbots together may receive per
  // day. null: the platform default. Set by an admin, never by the user.
  dailyMessageLimit: integer("daily_message_limit"),
  // Admin switch that turns off every chatbot this user owns.
  chatbotsPaused: boolean("chatbots_paused").default(false).notNull(),
  status: userStatusEnum("status").default("pending").notNull(),
  role: userRoleEnum("role").default("user").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}).enableRLS();

// Better Auth: Sessions table
export const session = pgTable("session", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .references(() => user.id, { onDelete: "cascade" })
    .notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}).enableRLS();

// Better Auth: Accounts table (for OAuth providers, but we're using email/password)
export const account = pgTable("account", {
  id: text("id").primaryKey(),
  userId: text("user_id")
    .references(() => user.id, { onDelete: "cascade" })
    .notNull(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  expiresAt: timestamp("expires_at"),
  // OAuth-only columns. Unused while the app is email/password, but Better
  // Auth declares them on its account model and, since 1.7, its Drizzle
  // adapter validates the schema on every auth request and throws
  // SchemaMismatchError when one is absent. Missing columns took sign-in
  // down in 1.34.13. See apps/web/src/__tests__/server/auth-schema.test.ts.
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"), // For email/password
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}).enableRLS();

// Better Auth: Verification table
export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}).enableRLS();

// Approved domains table
export const approvedDomains = pgTable("approved_domains", {
  id: uuid("id").primaryKey().defaultRandom(),
  domain: text("domain").notNull().unique(),
  createdBy: text("created_by").references(() => user.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}).enableRLS();

// Chatbots table
export const chatbots = pgTable("chatbots", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: text("user_id")
    .references(() => user.id, { onDelete: "cascade" })
    .notNull(),
  name: text("name").notNull(),
  description: text("description"),
  systemPrompt: text("system_prompt").notNull(),
  model: text("model").notNull().default("meta-llama/llama-3.3-70b-instruct"),
  temperature: integer("temperature").default(70), // 0-100, will be divided by 100
  maxTokens: integer("max_tokens").default(2000),
  // Student messages this chatbot may receive per day. null: the platform
  // default. Set by an admin, never by the owner.
  dailyMessageLimit: integer("daily_message_limit"),
  // Admin switch that turns this chatbot off for students.
  paused: boolean("paused").default(false).notNull(),
  welcomeMessage: text("welcome_message"),
  suggestedQuestions: jsonb("suggested_questions")
    .$type<string[]>()
    .default([]),
  shareToken: text("share_token").unique(),
  sharingEnabled: boolean("sharing_enabled").default(true).notNull(),
  showSources: boolean("show_sources").default(false).notNull(),
  featured: boolean("featured").default(false).notNull(),
  customAuthorName: text("custom_author_name"),
  embedSettings: jsonb("embed_settings")
    .$type<{
      theme: "light" | "dark";
      position: "bottom-right" | "bottom-left";
      buttonColor: string;
      chatColor: string;
    }>()
    .default({
      theme: "light",
      position: "bottom-right",
      buttonColor: "#000000",
      chatColor: "#ffffff",
    }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}).enableRLS();

// User files table (centralized file storage)
export const userFiles = pgTable(
  "user_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .references(() => user.id, { onDelete: "cascade" })
      .notNull(),
    fileName: text("file_name").notNull(),
    fileType: text("file_type").notNull(),
    fileSize: integer("file_size").notNull(), // in bytes
    storagePath: text("storage_path").notNull(), // Supabase Storage path
    processingStatus: processingStatusEnum("processing_status")
      .default("pending")
      .notNull(),
    metadata: jsonb("metadata")
      .$type<{
        processingVersion?: number;
        error?: string;
        chunkCount?: number;
        processedAt?: string;
        visual?: VisualRecord;
        // Processing progress tracking
        processingProgress?: {
          stage:
            "downloading" | "extracting" | "chunking" | "embedding" | "storing";
          percentage: number; // 0-100
          currentChunk?: number;
          totalChunks?: number;
          startedAt?: string;
          lastUpdatedAt?: string;
        };
        // When a chat last queued this file for a reprocess (server/reprocess.ts).
        reprocessQueuedAt?: string;
        // Set while a file that already worked is reprocessed: its previous
        // chunks stay searchable until the new ones replace them, and
        // `previous` (its old metadata) is restored if the run fails.
        reprocessing?: boolean;
        previous?: Record<string, unknown>;
        // Why the last reprocess failed; the file kept its previous chunks.
        reprocessError?: string;
        // Failed reprocess attempts toward `version`, the last one `at` (ISO
        // time). The lazy reprocess retries after a back-off, up to a cap.
        reprocessFailure?: { version: number; attempts: number; at: string };
        // Chunks of a run that has not finished, numbered `from` and up. Search
        // does not see them. Kept when a run stops, so the next one carries on.
        // `visual` moves to the file once they are all embedded.
        staged?: {
          from: number;
          total: number;
          version: number;
          visual?: VisualRecord;
        };
        // Kept across failed runs, so repairs of one file stay capped.
        repair?: RepairRecord;
      }>()
      .default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    // B-tree on the owner for the per-user file list and ownership checks.
    // Without it every files.list was a seq scan (95k scans, 172M rows read
    // by Sep 2026). Flagged by the Supabase unindexed-foreign-key lint.
    index("user_files_user_id_idx").on(table.userId),
  ],
).enableRLS();

// Junction table: Associates files with chatbots (many-to-many)
export const chatbotFileAssociations = pgTable(
  "chatbot_file_associations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatbotId: uuid("chatbot_id")
      .references(() => chatbots.id, { onDelete: "cascade" })
      .notNull(),
    fileId: uuid("file_id")
      .references(() => userFiles.id, { onDelete: "cascade" })
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    // DB-03 + DB-04: Composite uniqueIndex serves as both B-tree index on chatbotId (leading column)
    // and unique constraint on (chatbotId, fileId)
    uniqueIndex("chatbot_file_associations_chatbot_id_file_id_idx").on(
      table.chatbotId,
      table.fileId,
    ),
    // B-tree on fileId for bulk deletes/lookups keyed by file alone (e.g.
    // deleting a crawled file across all chatbots). The composite above is
    // chatbotId-leading and can't serve fileId-only predicates.
    index("chatbot_file_associations_file_id_idx").on(table.fileId),
  ],
).enableRLS();

// File chunks table for RAG
export const fileChunks = pgTable(
  "file_chunks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fileId: uuid("file_id")
      .references(() => userFiles.id, { onDelete: "cascade" })
      .notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    embedding: vector("embedding", { dimensions: 1536 }), // Must match EMBEDDING_MODEL.dimensions in packages/ai/src/models.ts
    tokenCount: integer("token_count"),
    metadata: jsonb("metadata")
      .$type<{
        pageNumber?: number;
        section?: string;
      }>()
      .default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    // DB-01: HNSW vector index for cosine similarity search (per D-02: m=24, ef_construction=128)
    index("file_chunks_embedding_idx")
      .using("hnsw", table.embedding.op("vector_cosine_ops"))
      .with({ m: 24, ef_construction: 128 }),
    // DB-02: B-tree index for fileId lookups
    index("file_chunks_file_id_idx").on(table.fileId),
    // DB-05: Unique constraint preventing duplicate chunks per file (per D-04: requires dedup first)
    unique("file_chunks_file_id_chunk_index_unique").on(
      table.fileId,
      table.chunkIndex,
    ),
  ],
).enableRLS();

// Conversations table
export const conversations = pgTable(
  "conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatbotId: uuid("chatbot_id")
      .references(() => chatbots.id, { onDelete: "cascade" })
      .notNull(),
    sessionId: text("session_id").notNull().unique(), // Generated server-side
    metadata: jsonb("metadata")
      .$type<{
        userAgent?: string;
        referrer?: string;
        /** ISO time a chat turn claimed this session; absent when idle (#465). */
        activeTurnAt?: string;
      }>()
      .default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("conversations_chatbot_id_created_at_idx").on(
      table.chatbotId,
      table.createdAt,
    ),
  ],
).enableRLS();

// Messages table
export const messages = pgTable(
  "messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .references(() => conversations.id, { onDelete: "cascade" })
      .notNull(),
    role: text("role").notNull(), // 'user', 'assistant', 'system'
    content: text("content").notNull(),
    metadata: jsonb("metadata")
      .$type<{
        sources?: Array<{
          fileName: string;
          chunkIndex: number;
          similarity: number;
          // Optional: only agentic-retrieval sources carry page numbers.
          pageNumber?: number | null;
        }>;
        responseTime?: number;
        model?: string;
        // Where the turn's time went, in ms. Mirrors TurnTiming in
        // apps/web/src/server/chat/turn-timing.ts (duplicated because this
        // package must not import app code). responseTime above starts at the
        // stream, so totalMs is the real server-side wait.
        timing?: {
          preStreamMs: number;
          contextMs: number;
          embeddingMs?: number;
          searchMs?: number;
          firstTokenMs?: number;
          totalMs: number;
        };
        ragUsed?: boolean;
        // Structured study-tool payloads: the assistant UIMessage `parts`
        // (incl. tool-call parts). Typed `unknown[]` here because this package
        // must not import app code or the `ai` package; the app casts to
        // UIMessagePart[] when rehydrating.
        parts?: unknown[];
        partsVersion?: number;
        truncated?: boolean;
        interrupted?: boolean;
      }>()
      .default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    // Composite index for history queries: WHERE conversation_id = ? ORDER BY created_at DESC
    index("messages_conversation_id_created_at_idx").on(
      table.conversationId,
      table.createdAt,
    ),
    // Trigram index for searchConversations ILIKE '%term%' scans. Requires
    // pg_trgm (see migration that creates the extension).
    index("messages_content_trgm_idx").using(
      "gin",
      sql`${table.content} gin_trgm_ops`,
    ),
  ],
).enableRLS();

// Student study-tool responses (quiz answers now; flashcards / test / mindmap
// later). One append-only row per completed attempt. General across study-tool
// types: `toolName` discriminates and `response` is a per-tool JSONB payload
// (the app owns the typed shape; the db package stays generic). Keyed by
// `toolCallId` (identical in the live stream and persisted `messages.metadata.
// parts`) so an attempt links to the exact tool part shown, sidestepping the
// live-UIMessage-id vs persisted-row-id mismatch.
export const studyToolResponses = pgTable(
  "study_tool_responses",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .references(() => conversations.id, { onDelete: "cascade" })
      .notNull(),
    toolCallId: text("tool_call_id").notNull(),
    toolName: text("tool_name").notNull(),
    // 1-based, incremented per retake. Derived via count+1 at insert time; the
    // unique index below makes it trustworthy -- concurrent submissions that
    // read the same count conflict on insert, and the writer re-reads and
    // retries (see recordStudyResponse).
    attempt: integer("attempt").notNull(),
    response: jsonb("response").$type<unknown>().notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("study_tool_responses_conversation_tool_call_idx").on(
      table.conversationId,
      table.toolCallId,
    ),
    // Guarantees attempt numbers are unique per tool instance so the column is
    // safe to build on (analytics, ordering).
    uniqueIndex("study_tool_responses_attempt_unique_idx").on(
      table.conversationId,
      table.toolCallId,
      table.attempt,
    ),
  ],
).enableRLS();

export const messageRatingEnum = pgEnum("message_rating", ["up", "down"]);

// A student's thumbs up/down on one assistant message. Anonymous: keyed by the
// chat session, not a user. One row per (message, session) -- re-rating updates
// it in place, so the professor's totals count each student's latest opinion
// once. `chatbotId` is denormalized from the message's conversation so the
// analytics card can count a chatbot's ratings without joining messages.
export const messageRatings = pgTable(
  "message_ratings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    messageId: uuid("message_id")
      .references(() => messages.id, { onDelete: "cascade" })
      .notNull(),
    chatbotId: uuid("chatbot_id")
      .references(() => chatbots.id, { onDelete: "cascade" })
      .notNull(),
    sessionId: text("session_id").notNull(),
    rating: messageRatingEnum("rating").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    unique("message_ratings_message_id_session_id_unique").on(
      table.messageId,
      table.sessionId,
    ),
    // The professor's ratings card: one chatbot, a recent time window.
    index("message_ratings_chatbot_id_updated_at_idx").on(
      table.chatbotId,
      table.updatedAt,
    ),
  ],
).enableRLS();

// Analytics table
export const analytics = pgTable(
  "analytics",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatbotId: uuid("chatbot_id")
      .references(() => chatbots.id, { onDelete: "cascade" })
      .notNull(),
    eventType: text("event_type").notNull(), // 'session_start', 'message_sent', etc.
    eventData: jsonb("event_data")
      .$type<{
        sessionId?: string;
        messageLength?: number;
        responseLength?: number;
        responseTime?: number;
        ragUsed?: boolean;
        ragSimilarityScore?: number;
        sourcesCount?: number;
        question?: string;
        // Voice transcription event fields
        audioBytes?: number;
        durationSeconds?: number | null;
        transcriptLength?: number;
        surface?: "authenticated" | "shared";
      }>()
      .default({}),
    sessionId: text("session_id"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    index("analytics_chatbot_event_type_created_at_idx").on(
      table.chatbotId,
      table.eventType,
      table.createdAt,
    ),
    index("analytics_chatbot_event_type_session_id_idx").on(
      table.chatbotId,
      table.eventType,
      table.sessionId,
    ),
    index("analytics_chatbot_event_type_rag_used_idx").on(
      table.chatbotId,
      table.eventType,
      sql`(${table.eventData}->>'ragUsed')`,
    ),
  ],
).enableRLS();

// Email delivery tracking table
export const emailDeliveries = pgTable(
  "email_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    emailType: emailTypeEnum("email_type").notNull(),
    recipientEmail: text("recipient_email").notNull(),
    subject: text("subject").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    resendMessageId: text("resend_message_id"),
    qstashMessageId: text("qstash_message_id"),
    deliveryStatus: emailDeliveryStatusEnum("delivery_status")
      .default("queued")
      .notNull(),
    errorMessage: text("error_message"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().default({}),
    lastEventAt: timestamp("last_event_at"),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("email_deliveries_resend_message_id_idx").on(table.resendMessageId),
    // Per-recipient lookups: the registration email cap and account deletion.
    index("email_deliveries_recipient_created_idx").on(
      table.recipientEmail,
      table.createdAt,
    ),
  ],
).enableRLS();

export const crawlSources = pgTable(
  "crawl_sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id")
      .references(() => user.id, { onDelete: "cascade" })
      .notNull(),
    rootUrl: text("root_url").notNull(),
    status: crawlStatusEnum("status").default("pending").notNull(),
    enabled: boolean("enabled").default(true).notNull(),
    crawlDepth: integer("crawl_depth").default(3).notNull(),
    maxPages: integer("max_pages").default(10).notNull(),
    includePatterns: jsonb("include_patterns").$type<string[]>().default([]),
    excludePatterns: jsonb("exclude_patterns").$type<string[]>().default([]),
    lastCrawledAt: timestamp("last_crawled_at"),
    metadata: jsonb("metadata").$type<CrawlSourceMetadata>().default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [index("idx_crawl_sources_user_id").on(table.userId)],
).enableRLS();

export const crawledPages = pgTable(
  "crawled_pages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    crawlSourceId: uuid("crawl_source_id")
      .references(() => crawlSources.id, { onDelete: "cascade" })
      .notNull(),
    userFileId: uuid("user_file_id").references(() => userFiles.id, {
      onDelete: "cascade",
    }),
    url: text("url").notNull(),
    title: text("title"),
    contentHash: text("content_hash"),
    depth: integer("depth").default(0).notNull(),
    status: crawledPageStatusEnum("status").default("pending").notNull(),
    metadata: jsonb("metadata").$type<CrawledPageMetadata>().default({}),
    createdAt: timestamp("created_at").defaultNow().notNull(),
    updatedAt: timestamp("updated_at").defaultNow().notNull(),
  },
  (table) => [
    index("idx_crawled_pages_source_status").on(
      table.crawlSourceId,
      table.status,
    ),
    uniqueIndex("idx_crawled_pages_source_url").on(
      table.crawlSourceId,
      table.url,
    ),
    // Speeds up userFileId lookups from RAG retrieval and orphan
    // detection. Partial index (WHERE user_file_id IS NOT NULL) keeps
    // the index small since pending pages have no userFileId.
    index("idx_crawled_pages_user_file_id").on(table.userFileId),
  ],
).enableRLS();

// Junction table: Associates web sources (crawl sources) with chatbots (many-to-many)
export const chatbotCrawlSourceAssociations = pgTable(
  "chatbot_crawl_source_associations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatbotId: uuid("chatbot_id")
      .references(() => chatbots.id, { onDelete: "cascade" })
      .notNull(),
    crawlSourceId: uuid("crawl_source_id")
      .references(() => crawlSources.id, { onDelete: "cascade" })
      .notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (table) => [
    // Composite uniqueIndex doubles as a B-tree on chatbotId (leading column) + unique constraint on (chatbotId, crawlSourceId). Name abbreviated ("assoc") to stay under Postgres's 63-char identifier limit.
    uniqueIndex("chatbot_crawl_source_assoc_chatbot_id_crawl_source_id_idx").on(
      table.chatbotId,
      table.crawlSourceId,
    ),
    // B-tree on crawlSourceId for lookups keyed by source alone (crawl
    // processor, attach/detach backfill, get-attachable). The composite above
    // is chatbotId-leading and can't serve crawlSourceId-only predicates.
    index("idx_chatbot_crawl_source_assoc_crawl_source_id").on(
      table.crawlSourceId,
    ),
  ],
).enableRLS();

export const userRelations = relations(user, ({ many }) => ({
  chatbots: many(chatbots),
  sessions: many(session),
  accounts: many(account),
  approvedDomainsCreated: many(approvedDomains),
  files: many(userFiles),
  crawlSources: many(crawlSources),
}));

export const sessionRelations = relations(session, ({ one }) => ({
  user: one(user, {
    fields: [session.userId],
    references: [user.id],
  }),
}));

export const accountRelations = relations(account, ({ one }) => ({
  user: one(user, {
    fields: [account.userId],
    references: [user.id],
  }),
}));

export const approvedDomainsRelations = relations(
  approvedDomains,
  ({ one }) => ({
    createdBy: one(user, {
      fields: [approvedDomains.createdBy],
      references: [user.id],
    }),
  }),
);

export const chatbotsRelations = relations(chatbots, ({ one, many }) => ({
  user: one(user, {
    fields: [chatbots.userId],
    references: [user.id],
  }),
  fileAssociations: many(chatbotFileAssociations),
  conversations: many(conversations),
  analytics: many(analytics),
  messageRatings: many(messageRatings),
  crawlSourceAssociations: many(chatbotCrawlSourceAssociations),
}));

export const userFilesRelations = relations(userFiles, ({ one, many }) => ({
  user: one(user, {
    fields: [userFiles.userId],
    references: [user.id],
  }),
  chatbotAssociations: many(chatbotFileAssociations),
  chunks: many(fileChunks),
}));

export const chatbotFileAssociationsRelations = relations(
  chatbotFileAssociations,
  ({ one }) => ({
    chatbot: one(chatbots, {
      fields: [chatbotFileAssociations.chatbotId],
      references: [chatbots.id],
    }),
    file: one(userFiles, {
      fields: [chatbotFileAssociations.fileId],
      references: [userFiles.id],
    }),
  }),
);

export const fileChunksRelations = relations(fileChunks, ({ one }) => ({
  file: one(userFiles, {
    fields: [fileChunks.fileId],
    references: [userFiles.id],
  }),
}));

export const conversationsRelations = relations(
  conversations,
  ({ one, many }) => ({
    chatbot: one(chatbots, {
      fields: [conversations.chatbotId],
      references: [chatbots.id],
    }),
    messages: many(messages),
    studyToolResponses: many(studyToolResponses),
  }),
);

export const messagesRelations = relations(messages, ({ one, many }) => ({
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
  ratings: many(messageRatings),
}));

export const messageRatingsRelations = relations(messageRatings, ({ one }) => ({
  message: one(messages, {
    fields: [messageRatings.messageId],
    references: [messages.id],
  }),
  chatbot: one(chatbots, {
    fields: [messageRatings.chatbotId],
    references: [chatbots.id],
  }),
}));

export const studyToolResponsesRelations = relations(
  studyToolResponses,
  ({ one }) => ({
    conversation: one(conversations, {
      fields: [studyToolResponses.conversationId],
      references: [conversations.id],
    }),
  }),
);

export const analyticsRelations = relations(analytics, ({ one }) => ({
  chatbot: one(chatbots, {
    fields: [analytics.chatbotId],
    references: [chatbots.id],
  }),
}));

export const crawlSourcesRelations = relations(
  crawlSources,
  ({ one, many }) => ({
    user: one(user, {
      fields: [crawlSources.userId],
      references: [user.id],
    }),
    pages: many(crawledPages),
    chatbotAssociations: many(chatbotCrawlSourceAssociations),
  }),
);

export const chatbotCrawlSourceAssociationsRelations = relations(
  chatbotCrawlSourceAssociations,
  ({ one }) => ({
    chatbot: one(chatbots, {
      fields: [chatbotCrawlSourceAssociations.chatbotId],
      references: [chatbots.id],
    }),
    crawlSource: one(crawlSources, {
      fields: [chatbotCrawlSourceAssociations.crawlSourceId],
      references: [crawlSources.id],
    }),
  }),
);

export const crawledPagesRelations = relations(crawledPages, ({ one }) => ({
  crawlSource: one(crawlSources, {
    fields: [crawledPages.crawlSourceId],
    references: [crawlSources.id],
  }),
  userFile: one(userFiles, {
    fields: [crawledPages.userFileId],
    references: [userFiles.id],
  }),
}));
