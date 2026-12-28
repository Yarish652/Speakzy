function toGeminiContents(history) {
  const contents = [];

  for (let i = 0; i < history.length; i++) {
    const message = history[i];

    if (message.role === "user") {
      contents.push({
        role: "user",
        parts: [{ text: message.content }],
      });
    } else if (message.role === "assistant") {
      const parts = [];

      if (message.content) {
        parts.push({ text: message.content });
      }

      for (const call of message.toolCalls ?? []) {
        const metadata = call.providerMetadata;
        const functionCall = metadata?.functionCall;

        if (
          metadata &&
          typeof metadata === "object" &&
          !Array.isArray(metadata) &&
          functionCall &&
          typeof functionCall === "object" &&
          !Array.isArray(functionCall)
        ) {
          parts.push({
            ...metadata,
            functionCall: {
              ...functionCall,
              id: call.id,
            },
          });
        } else {
          parts.push({
            functionCall: {
              ...(call.id ? { id: call.id } : {}),
              name: call.name,
              args: call.args,
            },
          });
        }
      }

      contents.push({
        role: "model",
        parts,
      });
    } else if (message.role === "tool") {
      const functionResponses = [];

      while (i < history.length && history[i].role === "tool") {
        const toolMessage = history[i];

        functionResponses.push({
          functionResponse: {
            ...(toolMessage.toolCallId
              ? { id: toolMessage.toolCallId }
              : {}),
            name: toolMessage.name,
            response: toolMessage.content,
          },
        });

        i++;
      }

      i--;

      contents.push({
        role: "user",
        parts: functionResponses,
      });
    }
  }

  return contents;
}

function toGeminiTools(tools) {
  return [
    {
      functionDeclarations: tools.map((tool) => {
        const properties = {};
        const required = [];

        if (tool.name === "lookup_examples") {
          properties.query = {
            type: "STRING",
            description: "The word, phrase, or topic to find examples for.",
          };

          required.push("query");
        }

        return {
          name: tool.name,
          description: tool.description,
          parameters: {
            type: "OBJECT",
            properties,
            ...(required.length > 0 && { required }),
          },
        };
      }),
    },
  ];
}

export async function callGemini({ history, tools }) {
  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";

  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is missing");
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const requestBody = {
    contents: toGeminiContents(history),
  };

  if (tools.length > 0) {
    requestBody.tools = toGeminiTools(tools);
  }

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify(requestBody),
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(
      `Gemini API error: ${response.status} ${data.error?.message || ""}`
    );
  }

  const parts = data.candidates?.[0]?.content?.parts ?? [];

  const text = parts
    .filter((part) => typeof part.text === "string" && !part.thought)
    .map((part) => part.text)
    .join("");

  const toolCalls = parts
    .filter((part) => part.functionCall)
    .map((part) => ({
      id: part.functionCall.id,
      name: part.functionCall.name,
      args: part.functionCall.args,
      providerMetadata: part,
    }));

  return {
    text,
    toolCalls,
    raw: data,
    usage: {
      inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
      outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
    },
  };
}
