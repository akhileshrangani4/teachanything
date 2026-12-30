import {
  jest,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
} from "@jest/globals";
import { createOpenRouterClient } from "../openrouter-client";

const realFetch = globalThis.fetch;
const fetchMock = jest.fn<typeof fetch>();

const failure = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message, type: "x", code: "x" } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const success = () =>
  new Response(
    JSON.stringify({
      data: [{ index: 0, embedding: [0.1, 0.2] }],
      usage: { prompt_tokens: 1 },
    }),
    { headers: { "Content-Type": "application/json" } },
  );

const embedOnce = () =>
  createOpenRouterClient("or-key", "openai-key").generateEmbedding("question", {
    retries: 2,
    sdkRetries: 0,
  });

beforeEach(() => {
  fetchMock.mockReset();
  globalThis.fetch = fetchMock;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("generateEmbedding with the AI SDK's retries off", () => {
  it("asks once when the OpenAI balance is empty", async () => {
    fetchMock.mockImplementation(async () =>
      failure(429, "You have no credits remaining. Add credits to continue."),
    );
    await expect(embedOnce()).rejects.toThrow("no credits remaining");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries a server error whose message names no status", async () => {
    fetchMock
      .mockImplementationOnce(async () =>
        failure(500, "The server had an error while processing your request."),
      )
      .mockImplementationOnce(async () => success());
    await expect(embedOnce()).resolves.toEqual([0.1, 0.2]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a request that ran out of time", async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
        }),
    );
    await expect(
      createOpenRouterClient("or-key", "openai-key").generateEmbedding(
        "question",
        { retries: 2, sdkRetries: 0, abortSignal: AbortSignal.timeout(20) },
      ),
    ).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
