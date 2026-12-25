// Tier 1 eval runner: drives the REAL generation pipeline on the primary only.
// against the golden dataset, then applies deterministic quality checks.
//
//   node evals/run-evals.js               # all golden cases
//   node evals/run-evals.js --limit=3     # first N cases (cheap smoke)
//
// Needs GEMINI_API_KEY. Requests are sequential and spaced to respect free-tier
// limits; a provider 429 stops the run after at most two Retry-After retries.
//
// LLM nondeterminism policy: a case that fails its checks gets ONE fresh
// regeneration. Passing on retry is reported as "flaky" (visible in the
// report) but does not fail the run; failing twice fails the run.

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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runCase(caseDef) {
  const personalization = { excludeWords: caseDef.excludeWords || [] };

  async function attempt() {
    const cards = await generateFlashcards(
      caseDef.category,
      caseDef.nativeLanguage,
      caseDef.learningLanguage,
      null,
      personalization,
      null,
      { allowFallback: false, max429Retries: 2, spacingMs: EVAL_SPACING_MS }
    );
    const checks = runChecks(caseDef, cards);
    return { cards, checks, pass: checks.every((c) => c.pass) };
  }

  const started = Date.now();
  try {
    let result = await attempt();
    let flaky = false;
    if (!result.pass) {
      const failed = result.checks.filter((c) => !c.pass).map((c) => c.name);
      console.log(`  ~ ${caseDef.id}: failed [${failed.join(", ")}], retrying once...`);
      const retry = await attempt();
      if (retry.pass) {
        result = retry;
        flaky = true;
      } else {
        result = retry; // report the retry's failures
      }
    }
    return { id: caseDef.id, ...result, flaky, ms: Date.now() - started };
  } catch (error) {
    return {
      id: caseDef.id,
      pass: false,
      flaky: false,
      quotaExhausted: error.errorType === "http_429",
      checks: [{
        name: error.errorType === "http_429" ? "quota exhausted" : "generation",
        pass: false,
        detail: error.errorType === "http_429" ? "provider rate limit after two retries" : error.message,
      }],
      ms: Date.now() - started,
    };
  }
}

console.log(`Tier 1 evals: ${cases.length} case(s), prompt ${PROMPT_VERSION}, concurrency 1\n`);

const results = [];
for (const caseDef of cases) {
  const result = await runCase(caseDef);
  const mark = result.quotaExhausted
    ? "x QUOTA EXHAUSTED"
    : result.pass
      ? (result.flaky ? "~ FLAKY-PASS" : "+ PASS")
      : "x FAIL";
  console.log(`${mark}  ${result.id} (${result.ms} ms)`);
  for (const check of result.checks.filter((item) => !item.pass)) {
    console.log(`         ${check.name}: ${check.detail}`);
  }
  results.push(result);
  if (result.quotaExhausted) break;
  await sleep(EVAL_SPACING_MS);
}

const passed = results.filter((r) => r.pass).length;
const flaky = results.filter((r) => r.flaky).length;
const quotaExhausted = results.some((r) => r.quotaExhausted);
const failed = results.filter((r) => !r.pass && !r.quotaExhausted).length;
const notRun = cases.length - results.length;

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
  `- Status: ${quotaExhausted ? "QUOTA EXHAUSTED" : failed > 0 ? "FAIL" : "PASS"}`,
  `- Result: ${passed}/${results.length} processed (${flaky} flaky, ${failed} failed${quotaExhausted ? ", quota exhausted" : ""}${notRun ? `, ${notRun} not run` : ""})`,
  ``,
  `| Case | Result | Failed checks |`,
  `|------|--------|---------------|`,
  ...results.map((r) => {
    const status = r.quotaExhausted
      ? "QUOTA EXHAUSTED"
      : r.pass
        ? (r.flaky ? "FLAKY-PASS" : "PASS")
        : "FAIL";
    const failedChecks = r.checks.filter((c) => !c.pass).map((c) => `${c.name} (${c.detail})`).join("; ") || "-";
    return `| ${r.id} | ${status} | ${failedChecks} |`;
  }),
];
fs.writeFileSync(path.join(resultsDir, `tier1-${stamp}.md`), reportLines.join("\n"));

console.log(
  `\n${passed}/${results.length} passed (${flaky} flaky${quotaExhausted ? ", quota exhausted" : ""}). Reports in evals/results/`
);
process.exit(failed > 0 || quotaExhausted ? 1 : 0);
