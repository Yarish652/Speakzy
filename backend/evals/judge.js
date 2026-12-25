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
const MAX_PROVIDER_RETRIES = 2;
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
  const attempts = [];
  const onAttempt = (phase) => (event) => attempts.push({
    ...event,
    number: attempts.length + 1,
    phase,
  });
  let cards;
  try {
    cards = await generateFlashcards(
      caseDef.category,
      caseDef.nativeLanguage,
      caseDef.learningLanguage,
      null,
      { excludeWords: caseDef.excludeWords || [] },
      null,
      {
        allowFallback: false,
        max429Retries: MAX_429_RETRIES,
        maxProviderRetries: MAX_PROVIDER_RETRIES,
        spacingMs: EVAL_SPACING_MS,
        onAttempt: onAttempt("generation"),
      }
    );
  } catch (error) {
    error.attempts = attempts;
    throw error;
  }

  let result;
  try {
    result = await completeJSON({
      feature: "eval",
      ...JUDGE,
      prompt: judgePrompt(caseDef, cards),
      schema: scoreSchema,
      maxTokens: JUDGE_MAX_TOKENS,
      timeoutMs: JUDGE_TIMEOUT_MS,
      reasoning: { effort: "low" },
      max429Retries: MAX_429_RETRIES,
      maxProviderRetries: MAX_PROVIDER_RETRIES,
      spacingMs: EVAL_SPACING_MS,
      onAttempt: onAttempt("judge"),
    });
  } catch (error) {
    error.attempts = attempts;
    throw error;
  }

  const cardCounts = new Map();
  for (const card of cards) {
    cardCounts.set(card.targetWord, (cardCounts.get(card.targetWord) || 0) + 1);
  }
  const scoreCounts = new Map();
  for (const score of result.scores) {
    scoreCounts.set(score.targetWord, (scoreCounts.get(score.targetWord) || 0) + 1);
  }
  const hasExactlyOneScorePerCard =
    result.scores.length === cards.length &&
    [...cardCounts].every(([targetWord, count]) =>
      count === 1 && scoreCounts.get(targetWord) === 1
    ) &&
    [...scoreCounts.keys()].every((targetWord) => cardCounts.has(targetWord));
  if (!hasExactlyOneScorePerCard) {
    const lastJudgeAttempt = attempts.findLast((item) => item.phase === "judge" && item.success);
    if (lastJudgeAttempt) {
      lastJudgeAttempt.failedChecks = ["score-cardinality"];
      lastJudgeAttempt.errorType = "judge_invalid_scores";
      lastJudgeAttempt.success = false;
    }
    const error = new Error("Judge response must contain exactly one score per card");
    error.errorType = "judge_invalid_scores";
    error.attempts = attempts;
    throw error;
  }

  const axes = ["translation", "naturalness", "level"];
  const means = Object.fromEntries(
    axes.map((axis) => [
      axis,
      result.scores.reduce((sum, score) => sum + score[axis], 0) / result.scores.length,
    ])
  );
  const overall = axes.reduce((sum, axis) => sum + means[axis], 0) / axes.length;
  return { id: caseDef.id, status: "PASS", means, overall, scores: result.scores, attempts };
}

function baselineFileName() {
  const identity = `${PROMPT_VERSION}__${PRIMARY.provider}-${PRIMARY.model}__${JUDGE.provider}-${JUDGE.model}`;
  return `${identity.replace(/[^a-zA-Z0-9._-]+/g, "-")}.json`;
}

const results = [];
const missingKeys = [];
const completedCases = new Set();
if (!process.env.GEMINI_API_KEY) missingKeys.push("GEMINI_API_KEY");
if (!process.env.OPENROUTER_API_KEY) missingKeys.push("OPENROUTER_API_KEY");

if (missingKeys.length) {
  console.error(`Missing required key(s): ${missingKeys.join(", ")}. No cases were run.`);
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
      completedCases.add(caseDef.id);
    } catch (error) {
      const quotaExhausted = error.errorType === "http_429" || error.errorType === "quota_exhausted";
      const message = quotaExhausted
        ? "quota exhausted after bounded retries"
        : error.message;
      console.error(`  ${caseDef.id}: ${quotaExhausted ? "QUOTA EXHAUSTED" : "JUDGE FAILED"} - ${message}`);
      results.push({
        id: caseDef.id,
        status: quotaExhausted ? "QUOTA_EXHAUSTED" : "PROVIDER_ERROR",
        error: message,
        errorType: error.errorType || "error",
        quotaExhausted,
        attempts: error.attempts || [],
      });
      if (quotaExhausted) break;
    }
  }
}

