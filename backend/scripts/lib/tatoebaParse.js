// Pure parsing/filtering helpers for the Tatoeba ingestion script.
// Kept LLM- and IO-free so they can be unit-tested (src/test/tatoebaParse.test.js).
//
// Input format (manythings.org/anki pair files, Tatoeba-derived, CC-BY):
//   <english sentence>\t<other sentence>\tCC-BY 2.0 (France) Attribution: tatoeba.org #<engId> (user) & #<otherId> (user)

export function getPairConfig(target, native) {
  if ((target === "eng") === (native === "eng")) return null;

  const other = target === "eng" ? native : target;
  return {
    pair: `${target}-${native}`,
    fileCode: other,
    targetColumn: target === "eng" ? 0 : 1,
    nativeColumn: target === "eng" ? 1 : 0,
    targetIdIndex: target === "eng" ? 0 : 1,
  };
}

function normalizeSentence(text) {
  return text.trim().normalize("NFC");
}

// Parse one line into { nativeText, targetText, tatoebaId } or null.
// The id belongs to the target-language sentence for either pair direction.
export function parseAnkiLine(line, { target = "fra", native = "eng" } = {}) {
  const pair = getPairConfig(target, native);
  if (!pair) return null;

  const parts = line.split("\t");
  if (parts.length < 3) return null;

  const targetText = normalizeSentence(parts[pair.targetColumn] || "");
  const nativeText = normalizeSentence(parts[pair.nativeColumn] || "");
  if (!nativeText || !targetText) return null;

  const ids = [...parts[2].matchAll(/#(\d+)/g)].map((match) => Number.parseInt(match[1], 10));
  if (ids.length < 2) return null;

  return {
    nativeText,
    targetText,
    tatoebaId: ids[pair.targetIdIndex],
  };
}

// Beginner-friendly filter: short, single-sentence, everyday material.
export function isBeginnerSentence(targetText, nativeText) {
  if (!targetText || !nativeText) return false;
  if (targetText.length < 8 || targetText.length > 90) return false;
  if (nativeText.length > 120) return false;
  if (targetText.trim().split(/\s+/).length < 3) return false;
  // Multiple sentence-enders usually means compound examples — skip.
  const enders = targetText.match(/[.!?。！？]/g) || [];
  if (enders.length > 1) return false;
  return true;
}

// Filter and dedupe the complete file before selecting any evenly spaced rows.
export function parsePairFile(content, pairOptions = {}) {
  const config = getPairConfig(pairOptions.target || "fra", pairOptions.native || "eng");
  if (!config) return [];

  const seenIds = new Set();
  const seenText = new Set();
  const out = [];

  for (const line of content.split("\n")) {
    const parsed = parseAnkiLine(line, pairOptions);
    if (!parsed || !isBeginnerSentence(parsed.targetText, parsed.nativeText)) continue;

    const textKey = parsed.targetText.toLowerCase();
    if (seenIds.has(parsed.tatoebaId) || seenText.has(textKey)) continue;
    seenIds.add(parsed.tatoebaId);
    seenText.add(textKey);
    out.push(parsed);
  }

  return out;
}

export function selectEvenly(sentences, limit) {
  if (sentences.length <= limit) return sentences;
  if (limit === 1) return [sentences[Math.floor((sentences.length - 1) / 2)]];

  return Array.from({ length: limit }, (_, index) =>
    sentences[Math.round((index * (sentences.length - 1)) / (limit - 1))]
  );
}
