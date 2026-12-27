import { describe, it, expect } from "vitest";
import {
  getPairConfig,
  parseAnkiLine,
  isBeginnerSentence,
  parsePairFile,
  selectEvenly,
} from "../../scripts/lib/tatoebaParse.js";

const FRENCH_LINE =
  "I eat bread.\tJe mange du pain.\tCC-BY 2.0 (France) Attribution: tatoeba.org #1234 (alice) & #5678 (bob)";

describe("tatoeba ingestion parsing", () => {
  it("parses German target sentences and uses the German sentence id", () => {
    const parsed = parseAnkiLine(
      "I eat bread.\tIch esse Brot.\tAttribution: tatoeba.org #1234 (alice) & #5678 (bob)",
      { target: "deu", native: "eng" }
    );

    expect(parsed).toEqual({
      nativeText: "I eat bread.",
      targetText: "Ich esse Brot.",
      tatoebaId: 5678,
    });
  });

  it("parses English targets from Hindi files and uses the English sentence id", () => {
    const parsed = parseAnkiLine(
      "I eat bread.\tमैं रोटी खाता हूँ।\tAttribution: tatoeba.org #1234 (alice) & #5678 (bob)",
      { target: "eng", native: "hin" }
    );

    expect(parsed).toEqual({
      nativeText: "मैं रोटी खाता हूँ।",
      targetText: "I eat bread.",
      tatoebaId: 1234,
    });
  });

  it("keeps parsing existing French target files", () => {
    expect(parseAnkiLine(FRENCH_LINE)).toEqual({
      nativeText: "I eat bread.",
      targetText: "Je mange du pain.",
      tatoebaId: 5678,
    });
  });

  it("rejects pairs unless exactly one side is English", () => {
    expect(getPairConfig("deu", "fra")).toBeNull();
    expect(getPairConfig("eng", "eng")).toBeNull();
    expect(parseAnkiLine(FRENCH_LINE, { target: "deu", native: "fra" })).toBeNull();
    expect(parseAnkiLine(FRENCH_LINE, { target: "eng", native: "eng" })).toBeNull();
  });

  it("rejects malformed lines", () => {
    expect(parseAnkiLine("just some text")).toBeNull();
    expect(parseAnkiLine("a\tb\tno ids here")).toBeNull();
    expect(parseAnkiLine("")).toBeNull();
  });

  it("filters for beginner length, three target words, and one sentence", () => {
    expect(isBeginnerSentence("Je mange du pain.", "I eat bread.")).toBe(true);
    expect(isBeginnerSentence("Oui.", "Yes.")).toBe(false);
    expect(isBeginnerSentence("I go.", "Ich gehe jetzt.")).toBe(false);
    expect(isBeginnerSentence("x".repeat(91), "long")).toBe(false);
    expect(isBeginnerSentence("Il pleut. Je reste.", "It rains. I stay.")).toBe(false);
  });

  it("dedupes by id and NFC-normalized target text across the whole file", () => {
    const content = [
      FRENCH_LINE,
      FRENCH_LINE,
      "I eat bread.\tJE MANGE DU PAIN.\tAttribution: tatoeba.org #1 (a) & #9999 (b)",
      "It rains.\tCafe\u0301 du matin ici.\tAttribution: tatoeba.org #2 (a) & #8888 (b)",
      "It rains.\tCafé du matin ici.\tAttribution: tatoeba.org #3 (a) & #7777 (b)",
      "I drink water.\tJe bois de l'eau.\tAttribution: tatoeba.org #4 (a) & #6666 (b)",
    ].join("\n");

    const unique = parsePairFile(content);
    expect(unique.map((sentence) => sentence.tatoebaId)).toEqual([5678, 8888, 6666]);
    expect(unique[1].targetText).toBe("Café du matin ici.");
  });

  it("selects evenly spaced, repeatable sentences after whole-file parsing", () => {
    const content = Array.from({ length: 10 }, (_, index) =>
      `Native line ${index}.\tSentence number ${index} works.\tAttribution: tatoeba.org #${index + 100} (a) & #${index + 200} (b)`
    ).join("\n");
    const parsed = parsePairFile(content);

    const firstSelection = selectEvenly(parsed, 4);
    expect(firstSelection.map((sentence) => sentence.tatoebaId)).toEqual([200, 203, 206, 209]);
    expect(selectEvenly(parsed, 4)).toEqual(firstSelection);
    expect(selectEvenly(parsed, 1)).toEqual([parsed[4]]);
  });
});
