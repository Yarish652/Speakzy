# Agent — Phase 1: Orchestration Loop

## Objective

Build and test a provider-independent agent orchestration loop without
connecting to an LLM provider, database, or frontend.

The loop receives a learner message, calls a model, executes requested
tools, adds their results to conversation history, and returns a response.

## Architecture

```text
Learner Message
      |
      v
   runTurn()
      |
      v
   callModel()
      |
      v
  Model Response
      |
      v
  Tool Calls?
   /       \
 Yes        No
  |          |
  v          v
Validate    Return
with Zod    Response
  |
  v
Execute Tool
  |
  v
Append Tool Result
to Conversation History
  |
  v
Call Model Again
```

## Files

| File              | Responsibility                                                                  |
| ----------------- | ------------------------------------------------------------------------------- |
| `fakeModel.js`    | Returns scripted model responses for deterministic testing.                     |
| `tools.js`        | Defines the available tools, descriptions, Zod schemas and execution functions. |
| `runTurn.js`      | Implements the agent orchestration loop and tracing.                            |
| `runTurn.test.js` | Tests the orchestration loop and failure scenarios.                             |

## Model Response Contract

Every model adapter must eventually return the same structure:

```js
{
  text: "Response shown to the learner",
  toolCalls: [
    {
      id: "call_1",
      name: "lookup_examples",
      args: {
        query: "good morning"
      }
    }
  ],
  raw: null,
  usage: {
    inputTokens: 10,
    outputTokens: 5
  }
}
```

`toolCalls` can be an empty array when the model wants to respond directly.

## Available Tools

### lookup_examples(query)

Returns up to three example sentences related to a query.

### get_past_mistakes()

Returns the learner's previously identified mistakes and weak spots.

Both tools currently return hardcoded data. They will be connected to
real retrieval and learner history in later phases.

## Model Call Budget

A maximum of three model calls is allowed per turn.

| Call | Tools available |
| ---- | --------------- |
| 1    | Yes             |
| 2    | Yes             |
| 3    | No              |

The final call is included in the three-call limit.

If the model requests tools during the final call, those tools are not
executed and a fallback response is returned.

## Error Handling

- Unknown tool names produce a safe tool error.
- Invalid tool arguments are rejected by Zod.
- Tool execution errors and timeouts produce short error results.
- Stack traces and internal exception details are not exposed to the model.
- Model errors and empty responses produce a fallback response.

## Tracing

Each model call and tool execution creates a trace entry.

Trace entries record:

- Step type (`model` or `tool`)
- Tool name, where applicable
- Latency
- Token usage
- Error information

Total model token usage is also returned separately.

## Running Tests

Run the focused agent tests from the backend directory:

```powershell
npx vitest run src/agent/runTurn.test.js
```

Run the complete backend suite:

```powershell
npx vitest run
```

## Current Scope and Limitations

- No Gemini or OpenRouter integration.
- No MongoDB persistence.
- No Express API integration.
- No real retrieval or learner history.
- No frontend integration.
- Tools use fake data.

The next phase will introduce a real model provider while preserving
the model response contract and orchestration interface.
