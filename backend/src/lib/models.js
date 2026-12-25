const PRIMARY_DEFAULT = "gemini-3.5-flash-lite";
const FALLBACK_DEFAULT = "google/gemma-4-31b-it:free";
const JUDGE_DEFAULT = "z-ai/glm-5.3:free";

function configuredModel(provider, envName, defaultModel) {
  return Object.freeze({
    provider,
    model: process.env[envName] || defaultModel,
    prices: { input: 0, output: 0 },
  });
}

export const FREE_TIER_ONLY = process.env.FREE_TIER_ONLY !== "false";

export const PRIMARY = configuredModel("google", "PRIMARY_MODEL", PRIMARY_DEFAULT);
export const FALLBACK = configuredModel("openrouter", "FALLBACK_MODEL", FALLBACK_DEFAULT);
export const JUDGE = configuredModel("openrouter", "JUDGE_MODEL", JUDGE_DEFAULT);
