import LlmCall from "../models/LlmCall.js";
import { FALLBACK, JUDGE, PRIMARY } from "../lib/models.js";

// Percentile over a sorted array using nearest-rank on (n-1) interpolation
// points. Computed in JS rather than Mongo's $percentile so the aggregation
// runs on any MongoDB >= 6 (CI container, local dev, Atlas).
function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1) + 0.5));
  return sorted[index];
}

const MODEL_CONFIGS = [
  { role: "primary", config: PRIMARY },
  { role: "fallback", config: FALLBACK },
  { role: "judge", config: JUDGE },
];

const isModelCall = { $ne: ["$model", "(cache)"] };

export async function getLlmStats(req, res) {
  const requestedDays = req.query.days === undefined ? "7" : req.query.days;
  if (!["1", "7", "30", "90"].includes(requestedDays)) {
    return res.status(400).json({ message: "days must be one of 1, 7, 30, or 90" });
  }

  try {
    const days = Number(requestedDays);
    const until = new Date();
    const since = new Date(until.getTime() - days * 24 * 60 * 60 * 1000);
    const [result] = await LlmCall.aggregate([
      { $match: { createdAt: { $gte: since, $lte: until } } },
      {
        $facet: {
          totals: [
            {
              $group: {
                _id: null,
                calls: { $sum: { $cond: [isModelCall, 1, 0] } },
                costUsd: { $sum: { $cond: [isModelCall, "$costUsd", 0] } },
                cacheHits: { $sum: { $cond: ["$cacheHit", 1, 0] } },
                successfulFlashcardGenerations: {
                  $sum: {
                    $cond: [
                      { $and: [isModelCall, { $eq: ["$feature", "flashcards"] }, "$success"] },
                      1,
                      0,
                    ],
                  },
                },
                failures: {
                  $sum: {
                    $cond: [{ $and: [isModelCall, { $eq: ["$success", false] }] }, 1, 0],
                  },
                },
                fallbacks: {
                  $sum: {
                    $cond: [{ $and: [isModelCall, "$fallbackUsed"] }, 1, 0],
                  },
                },
              },
            },
          ],
          byFeatureModel: [
            {
              $group: {
                _id: {
                  feature: "$feature",
                  model: "$model",
                  provider: { $ifNull: ["$provider", "unknown"] },
                },
                calls: { $sum: { $cond: [isModelCall, 1, 0] } },
                successes: {
                  $sum: {
                    $cond: [{ $and: [isModelCall, "$success"] }, 1, 0],
                  },
                },
                cacheHits: { $sum: { $cond: ["$cacheHit", 1, 0] } },
                avgLatencyMs: {
                  $avg: { $cond: [isModelCall, "$latencyMs", null] },
                },
                latencies: {
                  $push: { $cond: [isModelCall, "$latencyMs", null] },
                },
                costUsd: { $sum: { $cond: [isModelCall, "$costUsd", 0] } },
                promptTokens: { $sum: { $cond: [isModelCall, "$promptTokens", 0] } },
                completionTokens: { $sum: { $cond: [isModelCall, "$completionTokens", 0] } },
                errorTypes: {
                  $push: {
                    $cond: [
                      {
                        $and: [
                          isModelCall,
                          { $eq: ["$success", false] },
                          { $ne: ["$errorType", ""] },
                        ],
                      },
                      "$errorType",
                      null,
                    ],
                  },
                },
              },
            },
            { $sort: { calls: -1 } },
          ],
          daily: [
            {
              $group: {
                _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
                calls: { $sum: { $cond: [isModelCall, 1, 0] } },
                costUsd: { $sum: { $cond: [isModelCall, "$costUsd", 0] } },
                failures: {
                  $sum: {
                    $cond: [{ $and: [isModelCall, { $eq: ["$success", false] }] }, 1, 0],
                  },
                },
              },
            },
            { $sort: { _id: 1 } },
          ],
          recentFailures: [
            { $match: { model: { $ne: "(cache)" }, success: false, errorType: { $ne: "" } } },
            {
              $group: {
                _id: {
                  model: "$model",
                  provider: { $ifNull: ["$provider", "unknown"] },
                  errorType: "$errorType",
                },
                count: { $sum: 1 },
                latestAt: { $max: "$createdAt" },
              },
            },
            { $sort: { latestAt: -1 } },
          ],
          currentModelCalls: [
            { $match: { model: { $ne: "(cache)" } } },
            { $sort: { createdAt: -1, _id: -1 } },
            {
              $group: {
                _id: { provider: { $ifNull: ["$provider", "unknown"] }, model: "$model" },
                calls: { $sum: 1 },
                successes: { $sum: { $cond: ["$success", 1, 0] } },
                lastCallSuccess: { $first: "$success" },
                lastSuccess: {
                  $max: { $cond: ["$success", "$createdAt", null] },
                },
                lastFailure: {
                  $max: { $cond: ["$success", null, "$createdAt"] },
                },
                failures: {
                  $push: {
                    $cond: [
                      "$success",
                      null,
                      { at: "$createdAt", errorType: "$errorType" },
                    ],
                  },
                },
              },
            },
          ],
        },
      },
    ]);

    const totals = result.totals[0] || {
      calls: 0,
      costUsd: 0,
      cacheHits: 0,
      successfulFlashcardGenerations: 0,
      failures: 0,
      fallbacks: 0,
    };
    const currentCallStats = new Map(
      result.currentModelCalls.map((row) => [
        `${row._id.provider}\0${row._id.model}`,
        row,
      ])
    );

    res.status(200).json({
      range: { days, since: since.toISOString(), until: until.toISOString() },
      currentModels: MODEL_CONFIGS.map(({ role, config }) => {
        const stats = role === "judge"
          ? null
          : currentCallStats.get(`${config.provider}\0${config.model}`);
        const latestFailure = stats?.failures.find(Boolean);
        return {
          role,
          provider: config.provider,
          model: config.model,
          calls: stats?.calls || 0,
          successRate: stats?.calls ? stats.successes / stats.calls : null,
          lastCallSuccess: stats?.lastCallSuccess ?? null,
          lastSuccess: stats?.lastSuccess || null,
          lastFailure: stats?.lastFailure || null,
          lastErrorType: latestFailure?.errorType || "",
        };
      }),
      totals: {
        calls: totals.calls,
        costUsd: totals.costUsd,
        cacheHits: totals.cacheHits,
        failures: totals.failures,
        fallbacks: totals.fallbacks,
        cacheHitRate:
          totals.cacheHits + totals.successfulFlashcardGenerations > 0
            ? totals.cacheHits / (totals.cacheHits + totals.successfulFlashcardGenerations)
            : 0,
      },
      byFeatureModel: result.byFeatureModel.map((row) => {
        const latencies = row.latencies.filter((latency) => latency !== null).sort((a, b) => a - b);
        const errorTypes = row.errorTypes.reduce((counts, errorType) => {
          if (errorType) counts[errorType] = (counts[errorType] || 0) + 1;
          return counts;
        }, {});
        const isCurrent = MODEL_CONFIGS.some(
          ({ role, config }) =>
            role !== "judge" &&
            config.provider === row._id.provider &&
            config.model === row._id.model
        );
        return {
          feature: row._id.feature,
          model: row._id.model,
          provider: row._id.provider,
          status: row._id.model === "(cache)" ? "cache" : isCurrent ? "current" : "retired",
          calls: row.calls,
          cacheHits: row.cacheHits,
          successRate: row.calls ? row.successes / row.calls : null,
          avgLatencyMs: row.avgLatencyMs ? Math.round(row.avgLatencyMs) : 0,
          p50LatencyMs: percentile(latencies, 0.5),
          p95LatencyMs: percentile(latencies, 0.95),
          costUsd: row.costUsd,
          promptTokens: row.promptTokens,
          completionTokens: row.completionTokens,
          errorTypes,
        };
      }),
      daily: result.daily.map((day) => ({
        date: day._id,
        calls: day.calls,
        costUsd: day.costUsd,
        failures: day.failures,
      })),
      recentFailures: result.recentFailures.map((row) => ({
        model: row._id.model,
        provider: row._id.provider,
        errorType: row._id.errorType,
        count: row.count,
        latestAt: row.latestAt,
      })),
    });
  } catch (error) {
    console.error("Error in getLlmStats controller", error.message);
    res.status(500).json({ message: "Internal Server Error" });
  }
}
