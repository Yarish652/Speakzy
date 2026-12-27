
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { runTurn } from "./runTurn.js";
import { createFakeModel } from "./fakeModel.js";

const fallbackText =
  "I couldn't complete that response. Please try again.";

function reply(overrides = {}) {
  return {
    text: "",
    toolCalls: [],
    raw: null,
    usage: {
      inputTokens: 10,
      outputTokens: 5,
    },
    ...overrides,
  };
}

function makeTool(name, execute, inputSchema = z.object({}).strict()) {
  return {
    name,
    description: `Test tool: ${name}`,
    inputSchema,
    execute,
  };
}

describe("runTurn", () => {
  it("returns a plain model reply without calling tools", async () => {
    const callModel = createFakeModel([
      reply({ text: "Hello! How can I help you?" }),
    ]);

    const result = await runTurn({
      history: [],
      userMessage: "Hello",
      tools: [],
      callModel,
    });

    expect(result.text).toBe("Hello! How can I help you?");
    expect(result.modelCalls).toBe(1);
    expect(result.stopReason).toBe("completed");
    expect(callModel.callCount).toBe(1);
  });

  it("executes one tool and then returns the model reply", async () => {
    const execute = vi.fn(async ({ query }) => ({
      examples: [`Example for ${query}`],
    }));

    const lookupTool = makeTool(
      "lookup_examples",
      execute,
      z.object({ query: z.string() }).strict()
    );

    const callModel = createFakeModel([
      reply({
        toolCalls: [
          {
            id: "call_1",
            name: "lookup_examples",
            args: { query: "coffee" },
          },
        ],
      }),
      reply({ text: "Here is an example about coffee." }),
    ]);

    const result = await runTurn({
      history: [],
      userMessage: "Give me an example",
      tools: [lookupTool],
      callModel,
    });

    expect(execute).toHaveBeenCalledWith({ query: "coffee" });
    expect(result.text).toBe("Here is an example about coffee.");
    expect(result.modelCalls).toBe(2);
    expect(result.history.some((item) => item.role === "tool")).toBe(true);
  });

  it("executes two tools requested in the same model response", async () => {
    const lookup = vi.fn(async () => ({ examples: ["Example"] }));
    const mistakes = vi.fn(async () => ({ mistakes: ["Grammar"] }));

    const tools = [
      makeTool("lookup_examples", lookup),
      makeTool("get_past_mistakes", mistakes),
    ];

    const callModel = createFakeModel([
      reply({
        toolCalls: [
          { id: "call_1", name: "lookup_examples", args: {} },
          { id: "call_2", name: "get_past_mistakes", args: {} },
        ],
      }),
      reply({ text: "Let's work on your grammar." }),
    ]);

    const result = await runTurn({
      history: [],
      userMessage: "Help me practise",
      tools,
      callModel,
    });

    expect(lookup).toHaveBeenCalledOnce();
    expect(mistakes).toHaveBeenCalledOnce();

    const toolResults = result.history.filter(
      (item) => item.role === "tool"
    );

    expect(toolResults).toHaveLength(2);
    expect(result.text).toBe("Let's work on your grammar.");
  });

  it("handles an unknown tool without crashing", async () => {
    const callModel = createFakeModel([
      reply({
        toolCalls: [
          {
            id: "call_1",
            name: "nonexistent_tool",
            args: {},
          },
        ],
      }),
      reply({ text: "I'll continue without that tool." }),
    ]);

    const result = await runTurn({
      history: [],
      userMessage: "Help me",
      tools: [],
      callModel,
    });

    const toolResult = result.history.find(
      (item) => item.role === "tool"
    );

    expect(toolResult.content.error).toContain("Unknown tool");
    expect(result.text).toBe("I'll continue without that tool.");
  });

  it("rejects invalid tool input using Zod", async () => {
    const execute = vi.fn();

    const tool = makeTool(
      "lookup_examples",
      execute,
      z.object({
        query: z.string().min(2),
      }).strict()
    );

    const callModel = createFakeModel([
      reply({
        toolCalls: [
          {
            id: "call_1",
            name: "lookup_examples",
            args: { query: "" },
          },
        ],
      }),
      reply({ text: "Please provide a longer query." }),
    ]);

    const result = await runTurn({
      history: [],
      userMessage: "Find examples",
      tools: [tool],
      callModel,
    });

    expect(execute).not.toHaveBeenCalled();

    const toolResult = result.history.find(
      (item) => item.role === "tool"
    );

    expect(toolResult.content.error).toContain("Invalid input");
    expect(result.text).toBe("Please provide a longer query.");
  });

  it("handles a tool execution error without exposing its stack or message", async () => {
    const execute = vi.fn(async () => {
      throw new Error("Sensitive internal database details");
    });

    const tool = makeTool("lookup_examples", execute);

    const callModel = createFakeModel([
      reply({
        toolCalls: [
          {
            id: "call_1",
            name: "lookup_examples",
            args: {},
          },
        ],
      }),
      reply({ text: "I can continue without those examples." }),
    ]);

    const result = await runTurn({
      history: [],
      userMessage: "Find examples",
      tools: [tool],
      callModel,
    });

    const toolResult = result.history.find(
      (item) => item.role === "tool"
    );

    expect(toolResult.content.error).toContain("failed");
    expect(JSON.stringify(toolResult)).not.toContain(
      "Sensitive internal database details"
    );

    expect(result.text).toBe("I can continue without those examples.");
  });

  it.each([
    ["a string", "Sensitive string failure"],
    ["null", null],
  ])("converts a tool throwing %s into a generic error", async (_label, thrown) => {
    const execute = vi.fn(async () => {
      throw thrown;
    });
    const callModel = createFakeModel([
      reply({
        toolCalls: [{ id: "call_1", name: "lookup_examples", args: {} }],
      }),
      reply({ text: "I can continue." }),
    ]);

    const result = await runTurn({
      userMessage: "Find examples",
      tools: [makeTool("lookup_examples", execute)],
      callModel,
    });
    const toolResult = result.history.find((item) => item.role === "tool");

    expect(toolResult.content.error).toBe(
      'Tool "lookup_examples" failed. Please continue without it.'
    );
    expect(JSON.stringify(toolResult)).not.toContain("Sensitive string failure");
    expect(result.text).toBe("I can continue.");
  });

  it("returns zero token usage when model usage is null", async () => {
    const result = await runTurn({
      userMessage: "Hello",
      callModel: createFakeModel([reply({ text: "Hi", usage: null })]),
    });

    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it.each([
    ["undefined", undefined],
    ["a non-object", "invalid"],
    ["an array", []],
    ["missing fields", {}],
    ["negative and fractional values", { inputTokens: -1, outputTokens: 1.5 }],
    ["non-finite values", { inputTokens: Infinity, outputTokens: NaN }],
  ])("defaults %s token usage to zero", async (_label, usage) => {
    const result = await runTurn({
      userMessage: "Hello",
      callModel: createFakeModel([reply({ text: "Hi", usage })]),
    });

    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("rejects duplicate tool names before calling the model", async () => {
    const callModel = vi.fn();
    const tools = [
      makeTool("lookup_examples", vi.fn()),
      makeTool("lookup_examples", vi.fn()),
    ];

    await expect(
      runTurn({ userMessage: "Find examples", tools, callModel })
    ).rejects.toThrow('Duplicate tool name: "lookup_examples"');
    expect(callModel).not.toHaveBeenCalled();
  });

  it("rejects invalid tool configuration before calling the model", async () => {
    const callModel = vi.fn();
    const invalidTools = [
      {
        name: "lookup_examples",
        inputSchema: { safeParse: vi.fn() },
        execute: vi.fn(),
      },
      {
        name: "other_tool",
        inputSchema: z.object({}),
      },
      makeTool(" padded_name ", vi.fn()),
      makeTool("", vi.fn()),
    ];

    for (const tool of invalidTools) {
      await expect(
        runTurn({ userMessage: "Find examples", tools: [tool], callModel })
      ).rejects.toThrow();
    }
    expect(callModel).not.toHaveBeenCalled();
  });

  it("keeps malformed model tool calls from crashing the loop", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const callModel = createFakeModel([
      reply({
        toolCalls: [
          null,
          "not a tool call object",
          { name: "lookup_examples", args: {} },
        ],
      }),
      reply({ text: "Continuing safely." }),
    ]);

    const result = await runTurn({
      userMessage: "Find examples",
      tools: [makeTool("lookup_examples", execute)],
      callModel,
    });

    expect(result.text).toBe("Continuing safely.");
    expect(execute).toHaveBeenCalledOnce();
    expect(result.history.filter((item) => item.role === "tool")).toHaveLength(3);
  });

  it("generates unique IDs for missing and duplicate tool-call IDs", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const callModel = createFakeModel([
      reply({
        toolCalls: [
          { name: "lookup_examples", args: {} },
          { id: "tool_call_1_1", name: "lookup_examples", args: {} },
          { id: "tool_call_1_1", name: "lookup_examples", args: {} },
        ],
      }),
      reply({ text: "Done." }),
    ]);

    const result = await runTurn({
      history: [
        { role: "assistant", toolCalls: [{ id: "tool_call_1_2" }] },
      ],
      userMessage: "Find examples",
      tools: [makeTool("lookup_examples", execute)],
      callModel,
    });
    const assistantRequest = result.history
      .filter((item) => item.role === "assistant" && Array.isArray(item.toolCalls))
      .at(-1);
    const callIds = assistantRequest.toolCalls.map((call) => call.id);
    const resultIds = result.history
      .filter((item) => item.role === "tool")
      .map((item) => item.toolCallId);

    expect(new Set(callIds).size).toBe(3);
    expect(callIds.every((id) => id)).toBe(true);
    expect(resultIds).toEqual(callIds);
  });

  it("passes non-object arguments to Zod as null and rejects them", async () => {
    const execute = vi.fn();
    const tool = makeTool(
      "lookup_examples",
      execute,
      z.object({ query: z.string() }).strict()
    );
    const callModel = createFakeModel([
      reply({
        toolCalls: [
          { id: "call_1", name: "lookup_examples", args: "not an object" },
        ],
      }),
      reply({ text: "The arguments were invalid." }),
    ]);

    const result = await runTurn({
      userMessage: "Find examples",
      tools: [tool],
      callModel,
    });
    const assistantRequest = result.history.find(
      (item) => item.role === "assistant" && Array.isArray(item.toolCalls)
    );
    const toolResult = result.history.find((item) => item.role === "tool");

    expect(assistantRequest.toolCalls[0].args).toBeNull();
    expect(execute).not.toHaveBeenCalled();
    expect(toolResult.content.error).toContain("Invalid input");
  });

  it("caps execution at three tools and records results for excess calls", async () => {
    const execute = vi.fn(async () => ({ ok: true }));
    const callModel = createFakeModel([
      reply({
        toolCalls: Array.from({ length: 5 }, (_, index) => ({
          id: `call_${index + 1}`,
          name: "lookup_examples",
          args: {},
        })),
      }),
      reply({ text: "Done." }),
    ]);

    const result = await runTurn({
      userMessage: "Find several examples",
      tools: [makeTool("lookup_examples", execute)],
      callModel,
    });
    const assistantRequest = result.history.find(
      (item) => item.role === "assistant" && Array.isArray(item.toolCalls)
    );
    const toolResults = result.history.filter((item) => item.role === "tool");

    expect(execute).toHaveBeenCalledTimes(3);
    expect(assistantRequest.toolCalls).toHaveLength(5);
    expect(toolResults).toHaveLength(5);
    expect(toolResults.map((item) => item.toolCallId)).toEqual(
      assistantRequest.toolCalls.map((call) => call.id)
    );
    expect(toolResults[3].content.error).toBe(
      "Tool-call limit reached. Please continue without it."
    );
    expect(toolResults[4].content.error).toBe(
      "Tool-call limit reached. Please continue without it."
    );
  });

  it("stops after three model calls when the model keeps requesting tools", async () => {
    const execute = vi.fn(async () => ({ examples: [] }));
    const tool = makeTool("lookup_examples", execute);

    const scriptedModel = createFakeModel([
      reply({
        toolCalls: [
          { id: "call_1", name: "lookup_examples", args: {} },
        ],
      }),
      reply({
        toolCalls: [
          { id: "call_2", name: "lookup_examples", args: {} },
        ],
      }),
      reply({
        toolCalls: [
          { id: "call_3", name: "lookup_examples", args: {} },
        ],
      }),
    ]);

    const receivedTools = [];

    const callModel = async (args) => {
      receivedTools.push(args.tools);
      return scriptedModel(args);
    };

    const result = await runTurn({
      history: [],
      userMessage: "Keep searching",
      tools: [tool],
      callModel,
    });

    expect(result.modelCalls).toBe(3);
    expect(scriptedModel.callCount).toBe(3);
    expect(execute).toHaveBeenCalledTimes(2);

    expect(receivedTools[0]).toHaveLength(1);
    expect(receivedTools[1]).toHaveLength(1);
    expect(receivedTools[2]).toHaveLength(0);

    expect(result.stopReason).toBe("tools_disabled");
    expect(result.text).toBe(fallbackText);
  });

  it("returns a fallback when the model produces empty text", async () => {
    const callModel = createFakeModel([
      reply({ text: "   " }),
    ]);

    const result = await runTurn({
      history: [],
      userMessage: "Hello",
      tools: [],
      callModel,
    });

    expect(result.text).toBe(fallbackText);
    expect(result.stopReason).toBe("empty_response");
  });
});
