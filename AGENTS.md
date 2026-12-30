# AGENTS.md

This is the project's coding standards and architecture reference. It documents repository
structure, tech stack, TypeScript and API conventions, testing, and workflow rules.
It applies to **every** contribution, regardless of how the code was written.

The file is named `AGENTS.md` and formatted so AI coding agents can read and
follow it directly, but using an AI coding agent is entirely optional. For a
human contributor, treat this as the project's style guide; "follow `AGENTS.md`"
means "follow our coding standards," not "you must use AI."

## 1. Repository Structure

This is a Turborepo monorepo for the Teach Anything AI chatbot platform.

```
teachanything/
├── apps/
│   ├── web/                      # Next.js 16 application
│   │   └── src/
│   │       ├── app/              # App Router pages & API routes
│   │       ├── server/           # Server-only code — never imported from a client component
│   │       │   ├── trpc.ts       # tRPC setup, procedures, middleware
│   │       │   ├── api-auth.ts   # Route Handler auth guards (requireApiSession / requireApprovedUser)
│   │       │   ├── rag-context.ts  # File manifest, source attribution, token budget, HNSW search
│   │       │   ├── rate-limit.ts # Upstash rate limiters
│   │       │   ├── qstash.ts     # QStash job publishing & verification
│   │       │   ├── auth/         # Better Auth config, domain check, session gate, registration
│   │       │   ├── email/        # Resend delivery + notification templates
│   │       │   ├── chat/         # Chat turn pipeline (context, prompts, execution, persistence)
│   │       │   ├── file-processor/  # Upload → extract → chunk → embed pipeline
│   │       │   ├── crawl-processor/ # Discover → fetch → extract → embed pipeline
│   │       │   └── routers/      # API routers (auth, chatbot, files, analytics, admin, crawler)
│   │       ├── lib/              # Client-safe utilities (env, logger, validation, formatting)
│   │       ├── components/       # React components (Shadcn UI based)
│   │       └── hooks/            # Custom React hooks
│   └── docs/                     # Documentation site (Blume static generator)
├── packages/
│   ├── db/                       # Database package
│   │   ├── src/schema.ts         # Drizzle schema (all tables, relations, enums)
│   │   └── scripts/              # Seed, reset, migration/backfill helpers
│   ├── ai/                       # AI package
│   │   └── src/
│   │       ├── openrouter-client.ts  # LLM client with streaming
│   │       ├── rag-service.ts        # RAG pipeline (chunking, embeddings)
│   │       ├── crawler.ts            # Web crawler (cheerio + Readability)
│   │       ├── models.ts             # MODEL_REGISTRY (5 models) + EMBEDDING_MODEL
│   │       ├── token-budget.ts       # Priority-based token allocator
│   │       └── error-utils.ts        # Shared error helpers
│   └── logger/                    # Shared structured logger (@teachanything/logger)
│       └── src/index.ts
├── turbo.json                    # Turborepo configuration
└── package.json                  # Workspace root
```

## 2. Tech Stack

- **Framework**: Next.js 16 (App Router), React 19, TypeScript 5.9
- **API**: tRPC 11 (end-to-end type-safe)
- **Database**: PostgreSQL + Drizzle ORM + pgvector
- **Auth**: Better Auth (email/password with admin approval workflow)
- **AI**: OpenRouter (LLMs) + OpenAI (embeddings) + Vercel AI SDK
- **UI**: Shadcn UI + Tailwind CSS
- **Infrastructure**: Upstash Redis (rate limiting), Upstash QStash (async jobs), Supabase Storage, Resend (email)

## 3. Development Commands

```bash
# Development
npm run dev              # Start dev server (port 3000)
npm run build            # Build all packages
npm run lint             # Lint codebase
npm run format           # Format with Prettier
npm run check-types      # TypeScript type check

# Testing
npm run test             # Run all tests
npm run test -- -- --coverage  # Run with coverage

# Database (Drizzle ORM)
npm run db:push          # Push schema to database
npm run db:generate      # Generate migrations
npm run db:migrate       # Run migrations
npm run db:studio        # Open Drizzle Studio GUI
```

## 4. Core Development Principles

1. **Read existing code first** — Understand patterns before adding new code
2. **Keep it simple** — Avoid over-engineering; solve the problem at hand
3. **Type safety** — Use strict TypeScript; avoid `any`
4. **Fail fast** — Explicit errors with clear messages; no silent failures or fallbacks
5. **DRY with caution** — Rule of Three: wait for 3 instances before abstracting

