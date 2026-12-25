// Tier 2 eval: LLM-as-judge quality scoring.
//
//   node evals/judge.js
//   node evals/judge.js --write-baseline
//
// Baselines are specific to the prompt version, generator and judge. A
// baseline is created or replaced only when --write-baseline is explicit.

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";

process.env.LLM_LOG_DISABLED = "1";

const { generateFlashcards, PROMPT_VERSION } = await import("../src/controllers/ai.controller.js");
const { completeJSON } = await import("../src/lib/llm.js");
const { JUDGE, PRIMARY } = await import("../src/lib/models.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "golden.json"), "utf8"));
const judgeCases = golden.filter((c) => c.judge);
const PASS_THRESHOLD = 4.0;
const DRIFT_TOLERANCE = 0.3;
const EVAL_SPACING_MS = 3000;
const MAX_429_RETRIES = 2;
const JUDGE_MAX_TOKENS = 8192;
const JUDGE_TIMEOUT_MS = 90_000;
const writeBaseline = process.argv.includes("--write-baseline");

const scoreSchema = z.object({
  scores: z
    .array(
      z.object({
        targetWord: z.string(),
        translation: z.number().min(1).max(5),
        naturalness: z.number().min(1).max(5),
        level: z.number().min(1).max(5),
        comment: z.string().optional().default(""),
      })
    )
    .min(1),
});

function judgePrompt(caseDef, cards) {
  return `You are a strict ${caseDef.learningLanguage} language teacher reviewing beginner flashcards for a ${caseDef.nativeLanguage} speaker.

Score EVERY card on three axes from 1 (unacceptable) to 5 (excellent):
- translation: is targetWord a correct, common translation of nativeWord?
- naturalness: is exampleTarget a natural, conversational ${caseDef.learningLanguage} sentence that a native speaker would say?
- level: are the word and example appropriate for an absolute beginner (CEFR A1)?

Be harsh: awkward or textbook-stilted examples deserve 3 or less. Wrong or misleading translations deserve 1-2.

Cards:
${JSON.stringify(cards, null, 2)}

Respond with a JSON object of exactly this shape and nothing else:
{ "scores": [ { "targetWord": "...", "translation": 1-5, "naturalness": 1-5, "level": 1-5, "comment": "one short sentence, only if any score is below 4" } ] }
Return one entry per card, in the same order.`;
}

async function judgeCase(caseDef) {
  const cards = await generateFlashcards(
    caseDef.category,
    caseDef.nativeLanguage,
    caseDef.learningLanguage,
    null,
    { excludeWords: caseDef.excludeWords || [] },
    null,
    {
      allowFallback: false,
      max429Retries: MAX_429_RETRIES,
      spacingMs: EVAL_SPACING_MS,
    }
  );

  const result = await completeJSON({
    feature: "eval",
    ...JUDGE,
    prompt: judgePrompt(caseDef, cards),
    schema: scoreSchema,
    maxTokens: JUDGE_MAX_TOKENS,
    timeoutMs: JUDGE_TIMEOUT_MS,
    reasoning: { effort: "low" },
    max429Retries: MAX_429_RETRIES,
    spacingMs: EVAL_SPACING_MS,
  });

  const axes = ["translation", "naturalness", "level"];
  const means = Object.fromEntries(
    axes.map((axis) => [
      axis,
      result.scores.reduce((sum, score) => sum + score[axis], 0) / result.scores.length,
    ])
  );
  const overall = axes.reduce((sum, axis) => sum + means[axis], 0) / axes.length;
  return { id: caseDef.id, means, overall, scores: result.scores };
}

function baselineFileName() {
  const identity = `${PROMPT_VERSION}__${PRIMARY.provider}-${PRIMARY.model}__${JUDGE.provider}-${JUDGE.model}`;
  return `${identity.replace(/[^a-zA-Z0-9._-]+/g, "-")}.json`;
}

const results = [];
const missingKeys = [];
if (!process.env.GEMINI_API_KEY) missingKeys.push("GEMINI_API_KEY");
if (!process.env.OPENROUTER_API_KEY) missingKeys.push("OPENROUTER_API_KEY");

if (missingKeys.length) {
  console.error(`Missing required key(s): ${missingKeys.join(", ")}. No cases were run.`);
  results.push({
    id: "preflight",
    error: `Missing required key(s): ${missingKeys.join(", ")}`,
  });
} else {
  console.log(
    `Tier 2 judge evals: ${judgeCases.length} case(s), generator ${PRIMARY.model}, judge ${JUDGE.model}; concurrency 1\n`
  );

  for (const caseDef of judgeCases) {
    try {
      const result = await judgeCase(caseDef);
      console.log(
        `  ${result.id}: overall ${result.overall.toFixed(2)} ` +
          `(translation ${result.means.translation.toFixed(1)}, naturalness ${result.means.naturalness.toFixed(1)}, level ${result.means.level.toFixed(1)})`
      );
      results.push(result);
    } catch (error) {
      const quotaExhausted = error.errorType === "http_429";
      const message = quotaExhausted
        ? "quota exhausted after two Retry-After retries"
        : error.message;
      console.error(`  ${caseDef.id}: ${quotaExhausted ? "QUOTA EXHAUSTED" : "JUDGE FAILED"} - ${message}`);
      results.push({ id: caseDef.id, error: message, quotaExhausted });
      if (quotaExhausted) break;
    }
  }
}

const scored = results.filter((result) => !result.error);
const errored = results.filter((result) => result.error);
const quotaExhausted = errored.some((result) => result.quotaExhausted);
const overallMean = scored.length
  ? scored.reduce((sum, result) => sum + result.overall, 0) / scored.length
  : null;
const verdictLines = [];
let failed = errored.length > 0;

if (quotaExhausted) {
  verdictLines.push("QUOTA EXHAUSTED: provider rate limit after two Retry-After retries.");
}
if (errored.length && !quotaExhausted) {
  verdictLines.push(`FAIL: ${errored.length} case(s) errored; every case must complete.`);
}
if (overallMean !== null && overallMean < PASS_THRESHOLD) {
  failed = true;
  verdictLines.push(`FAIL: overall mean ${overallMean.toFixed(2)} is below the ${PASS_THRESHOLD} floor.`);
}

const baselinesDir = path.join(__dirname, "baselines");
const baselinePath = path.join(baselinesDir, baselineFileName());
if (!errored.length && overallMean !== null && overallMean >= PASS_THRESHOLD && writeBaseline) {
  fs.mkdirSync(baselinesDir, { recursive: true });
  fs.writeFileSync(
    baselinePath,
    JSON.stringify(
      {
        promptVersion: PROMPT_VERSION,
        generator: PRIMARY,
        judge: JUDGE,
        date: new Date().toISOString(),
        overallMean,
        cases: scored.map((result) => ({ id: result.id, overall: result.overall })),
      },
      null,
      2
    )
  );
  verdictLines.push(`Baseline explicitly written: baselines/${path.basename(baselinePath)}.`);
} else if (!errored.length && overallMean !== null) {
  if (!fs.existsSync(baselinePath)) {
    failed = true;
    verdictLines.push(
      `FAIL: no matching baseline. Run with --write-baseline to create ${path.basename(baselinePath)}.`
    );
  } else {
    let baseline;
    try {
      baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    } catch {
      failed = true;
      verdictLines.push("FAIL: matching baseline is not valid JSON.");
    }

    if (baseline !== undefined) {
      const baselineMatches =
        baseline?.promptVersion === PROMPT_VERSION &&
        baseline?.generator?.provider === PRIMARY.provider &&
        baseline?.generator?.model === PRIMARY.model &&
        baseline?.judge?.provider === JUDGE.provider &&
        baseline?.judge?.model === JUDGE.model &&
        Number.isFinite(baseline?.overallMean);

      if (!baselineMatches) {
        failed = true;
        verdictLines.push("FAIL: matching baseline has invalid identity or score data.");
      } else {
        const drift = overallMean - baseline.overallMean;
        verdictLines.push(
          `Baseline (${baseline.date}): ${baseline.overallMean.toFixed(2)} -> now ${overallMean.toFixed(2)} (drift ${drift >= 0 ? "+" : ""}${drift.toFixed(2)})`
        );
        if (drift < -DRIFT_TOLERANCE) {
          failed = true;
          verdictLines.push(`FAIL: quality dropped more than ${DRIFT_TOLERANCE} below this baseline.`);
        }
      }
    }
  }
}

const resultsDir = path.join(__dirname, "results");
fs.mkdirSync(resultsDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const report = [
  "# Tier 2 judge report",
  "",
  `- Date: ${new Date().toISOString()}`,
  `- Generator: ${PRIMARY.provider}/${PRIMARY.model} | Judge: ${JUDGE.provider}/${JUDGE.model}`,
  `- Overall mean: ${overallMean === null ? "unavailable" : `${overallMean.toFixed(2)} (floor ${PASS_THRESHOLD})`}`,
  `- Result: ${quotaExhausted ? "QUOTA EXHAUSTED" : failed ? "FAIL" : "PASS"}`,
  "",
  ...verdictLines.map((line) => `> ${line}`),
  "",
  "| Case | Overall | Translation | Naturalness | Level | Error |",
  "|------|---------|-------------|-------------|-------|-------|",
  ...results.map((result) => result.error
    ? `| ${result.id} | ${result.quotaExhausted ? "QUOTA EXHAUSTED" : "-"} | - | - | - | ${result.error} |`
    : `| ${result.id} | ${result.overall.toFixed(2)} | ${result.means.translation.toFixed(1)} | ${result.means.naturalness.toFixed(1)} | ${result.means.level.toFixed(1)} | - |`),
  "",
  "## Low-score comments",
  ...scored.flatMap((result) =>
    result.scores.filter((score) => score.comment).map((score) => `- ${result.id} / ${score.targetWord}: ${score.comment}`)
  ),
];
fs.writeFileSync(path.join(resultsDir, `judge-${stamp}.md`), report.join("\n"));
fs.writeFileSync(
  path.join(resultsDir, `judge-${stamp}.json`),
  JSON.stringify({ promptVersion: PROMPT_VERSION, date: new Date().toISOString(), results }, null, 2)
);

console.log(`\n${verdictLines.join("\n")}`);
console.log(`Report written to evals/results/judge-${stamp}.md`);
process.exit(failed || results.length !== judgeCases.length ? 1 : 0);
