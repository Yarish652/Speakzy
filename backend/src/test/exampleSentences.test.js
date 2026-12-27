import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../models/GrammarSentence.js", () => ({
  default: { aggregate: vi.fn() },
}));

import GrammarSentence from "../models/GrammarSentence.js";
import { findExampleSentences } from "../lib/retrieval.js";

describe("findExampleSentences", () => {
  beforeEach(() => {
    vi.stubEnv("VECTOR_DRIVER", "atlas");
    GrammarSentence.aggregate.mockResolvedValue([
      { targetText: "Example sentence.", nativeText: "Native example.", tatoebaId: 1 },
    ]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it.each([
    ["english", "eng-hin"],
    ["french", "fra-eng"],
    ["german", "deu-eng"],
  ])("retrieves %s examples from the mapped pair", async (learningLanguage, pair) => {
    const queryVector = [1, 2, 3];
    const examples = await findExampleSentences({ learningLanguage, queryVector, k: 2 });

    expect(examples).toEqual([
      { targetText: "Example sentence.", nativeText: "Native example.", tatoebaId: 1 },
    ]);
    expect(GrammarSentence.aggregate).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          $vectorSearch: expect.objectContaining({
            filter: { pair },
            queryVector,
            limit: 2,
          }),
        }),
      ])
    );
  });

  it("returns no examples for an unsupported learning language", async () => {
    expect(
      await findExampleSentences({ learningLanguage: "spanish", queryVector: [1, 2, 3] })
    ).toEqual([]);
    expect(GrammarSentence.aggregate).not.toHaveBeenCalled();
  });
});
