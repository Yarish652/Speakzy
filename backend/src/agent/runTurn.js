import { z } from "zod";

const MAX_MODEL_CALLS = 3;
const MAX_TOOL_CALLS_PER_STEP = 3;

const FALLBACK_TEXT =
  "I couldn't complete that response. Please try again.";

const DEFAULT_LIMITS = {
  modelTimeoutMs: 15000,
  toolTimeoutMs: 5000,
};

// Prevent a model or tool call from hanging indefinitely.
async function withTimeout(operation, timeoutMs) {
  let timer;

  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Operation timed out")),
          timeoutMs
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Keep token usage predictable, even if a provider omits it.
function getTokenUsage(usage) {
  const tokenUsage =
    usage && typeof usage === "object" && !Array.isArray(usage)
      ? usage
      : {};

  const tokenCount = (value) =>
    Number.isSafeInteger(value) && value >= 0 ? value : 0;

  return {
    inputTokens: tokenCount(tokenUsage.inputTokens),
    outputTokens: tokenCount(tokenUsage.outputTokens),
  };
}
// Convert Zod errors into short messages without exposing input values.
function getValidationMessage(error) {
  return error.issues
    .slice(0, 3)
    .map((issue) => {
      const path = issue.path.join(".") || "input";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

class SafeToolError extends Error {}

function normalizeToolCalls(toolCalls, modelCalls, usedIds) {
  const reservedIds = new Set(
    toolCalls
      .map((call) => (typeof call?.id === "string" ? call.id.trim() : ""))
      .filter(Boolean)
  );
  let generatedId = 1;

  function createUniqueId() {
    let id;
    do {
      id = `tool_call_${modelCalls}_${generatedId++}`;
    } while (usedIds.has(id) || reservedIds.has(id));
    usedIds.add(id);
    return id;
  }

  return toolCalls.map((call) => {
    const modelCall =
      call && typeof call === "object" && !Array.isArray(call) ? call : {};
    const candidateId =
      typeof modelCall.id === "string" ? modelCall.id.trim() : "";
    let id;

    if (candidateId && !usedIds.has(candidateId)) {
      id = candidateId;
      usedIds.add(id);
    } else {
      id = createUniqueId();
    }

    return {
      id,
      name:
        typeof modelCall.name === "string" && modelCall.name.trim()
          ? modelCall.name.trim()
          : "(unknown)",
      args:
        modelCall.args &&
        typeof modelCall.args === "object" &&
        !Array.isArray(modelCall.args)
          ? modelCall.args
          : null,
      providerMetadata: modelCall.providerMetadata,
    };
  });
}

export async function runTurn({
  history = [],
  userMessage,
  tools = [],
  callModel,
  limits = {},
}) {
  if (!Array.isArray(history)) {
    throw new TypeError("history must be an array");
  }

  if (typeof userMessage !== "string") {
    throw new TypeError("userMessage must be a string");
  }

  if (typeof callModel !== "function") {
    throw new TypeError("callModel must be a function");
  }

  if (!Array.isArray(tools)) {
    throw new TypeError("tools must be an array");
  }

  const modelTimeoutMs =
    limits.modelTimeoutMs ?? DEFAULT_LIMITS.modelTimeoutMs;

  const toolTimeoutMs =
    limits.toolTimeoutMs ?? DEFAULT_LIMITS.toolTimeoutMs;

  // Three is the absolute maximum, including the final call.
  const requestedCalls = limits.maxModelCalls ?? MAX_MODEL_CALLS;

  const maxModelCalls = Math.min(
    MAX_MODEL_CALLS,
    Math.max(1, Math.floor(requestedCalls))
  );

  // Copy the history so we never modify the caller's original array.
  const workingHistory = structuredClone(history);
  const usedToolCallIds = new Set();

  for (const entry of workingHistory) {
    if (typeof entry?.toolCallId === "string" && entry.toolCallId.trim()) {
      usedToolCallIds.add(entry.toolCallId.trim());
    }
    if (Array.isArray(entry?.toolCalls)) {
      for (const call of entry.toolCalls) {
        if (typeof call?.id === "string" && call.id.trim()) {
          usedToolCallIds.add(call.id.trim());
        }
      }
    }
  }

  workingHistory.push({
    role: "user",
    content: userMessage,
  });

  const toolNames = new Set();

  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || Array.isArray(tool)) {
      throw new TypeError("Every tool must be a valid tool object");
    }

    if (typeof tool.name !== "string" || !tool.name.trim()) {
      throw new TypeError("Every tool must have a non-empty name");
    }

    if (tool.name !== tool.name.trim()) {
      throw new TypeError(`Tool name "${tool.name}" must not have surrounding whitespace`);
    }

    if (toolNames.has(tool.name)) {
      throw new Error(`Duplicate tool name: "${tool.name}"`);
    }
    toolNames.add(tool.name);

    if (!(tool.inputSchema instanceof z.ZodType) ||
      typeof tool.inputSchema.safeParse !== "function") {
      throw new TypeError(`Tool "${tool.name}" must have a valid Zod inputSchema`);
    }

    if (typeof tool.execute !== "function") {
      throw new TypeError(`Tool "${tool.name}" must have an execute function`);
    }
  }

  // Keep tools accessible by name only after validating the full registry.
  const toolRegistry = new Map(tools.map((tool) => [tool.name, tool]));

  // Only send tool descriptions and schemas to the model.
  // Never expose execution functions to the model.
  const modelTools = tools.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));

  const trace = [];

  const totalUsage = {
    inputTokens: 0,
    outputTokens: 0,
  };

  let modelCalls = 0;
  let lastRaw = null;

  function recordToolResult(toolCall, result, error, startedAt) {
    trace.push({
      type: "tool",
      toolName: toolCall.name,
      latencyMs: Date.now() - startedAt,
      tokens: { input: 0, output: 0 },
      error,
    });

    workingHistory.push({
      role: "tool",
      toolCallId: toolCall.id,
      name: toolCall.name,
      content: result,
    });
  }

  async function executeTool(toolCall) {
    const startedAt = Date.now();
    let result;
    let error = null;

    try {
      const tool = toolRegistry.get(toolCall.name);
      if (!tool) {
        throw new SafeToolError(`Unknown tool: ${toolCall.name}`);
      }

      const validation = tool.inputSchema.safeParse(toolCall.args);
      if (!validation.success) {
        throw new SafeToolError(
          `Invalid input: ${getValidationMessage(validation.error)}`
        );
      }

      result = await withTimeout(
        () => tool.execute(validation.data),
        toolTimeoutMs
      );
      if (result === undefined) result = null;
    } catch (thrown) {
      const message = thrown instanceof Error ? thrown.message : "";
      error =
        thrown instanceof SafeToolError
          ? message
          : `Tool "${toolCall.name}" failed. Please continue without it.`;
      result = { error };
    }

    recordToolResult(toolCall, result, error, startedAt);
  }

  while (modelCalls < maxModelCalls) {
    modelCalls++;

    // The last allowed model call never receives tools.
    const toolsEnabled = modelCalls < maxModelCalls;

    const startedAt = Date.now();

    let response;

    try {
      response = await withTimeout(
        () =>
          callModel({
            history: structuredClone(workingHistory),
            tools: toolsEnabled ? modelTools : [],
          }),
        modelTimeoutMs
      );

      if (
        !response ||
        typeof response !== "object" ||
        Array.isArray(response)
      ) {
        throw new Error("Invalid model response");
      }
    } catch {
      trace.push({
        type: "model",
        toolName: null,
        latencyMs: Date.now() - startedAt,
        tokens: { input: 0, output: 0 },
        error: "Model call failed or timed out.",
      });

      workingHistory.push({
        role: "assistant",
        content: FALLBACK_TEXT,
      });

      return {
        text: FALLBACK_TEXT,
        history: workingHistory,
        trace,
        usage: totalUsage,
        modelCalls,
        raw: lastRaw,
        stopReason: "model_error",
      };
    }

    const usage = getTokenUsage(response.usage);

    totalUsage.inputTokens += usage.inputTokens;
    totalUsage.outputTokens += usage.outputTokens;

    lastRaw = response.raw ?? null;

    const text =
      typeof response.text === "string" ? response.text : "";

    const toolCalls = Array.isArray(response.toolCalls)
      ? response.toolCalls
      : [];

    trace.push({
      type: "model",
      toolName: null,
      latencyMs: Date.now() - startedAt,
      tokens: {
        input: usage.inputTokens,
        output: usage.outputTokens,
      },
      error: null,
    });

    // A tool request on the final call cannot be executed.
    if (!toolsEnabled && toolCalls.length > 0) {
      workingHistory.push({
        role: "assistant",
        content: FALLBACK_TEXT,
      });

      return {
        text: FALLBACK_TEXT,
        history: workingHistory,
        trace,
        usage: totalUsage,
        modelCalls,
        raw: lastRaw,
        stopReason: "tools_disabled",
      };
    }

    // If the model requested tools, record its request in history.
    if (toolCalls.length > 0) {
      const normalizedCalls = normalizeToolCalls(
        toolCalls,
        modelCalls,
        usedToolCallIds
      );

      workingHistory.push({
        role: "assistant",
        content: text,
        toolCalls: normalizedCalls,
      });

      // Keep a result for every requested call, but execute no more than the
      // per-step limit so the assistant/tool history remains consistent.
      for (const [index, toolCall] of normalizedCalls.entries()) {
        if (index >= MAX_TOOL_CALLS_PER_STEP) {
          const error = "Tool-call limit reached. Please continue without it.";
          recordToolResult(toolCall, { error }, error, Date.now());
        } else {
          await executeTool(toolCall);
        }
      }

      // The next model call receives the updated conversation history.
      continue;
    }

    // No tools requested: this is the final response.
    const finalText = text.trim() ? text : FALLBACK_TEXT;

    workingHistory.push({
      role: "assistant",
      content: finalText,
    });

    return {
      text: finalText,
      history: workingHistory,
      trace,
      usage: totalUsage,
      modelCalls,
      raw: lastRaw,
      stopReason: text.trim() ? "completed" : "empty_response",
    };
  }
}