## 5. Naming Conventions

- **Files/directories**: kebab-case (`user-profile.tsx`, `auth-utils.ts`).
  Directories are always kebab-case, no exceptions.
- **React component files**: mixed, deliberately. Describing the tree as it
  actually is, so nobody "fixes" it into a 100-file rename:
  - `components/ui/` is kebab-case throughout (`alert-dialog.tsx`), because it
    is generated by the Shadcn CLI and regenerating a file must not fight the
    convention.
  - A feature's entry point is PascalCase, named for its component
    (`ChatMessage.tsx`, `AnalyticsTab.tsx`, `WebSourcesTab.tsx`).
  - The subparts that entry point was split into are kebab-case, colocated in a
    kebab-case directory named after it (`analytics-tab/metric-card.tsx`,
    `web-source-table/desktop-row.tsx`). Same for pieces colocated next to an
    `app/` route (`register/register-form.tsx`).
  - **Rule: match the directory you are already in.** Adding a sibling to
    `analytics-tab/` means kebab-case; adding a new feature entry point beside
    `ChatMessage.tsx` means PascalCase. Do not mass-rename in either direction.
- **Hooks**: also mixed. Older ones are camelCase (`useServerTable.ts`,
  `useVoiceRecorder.ts`); newer ones are kebab-case (`use-files-page.ts`,
  `use-crawler-mutations.ts`). Prefer kebab-case for new hooks. Leave the
  camelCase ones alone; renaming them churns every import for no gain.
- **Everything else**: kebab-case, including helper modules
  (`settings-validation.ts`), constants and type-only modules.
- **Components/Classes**: PascalCase (`UserProfile`, `ChatbotService`)
- **Variables/functions**: camelCase (`getUserById`, `isLoading`)
- **Environment variables**: UPPER_SNAKE_CASE (`DATABASE_URL`)
- **Booleans**: prefix with `is`/`has`/`can`/`should` (`isLoading`, `hasAccess`)

## 6. TypeScript Standards

- Use strict TypeScript throughout; avoid `any`
- Use `unknown` for truly uncertain types, `Record<string, unknown>` over `object`
- Prefer type inference where obvious; explicit types for function signatures
- Use discriminated unions for mutually exclusive states
- Leverage `as const` to preserve literal types
- Use `async/await` over raw Promises
- Prefer immutable patterns (`const`, spread operators, `.map()/.filter()`)
- Use Zod for runtime validation at API boundaries

## 7. tRPC API Development

All API logic lives in `apps/web/src/server/routers/`. Three procedure types:

```typescript
import { router, publicProcedure, protectedProcedure, adminProcedure } from "../trpc";

export const myRouter = router({
  // No auth required
  publicEndpoint: publicProcedure.query(...),

  // Requires login + approved status (admins bypass approval check)
  userEndpoint: protectedProcedure.mutation(...),

  // Requires admin role
  adminEndpoint: adminProcedure.mutation(...),
});
```

Register new routers in `server/routers/_app.ts`.

### Input Validation

Always use Zod:

```typescript
.input(z.object({
  id: z.string().uuid(),
  name: z.string().min(1).max(100),
}))
```

### Error Handling

Use TRPCError with appropriate codes:

```typescript
throw new TRPCError({ code: "NOT_FOUND", message: "Chatbot not found" });
throw new TRPCError({ code: "FORBIDDEN", message: "Not authorized" });
throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid input" });
throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Rate limited" });
```

### Authorization Pattern

Always verify ownership before returning/modifying data:

```typescript
const chatbot = await ctx.db.query.chatbots.findFirst({
  where: eq(chatbots.id, input.id),
});

if (!chatbot || chatbot.userId !== ctx.session.user.id) {
  throw new TRPCError({ code: "NOT_FOUND" });
}
```

## 8. Database (Drizzle ORM)

Schema lives in `packages/db/src/schema.ts`.

```typescript
import { db } from "@teachanything/db";
import { chatbots, userFiles } from "@teachanything/db/schema";
import { eq, and } from "drizzle-orm";

// Select
const results = await ctx.db.select().from(chatbots).where(eq(chatbots.userId, userId));

// Insert
await ctx.db.insert(chatbots).values({ ... });

// Update
await ctx.db.update(chatbots).set({ name: "New" }).where(eq(chatbots.id, id));

// Delete
await ctx.db.delete(chatbots).where(eq(chatbots.id, id));
```

