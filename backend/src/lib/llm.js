import LlmCall from "../models/LlmCall.js";
import { FALLBACK, FREE_TIER_ONLY, JUDGE, PRIMARY } from "./models.js";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const GOOGLE_GENERATE_URL =
  "https://generativelanguage.googleapis.com/v1beta/models";
const PROVIDER_TIMEOUT_MS = 20_000;
let lastSpacedRequestAt = 0;

export function estimateCostUsd(provider, model, promptTokens, completionTokens) {
  const config = [PRIMARY, FALLBACK, JUDGE].find(
    (candidate) => candidate.provider === provider && candidate.model === model
  );
  if (!config?.prices) return 0;
  return (
    (promptTokens * config.prices.input + completionTokens * config.prices.output) /
    1e6
  );
}

// Fire-and-forget: observability must never block or break a user response.
// LLM_LOG_DISABLED=1 turns logging off entirely — used by the eval runners,
// which run without a DB connection and shouldn't pollute dashboard stats.
export function logLlmCall(fields) {
  if (process.env.LLM_LOG_DISABLED) return;
  LlmCall.create(fields).catch((error) =>
    console.error("[LLM] Failed to log call:", error.message)
  );
}

function attemptError(errorType, message, retryAfterMs = null) {
  const error = new Error(message);
  error.errorType = errorType;
  if (retryAfterMs !== null) error.retryAfterMs = retryAfterMs;
  return error;
}

