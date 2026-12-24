import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import LlmCall from "../models/LlmCall.js";
import { completeJSON, completeWithFallback } from "../lib/llm.js";
import { FALLBACK, JUDGE, PRIMARY } from "../lib/models.js";

const ORIGINAL_OPENROUTER_KEY = process.env.OPENROUTER_API_KEY;
const ORIGINAL_GEMINI_KEY = process.env.GEMINI_API_KEY;

function response(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] || null },
    text: async () => JSON.stringify(body),
  };
}

function googleResponse(answer = "ok", usageMetadata = {}) {
  return response({
    candidates: [{ content: { parts: [{ text: JSON.stringify({ answer }) }] } }],
    usageMetadata,
  });
}

function openRouterResponse(answer = "ok", usage = {}) {
  return response({
    choices: [{ message: { content: JSON.stringify({ answer }) } }],
    usage,
  });
}

describe("LLM providers", () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-openrouter-key";
    process.env.GEMINI_API_KEY = "test-gemini-key";
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    if (ORIGINAL_OPENROUTER_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = ORIGINAL_OPENROUTER_KEY;
    if (ORIGINAL_GEMINI_KEY === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = ORIGINAL_GEMINI_KEY;
    vi.unstubAllGlobals();
  });

  it("uses direct Google Gemini as primary with minimal thinking and free cost", async () => {
    globalThis.fetch.mockResolvedValueOnce(response({
      candidates: [{
        content: {
          parts: [
            { thought: true, text: "internal thought" },
            { text: '{"answer":' },
            { text: '"ok"}' },
          ],
        },
      }],
      usageMetadata: {
        promptTokenCount: 11,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 4,
      },
    }));

    const result = await completeWithFallback({
      feature: "test",
      prompt: "Return JSON",
      schema: z.object({ answer: z.string() }),
      maxTokens: 123,
    });

    expect(result).toEqual({ answer: "ok" });
    const [url, options] = fetch.mock.calls[0];
    expect(url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${PRIMARY.model}:generateContent`
    );
    expect(options.headers["x-goog-api-key"]).toBe("test-gemini-key");
    expect(options.body).toContain('"responseMimeType":"application/json"');
    expect(options.body).toContain('"maxOutputTokens":123');
    expect(options.body).toContain('"thinkingLevel":"MINIMAL"');
    expect(options.signal).toBeInstanceOf(AbortSignal);

    await vi.waitFor(async () => {
      const call = await LlmCall.findOne({ feature: "test", model: PRIMARY.model, success: true });
      expect(call.promptTokens).toBe(11);
      expect(call.completionTokens).toBe(9);
      expect(call.costUsd).toBe(0);
    });
  });

  it.each([401, 402, 404, 429])(
    "uses the free OpenRouter fallback after Google HTTP %i",
    async (status) => {
      globalThis.fetch
        .mockResolvedValueOnce(response({ error: "private provider detail" }, status))
        .mockResolvedValueOnce(openRouterResponse("fallback", {
          prompt_tokens: 4,
          completion_tokens: 2,
        }));

      const result = await completeWithFallback({
        feature: "test",
        prompt: "Return JSON",
        schema: z.object({ answer: z.string() }),
      });

      expect(result).toEqual({ answer: "fallback" });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls[0][0]).toContain("generativelanguage.googleapis.com");
      expect(fetch.mock.calls[1][0]).toContain("openrouter.ai");
      const fallbackBody = JSON.parse(fetch.mock.calls[1][1].body);
      expect(fallbackBody.model).toBe("google/gemma-4-31b-it:free");
      expect(fallbackBody.response_format).toEqual({ type: "json_object" });
      expect(fallbackBody.plugins).toBeUndefined();
      expect(fallbackBody.reasoning).toBeUndefined();
      await vi.waitFor(async () => {
        const success = await LlmCall.findOne({
          feature: "test",
          model: FALLBACK.model,
          success: true,
        });
        expect(success.fallbackUsed).toBe(true);
        expect(success.costUsd).toBe(0);
      });
    }
  );

  it("blocks paid OpenRouter model IDs before making a request", async () => {
    await expect(completeJSON({
      feature: "test",
      provider: "openrouter",
      model: "vendor/paid-model",
      prompt: "Return JSON",
    })).rejects.toMatchObject({ errorType: "paid_model_blocked" });

    expect(fetch).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      const call = await LlmCall.findOne({ feature: "test", errorType: "paid_model_blocked" });
      expect(call.model).toBe("vendor/paid-model");
    });
  });

  it("uses OpenRouter free-only fallback when the Google key is missing", async () => {
    delete process.env.GEMINI_API_KEY;
    globalThis.fetch.mockResolvedValueOnce(openRouterResponse("fallback"));

    const result = await completeWithFallback({
      feature: "test",
      prompt: "Return JSON",
      schema: z.object({ answer: z.string() }),
    });

    expect(result).toEqual({ answer: "fallback" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain("openrouter.ai");
    expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe(FALLBACK.model);
    await vi.waitFor(async () => {
      const missing = await LlmCall.findOne({
        feature: "test",
        model: PRIMARY.model,
        errorType: "not_configured",
      });
      expect(missing).toBeTruthy();
    });
  });

  it("returns quota_exhausted when both providers return HTTP 429", async () => {
    const rateLimitedResponse = {
      ok: false,
      status: 429,
      headers: { get: () => null },
      text: vi.fn(async () => "private provider detail"),
    };
    globalThis.fetch.mockResolvedValue(rateLimitedResponse);

    await expect(completeWithFallback({
      feature: "test",
      prompt: "Return JSON",
    })).rejects.toMatchObject({ errorType: "quota_exhausted" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(rateLimitedResponse.text).not.toHaveBeenCalled();
  });

  it("classifies HTTP 200 OpenRouter error bodies as provider errors", async () => {
    globalThis.fetch.mockResolvedValueOnce(response({
      error: { message: "private upstream detail" },
    }));

    await expect(completeJSON({
      feature: "test",
      provider: FALLBACK.provider,
      model: FALLBACK.model,
      prompt: "Return JSON",
    })).rejects.toMatchObject({ errorType: "provider_error" });
  });

  it("distinguishes empty provider bodies from invalid JSON", async () => {
    globalThis.fetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => "  ",
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{ content: { parts: [{ text: "not JSON" }] } }],
        }),
      });

    await expect(completeJSON({
      feature: "test",
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      prompt: "Return JSON",
    })).rejects.toMatchObject({ errorType: "empty_response" });
    await expect(completeJSON({
      feature: "test",
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      prompt: "Return JSON",
    })).rejects.toMatchObject({ errorType: "invalid_json" });
  });

  it("honors Retry-After and performs at most two eval-only 429 retries", async () => {
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: (name) => name === "retry-after" ? "0" : null },
      text: async () => "rate limited",
    });

    await expect(completeJSON({
      feature: "eval",
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      prompt: "Return JSON",
      max429Retries: 2,
    })).rejects.toMatchObject({ errorType: "http_429" });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("sets GLM judge reasoning to low and gives it a larger cap and timeout", async () => {
    globalThis.fetch.mockResolvedValueOnce(openRouterResponse());
    await completeJSON({
      feature: "eval",
      ...JUDGE,
      prompt: "Return JSON",
      maxTokens: 8192,
      timeoutMs: 90_000,
      reasoning: { effort: "low" },
    });

    const options = fetch.mock.calls[0][1];
    const body = JSON.parse(options.body);
    expect(body.model).toBe("z-ai/glm-5.3:free");
    expect(body.max_tokens).toBe(8192);
    expect(body.reasoning).toEqual({ effort: "low" });
    expect(options.signal).toBeInstanceOf(AbortSignal);
  });

  it("classifies failures while reading the response body as timeouts", async () => {
    globalThis.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => {
        const error = new Error("private upstream detail");
        error.name = "TimeoutError";
        throw error;
      },
    });

    await expect(completeJSON({
      feature: "test",
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      prompt: "Return JSON",
    })).rejects.toMatchObject({ errorType: "timeout" });

    await vi.waitFor(async () => {
      const call = await LlmCall.findOne({ feature: "test", model: PRIMARY.model, success: false });
      expect(call.errorType).toBe("timeout");
    });
  });

  it("aborts a provider request at its configured timeout", async () => {
    globalThis.fetch.mockImplementationOnce((_url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));

    await expect(completeJSON({
      feature: "test",
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      prompt: "Return JSON",
      timeoutMs: 1,
    })).rejects.toMatchObject({ errorType: "timeout" });

    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
