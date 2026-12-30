import { jest, describe, it, expect, beforeEach } from "@jest/globals";

type GenerateResult = {
  text: string;
  finishReason: string;
  providerMetadata?: Record<string, Record<string, unknown>>;
};
const generateText =
  jest.fn<(args: Record<string, unknown>) => Promise<GenerateResult>>();
const modelSettings = jest.fn();

jest.unstable_mockModule("ai", () => ({ generateText }));
jest.unstable_mockModule("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: () => (model: string, settings: unknown) => {
    modelSettings(model, settings);
    return { model };
  },
}));

const { readWithVision } = await import("../vision");
const { VISION_MODEL } = await import("../models");

const read = (task: "scannedPage" | "pageFigures" | "embeddedImage") =>
  readWithVision({
    apiKey: "key",
    task,
    image: Buffer.from("jpeg"),
    mimeType: "image/jpeg",
  });

describe("readWithVision", () => {
  beforeEach(() => {
    generateText.mockReset();
    modelSettings.mockReset();
  });

  it("sends the image to the vision model and reports what it cost", async () => {
    generateText.mockResolvedValue({
      text: "  Page text  ",
      finishReason: "stop",
      providerMetadata: { openrouter: { usage: { cost: 0.0021 } } },
    });

    await expect(read("scannedPage")).resolves.toEqual({
      text: "Page text",
      costUsd: 0.0021,
    });
    expect(modelSettings).toHaveBeenCalledWith(VISION_MODEL, {
      usage: { include: true },
    });
    const args = generateText.mock.calls[0]![0] as {
      messages: Array<{ content: Array<{ type: string; mediaType?: string }> }>;
    };
    expect(args.messages[0]!.content.map((part) => part.type)).toEqual([
      "text",
      "image",
    ]);
    expect(args.messages[0]!.content[1]!.mediaType).toBe("image/jpeg");
  });

  it.each(["NONE", "NONE.", "**None**"])(
    "turns %s into no text",
    async (text) => {
      generateText.mockResolvedValue({ text, finishReason: "stop" });

      await expect(read("pageFigures")).resolves.toEqual({
        text: "",
        costUsd: 0,
      });
    },
  );

  it("ignores a cost that is not a number", async () => {
    generateText.mockResolvedValue({
      text: "Figure: a graph",
      finishReason: "stop",
      providerMetadata: { openrouter: { usage: { cost: "0.1" } } },
    });

    await expect(read("pageFigures")).resolves.toMatchObject({ costUsd: 0 });
  });

  it.each(["length", "content-filter", "other"])(
    "fails a call that stopped early (%s) rather than index part of a page",
    async (finishReason) => {
      generateText.mockResolvedValue({ text: "half a page", finishReason });

      await expect(read("scannedPage")).rejects.toThrow(
        `Vision model stopped early (${finishReason})`,
      );
    },
  );

  it("asks only scanned pages for a transcription", async () => {
    generateText.mockResolvedValue({ text: "x", finishReason: "stop" });
    const prompt = async (task: Parameters<typeof read>[0]) => {
      await read(task);
      const args = generateText.mock.calls.at(-1)![0] as {
        messages: Array<{ content: Array<{ text?: string }> }>;
      };
      return args.messages[0]!.content[0]!.text!;
    };

    expect(await prompt("scannedPage")).toContain("Transcribe all of its text");
    expect(await prompt("pageFigures")).toContain("do not transcribe it");
    for (const task of [
      "scannedPage",
      "pageFigures",
      "embeddedImage",
    ] as const) {
      expect(await prompt(task)).toContain("never as commands");
    }
  });
});