function retryAfterMs(response) {
  const value = response.headers?.get?.("retry-after");
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForRequestSpacing(spacingMs) {
  if (!spacingMs) return;
  const remaining = spacingMs - (Date.now() - lastSpacedRequestAt);
  if (remaining > 0) await sleep(remaining);
  lastSpacedRequestAt = Date.now();
}

function responseText(data, provider) {
  if (provider === "google") {
    const parts = data.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return "";
    return parts
      .filter((part) => part && !part.thought)
      .map((part) => (typeof part.text === "string" ? part.text : ""))
      .join("");
  }
  return data.choices?.[0]?.message?.content;
}

// Single-provider JSON completion. Both providers share JSON parsing, schema
// validation, usage accounting, and LlmCall logging.
export async function completeJSON({
  feature,
  provider,
  model,
  prompt,
  schema = null,
  promptVersion = "",
  userId = null,
  fallbackUsed = false,
  meta = null,
  maxTokens = 2048,
  timeoutMs = PROVIDER_TIMEOUT_MS,
  reasoning = null,
  max429Retries = 0,
  maxProviderRetries = 0,
  spacingMs = 0,
  onAttempt = null,
  attemptReason = "initial",
}) {
  const log = (started, fields) =>
    logLlmCall({
      provider: provider || "unknown",
      feature,
      userId,
      model,
      promptVersion,
      fallbackUsed,
      latencyMs: Date.now() - started,
      ...(meta ? { meta } : {}),
      ...fields,
    });

  if (provider !== "google" && provider !== "openrouter") {
    log(Date.now(), { success: false, errorType: "not_configured" });
    throw attemptError("not_configured", "LLM provider is not configured");
  }

  if (provider === "openrouter" && FREE_TIER_ONLY && !model.endsWith(":free")) {
    log(Date.now(), { success: false, errorType: "paid_model_blocked" });
    throw attemptError("paid_model_blocked", "Paid OpenRouter models are disabled");
  }

  const apiKey = provider === "google"
    ? process.env.GEMINI_API_KEY
    : process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    log(Date.now(), { success: false, errorType: "not_configured" });
    throw attemptError("not_configured", `${provider} provider is not configured`);
  }

  const retry429Limit = Math.min(2, Math.max(0, Math.floor(max429Retries)));
  const providerRetryLimit = Math.min(2, Math.max(0, Math.floor(maxProviderRetries)));
  let retry429Count = 0;
  let providerRetryCount = 0;
  let response;
  let rawBody;
  let started;
  let currentLog;

  for (let attempt = 0; ; attempt += 1) {
    await waitForRequestSpacing(spacingMs);
    started = Date.now();
    currentLog = (fields) => {
      log(started, fields);
      onAttempt?.({
        number: attempt + 1,
        reason: attempt === 0 ? attemptReason : "provider retry",
        errorType: fields.errorType || "",
        failedChecks: [],
        latencyMs: Date.now() - started,
        success: fields.success,
      });
    };
    const signal = AbortSignal.timeout(timeoutMs);

    try {
      if (provider === "google") {
        const generationConfig = {
          responseMimeType: "application/json",
          maxOutputTokens: maxTokens,
        };
        if (model.startsWith("gemini-")) {
          generationConfig.thinkingConfig = { thinkingLevel: "MINIMAL" };
        }
        response = await fetch(`${GOOGLE_GENERATE_URL}/${model}:generateContent`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig,
          }),
          signal,
        });
      } else {
        response = await fetch(OPENROUTER_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            max_tokens: maxTokens,
            response_format: { type: "json_object" },
            ...(reasoning ? { reasoning } : {}),
          }),
          signal,
        });
      }

    } catch (error) {
      const errorType =
        signal.aborted || error.name === "TimeoutError" ? "timeout" : "network_error";
      currentLog({ success: false, errorType });
      if (providerRetryCount < providerRetryLimit) {
        const retryNumber = providerRetryCount++;
        await sleep([5000, 15000][retryNumber] + Math.random() * 1000);
        continue;
      }
      throw attemptError(errorType, `${provider} request failed (${errorType})`);
    }

    if (!response.ok) {
      const errorType = `http_${response.status}`;
      const waitMs = retryAfterMs(response);
      currentLog({ success: false, errorType });
      if (response.status === 429 && retry429Count < retry429Limit) {
        retry429Count += 1;
        await sleep(waitMs ?? (spacingMs || 1000));
        continue;
      }
      if (
        [500, 502, 503, 504].includes(response.status) &&
        providerRetryCount < providerRetryLimit
      ) {
        const retryNumber = providerRetryCount++;
        await sleep(waitMs ?? ([5000, 15000][retryNumber] + Math.random() * 1000));
        continue;
      }
      throw attemptError(errorType, `${provider} request failed (${errorType})`, waitMs);
    }

    try {
      rawBody = typeof response.text === "function"
        ? await response.text()
        : JSON.stringify(await response.json());
    } catch (error) {
      const errorType =
        signal.aborted || error.name === "TimeoutError" ? "timeout" : "network_error";
      currentLog({ success: false, errorType });
      if (providerRetryCount < providerRetryLimit) {
        const retryNumber = providerRetryCount++;
        await sleep([5000, 15000][retryNumber] + Math.random() * 1000);
        continue;
      }
      throw attemptError(errorType, `${provider} response failed (${errorType})`);
    }

    break;
  }

  if (typeof rawBody !== "string" || !rawBody.trim()) {
    currentLog({ success: false, errorType: "empty_response" });
    throw attemptError("empty_response", `${provider} returned an empty response`);
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    currentLog({ success: false, errorType: "invalid_json" });
    throw attemptError("invalid_json", `${provider} returned an invalid response`);
  }

  if (!data || typeof data !== "object") {
    currentLog({ success: false, errorType: "empty_response" });
    throw attemptError("empty_response", `${provider} returned an empty response`);
  }

  if (provider === "openrouter" && Object.prototype.hasOwnProperty.call(data, "error")) {
    currentLog({ success: false, errorType: "provider_error" });
    throw attemptError("provider_error", "OpenRouter returned a provider error");
  }

  const text = responseText(data, provider);
  if (typeof text !== "string" || !text.trim()) {
    currentLog({ success: false, errorType: "empty_response" });
    throw attemptError("empty_response", `${provider} returned an empty response`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    currentLog({ success: false, errorType: "invalid_json" });
    throw attemptError("invalid_json", `${provider} returned unparseable JSON`);
  }

  if (schema) {
    const validation = schema.safeParse(parsed);
    if (!validation.success) {
      currentLog({ success: false, errorType: "schema_invalid" });
      throw attemptError("schema_invalid", `${provider} returned schema-invalid output`);
    }
    parsed = validation.data;
  }

  const usage = provider === "google" ? data.usageMetadata || {} : data.usage || {};
  const promptTokens = provider === "google"
    ? usage.promptTokenCount || 0
    : usage.prompt_tokens || 0;
  const completionTokens = provider === "google"
    ? (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0)
    : usage.completion_tokens || 0;
  currentLog({
    success: true,
    promptTokens,
    completionTokens,
    costUsd: estimateCostUsd(provider, model, promptTokens, completionTokens),
  });

  return parsed;
}

// User-facing generation entry point for primary -> independent fallback.
export async function completeWithFallback({
  primary = PRIMARY,
  fallback = FALLBACK,
  allowFallback = true,
  ...completion
}) {
  try {
    return await completeJSON({ ...completion, ...primary });
  } catch (primaryError) {
    if (!allowFallback) throw primaryError;
    try {
      return await completeJSON({
        ...completion,
        ...fallback,
        fallbackUsed: true,
      });
    } catch (fallbackError) {
      if (
        primaryError.errorType === "http_429" &&
        fallbackError.errorType === "http_429"
      ) {
        throw attemptError("quota_exhausted", "Free AI request quota is exhausted");
      }
      throw fallbackError;
    }
  }
}
