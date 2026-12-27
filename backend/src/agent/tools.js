import {z} from "zod";
export const tools = [
    {
        name: "lookup_examples",

        description: "Find up to three example sentences related to a given word, phrase, or topic.",

        inputSchema: z.object({
            query: z.string().trim().min(1).max(120),
        })
        .strict(),
        execute: async ({ query }) => {
            //Fake data for now 
            return {
                query,
                examples: [
          {
            sentence: "I practise speaking English every morning.",
            meaning: "Describes a daily language-learning habit.",
          },
          {
            sentence: "Could you give me another example?",
            meaning: "A polite way to request additional information.",
          },
          {
            sentence: "I am trying to improve my vocabulary.",
            meaning: "Describes an effort to learn more words.",
          },
        ],
      };
    },
    },
    {
    name: "get_past_mistakes",

    description:
      "Retrieve the learner's previously identified language mistakes and weak spots.",

    inputSchema: z.object({}).strict(),

    execute: async () => {
      // Fake learner history for Phase 1.
      return {
        mistakes: [
          {
            original: "She go to school every day.",
            correction: "She goes to school every day.",
            explanation: "Use 'goes' with he, she, and it in the present simple.",
          },
          {
            original: "I am living here since 2020.",
            correction: "I have been living here since 2020.",
            explanation:
              "Use the present perfect continuous for an action that began in the past and continues now.",
          },
        ],
      };
    },
  },
];