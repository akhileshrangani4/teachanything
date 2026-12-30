import { jest, describe, it, expect } from "@jest/globals";

let loads = 0;
jest.unstable_mockModule("js-tiktoken", () => ({
  getEncoding: () => {
    loads++;
    return { encode: (text: string) => text.split(" ") };
  },
}));

const { createRAGService } = await import("../rag-service");

describe("countTokens", () => {
  it("loads the tokenizer once, however many calls and services there are", async () => {
    const services = [createRAGService(), createRAGService()];

    const counts = await Promise.all(
      Array.from({ length: 1000 }, (_, i) =>
        services[i % 2]!.countTokens("one two three"),
      ),
    );

    expect(new Set(counts)).toEqual(new Set([3]));
    expect(loads).toBe(1);
  });
});
