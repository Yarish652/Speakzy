# Gemini Tutor Agent

The tutor endpoint connects the provider-independent orchestration loop to
Google Gemini:

```text
POST /api/ai/tutor
  -> protectRoute (JWT cookie)
  -> tutor controller
  -> runTurn (tool validation, execution, history, limits, trace)
  -> callGemini (Gemini request/response adapter)
```

The request body accepts a `message` and optional `history`. The response
includes the tutor `text`, updated `history`, token `usage`, per-step `trace`,
`modelCalls`, and `stopReason`. Clients pass the returned history on their next
turn; the server does not persist tutor conversations.

## Model boundary

`runTurn` calls a normalized model interface and does not depend on Gemini
request types. `geminiModel.js` translates that interface to Gemini
`generateContent` requests and maps text, function calls, and usage back.
Gemini-specific function-call metadata, including thought signatures, is kept
in assistant history so it can be sent back on subsequent model calls. Tool
call IDs are preserved between function calls and their function responses.

## Tools and current data

- `lookup_examples(query)` returns up to three example sentences.
- `get_past_mistakes()` returns sample learner mistakes.

Both tools currently use hardcoded placeholder data; they are not connected
to retrieval or persisted learner history. In particular,
`lookup_examples` returns generic examples regardless of the query. A model
may correctly say those results do not directly match a requested phrase.
This is a retrieval-data limitation, not evidence that the tool result was
lost. Do not present placeholder results as exact matches.

Tool arguments are validated against each tool's Zod schema before execution.
Unknown tools, invalid arguments, failures, and timeouts become safe tool
results in history, allowing the model to continue without exposing internal
exception details.

## Limits and failures

- At most three Gemini model calls per turn; tools are disabled on the last.
- At most three tool executions per model response.
- Model calls time out after 15 seconds; tools time out after 5 seconds.
- Empty responses, model failures, and tool requests on the final call have
  explicit fallback text and a corresponding `stopReason`.
- Each model call and tool execution is recorded in the response trace.

## Configuration

Set `GEMINI_API_KEY` in `backend/.env`. `GEMINI_MODEL` optionally selects the
tutor model and defaults to `gemini-2.5-flash`. See
[`backend/.env.example`](../../.env.example) for the backend configuration
template. The `jwt` cookie is issued by a successful login; it is not an
environment setting or a substitute for `JWT_SECRET_KEY`.

## Verification

Run deterministic unit and controller tests from `backend`:

```powershell
npx vitest run src/agent/runTurn.test.js src/agent/geminiModel.test.js src/controllers/tutor.controller.test.js src/lib/aiSchemas.test.js
```

For an authenticated live endpoint check, start the backend and run:

```powershell
.\scripts\test-tutor.ps1 -BackendUrl "http://localhost:5001"
```

The script prompts for a JWT cookie value securely and exercises a normal
reply, a tool-assisted request, and a follow-up using returned history.