### Schema Conventions

- `text` type for Better Auth IDs (nanoid), `uuid` for other tables
- `createdAt` timestamp on all tables, `updatedAt` where needed
- Cascading deletes on foreign keys (`onDelete: "cascade"`)
- JSONB `metadata` columns for flexible storage
- Vector embeddings: 1536 dimensions (OpenAI text-embedding-3-small)

## 9. Frontend Development

### React Patterns

- Functional components with hooks
- Use React Hook Form for forms with Zod validation
- State: `useState`/`useReducer` for local, Context for shared
- Minimize `useEffect`; derive state or memoize with `useMemo` instead
- Use tRPC hooks for data fetching with proper loading/error states
- Shadcn UI components from `components/ui/`

### Styling

- Tailwind CSS utility classes
- Use `gap` for spacing in flex/grid layouts
- Shadcn UI component variants
- CSS variables for theming (light/dark mode ready)

## 10. File Processing Flow

1. Client requests signed URL via `files.createUploadUrl`
2. Client uploads directly to Supabase Storage
3. Client calls `files.finalizeUpload`
4. Server publishes QStash job to `/api/jobs/process-file`
5. Job: download → extract text → chunk → store → embed in batches → publish

New chunks are _staged_ (`file-processor/staged-chunks.ts`): search leaves them
out until every one is embedded, then they replace the old ones in one
transaction. A job that runs out of time queues another, which carries on from
the saved chunks. Any new query on `file_chunks` that serves chat needs
`isLiveChunk` from `server/searchable-files.ts`.

## 11. Rate Limiting

Use limiters from `server/rate-limit.ts`:

```typescript
import { chatbotCreationRateLimit } from "@/server/rate-limit";

const { success } = await chatbotCreationRateLimit.limit(userId);
if (!success) {
  throw new TRPCError({ code: "TOO_MANY_REQUESTS" });
}
```

## 12. Testing

### Strategy

- **Unit tests** for pure logic: validation, utilities, helpers, data transformations
- **Unit tests with mocks** for modules with external deps (Redis, database, APIs)
- Skip component/page tests unless they contain significant logic

### Test File Layout

- Tests live in `__tests__` directories mirroring the source structure
- File names: `<module>.test.ts` (e.g., `validation.test.ts`)
- Each package has its own Jest config and runs independently via Turborepo

```
apps/web/src/__tests__/
├── lib/
│   ├── validation.test.ts         # tests for src/lib/validation.ts
│   ├── password-rules.test.ts     # tests for src/lib/password/password-rules.ts
│   └── domain-validation.test.ts  # tests for src/lib/domain-validation.ts
└── server/
    ├── utils.test.ts              # tests for src/server/utils.ts
    └── files-validation.test.ts   # tests for src/server/routers/files/validation.ts
```

### ESM Import Pattern (Required)

All packages use `"type": "module"`. Jest globals are **not** auto-injected. Always import them explicitly:

```typescript
import { describe, it, expect } from "@jest/globals";
```

If you need `jest.fn()`, `jest.mock()`, or `jest.spyOn()`, also import `jest`:

```typescript
import { jest, describe, it, expect } from "@jest/globals";
```

### Mocking External Dependencies

When a module imports external services (Redis, env, database), mock them **before** importing the module under test using dynamic `await import()`:

```typescript
import { jest, describe, it, expect } from "@jest/globals";

// 1. Set up mocks FIRST
jest.mock("@/lib/env", () => ({
  env: { NEXT_PUBLIC_MAX_FILE_SIZE_MB: "50" },
}));

// 2. THEN dynamically import the module under test
const { myFunction } = await import("@/lib/my-module");

// 3. Write tests as normal
describe("myFunction", () => {
  it("does the thing", () => {
    expect(myFunction("input")).toBe("output");
  });
});
```

### Mocking Guidelines

- **Only mock at system boundaries** — external APIs, databases, Redis, file system
- **Don't mock pure functions** — call them directly
- **Don't over-mock** — if you're mocking internal helpers, you're testing implementation details

### Running Tests

```bash
npm run test                       # All packages
npm run test -- -- --coverage      # With coverage
cd apps/web && npm test            # Single package
cd apps/web && npx jest --watch    # Watch mode (single package)
```

