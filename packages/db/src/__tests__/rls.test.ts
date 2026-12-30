import { describe, it, expect } from "@jest/globals";
import { is } from "drizzle-orm";
import { PgTable, getTableConfig } from "drizzle-orm/pg-core";
import * as schema from "../schema";

// Supabase exposes every table in `public` through its REST API, reachable
// with the anon key that ships in the browser bundle. A table without row
// level security is readable and writable by anyone holding that key. The app
// connects as the table owner, which bypasses RLS, so enabling it with no
// policies locks out the API without affecting the app.
describe("row level security", () => {
  const tables = Object.values(schema).filter((value) => is(value, PgTable));

  it("finds the schema's tables", () => {
    expect(tables.length).toBeGreaterThan(0);
  });

  it.each(tables.map((table) => [getTableConfig(table).name, table]))(
    "enables RLS on %s",
    (_name, table) => {
      expect(getTableConfig(table as PgTable).enableRLS).toBe(true);
    },
  );
});
