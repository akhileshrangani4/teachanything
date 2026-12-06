import { describe, it, expect } from "@jest/globals";
import { PgDialect } from "drizzle-orm/pg-core";
import { isSearchableFile } from "@/server/searchable-files";

describe("isSearchableFile", () => {
  it("lets search read completed files and files being reprocessed", () => {
    const { sql, params } = new PgDialect().sqlToQuery(isSearchableFile);

    expect(sql).toContain('"user_files"."processing_status" = $1');
    expect(sql).toContain('"user_files"."processing_status" = $2');
    expect(sql).toContain("->> 'reprocessing'");
    expect(params).toEqual(["completed", "processing"]);
  });
});
