// Independently verifies that both configured providers can return valid JSON.
// This is scheduled and manual; it is intentionally never part of user traffic.

import "dotenv/config";
import { z } from "zod";

process.env.LLM_LOG_DISABLED = "1";

const { PRIMARY, FALLBACK } = await import("../src/lib/models.js");
const { completeJSON } = await import("../src/lib/llm.js");

const missingKeys = [];
if (!process.env.GEMINI_API_KEY) missingKeys.push("GEMINI_API_KEY");
if (!process.env.OPENROUTER_API_KEY) missingKeys.push("OPENROUTER_API_KEY");

if (missingKeys.length) {
  console.error(`Canary requires both API keys; missing: ${missingKeys.join(", ")}.`);
  process.exit(1);
}

const resultSchema = z.object({ ok: z.literal(true) });
const checks = [
  { name: "primary", config: PRIMARY },
  { name: "fallback", config: FALLBACK },
];
let failed = false;

for (const check of checks) {
  const started = Date.now();
  try {
    await completeJSON({
      feature: "canary",
      ...check.config,
      prompt: 'Respond with exactly this JSON object: {"ok":true}',
      schema: resultSchema,
      maxTokens: 64,
    });
    console.log(`PASS ${check.name}: ${check.config.provider}/${check.config.model} (${Date.now() - started} ms)`);
  } catch (error) {
    failed = true;
    console.error(
      `FAIL ${check.name}: ${check.config.provider}/${check.config.model} ` +
        `(${error.errorType || "error"}, ${Date.now() - started} ms)`
    );
  }
}

process.exit(failed ? 1 : 0);
