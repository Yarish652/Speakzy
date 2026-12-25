import { describe, it, expect, afterEach } from "vitest";
import request from "supertest";
import app from "../app.js";
import LlmCall from "../models/LlmCall.js";
import { FALLBACK, PRIMARY } from "../lib/models.js";

let ipCounter = 3000;
function freshIp() {
  ipCounter += 1;
  return `10.0.3.${ipCounter % 250}`;
}

async function createUser(email) {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set("X-Forwarded-For", freshIp())
    .send({ fullName: "Stats Tester", email, password: "correcthorse" });
  return agent;
}

const ORIGINAL_ADMIN_EMAILS = process.env.ADMIN_EMAILS;

describe("GET /api/admin/llm-stats", () => {
  afterEach(() => {
    if (ORIGINAL_ADMIN_EMAILS === undefined) {
      delete process.env.ADMIN_EMAILS;
    } else {
      process.env.ADMIN_EMAILS = ORIGINAL_ADMIN_EMAILS;
    }
  });

  it("rejects unauthenticated requests", async () => {
    const res = await request(app).get("/api/admin/llm-stats").set("X-Forwarded-For", freshIp());
    expect(res.status).toBe(401);
  });

  it("exposes isAdmin on /me for admin UI gating (true for admins, false otherwise)", async () => {
    process.env.ADMIN_EMAILS = "flagged@example.com";
    const adminAgent = await createUser("flagged@example.com");
    const regularAgent = await createUser("unflagged@example.com");

    const adminMe = await adminAgent.get("/api/auth/me").set("X-Forwarded-For", freshIp());
    const regularMe = await regularAgent.get("/api/auth/me").set("X-Forwarded-For", freshIp());

    expect(adminMe.body.isAdmin).toBe(true);
    expect(regularMe.body.isAdmin).toBe(false);
  });

  it("rejects a logged-in user who is not on the admin list", async () => {
    process.env.ADMIN_EMAILS = "someone-else@example.com";
    const agent = await createUser("regular@example.com");

    const res = await agent.get("/api/admin/llm-stats").set("X-Forwarded-For", freshIp());
    expect(res.status).toBe(403);
  });

  it("rejects everyone when ADMIN_EMAILS is unset", async () => {
    delete process.env.ADMIN_EMAILS;
    const agent = await createUser("noadmin@example.com");

    const res = await agent.get("/api/admin/llm-stats").set("X-Forwarded-For", freshIp());
    expect(res.status).toBe(403);
  });

  it("rejects unsupported dashboard ranges", async () => {
    process.env.ADMIN_EMAILS = "range@example.com";
    const agent = await createUser("range@example.com");

    const res = await agent.get("/api/admin/llm-stats?days=14").set("X-Forwarded-For", freshIp());

    expect(res.status).toBe(400);
  });

  it("returns aggregated stats for an admin (email match is case-insensitive)", async () => {
    process.env.ADMIN_EMAILS = "other@example.com, Admin@Example.com";
    const agent = await createUser("admin@example.com");

    // Exact-count assertions below: clear any straggler fire-and-forget
    // inserts that may have landed after another file's cleanup.
    await LlmCall.deleteMany({});
    await LlmCall.create([
      { feature: "flashcards", provider: PRIMARY.provider, model: PRIMARY.model, latencyMs: 1000, success: true, promptTokens: 200, completionTokens: 100, promptVersion: "v1" },
      { feature: "flashcards", provider: PRIMARY.provider, model: PRIMARY.model, latencyMs: 2000, success: true, promptTokens: 300, completionTokens: 150, promptVersion: "v1" },
      { feature: "flashcards", provider: FALLBACK.provider, model: FALLBACK.model, latencyMs: 1500, success: true, fallbackUsed: true },
      { feature: "flashcards", provider: PRIMARY.provider, model: PRIMARY.model, latencyMs: 800, success: false, errorType: "http_500", createdAt: new Date(Date.now() - 2000) },
      { feature: "flashcards", provider: PRIMARY.provider, model: PRIMARY.model, latencyMs: 900, success: false, errorType: "http_500", createdAt: new Date(Date.now() - 1000) },
      { feature: "flashcards", provider: FALLBACK.provider, model: FALLBACK.model, latencyMs: 950, success: false, errorType: "http_429" },
      { feature: "flashcards", provider: "unknown", model: "(cache)", latencyMs: 5, success: true, cacheHit: true },
      { feature: "grammar", model: "legacy-provider-model", latencyMs: 700, success: true },
      { feature: "flashcards", provider: "google", model: "retired-model", latencyMs: 1200, success: true, createdAt: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000) },
      { feature: "flashcards", provider: "google", model: "retired-error-model", latencyMs: 800, success: false, errorType: "http_503", createdAt: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000) },
    ]);

    const res = await agent.get("/api/admin/llm-stats").set("X-Forwarded-For", freshIp());

    expect(res.status).toBe(200);
    expect(res.body.range.days).toBe(7);
    expect(new Date(res.body.range.since).getTime()).toBeLessThan(Date.now() - 6 * 24 * 60 * 60 * 1000);
    expect(res.body.totals.calls).toBe(7);
    expect(res.body.totals.cacheHits).toBe(1);
    expect(res.body.totals.failures).toBe(3);
    expect(res.body.totals.fallbacks).toBe(1);
    expect(res.body.totals.cacheHitRate).toBeCloseTo(1 / 4);

    const primaryRow = res.body.byFeatureModel.find((r) => r.model === PRIMARY.model);
    expect(primaryRow.calls).toBe(4);
    expect(primaryRow.successRate).toBeCloseTo(0.5);
    expect(primaryRow.status).toBe("current");
    expect(primaryRow.p50LatencyMs).toBeGreaterThanOrEqual(800);
    expect(primaryRow.p95LatencyMs).toBeLessThanOrEqual(2000);
    expect(primaryRow.promptTokens).toBe(500);
    expect(primaryRow.errorTypes).toEqual({ http_500: 2 });
    expect(res.body.byFeatureModel.find((r) => r.model === "(cache)")).toMatchObject({
      calls: 0,
      successRate: null,
      avgLatencyMs: 0,
      status: "cache",
      cacheHits: 1,
    });
    expect(res.body.byFeatureModel.some((r) => r.model === "retired-model")).toBe(false);
    expect(res.body.recentFailures.some((failure) => failure.model === "retired-error-model")).toBe(false);
    expect(res.body.byFeatureModel.find((r) => r.model === "legacy-provider-model")).toMatchObject({
      provider: "unknown",
      status: "retired",
    });
    expect(res.body.recentFailures).toHaveLength(2);
    expect(res.body.recentFailures[0]).toMatchObject({
      model: FALLBACK.model,
      errorType: "http_429",
      count: 1,
    });
    const primaryFailures = res.body.recentFailures.find(
      (failure) => failure.model === PRIMARY.model
    );
    expect(primaryFailures.errorType).toBe("http_500");
    expect(primaryFailures.count).toBe(2);
    expect(new Date(primaryFailures.latestAt).getTime()).toBeGreaterThan(
      Date.now() - 1500
    );

    expect(res.body.daily).toHaveLength(1);
    expect(res.body.daily[0].calls).toBe(7);

    const month = await agent.get("/api/admin/llm-stats?days=30").set("X-Forwarded-For", freshIp());
    expect(month.status).toBe(200);
    expect(month.body.range.days).toBe(30);
    expect(month.body.byFeatureModel.find((r) => r.model === "retired-model").status).toBe("retired");
    expect(month.body.recentFailures.some((failure) => failure.model === "retired-error-model")).toBe(true);
    expect(month.body.currentModels.find((model) => model.role === "primary")).toMatchObject({
      provider: PRIMARY.provider,
      model: PRIMARY.model,
      calls: 4,
    });
    expect(month.body.currentModels.find((model) => model.role === "primary").lastErrorType).toBe("http_500");
  });
});
