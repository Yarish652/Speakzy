import { describe, expect, it } from "vitest";
import { tutorRequestSchema } from "./aiSchemas.js";

describe("tutorRequestSchema", () => {
  it("requires a non-empty tool-call id and tool history call id", () => {
    const invalidToolCalls = [
      { name: "lookup_examples", args: { query: "hello" } },
      { id: "", name: "lookup_examples", args: { query: "hello" } },
    ];

    for (const toolCall of invalidToolCalls) {
      expect(
        tutorRequestSchema.safeParse({
          message: "Help me",
          history: [{ role: "assistant", toolCalls: [toolCall] }],
        }).success
      ).toBe(false);
    }

    for (const toolCallId of [undefined, ""]) {
      expect(
        tutorRequestSchema.safeParse({
          message: "Help me",
          history: [
            {
              role: "tool",
              ...(toolCallId === undefined ? {} : { toolCallId }),
              name: "lookup_examples",
              content: { examples: [] },
            },
          ],
        }).success
      ).toBe(false);
    }
  });

  it("requires assistant history to contain text or a tool call", () => {
    for (const content of [undefined, "   "]) {
      expect(
        tutorRequestSchema.safeParse({
          message: "Help me",
          history: [{ role: "assistant", content }],
        }).success
      ).toBe(false);
    }

    expect(
      tutorRequestSchema.safeParse({
        message: "Help me",
        history: [{ role: "assistant", content: "Let me check." }],
      }).success
    ).toBe(true);

    expect(
      tutorRequestSchema.safeParse({
        message: "Help me",
        history: [
          {
            role: "assistant",
            toolCalls: [
              {
                id: "call_1",
                name: "lookup_examples",
                args: { query: "hello" },
              },
            ],
          },
        ],
      }).success
    ).toBe(true);
  });

  it("preserves Gemini provider metadata on assistant tool calls", () => {
    const metadata = {
      functionCall: {
        name: "lookup_examples",
        args: { query: "hello" },
      },
      thoughtSignature: "signature-123",
    };

    const result = tutorRequestSchema.safeParse({
      message: "Help me",
      history: [
        {
          role: "assistant",
          toolCalls: [
            {
              id: "call_1",
              name: "lookup_examples",
              args: { query: "hello" },
              providerMetadata: metadata,
            },
          ],
        },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.data.history[0].toolCalls[0].providerMetadata).toEqual(
      metadata
    );
  });
});
