import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { tutor } from "./tutor.controller.js";

function createResponse() {
  return {
    statusCode: null,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

describe("tutor controller", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "test-key");
    vi.stubEnv("GEMINI_MODEL", "test-model");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("returns the final response, updated history, usage, and trace", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            { content: { parts: [{ text: "Try this sentence." }] } },
          ],
          usageMetadata: {
            promptTokenCount: 12,
            candidatesTokenCount: 4,
          },
        }),
      }))
    );
    const req = {
      body: { message: "Help me practise", history: [], userId: "untrusted" },
      user: { _id: "authenticated-user" },
    };
    const res = createResponse();

    await tutor(req, res);

    expect(res.statusCode).toBe(200);
    expect(res.body.text).toBe("Try this sentence.");
    expect(res.body.history).toEqual([
      { role: "user", content: "Help me practise" },
      { role: "assistant", content: "Try this sentence." },
    ]);
    expect(res.body.usage).toEqual({ inputTokens: 12, outputTokens: 4 });
    expect(res.body.trace).toHaveLength(1);
    expect(res.body).not.toHaveProperty("raw");
    expect(JSON.stringify(res.body)).not.toContain("untrusted");
  });

  it("returns a safe 502 when the Gemini model call fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: false,
        status: 503,
        json: async () => ({
          error: { message: "Sensitive provider response detail" },
        }),
      }))
    );
    const req = { body: { message: "Help me", history: [] }, user: {} };
    const res = createResponse();

    await tutor(req, res);

    expect(res.statusCode).toBe(502);
    expect(res.body.stopReason).toBe("model_error");
    expect(res.body.message).toBe(
      "The tutor is temporarily unavailable. Please try again shortly."
    );
    expect(JSON.stringify(res.body)).not.toContain(
      "Sensitive provider response detail"
    );
    expect(res.body).not.toHaveProperty("raw");
  });
});
