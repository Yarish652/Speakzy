import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import mongoose from "mongoose";
import {
  generateFlashcards,
  getFlashcards,
  getNextFlashcards,
  PROMPT_VERSION,
} from "../controllers/ai.controller.js";
import User from "../models/User.js";
import LlmCall from "../models/LlmCall.js";

vi.mock("../models/User.js", () => ({
  default: {
    findByIdAndUpdate: vi.fn(),
  },
}));

vi.mock("../lib/embeddings.js", () => ({
  embedText: vi.fn(async () => null),
}));

// Valid ObjectId string: LlmCall.userId casts it, and the mocked
// User.findByIdAndUpdate still receives it verbatim for assertions.
const USER_ID = new mongoose.Types.ObjectId().toString();

function buildRes() {
  const res = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

function buildReq(overrides = {}) {
  return {
    user: {
      _id: USER_ID,
      nativeLanguage: "English",
      learningLanguage: "French",
      flashcardUsage: { count: 0, lastDate: "", cards: [] },
      ...overrides,
    },
  };
}

function today() {
  return new Date().toISOString().split("T")[0];
}

// callModel validates LLM output against flashcardSetSchema, which fills in
// defaults for optional fields — so a minimal mocked card comes out normalized.
function normalizedCard(card) {
  return {
    romanization: "",
    exampleTarget: "",
    exampleNative: "",
    partOfSpeech: "",
    difficulty: "A1",
    ...card,
  };
}

function mockGoogleSet(card) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({ flashcards: [card] }),
          }],
        },
      }],
    }),
  };
}

function mockOpenRouterSet(card) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({ flashcards: [card] }),
        },
      }],
    }),
  };
}

