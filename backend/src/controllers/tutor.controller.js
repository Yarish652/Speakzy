import { callGemini } from "../agent/geminiModel.js";
import { runTurn } from "../agent/runTurn.js";
import { tools } from "../agent/tools.js";

export async function tutor(req, res) {
  try {
    const { message, history = [] } = req.body;
    const result = await runTurn({
      history,
      userMessage: message,
      tools,
      callModel: callGemini,
    });

    const response = {
      text: result.text,
      history: result.history,
      usage: result.usage,
      trace: result.trace,
      modelCalls: result.modelCalls,
      stopReason: result.stopReason,
    };

    if (result.stopReason === "model_error") {
      return res.status(502).json({
        ...response,
        message: "The tutor is temporarily unavailable. Please try again shortly.",
      });
    }

    return res.status(200).json(response);
  } catch (error) {
    console.error("[Tutor] Error in tutor:", error.message);
    return res.status(502).json({
      message: "The tutor is temporarily unavailable. Please try again shortly.",
    });
  }
}
