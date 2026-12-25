// Tier 1 eval runner: drives the REAL generation pipeline on the primary only
// against the golden dataset, then applies deterministic quality checks.
//
//   node evals/run-evals.js               # all golden cases
//   node evals/run-evals.js --limit=3     # first N cases (cheap smoke)

import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Evals run without a DB and must not pollute dashboard stats.
process.env.LLM_LOG_DISABLED = "1";

const { generateFlashcards, PROMPT_VERSION } = await import("../src/controllers/ai.controller.js");
const { runChecks } = await import("./lib/checks.js");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, "golden.json"), "utf8"));

const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const limit = limitArg ? parseInt(limitArg.split("=")[1], 10) : golden.length;
const cases = golden.slice(0, limit);

if (!process.env.GEMINI_API_KEY) {
  console.error("GEMINI_API_KEY is not set - cannot run evals.");
  process.exit(1);
}

const EVAL_SPACING_MS = 3000;
const MAX_429_RETRIES = 2;
const MAX_PROVIDER_RETRIES = 2;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isQuotaError = (errorType) =>
  errorType === "http_429" || errorType === "quota_exhausted";

async function runCase(caseDef) {
  const personalization = { excludeWords: caseDef.excludeWords || [] };
  const attempts = [];
  let generated = false;
  const started = Date.now();

  async function attempt(reason) {
    const attemptStarted = Date.now();
    const attemptCountBefore = attempts.length;
    try {
      const cards = await generateFlashcards(
        caseDef.category,
        caseDef.nativeLanguage,
        caseDef.learningLanguage,
        null,
        personalization,
        null,
        {
          allowFallback: false,
          max429Retries: MAX_429_RETRIES,
          maxProviderRetries: MAX_PROVIDER_RETRIES,
          spacingMs: EVAL_SPACING_MS,
          attemptReason: reason,
          onAttempt: (event) => attempts.push({
            ...event,
            number: attempts.length + 1,
          }),
        }
      );
      generated = true;
      const checks = runChecks(caseDef, cards);
      const failedChecks = checks.filter((check) => !check.pass);
      const lastSuccessfulAttempt = attempts.findLast((item) => item.success);
      if (lastSuccessfulAttempt) {
        lastSuccessfulAttempt.failedChecks = failedChecks.map((check) => ({
          name: check.name,
          detail: check.detail,
        }));
      }
      return { cards, checks, pass: failedChecks.length === 0 };
    } catch (error) {
      if (attempts.length === attemptCountBefore) {
        attempts.push({
          number: attempts.length + 1,
          reason,
          errorType: error.errorType || "error",
          failedChecks: [],
          latencyMs: Date.now() - attemptStarted,
          success: false,
        });
      }
      throw error;
    }
  }

  try {
    let result = await attempt("initial");
    if (result.pass) {
      return { id: caseDef.id, status: "PASS", generated, pass: true, attempts, ms: Date.now() - started };
    }

    console.log(`  ~ ${caseDef.id}: quality checks failed, regenerating once...`);
    result = await attempt("quality retry");
    return {
      id: caseDef.id,
      status: result.pass ? "FLAKY_PASS" : "QUALITY_FAIL",
      generated,
      pass: result.pass,
      checks: result.checks,
      failedChecks: result.checks.filter((check) => !check.pass).map((check) => check.name),
      attempts,
      ms: Date.now() - started,
    };
  } catch (error) {
    const quotaExhausted = isQuotaError(error.errorType);
    return {
      id: caseDef.id,
      status: quotaExhausted ? "QUOTA_EXHAUSTED" : "PROVIDER_ERROR",
      generated,
      pass: false,
      errorType: error.errorType || "error",
      attempts,
      ms: Date.now() - started,
    };
  }
}

console.log(`Tier 1 evals: ${cases.length} case(s), prompt ${PROMPT_VERSION}, concurrency 1\n`);

const results = [];
for (const caseDef of cases) {
  const result = await runCase(caseDef);
  console.log(`${result.status}  ${result.id} (${result.ms} ms)`);
  for (const check of (result.checks || []).filter((item) => !item.pass)) {
    console.log(`         ${check.name}: ${check.detail}`);
  }
  results.push(result);
  if (result.status === "QUOTA_EXHAUSTED") break;
  await sleep(EVAL_SPACING_MS);
}

for (const caseDef of cases.slice(results.length)) {
  results.push({
    id: caseDef.id,
    status: "NOT_RUN",
    generated: false,
    pass: false,
    attempts: [],
    ms: 0,
  });
}

const generatedCount = results.filter((result) => result.generated).length;
const passedCount = results.filter((result) =>
  result.status === "PASS" || result.status === "FLAKY_PASS"
).length;
const quotaExhausted = results.some((result) => result.status === "QUOTA_EXHAUSTED");
const unresolved = results.some((result) =>
  !["PASS", "FLAKY_PASS"].includes(result.status)
);
const reportStatus = quotaExhausted
  ? "QUOTA_EXHAUSTED"
  : results.some((result) => result.status === "QUALITY_FAIL")
    ? "QUALITY_FAIL"
    : results.some((result) => result.status === "PROVIDER_ERROR")
      ? "PROVIDER_ERROR"
      : results.some((result) => result.status === "NOT_RUN")
        ? "NOT_RUN"
        : "PASS";

// Machine-readable + human-readable reports.
const resultsDir = path.join(__dirname, "results");
fs.mkdirSync(resultsDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
fs.writeFileSync(
  path.join(resultsDir, `tier1-${stamp}.json`),
  JSON.stringify({ promptVersion: PROMPT_VERSION, date: new Date().toISOString(), results }, null, 2)
);

const reportLines = [
  `# Tier 1 eval report`,
  ``,
  `- Date: ${new Date().toISOString()}`,
  `- Prompt version: ${PROMPT_VERSION}`,
  `- Status: ${reportStatus}`,
  `- Completion: ${generatedCount}/${cases.length} cases generated`,
  `- Quality: ${passedCount}/${generatedCount} cases passed`,
  ``,
  `| Case | Status | Error type |`,
  `|------|--------|------------|`,
  ...results.map((result) => `| ${result.id} | ${result.status} | ${result.errorType || "-"} |`),
  ``,
  `## Attempts`,
  ``,
  ...results.flatMap((result) => [
    `### ${result.id} (${result.status})`,
    ``,
    `| # | Reason | Error type | Failed checks | Latency |`,
    `|---:|--------|------------|---------------|--------:|`,
    ...(result.attempts.length
      ? result.attempts.map((item) =>
        `| ${item.number} | ${item.reason} | ${item.errorType || "-"} | ${
          item.failedChecks.map((check) => typeof check === "string" ? check : `${check.name} (${check.detail})`).join("; ") || "-"
        } | ${item.latencyMs} ms |`
      )
      : ["| - | - | - | - | - |"]),
    ``,
  ]),
];
fs.writeFileSync(path.join(resultsDir, `tier1-${stamp}.md`), reportLines.join("\n"));

console.log(
  `\nCompletion ${generatedCount}/${cases.length}; quality ${passedCount}/${generatedCount}. ` +
    `Status ${reportStatus}. Reports in evals/results/`
);
process.exit(unresolved ? 1 : 0);
