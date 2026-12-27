// Ingest a Tatoeba sentence-pair corpus for the grammar tutor (Phase 4).
//
//   node scripts/ingest-tatoeba.js --target=deu --native=eng --limit=800
//
// Source: manythings.org/anki pair files — Tatoeba-derived, CC-BY 2.0 FR,
// per-line attribution with original sentence ids preserved. (The canonical
// alternative is downloads.tatoeba.org's per-language exports, which need a
// three-file bz2 join for the same result.)
//
// Requires MONGO_URI and GEMINI_API_KEY in backend/.env unless --dry-run.
// Re-runnable: sentences that already have embeddings are skipped.

import "dotenv/config";
import mongoose from "mongoose";
import { unzipSync, strFromU8 } from "fflate";
import GrammarSentence from "../src/models/GrammarSentence.js";
import { embedTexts, isEmbeddingsConfigured } from "../src/lib/embeddings.js";
import { getPairConfig, parsePairFile, selectEvenly } from "./lib/tatoebaParse.js";

const arg = (name, fallback) => {
  const found = process.argv.find((a) => a.startsWith(`--${name}=`));
  return found ? found.slice(`--${name}=`.length) : fallback;
};

const TARGET = arg("target", "fra"); // language being learned (ISO 639-3)
const NATIVE = arg("native", "eng"); // learner's language
const LIMIT = Number(arg("limit", "800"));
const MAX_EMBEDS = Number(arg("max-embeds", "800"));
const DRY_RUN = process.argv.includes("--dry-run");
const EMBED_BATCH = 100;
const EMBED_DIMS = 768;
const pairConfig = getPairConfig(TARGET, NATIVE);

if (!pairConfig) {
  console.error("Invalid language pair: exactly one of --target and --native must be eng.");
  process.exit(1);
}
if (!Number.isInteger(LIMIT) || LIMIT < 1) {
  console.error("--limit must be a positive integer.");
  process.exit(1);
}
if (!Number.isInteger(MAX_EMBEDS) || MAX_EMBEDS < 0) {
  console.error("--max-embeds must be a non-negative integer.");
  process.exit(1);
}

const url = `https://www.manythings.org/anki/${pairConfig.fileCode}-eng.zip`;
console.log(`[ingest] Downloading ${url} ...`);
const response = await fetch(url, { headers: { "User-Agent": "speakzy-ingest/1.0" } });
if (!response.ok) {
  console.error(`Download failed: ${response.status}. Is "${pairConfig.fileCode}" a valid pair at manythings.org/anki?`);
  process.exit(1);
}
const zipped = new Uint8Array(await response.arrayBuffer());
console.log(`[ingest] Downloaded ${(zipped.length / 1e6).toFixed(1)} MB, extracting...`);

const files = unzipSync(zipped);
const txtName = Object.keys(files).find((f) => f.endsWith(".txt") && !f.startsWith("_"));
if (!txtName) {
  console.error(`No .txt file in the archive (found: ${Object.keys(files).join(", ")})`);
  process.exit(1);
}
const content = strFromU8(files[txtName]);

const pairOptions = { target: TARGET, native: NATIVE };
const candidates = parsePairFile(content, pairOptions);
const sentences = selectEvenly(candidates, LIMIT);
console.log(
  `[ingest] Parsed ${txtName}: ${candidates.length} usable sentences after filtering/dedupe; selected ${sentences.length} (limit ${LIMIT}).`
);

function evenlySpacedSamples(items, count) {
  const sampleCount = Math.min(items.length, count);
  if (sampleCount <= 1) return items.slice(0, sampleCount);
  return Array.from({ length: sampleCount }, (_, index) =>
    items[Math.round((index * (items.length - 1)) / (sampleCount - 1))]
  );
}

