import { describe, it, expect } from "@jest/globals";
import {
  streamText,
  stepCountIs,
  tool,
  createUIMessageStream,
  type InferUIMessageChunk,
} from "ai";
import { MockLanguageModelV3, convertArrayToReadableStream } from "ai/test";
import { z } from "zod";
import { studyTools, type StudyUIMessage } from "@/server/chat/study-tools";
import { stripRetrievalOutputs } from "@/server/chat/stream-filter";
import { repairQuizToolParts } from "@/server/chat/repair-quiz-parts";
import { recoverLeakedQuiz } from "@/server/chat/recover-quiz";
import { assistantMessageForDb } from "@/lib/chat/ui-messages";
import { isRetrievalToolPart } from "@/lib/retrieval-tool-names";
import { MAX_AGENT_STEPS } from "@/server/chat/turn-end";

type Chunk = InferUIMessageChunk<StudyUIMessage>;
type Step = {
  text?: string;
  call?: { name: string; args: unknown };
  finish: string;
};

/**
 * Replica of the decision logic in `streamChat`'s `execute` + `onFinish`, run
 * over the real AI SDK with a scripted multi-step model.
 *
 * `hasVisibleAnswer` must span EVERY step, or a turn that answered early and
 * ended on a tool call looks empty and the fallback appends a second,
 * independently generated answer. That shipped once, so it is pinned here.
 *
 * Not replicated: production also discounts the text of a turn cut off
 * mid-search, and holds back the stream's error chunks (`cutOffMidSearch`,
 * `recordTurnChunk`). cut-off-turn.test.ts pins those against the real
 * `executeTurn`.
 */
async function runTurn(script: Step[]) {
  let call = 0;
  let fallbackRan = false;

  const model = () =>
    new MockLanguageModelV3({
      doStream: async () => {
        const step = script[call] ?? { finish: "stop" };
        call++;
        const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
        if (step.text) {
          parts.push({ type: "text-start", id: `t${call}` });
          parts.push({ type: "text-delta", id: `t${call}`, delta: step.text });
          parts.push({ type: "text-end", id: `t${call}` });
        }
        if (step.call) {
          parts.push({
            type: "tool-call",
            toolCallId: `c${call}`,
            toolName: step.call.name,
            input: JSON.stringify(step.call.args),
          });
        }
        parts.push({
          type: "finish",
          finishReason: { unified: step.finish, raw: step.finish },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        });
        return { stream: convertArrayToReadableStream(parts as never) };
      },
    });

  const tools = {
    ...studyTools,
    search_documents: tool({
      description: "search",
      inputSchema: z.object({ query: z.string() }),
      execute: async () => "a passage about gender performativity",
    }),
  };

  const stream = createUIMessageStream<StudyUIMessage>({
    onError: (e) => String(e),
    execute: async ({ writer }) => {
      const primary = streamText({
        model: model(),
        prompt: "quiz me on the gender theory chapter",
        tools,
        stopWhen: stepCountIs(MAX_AGENT_STEPS),
      });

      const source = primary
        .toUIMessageStream<StudyUIMessage>({
          sendReasoning: false,
          sendFinish: false,
        })
        .pipeThrough(stripRetrievalOutputs())
        .pipeThrough(repairQuizToolParts())
        .pipeThrough(
          recoverLeakedQuiz({
            chatbotId: "cb1",
            modelId: "test-model",
            turn: "primary",
          }),
        );
      const reader = source.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        writer.write(value);
      }

      const [primaryText, steps] = await Promise.all([
        primary.text,
        primary.steps,
      ]);
      const stepsText = steps.map((s) => s.text ?? "").join("");
      const turnText = stepsText.trim() ? stepsText : primaryText;

      const calls = steps.flatMap((s) => s.toolCalls ?? []);
      const producedQuiz = calls.some((c) => c.toolName === "showQuiz");

      const hasVisibleAnswer = Boolean(turnText.trim()) || producedQuiz;
      if (!hasVisibleAnswer) {
        fallbackRan = true;
        writer.write({ type: "text-start", id: "fb" } as Chunk);
        writer.write({
          type: "text-delta",
          id: "fb",
          delta: "What topic are you interested in?",
        } as Chunk);
        writer.write({ type: "text-end", id: "fb" } as Chunk);
      }
    },
    onFinish: ({ responseMessage }) => {
      const kept = responseMessage.parts.filter(
        (p) => !isRetrievalToolPart(p.type),
      );
      persisted = assistantMessageForDb({ ...responseMessage, parts: kept });
    },
  });

  let persisted: { content: string; parts: StudyUIMessage["parts"] } = {
    content: "",
    parts: [],
  };
  const reader = stream.getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  return { ...persisted, fallbackRan, modelCalls: call };
}

describe("streamChat turn semantics", () => {
  it("does not append a fallback answer when an earlier step already answered", async () => {
    const r = await runTurn([
      {
        text: "Gender is performative, per Butler.",
        call: { name: "search_documents", args: { query: "gender" } },
        finish: "tool-calls",
      },
      { finish: "stop" },
    ]);
    expect(r.content).toContain("Gender is performative, per Butler.");
    expect(r.content).not.toContain("What topic are you interested in?");
    expect(r.fallbackRan).toBe(false);
  });

  it("still runs the fallback for a genuinely empty turn", async () => {
    const r = await runTurn([{ finish: "stop" }]);
    expect(r.fallbackRan).toBe(true);
  });

  it("renders a leaked quiz as a tool part and never as an answer key", async () => {
    const leak = `Here are 5 questions on the gender theory chapter.\n\n[showQuiz(quiz_title="Gender Theory and Barbie", questions=${JSON.stringify(
      [1, 2, 3, 4, 5, 6].map((i) => ({
        question: `Q${i}: what does Barbie stage about gender?`,
        options: ["A", "B", "C", "D"],
        answer: "B",
        explanation: `Because ${i}.`,
      })),
    )})]`;
    const r = await runTurn([{ text: leak, finish: "stop" }]);

    const quiz = r.parts.find((p) => p.type === "tool-showQuiz") as
      { input: { questions: unknown[] } } | undefined;
    expect(quiz).toBeDefined();
    expect(quiz!.input.questions).toHaveLength(5); // trimmed to the ceiling
    expect(r.content).toContain("Here are 5 questions");
    expect(r.content).not.toContain("showQuiz(");
    expect(r.content).not.toContain("explanation");
    expect(r.fallbackRan).toBe(false);
  });
});