for (const caseDef of judgeCases) {
  if (!completedCases.has(caseDef.id) && !results.some((result) => result.id === caseDef.id)) {
    results.push({ id: caseDef.id, status: "NOT_RUN", attempts: [] });
  }
}

const scored = results.filter((result) => Number.isFinite(result.overall));
const errored = results.filter((result) => result.error);
const quotaExhausted = errored.some((result) => result.quotaExhausted);
const overallMean = scored.length
  ? scored.reduce((sum, result) => sum + result.overall, 0) / scored.length
  : null;
const verdictLines = [];
let failed = errored.length > 0;
let qualityFailed = false;

if (quotaExhausted) {
  verdictLines.push("QUOTA_EXHAUSTED: provider rate limit after bounded retries.");
}
if (errored.length && !quotaExhausted) {
  verdictLines.push(`PROVIDER_ERROR: ${errored.length} case(s) errored; every case must complete.`);
}
if (overallMean !== null && overallMean < PASS_THRESHOLD) {
  failed = true;
  qualityFailed = true;
  verdictLines.push(`QUALITY_FAIL: overall mean ${overallMean.toFixed(2)} is below the ${PASS_THRESHOLD} floor.`);
}
if (results.some((result) => result.status === "NOT_RUN")) {
  failed = true;
  verdictLines.push("NOT_RUN: one or more cases did not run.");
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
    qualityFailed = true;
    verdictLines.push(
      `QUALITY_FAIL: no matching baseline. Run with --write-baseline to create ${path.basename(baselinePath)}.`
    );
  } else {
    let baseline;
    try {
      baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    } catch {
      failed = true;
      qualityFailed = true;
      verdictLines.push("QUALITY_FAIL: matching baseline is not valid JSON.");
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
        qualityFailed = true;
        verdictLines.push("QUALITY_FAIL: matching baseline has invalid identity or score data.");
      } else {
        const drift = overallMean - baseline.overallMean;
        verdictLines.push(
          `Baseline (${baseline.date}): ${baseline.overallMean.toFixed(2)} -> now ${overallMean.toFixed(2)} (drift ${drift >= 0 ? "+" : ""}${drift.toFixed(2)})`
        );
        if (drift < -DRIFT_TOLERANCE) {
          failed = true;
          qualityFailed = true;
          verdictLines.push(`QUALITY_FAIL: quality dropped more than ${DRIFT_TOLERANCE} below this baseline.`);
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
  `- Status: ${quotaExhausted ? "QUOTA_EXHAUSTED" : errored.length ? "PROVIDER_ERROR" : qualityFailed ? "QUALITY_FAIL" : results.some((result) => result.status === "NOT_RUN") ? "NOT_RUN" : "PASS"}`,
  `- Completion: ${scored.length}/${judgeCases.length} cases generated and judged`,
  `- Quality: ${overallMean === null ? "unavailable" : `${overallMean.toFixed(2)} mean (floor ${PASS_THRESHOLD})`}`,
  "",
  ...verdictLines.map((line) => `> ${line}`),
  "",
  "| Case | Status | Overall | Translation | Naturalness | Level | Error |",
  "|------|--------|---------|-------------|-------------|-------|-------|",
  ...results.map((result) => !Number.isFinite(result.overall)
    ? `| ${result.id} | ${result.status || "NOT_RUN"} | - | - | - | - | ${result.error || "-"} |`
    : `| ${result.id} | PASS | ${result.overall.toFixed(2)} | ${result.means.translation.toFixed(1)} | ${result.means.naturalness.toFixed(1)} | ${result.means.level.toFixed(1)} | - |`),
  "",
  "## Attempts",
  "",
  ...results.flatMap((result) => [
    `### ${result.id} (${result.status || "PASS"})`,
    "",
    "| # | Phase | Reason | Error type | Failed checks | Latency |",
    "|---:|-------|--------|------------|---------------|--------:|",
    ...(result.attempts?.length
      ? result.attempts.map((attempt) =>
        `| ${attempt.number} | ${attempt.phase} | ${attempt.reason} | ${attempt.errorType || "-"} | ${attempt.failedChecks.join(", ") || "-"} | ${attempt.latencyMs} ms |`
      )
      : ["| - | - | - | - | - | - |"]),
    "",
  ]),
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
