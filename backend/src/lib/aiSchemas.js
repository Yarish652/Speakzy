import { z } from "zod";

// Shape of a single LLM-generated flashcard. Deliberately lenient on
// partOfSpeech/difficulty at runtime (a slightly off label shouldn't cost the
// user their generation — the fallback chain retries on hard failures only).
// The eval suite (Phase 3) applies a stricter variant of this schema.
export const flashcardSchema = z.object({
  nativeWord: z.string().trim().min(1),
  targetWord: z.string().trim().min(1),
  romanization: z.string().trim().catch("").default(""),
  exampleTarget: z.string().trim().catch("").default(""),
  exampleNative: z.string().trim().catch("").default(""),
  partOfSpeech: z.string().trim().catch("").default(""),
  difficulty: z.string().trim().catch("A1").default("A1"),
  category: z.string().trim().min(1),
});

export const flashcardSetSchema = z.object({
  flashcards: z.array(flashcardSchema).min(1).max(10),
});

// Body for POST /api/ai/study. targetLanguage is intentionally absent —
// the server takes it from req.user.learningLanguage, never from the client.
// The optional card-snapshot fields feed the revision deck (Phase 2.5).
export const studyEventSchema = z.object({
  targetWord: z.string().trim().min(1, "targetWord is required").max(100),
  nativeWord: z.string().trim().max(100).optional().default(""),
  category: z.string().trim().max(50).optional().default(""),
  knewIt: z.boolean().optional().default(false),
  exampleTarget: z.string().trim().max(300).optional(),
  exampleNative: z.string().trim().max(300).optional(),
  romanization: z.string().trim().max(100).optional(),
  partOfSpeech: z.string().trim().max(30).optional(),
});

// Body for POST /api/ai/review — one Leitner review result.
export const reviewResultSchema = z.object({
  targetWord: z.string().trim().min(1, "targetWord is required").max(100),
  correct: z.boolean(),
});

// Body for POST /api/ai/explain. Free-text user input headed for an LLM:
// cap lengths hard (prompt-injection surface area control).
export const explainRequestSchema = z.object({
  sentence: z.string().trim().min(1, "sentence is required").max(300),
  question: z.string().trim().max(200).optional().default(""),
});

const tutorToolCallSchema = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(100),
  args: z.record(z.string(), z.unknown()).nullable().optional(),
  providerMetadata: z.record(z.string(), z.unknown()).optional(),
});

const tutorHistoryMessageSchema = z.discriminatedUnion("role", [
  z.object({
    role: z.literal("user"),
    content: z.string().max(4000),
  }),
  z.object({
    role: z.literal("assistant"),
    content: z.string().max(4000).optional(),
    toolCalls: z.array(tutorToolCallSchema).max(5).optional(),
  }).refine(
    ({ content, toolCalls }) =>
      Boolean(content?.trim()) || (toolCalls?.length ?? 0) > 0,
    { message: "Assistant history requires text or a tool call" }
  ),
  z.object({
    role: z.literal("tool"),
    toolCallId: z.string().min(1).max(200),
    name: z.string().min(1).max(100),
    content: z.unknown(),
  }),
]);

// Bound client-supplied context while retaining Gemini function-call metadata.
export const tutorRequestSchema = z.object({
  message: z.string().trim().min(1, "message is required").max(2000),
  history: z.array(tutorHistoryMessageSchema).max(40).optional().default([]),
});

// LLM output shape for grammar explanations.
export const explanationSchema = z.object({
  explanation: z.string().trim().min(1).max(2000),
});
