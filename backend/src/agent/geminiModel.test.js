import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { callGemini } from "./geminiModel.js";
import { runTurn } from "./runTurn.js";

function mockJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn(async () => body),
  };
}

describe("Gemini adapter", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "test-api-key");
    vi.stubEnv("GEMINI_MODEL", "test-gemini-model");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("parses text, function calls, raw data, and usage metadata", async () => {
    const raw = {
      candidates: [
        {
          content: {
            parts: [
              { text: "Here " },
              { text: "is an example.", thought: false },
              { text: "hidden reasoning", thought: true },
              {
                functionCall: {
                  id: "call_1",
                  name: "lookup_examples",
                  args: { query: "coffee" },
                },
                thoughtSignature: "signature-123",
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 41,
        candidatesTokenCount: 17,
      },
    };
    const fetchMock = vi.fn(async () => mockJsonResponse(200, raw));
    vi.stubGlobal("fetch", fetchMock);

    const response = await callGemini({ history: [], tools: [] });

    expect(response.text).toBe("Here is an example.");
    expect(response.toolCalls).toEqual([
      {
        id: "call_1",
        name: "lookup_examples",
        args: { query: "coffee" },
        providerMetadata: raw.candidates[0].content.parts[3],
      },
    ]);
    expect(response.raw).toBe(raw);
    expect(response.usage).toEqual({
      inputTokens: 41,
      outputTokens: 17,
    });
  });

  it("defaults missing response fields and usage to safe values", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => mockJsonResponse(200, {}))
    );

    await expect(
      callGemini({ history: [], tools: [] })
    ).resolves.toEqual({
      text: "",
      toolCalls: [],
      raw: {},
      usage: { inputTokens: 0, outputTokens: 0 },
    });
  });

  it("converts supported tools to Gemini function declarations", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, options) => {
        const body = JSON.parse(options.body);
        expect(body.tools).toEqual([
          {
            functionDeclarations: [
              {
                name: "lookup_examples",
                description: "Find examples",
                parameters: {
                  type: "OBJECT",
                  properties: {
                    query: {
                      type: "STRING",
                      description:
                        "The word, phrase, or topic to find examples for.",
                    },
                  },
                  required: ["query"],
                },
              },
              {
                name: "get_mistakes",
                description: "Get mistakes",
                parameters: {
                  type: "OBJECT",
                  properties: {},
                },
              },
            ],
          },
        ]);
        return mockJsonResponse(200, {
          candidates: [{ content: { parts: [] } }],
        });
      })
    );

    await callGemini({
      history: [],
      tools: [
        { name: "lookup_examples", description: "Find examples" },
        { name: "get_mistakes", description: "Get mistakes" },
      ],
    });
  });

  it("omits tools from the request when no tools are enabled", async () => {
    const fetchMock = vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      expect(body).not.toHaveProperty("tools");
      return mockJsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "Done" }] } }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const response = await callGemini({ history: [], tools: [] });

    expect(response.text).toBe("Done");
  });

  it("converts user, assistant, tool, and provider metadata history", async () => {
    const fetchMock = vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      expect(body.contents).toEqual([
        { role: "user", parts: [{ text: "Find coffee examples" }] },
        {
          role: "model",
          parts: [
            { text: "I will look that up." },
            {
              functionCall: {
                id: "call_1",
                name: "lookup_examples",
                args: { query: "coffee" },
              },
              thoughtSignature: "signed-function-call",
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "call_1",
                name: "lookup_examples",
                response: { examples: ["Coffee is hot."] },
              },
            },
          ],
        },
      ]);
      return mockJsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "Here are examples." }] } }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await callGemini({
      history: [
        { role: "user", content: "Find coffee examples" },
        {
          role: "assistant",
          content: "I will look that up.",
          toolCalls: [
            {
              id: "call_1",
              name: "lookup_examples",
              args: { query: "coffee" },
              providerMetadata: {
                functionCall: {
                  name: "lookup_examples",
                  args: { query: "coffee" },
                },
                thoughtSignature: "signed-function-call",
              },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "call_1",
          name: "lookup_examples",
          content: { examples: ["Coffee is hot."] },
        },
      ],
      tools: [],
    });
  });

  it("preserves local call IDs when provider metadata is absent", async () => {
    const fetchMock = vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);
      expect(body.contents).toEqual([
        {
          role: "model",
          parts: [
            {
              functionCall: {
                id: "local_call_1",
                name: "lookup_examples",
                args: { query: "tea" },
              },
            },
          ],
        },
        {
          role: "user",
          parts: [
            {
              functionResponse: {
                id: "local_call_1",
                name: "lookup_examples",
                response: { examples: ["Tea is ready."] },
              },
            },
          ],
        },
      ]);
      return mockJsonResponse(200, {
        candidates: [{ content: { parts: [{ text: "Done" }] } }],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await callGemini({
      history: [
        {
          role: "assistant",
          toolCalls: [
            {
              id: "local_call_1",
              name: "lookup_examples",
              args: { query: "tea" },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "local_call_1",
          name: "lookup_examples",
          content: { examples: ["Tea is ready."] },
        },
      ],
      tools: [],
    });
  });

  it("merges consecutive Gemini tool-response messages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url, options) => {
        const body = JSON.parse(options.body);
        expect(body.contents).toEqual([
          {
            role: "user",
            parts: [
              {
                functionResponse: {
                  id: "lookup_call",
                  name: "lookup_examples",
                  response: { ok: true },
                },
              },
              {
                functionResponse: {
                  id: "mistake_call",
                  name: "get_mistakes",
                  response: { mistakes: ["Run-on"] },
                },
              },
            ],
          },
        ]);
        return mockJsonResponse(200, {
          candidates: [{ content: { parts: [] } }],
        });
      })
    );

    await callGemini({
      history: [
        {
          role: "tool",
          toolCallId: "lookup_call",
          name: "lookup_examples",
          content: { ok: true },
        },
        {
          role: "tool",
          toolCallId: "mistake_call",
          name: "get_mistakes",
          content: { mistakes: ["Run-on"] },
        },
      ],
      tools: [],
    });
  });

  it("sends the expected Gemini endpoint and request headers", async () => {
    const fetchMock = vi.fn(async () => mockJsonResponse(200, {}));
    vi.stubGlobal("fetch", fetchMock);

    await callGemini({ history: [], tools: [] });

    expect(fetchMock).toHaveBeenCalledWith(
      "https://generativelanguage.googleapis.com/v1beta/models/test-gemini-model:generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": "test-api-key",
        },
        body: expect.any(String),
      }
    );
  });

  it("throws a clear error when GEMINI_API_KEY is missing", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      callGemini({ history: [], tools: [] })
    ).rejects.toThrow("GEMINI_API_KEY is missing");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws an API error with status and message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        mockJsonResponse(400, {
          error: { message: "Invalid function declaration" },
        })
      )
    );

    await expect(
      callGemini({ history: [], tools: [] })
    ).rejects.toThrow(
      "Gemini API error: 400 Invalid function declaration"
    );
  });

  it("throws an API error without inventing a missing message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => mockJsonResponse(503, {}))
    );

    await expect(
      callGemini({ history: [], tools: [] })
    ).rejects.toThrow("Gemini API error: 503");
  });

  it("integrates with runTurn and preserves thoughtSignature through tool history", async () => {
    const execute = vi.fn(async ({ query }) => ({
      examples: [`Example for ${query}`],
    }));
    const tool = {
      name: "lookup_examples",
      description: "Find examples",
      inputSchema: z.object({ query: z.string() }).strict(),
      execute,
    };

    const fetchMock = vi.fn(async (_url, options) => {
      const body = JSON.parse(options.body);

      if (fetchMock.mock.calls.length === 1) {
        return mockJsonResponse(200, {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      id: "gemini_call_1",
                      name: "lookup_examples",
                      args: { query: "coffee" },
                    },
                    thoughtSignature: "preserved-signature",
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 30,
            candidatesTokenCount: 8,
          },
        });
      }

      expect(body.contents.at(-2)).toEqual({
        role: "model",
        parts: [
          {
            functionCall: {
              id: "gemini_call_1",
              name: "lookup_examples",
              args: { query: "coffee" },
            },
            thoughtSignature: "preserved-signature",
          },
        ],
      });
      expect(body.contents.at(-1)).toEqual({
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "gemini_call_1",
              name: "lookup_examples",
              response: { examples: ["Example for coffee"] },
            },
          },
        ],
      });

      return mockJsonResponse(200, {
        candidates: [
          {
            content: {
              parts: [{ text: "Here is a coffee example." }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 35,
          candidatesTokenCount: 10,
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const result = await runTurn({
      history: [],
      userMessage: "Give me a coffee example",
      tools: [tool],
      callModel: callGemini,
    });

    expect(result.text).toBe("Here is a coffee example.");
    expect(result.modelCalls).toBe(2);
    expect(result.stopReason).toBe("completed");
    expect(result.usage).toEqual({
      inputTokens: 65,
      outputTokens: 18,
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith({ query: "coffee" });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const assistantCall = result.history.find(
      (item) =>
        item.role === "assistant" &&
        Array.isArray(item.toolCalls)
    );
    expect(assistantCall.toolCalls[0].providerMetadata).toEqual({
      functionCall: {
        id: "gemini_call_1",
        name: "lookup_examples",
        args: { query: "coffee" },
      },
      thoughtSignature: "preserved-signature",
    });
  });
});