describe("flashcard controller", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OPENROUTER_API_KEY = "test-key";
    process.env.GEMINI_API_KEY = "test-gemini-key";
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ["Hindi", "English", ""],
    ["Hindi", "Spanish", ""],
    ["English", "Hindi", "phonetic form"],
    ["English", "Klingon", "phonetic form"],
  ])("normalizes romanization for %s -> %s", async (nativeLanguage, learningLanguage, expected) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch.mockResolvedValueOnce(
      mockGoogleSet({
        nativeWord: "word",
        targetWord: "palabra",
        romanization: "phonetic form",
        category: "food",
      })
    );

    const cards = await generateFlashcards(
      "food",
      nativeLanguage,
      learningLanguage,
      null
    );

    expect(cards[0].romanization).toBe(expected);
    if (expected === "") {
      expect(warn).toHaveBeenCalledWith("[AI] Cleared romanization from 1 Latin-script card(s).");
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  });

  it("serves the cached set for today without calling the API or consuming a quota slot", async () => {
    const req = buildReq({
      flashcardUsage: {
        count: 2,
        lastDate: today(),
        cards: [{ targetWord: "bonjour", category: "food" }],
        category: "food",
      },
    });
    const res = buildRes();

    await getFlashcards(req, res);

    expect(fetch).not.toHaveBeenCalled();
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      flashcards: [{ targetWord: "bonjour", category: "food" }],
      remaining: 3,
    });
  });

  it("generates a new set and saves it when no cached cards exist for today", async () => {
    const req = buildReq();
    const res = buildRes();

    globalThis.fetch.mockResolvedValueOnce(
      mockGoogleSet({ nativeWord: "pain", targetWord: "bread", category: "food" })
    );

    await getFlashcards(req, res);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith(USER_ID, {
      flashcardUsage: {
        count: 1,
        lastDate: today(),
        cards: [normalizedCard({ nativeWord: "pain", targetWord: "bread", category: "food" })],
        category: expect.any(String),
      },
    });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      flashcards: [normalizedCard({ nativeWord: "pain", targetWord: "bread", category: "food" })],
      remaining: 4,
    });
  });

  it("falls back to the secondary model when the primary one fails", async () => {
    process.env.GEMINI_API_KEY = "test-gemini-key";
    const req = buildReq();
    const res = buildRes();

    globalThis.fetch
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => "primary failed",
      })
      .mockResolvedValueOnce(
        mockOpenRouterSet({ nativeWord: "bonjour", targetWord: "hello", category: "greetings" })
      );

    await getNextFlashcards(req, res);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][0]).toContain("/models/gemini-3.5-flash-lite:generateContent");
    expect(fetch.mock.calls[1][1].body).toContain("google/gemma-4-31b-it:free");
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith(USER_ID, {
      flashcardUsage: {
        count: 1,
        lastDate: today(),
        cards: [normalizedCard({ nativeWord: "bonjour", targetWord: "hello", category: "greetings" })],
        category: expect.any(String),
      },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("treats schema-invalid primary output as a failure and falls back", async () => {
    const req = buildReq();
    const res = buildRes();

    globalThis.fetch
      // Primary returns parseable JSON, but the card is missing targetWord.
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          candidates: [{
            content: {
              parts: [{ text: '{"flashcards":[{"nativeWord":"pain","category":"food"}]}' }],
            },
          }],
        }),
      })
      .mockResolvedValueOnce(
        mockOpenRouterSet({ nativeWord: "pain", targetWord: "bread", category: "food" })
      );

    await getNextFlashcards(req, res);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(User.findByIdAndUpdate).toHaveBeenCalledWith(USER_ID, {
      flashcardUsage: {
        count: 1,
        lastDate: today(),
        cards: [normalizedCard({ nativeWord: "pain", targetWord: "bread", category: "food" })],
        category: expect.any(String),
      },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("records primary Google usage and zero free-tier cost", async () => {
    const req = buildReq();
    const res = buildRes();

    globalThis.fetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                flashcards: [{ nativeWord: "pain", targetWord: "bread", category: "food" }],
              }),
            }],
          },
        }],
        usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 100 },
      }),
    });

    await getFlashcards(req, res);

    await vi.waitFor(async () => {
      const call = await LlmCall.findOne({ promptTokens: 200 });
      expect(call).toBeTruthy();
      expect(call.model).toBe("gemini-3.5-flash-lite");
      expect(call.promptVersion).toBe(PROMPT_VERSION);
      expect(call.completionTokens).toBe(100);
      expect(call.costUsd).toBe(0);
      expect(call.fallbackUsed).toBe(false);
      expect(call.userId.toString()).toBe(USER_ID);
    });
  });

  it("records the failed primary Google call and successful free OpenRouter fallback", async () => {
    const req = buildReq();
    const res = buildRes();

    globalThis.fetch
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: async () => "primary failed",
      })
      .mockResolvedValueOnce(
        mockOpenRouterSet({ nativeWord: "pain", targetWord: "bread", category: "food" })
      );

    await getNextFlashcards(req, res);

    await vi.waitFor(async () => {
      const failed = await LlmCall.findOne({ success: false });
      const succeeded = await LlmCall.findOne({ success: true });
      expect(failed.model).toBe("gemini-3.5-flash-lite");
      expect(failed.errorType).toBe("http_500");
      expect(failed.fallbackUsed).toBe(false);
      expect(succeeded.model).toBe("google/gemma-4-31b-it:free");
      expect(succeeded.fallbackUsed).toBe(true);
      expect(succeeded.costUsd).toBe(0);
    });
  });

  it("falls back to OpenRouter if the Google key is missing", async () => {
    delete process.env.GEMINI_API_KEY;
    globalThis.fetch.mockResolvedValueOnce(
      mockOpenRouterSet({ nativeWord: "pain", targetWord: "bread", category: "food" })
    );

    const res = buildRes();
    await getNextFlashcards(buildReq(), res);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toContain("openrouter.ai");
    expect(fetch.mock.calls[0][1].body).toContain("google/gemma-4-31b-it:free");
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("returns 503 without consuming quota when both free providers are rate-limited", async () => {
    globalThis.fetch.mockResolvedValue({
      ok: false,
      status: 429,
      text: async () => "private provider error",
    });

    const res = buildRes();
    await getNextFlashcards(buildReq(), res);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(User.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json.mock.calls[0][0].message).toBe(
      "Free AI limit reached. Please try again later."
    );
  });

  it("keeps cached review cards available during free-provider rate limits", async () => {
    const cachedCards = [{ targetWord: "bonjour", category: "greetings" }];
    const res = buildRes();
    await getFlashcards(buildReq({
      flashcardUsage: { count: 1, lastDate: today(), cards: cachedCards },
    }), res);

    expect(fetch).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ flashcards: cachedCards, remaining: 4 });
  });

  it("records a cache-hit LlmCall when serving today's cached set", async () => {
    const cacheUserId = new mongoose.Types.ObjectId().toString();
    const req = buildReq({
      _id: cacheUserId,
      flashcardUsage: {
        count: 2,
        lastDate: today(),
        cards: [{ targetWord: "bonjour" }],
        category: "food",
      },
    });
    const res = buildRes();

    await getFlashcards(req, res);

    expect(fetch).not.toHaveBeenCalled();
    await vi.waitFor(async () => {
      const call = await LlmCall.findOne({ cacheHit: true, userId: cacheUserId });
      expect(call).toBeTruthy();
      expect(call.model).toBe("(cache)");
      expect(call.success).toBe(true);
    });
  });

  it("still serves flashcards when observability logging fails", async () => {
    const createSpy = vi.spyOn(LlmCall, "create").mockRejectedValue(new Error("db down"));
    const req = buildReq();
    const res = buildRes();

    globalThis.fetch.mockResolvedValueOnce(
      mockGoogleSet({ nativeWord: "pain", targetWord: "bread", category: "food" })
    );

    await getFlashcards(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(createSpy).toHaveBeenCalled();
    createSpy.mockRestore();
  });
});