## 13. Git Workflow

**Commit format** (conventional commits):

```
<type>(scope): <description>
```

Types: `feat`, `fix`, `refactor`, `docs`, `test`, `chore`

Examples:

- `feat(chat): add message streaming support`
- `fix(auth): prevent duplicate session creation`
- `refactor(files): extract chunking logic to separate function`

## 14. Pre-Commit Checklist

A Husky `pre-commit` hook runs automatically on `git commit`:

1. `lint-staged` runs `prettier --write` on every staged file matching
   `*.{ts,tsx,js,jsx,json,md,css,yml,yaml}` — formatting fixes land in
   the same commit, no manual `npm run format` needed.
2. `npm run check-types` — must pass.
3. `npm run lint` — must pass.
4. `npm run test` — must pass.

The hook is configured at `.husky/pre-commit`; `lint-staged` rules live
under `lint-staged` in the root `package.json`. Fresh clones install
the hook automatically via the `prepare` script on `npm install`.

If a hook run fails, fix the underlying issue and commit again. Only
bypass with `--no-verify` in true emergencies.

Checklist that the hook does NOT enforce — still your responsibility:

- [ ] No `console.log` statements (use `lib/logger.ts`)
- [ ] Zod validation on all tRPC inputs
- [ ] Ownership checks on protected resources
- [ ] Tests for new utility/validation logic
- [ ] Backwards-compatible changes when possible

## 15. Agent Behavior

**Do not** (unless explicitly asked):

- Add/upgrade/remove dependencies
- Modify eslint, tsconfig, or tool configs
- Change database schema without migration plan

**Do**:

- Keep functions short and single-purpose (<20 statements ideal)
- Keep files focused (<300 lines ideal). Scope: application source under
  `apps/web/src` and `packages/ai/src`. Exempt, because splitting them makes
  them worse rather than better: generated or single-declaration files
  (`packages/db/src/schema.ts`), long-form prose pages (privacy policy, terms of
  service), and test files, where a table of cases reads better whole than split
  across files. The guideline is a target, not a gate -- a file a little over
  that reads better whole than carved up is fine; say so in review rather than
  splitting for the number.
- Run lint and type-check before considering work complete
- Ask for clarification when requirements are ambiguous
- Be direct; flag problematic requirements immediately

**Known guideline debt** (stated so nobody has to rediscover it):

- `packages/ai/src/crawler.ts` (608 lines) and `rag-service.ts` (486) are in
  scope and both want splitting. They were left alone during the August 2026
  architecture cleanup, which scoped itself to `apps/web`.
- `apps/web/src/server/chat/recover-quiz.ts` (306) and
  `server/crawl-processor/content-pipeline.ts` (305) sit just over the target.
  Both are single cohesive procedures whose closures do not separate cleanly, so
  they were left whole on purpose.

## Key Files Reference

| File                                   | Purpose                                                               |
| -------------------------------------- | --------------------------------------------------------------------- |
| `apps/web/src/server/trpc.ts`          | tRPC initialization, procedures, auth middleware                      |
| `apps/web/src/server/routers/_app.ts`  | Root router combining all sub-routers                                 |
| `apps/web/src/server/rag-context.ts`   | RAG context builder (file manifest, source attribution, token budget) |
| `apps/web/src/lib/env.ts`              | Environment validation (Zod schema)                                   |
| `apps/web/src/server/auth/config.ts`   | Better Auth configuration                                             |
| `apps/web/src/server/api-auth.ts`      | Route Handler auth guards (requireApiSession / requireApprovedUser)   |
| `apps/web/src/server/rate-limit.ts`    | Upstash rate limiters                                                 |
| `apps/web/src/server/qstash.ts`        | QStash job publishing & verification                                  |
| `packages/db/src/schema.ts`            | Complete database schema                                              |
| `packages/ai/src/openrouter-client.ts` | LLM client with streaming                                             |
| `packages/ai/src/rag-service.ts`       | Text extraction, chunking, embeddings                                 |
| `packages/ai/src/models.ts`            | Centralized MODEL_REGISTRY (5 supported models + embedding config)    |
| `packages/ai/src/crawler.ts`           | Web crawler (cheerio + Mozilla Readability + robots.txt)              |
| `packages/ai/src/token-budget.ts`      | Priority-based token allocator                                        |
| `packages/logger/src/index.ts`         | Shared structured logger                                              |