if (DRY_RUN) {
  console.log("[ingest] Dry run: no MongoDB connection, embeddings, or writes.");
  for (const sentence of evenlySpacedSamples(candidates, 20)) {
    console.log(
      `[sample] target=${sentence.targetText} | native=${sentence.nativeText} | id=${sentence.tatoebaId}`
    );
  }
  console.log("[ingest] Attribution: sentences (c) Tatoeba contributors, CC-BY 2.0 FR.");
} else {
  if (!process.env.MONGO_URI) {
    console.error("MONGO_URI is not set.");
    process.exit(1);
  }
  if (!isEmbeddingsConfigured()) {
    console.error("GEMINI_API_KEY is not set - sentences would be stored without vectors. Aborting.");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGO_URI);

  try {
    // The daily allowance is shared with the live app. Resume by skipping any
    // sentence that already has an embedding and capping this run's new work.
    const existing = await GrammarSentence.find({ pair: pairConfig.pair, "embedding.0": { $exists: true } })
      .select("tatoebaId")
      .lean();
    const alreadyEmbedded = new Set(existing.map((doc) => doc.tatoebaId));
    const pending = sentences.filter((sentence) => !alreadyEmbedded.has(sentence.tatoebaId));
    const toEmbed = pending.slice(0, MAX_EMBEDS);
    console.log(
      `[ingest] Connected to MongoDB. ${alreadyEmbedded.size} already embedded for "${pairConfig.pair}", ${pending.length} pending; embedding up to ${toEmbed.length} this run.`
    );

    const BATCH_PAUSE_MS = 65_000;
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    async function embedBatchWithRetry(texts) {
      try {
        return await embedTexts(texts);
      } catch (error) {
        if (!/\b429\b/.test(error.message)) throw error;
        const retrySecs = Number.parseFloat(/retry in ([\d.]+)s/i.exec(error.message)?.[1]) || 65;
        console.log(`\n[ingest] Rate limited - waiting ${Math.ceil(retrySecs)}s and retrying once...`);
        await wait((retrySecs + 2) * 1000);
        return await embedTexts(texts);
      }
    }

    let saved = 0;
    let rateLimited = false;
    const startedAt = Date.now();
    for (let i = 0; i < toEmbed.length; i += EMBED_BATCH) {
      if (i > 0) await wait(BATCH_PAUSE_MS);
      const batch = toEmbed.slice(i, i + EMBED_BATCH);
      let vectors;
      try {
        vectors = await embedBatchWithRetry(batch.map((sentence) => sentence.targetText));
      } catch (error) {
        if (!/\b429\b/.test(error.message)) throw error;
        rateLimited = true;
        console.error(`\n[ingest] Rate limit persisted after retry. ${saved} sentences saved in this run.`);
        console.error("[ingest] Run the same command after the quota resets to resume.");
        break;
      }

      if (
        !Array.isArray(vectors) ||
        vectors.length !== batch.length ||
        vectors.some((vector) => !Array.isArray(vector) || vector.length !== EMBED_DIMS)
      ) {
        throw new Error(
          `Embedding response mismatch: expected ${batch.length} vectors of ${EMBED_DIMS} dimensions.`
        );
      }

      await GrammarSentence.bulkWrite(
        batch.map((sentence, index) => ({
          updateOne: {
            filter: { pair: pairConfig.pair, tatoebaId: sentence.tatoebaId },
            update: {
              $set: {
                targetText: sentence.targetText,
                nativeText: sentence.nativeText,
                embedding: vectors[index],
              },
            },
            upsert: true,
          },
        }))
      );

      saved += batch.length;
      const elapsedMs = Date.now() - startedAt;
      const percent = Math.round((saved / toEmbed.length) * 100);
      const etaMs = saved ? (elapsedMs / saved) * (toEmbed.length - saved) : 0;
      process.stdout.write(
        `\r[ingest] ${saved}/${toEmbed.length} (${percent}%) embedded + upserted; ETA ${formatDuration(etaMs)}`
      );
    }

    if (toEmbed.length === 0) console.log("[ingest] 0/0 (100%) embedded + upserted; ETA 0s");
    const total = await GrammarSentence.countDocuments({ pair: pairConfig.pair });
    if (!rateLimited) console.log(`\n[ingest] Done. Pair "${pairConfig.pair}" now has ${total} sentences in the corpus.`);
    else console.log(`[ingest] Pair "${pairConfig.pair}" currently has ${total} sentences in the corpus.`);
    console.log(`[ingest] Saved ${saved} sentences in this run.`);
    console.log("[ingest] Attribution: sentences (c) Tatoeba contributors, CC-BY 2.0 FR.");
  } finally {
    await mongoose.disconnect();
  }
}

function formatDuration(milliseconds) {
  const seconds = Math.ceil(milliseconds / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  return remainingSeconds ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
}
