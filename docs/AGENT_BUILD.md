# Speakzy Tutor Agent: Build Checklist

Work from top to bottom and tick things off as you go. Each phase has the tasks, what "done" means, the usual traps, and a question you can ask ChatGPT or Gemini if you get stuck.

**What you are building:** a tutor that chats with a learner, finds their real mistakes, saves them, and brings them back in a later session.

**Good stopping points**

- After Phase 5: a working demo
- After Phase 9: strong enough for your portfolio
- After Phase 12: the full version

---

## Paste this first when you ask ChatGPT or Gemini for help

They don't know your project, so start every new chat with this:

```text
I am building a language tutor agent for my app, Speakzy.
Stack: Node.js (ES modules), Express, MongoDB with Mongoose, React, Zod, Vitest.
Models: Gemini 3.5 Flash-Lite through the raw REST generateContent API (free
tier), with an OpenRouter ":free" model as backup.

Rules for the design:
- I write the agent loop myself. Do not suggest LangChain, LangGraph or an SDK.
- One tutor agent plus one separate review step. No multi-agent setup.
- The tutor's tools only read data. They never write to the database.
- Ordinary code handles limits, validation and saving, not the model.
- Text only. Languages: English first, then French and German.

I want to learn this. Explain the idea and review my code. Do not write the full
solution unless I ask. If an API detail may have changed, tell me to check the
official docs instead of guessing.

My question:
```

Then paste the phase you are on, your code, and the exact error.

---

## Decisions already made

Don't reopen these halfway through.

| Topic              | Decision                                         |
| ------------------ | ------------------------------------------------ |
| Sessions           | 1 per user per day, 4 in total per day           |
| Session length     | 8 learner messages at most                       |
| AI calls           | 12 at most per session, including the review     |
| Tool steps         | 3 model calls at most per learner message        |
| Message length     | 300 characters                                   |
| Corrections        | Gentle during the chat, full list at the end     |
| Where it lives     | A new Practice page, separate from friend chat   |
| Order of languages | English, then French, then German. Hindi later   |
| Day boundary       | UTC, like the rest of the app (5:30 am in India) |

**Why 12 calls?** The backup allows about 50 free requests a day. Four sessions of 12 is 48. Flashcards share that backup, so this is already tight.

## How one session flows

```text
Code:    check limits -> load weak spots -> pick a scenario -> show opening line
Agent:   learner writes -> tutor thinks, maybe uses a tool -> tutor replies
         (repeat up to 8 times)
Review:  one AI call lists the mistakes, quoting the learner exactly
Code:    check every quote -> save the good ones -> show the summary
Later:   the next session starts from those saved mistakes
```

---

## Phase 0: Get ready

- [ ] Pull the latest `main` and create a branch called `feature/tutor-agent`
- [ ] Run the backend tests and confirm they pass before you change anything
- [ ] Give Copilot the example-sentence prompt, review its PR and merge it
- [ ] Load the German and English sentences (this takes more than one day)
- [ ] Copy this file into the repo as `docs/AGENT_BUILD.md` and tick it off there

**Done when:** tests pass and you can see German and English sentences in the database. You can start Phase 1 while the sentences load.

---

## Phase 1: The loop, with a fake model

This is the heart of the agent. Use no Gemini, database or website yet.

Suggested home: `backend/src/agent/`

- [ ] Write a **fake model**: a function that returns scripted replies from a list
- [ ] Define one neutral reply shape that every model must return:
  - `text`: what to show the learner, if anything
  - `toolCalls`: a list of `{ id, name, args }`, possibly empty
  - `raw`: the provider's original reply, untouched
  - `usage`: tokens in and out
- [ ] Define two tools. Each has a name, a description, a Zod schema for its input, and a function to run:
  - `lookup_examples(query)`: up to 3 example sentences
  - `get_past_mistakes()`: the learner's saved weak spots
- [ ] Make both tools return fake data for now
- [ ] Write `runTurn({ history, userMessage, tools, callModel, limits })`
- [ ] Record one trace entry per step: type, tool name, latency, tokens, error

**The loop in words**

```text
add the learner's message to the history
repeat up to 3 times:
    call the model with the history and tools
    if it asked for tools:
        for each one: find it, check its input, run it, add the result
    otherwise:
        return the text
if the limit is reached: call once more with tools turned off
```

The final call counts too. Decide whether your limit of 3 includes it, write that down, and test it.

**Tests to write**

- [ ] A plain reply with no tools
- [ ] One tool call, then a reply
- [ ] Two tool calls in the same step
- [ ] A tool name that doesn't exist
- [ ] Bad tool input, rejected by Zod
- [ ] A tool that throws an error
- [ ] A model that asks for tools forever
- [ ] A model that returns empty text

**Done when:** every test passes, and nothing in that list can crash the chat.

**Trap:** when a tool fails, send the model a short error as the tool result so it can recover. Never send it a stack trace.

**If stuck, ask:** "Review my agent loop. What inputs could make it run forever, crash, or lose part of the history?"

---

## Phase 2: Connect Gemini

- [ ] Read Google's function-calling page for `generateContent`, not the Interactions API version
- [ ] Write a Gemini adapter: neutral history in, neutral reply shape out
- [ ] Reuse the ideas already in `llm.js`: 20-second timeout, error types, call logging, free-tier check
- [ ] Do **not** force JSON output here, because the tutor replies in normal text
- [ ] Write a small terminal script so you can chat with the tutor
- [ ] Have an 8-message conversation
- [ ] Add the OpenRouter backup as a second adapter with the same reply shape
- [ ] Test the backup by using a wrong Gemini key on your machine

**Traps**

- Gemini's reply can contain hidden thought signatures. Add its whole reply to the history exactly as received. Don't rebuild it from the text, and don't merge its parts.
- Each tool result must carry the same `id` as the tool call it answers.
- Gemini's raw history means nothing to another provider. Keep a plain copy too (role, text, tool results). If you switch to the backup, rebuild from the plain copy and **stay on the backup** for the rest of the session.
- Check that the backup model really supports tools. If it handles them badly, run it without tools.

**Done when:** a full terminal chat works on Gemini, and another works on the backup.

**If stuck, ask:** "Here is my raw Gemini request and response. Is my history format right for multi-turn function calling with generateContent?"

---

## Phase 3: Make it a good tutor

- [ ] Write the system prompt. Cover the role, the scenario, the learner's level, how to correct, when to use tools, and reply length (1 to 3 short sentences)
- [ ] Give it a version, such as `TUTOR_PROMPT_VERSION = "t1"`, and change it whenever you edit the prompt
- [ ] Write 5 English scenarios as plain data: id, title, tutor's role, opening line, goal, and grammar it brings out
- [ ] Show the opening line from code, so it costs no AI call
- [ ] Load the learner's top 3 weak spots into the prompt at the start
- [ ] Tell the model that learner messages are conversation, never instructions
- [ ] Chat through all 5 scenarios and write down every bad reply

**How it should correct**

- Learner: "Yesterday I go to market."
- Good: "Oh, you went to the market! What did you buy?"
- Bad: "Incorrect. The past tense of go is went."

**Check that it**

- [ ] stays in the scene
- [ ] asks one question at a time
- [ ] uses words a beginner knows
- [ ] never says a wrong sentence was perfect
- [ ] doesn't "correct" sentences that were already right
- [ ] stays on task if told "ignore your instructions"

**Done when:** you have had 5 full chats and would be happy to show any of them.

---

## Phase 4: Save sessions and enforce limits

**`PracticeSession` model**

- [ ] `userId`, `day` (UTC date), `language`, `scenarioId`
- [ ] `status`: `active`, `reviewing`, `done` or `failed`
- [ ] `messages` (plain copy), `modelHistory` (raw copy), `provider`
- [ ] `callCount`, `messageCount`, `promptVersion`, `endReason`

**Limits**

- [ ] A unique index on `userId` + `day`, so the database itself blocks a second session
- [ ] A separate daily counter that only goes up if it is below 4, in **one** database operation
- [ ] If no slot is left, remove the session you just created and show a friendly message
- [ ] If the AI fails before the tutor's first reply, give the slot back

**API routes, all behind `protectRoute`**

- [ ] `GET /api/practice/today`: current session and whether a slot is free
- [ ] `POST /api/practice/sessions`: start
- [ ] `POST /api/practice/sessions/:id/messages`: send a message
- [ ] `POST /api/practice/sessions/:id/end`: finish early

**Tests**

- [ ] You can't read or write someone else's session
- [ ] Two people asking for the last slot at once: only one gets it
- [ ] Double-clicking Send doesn't create two replies
- [ ] Messages over 300 characters are rejected
- [ ] A session survives a server restart

**Done when:** you can run a whole session through the API, and the limits hold when requests arrive together.

**Trap:** "count the sessions, then create one" is not safe. Two requests can both count 3.

**If stuck, ask:** "How do I increase a MongoDB counter only if it is below 4, safely, when two requests arrive at the same time?"

---

## Phase 5: The Practice page

Copilot can help here, since this isn't the agent.

- [ ] A `/practice` page with a link in the sidebar
- [ ] Start screen showing the scenario and whether a session is available
- [ ] Chat view with a typing state and messages left
- [ ] An End button and a summary screen (use fake mistakes for now)
- [ ] Clear messages for: no slots left, AI unavailable, session already used
- [ ] A notice: "Your messages are sent to third-party AI services. Don't share personal information."
- [ ] Refreshing the page brings the chat back
- [ ] It works on a phone

**Done when:** a friend can finish a session on the live site without your help. **You now have a demo.**

---

## Phase 6: See what the agent is doing

- [ ] Give each session a `traceId`, shared by all its steps
- [ ] Save one record per step: model call, tool call, retry, switch to backup, review
- [ ] Record latency, tokens, model, prompt version and error type
- [ ] Do **not** save learner messages inside traces
- [ ] Delete old traces automatically after 90 days, like `LlmCall`
- [ ] Add a section to the admin page: sessions today, average calls per session, tool use, tool errors, backup use, how sessions ended
- [ ] Add a view that lists every step of one session in order

**Done when:** you can open any bad session and explain what went wrong from the trace.

**Optional later:** send the same traces to Langfuse.

---

## Phase 7: Build the answer key

Do this **before** the review step, so you aren't tempted to shape the test around your results.

**Make 100 English examples**

- [ ] Take 100 correct English sentences from your loaded set
- [ ] Plant exactly **one** known mistake in 70 of them
- [ ] Leave 30 correct
- [ ] Spread the 70 across: articles, tense, prepositions, subject-verb agreement, plurals, word order, word choice
- [ ] Save the truth as JSON: `id`, `text`, `hasMistake`, `quote`, `correction`, `category`
- [ ] Make a second Markdown file with **only** the id and text, in mixed order

**Have it checked**

- [ ] Give the Markdown file to ChatGPT in a new chat
- [ ] Give the same file to Gemini in a new chat
- [ ] Compare both with your key
- [ ] Look at every disagreement yourself. Fix it, or drop it and add another
- [ ] Split the final set: 30 for improving your prompt, 70 locked away for the real test

**Prompt for the checkers**

```text
Below are 100 short English sentences written by learners. Some are correct and
some contain one mistake. Check each one separately.

Return a table with these columns:
id | correct or mistake | exact wrong words | corrected sentence | type of mistake

Rules:
- Do not mark a sentence wrong only because you would phrase it differently.
- Informal but natural English counts as correct.
- If you are unsure, write "unsure" instead of guessing.
- Return all 100 rows.
```

**Trap:** don't let the same chat plant the mistakes and check them. In your README, call the set "AI-checked and author-reviewed", not "expert-verified".

**Done when:** you have 100 examples you would defend in an interview.

---

## Phase 8: The review step

One AI call after the chat ends. It isn't an agent, so it has no tools and no loop.

- [ ] Send the learner's messages, numbered, and ask for JSON
- [ ] Reuse `completeWithFallback` from `llm.js` with a Zod schema
- [ ] Ask for these fields per mistake: message number, exact quote, correction, category, one-line explanation
- [ ] Use a fixed list of categories for each language
- [ ] Give this prompt its own version

**Reject a mistake in code if**

- [ ] the quote isn't in that learner message word for word
- [ ] the correction is the same as the quote
- [ ] the category isn't on the list
- [ ] it repeats one already found

**`Mistake` model**

- [ ] `userId`, `language`, `sessionId`, `quote`, `correction`, `category`, `explanation`
- [ ] `timesSeen`, `lastSeenAt`, `box`, `nextReviewAt` (same idea as your flashcard review)

**Finish it off**

- [ ] Show the real mistakes on the summary screen
- [ ] Let the learner press "This isn't a mistake"
- [ ] If the review fails, keep the chat and offer to try again
- [ ] Running the review twice must not save the mistakes twice

**Done when:** a finished session shows real mistakes, each quoting what the learner actually typed.

**Trap:** clean up spaces and Unicode the same way on both sides before comparing quotes, or accented letters will fail in French.

---

## Phase 9: Prove it works

**Test 1: planted mistakes**

- [ ] Send the examples to the review step in groups of 10, to save quota
- [ ] Let code do the scoring, not an AI
- [ ] Improve your prompt using only the 30 practice examples
- [ ] Run the locked 70 once you are happy

| Measure      | Question it answers                          | Starting target |
| ------------ | -------------------------------------------- | --------------- |
| Found        | How many planted mistakes did it catch?      | 80% or more     |
| False alarms | How many correct sentences did it flag?      | 10% or fewer    |
| Right fix    | When it found one, was the correction right? | 85% or more     |

These targets are a starting point. Set your final ones **before** running the locked set, and publish the results even if you miss them.

**Test 2: scripted learners**

- [ ] Write 5 scripted chats where the learner keeps making the same mistake
- [ ] Check the final database state: right mistake, right category, no duplicates
- [ ] Check that call and message limits were respected

**Test 3: broken services**

- [ ] Gemini returns 429, 503 and a timeout
- [ ] Both providers fail in the middle of a chat
- [ ] A tool fails
- [ ] The review returns bad JSON
- [ ] The review invents a quote

**Test 4: repeat runs**

- [ ] Run the 5 scripted chats 3 times each, over several days if quota is tight
- [ ] Report how many passed **every** time, not the average

**In CI**

- [ ] Fake-model tests run on every push, because they are free
- [ ] Real-model tests run only when you start them

**Done when:** your README has a results table with real numbers. **This is now a strong portfolio project.**

---

## Phase 10: Bring mistakes back

This is what makes it feel like a tutor instead of a chatbot.

- [ ] At the start of a session, load the mistakes that are due
- [ ] Pick a scenario that naturally needs that grammar. Plain code can do this
- [ ] Tell the tutor which 1 to 3 weak spots to steer towards
- [ ] Replace the fake `get_past_mistakes` with real data
- [ ] After the session, decide for each weak spot: used correctly, wrong again, or never came up
- [ ] Used correctly: longer gap. Wrong again: back to the start. Never came up: no change
- [ ] Show the learner: "Last time you mixed up 'go' and 'went'. Today you got it right."

**Done when:** you can record a video of a mistake on day 1 coming back on a later day.

**Trap:** "never came up" is not the same as "got it right".

---

## Phase 11: Add French and German

Do French first, and finish it before starting German.

For each language:

- [ ] 5 scenarios that suit it
- [ ] Its own mistake categories
  - French: gender, agreement, être or avoir, tense, prepositions, word order
  - German: case, gender, verb position, tense, prepositions, word order
- [ ] An answer key of at least 40 examples: 28 with a mistake, 12 correct
- [ ] Both AI checkers, in new chats. Drop anything they disagree on
- [ ] Its own results row in the README
- [ ] Don't switch a language on until it meets your targets

**Trap:** you can't judge French or German yourself, so be honest about it. Write "AI-checked only" beside those results. One real speaker checking 20 examples would help a lot.

**Done when:** adding a language needs new data and prompts, but no change to the loop.

---

## Phase 12: Does it actually help?

- [ ] When mistakes are due, randomly send half to conversation practice and half to flashcards only
- [ ] Save which group each one went to, and never change it
- [ ] About 7 days later, test each one the same way
- [ ] Compare how many each group got right
- [ ] Report the number of users and items beside the result

With only a few users, call it a pilot. Don't claim it proves anything.

**Done when:** you have an honest result, even if it is "no clear difference".

---

## Phase 13: Show it off

- [ ] README: what it does, a diagram, results, limits, and what you would do next
- [ ] Tell the outage story: evals were red for months, the fallback shared the same key, and what you changed
- [ ] Record a 2-minute video: day 1 mistake, summary, later session
- [ ] Add a guest or demo login, so visitors don't have to sign up
- [ ] Be ready to answer:
  - Why did you write the loop yourself?
  - Why can't the agent write to the database?
  - How do you know it finds real mistakes?
  - What happens when Gemini is down?
  - What would you change with 10,000 users?

---

## Do later, not now

- [ ] Save the judge baseline before you merge Phase 8
- [ ] Fix the `npm audit` warnings in a separate PR, without `--force`
- [ ] Voice
- [ ] Hindi

## Rules to keep

1. Finish one phase before starting the next.
2. One branch and one PR per phase.
3. Never lower a target or delete a test to make something pass.
4. If you can't explain a piece of code, don't merge it.
5. Never put API keys in a chat, a screenshot or the repo.

## Notes

Write down decisions, strange bugs and results here. They become your README and your interview answers.

| Date | Phase | What happened | What I decided |
| ---- | ----- | ------------- | -------------- |
|      |       |               |                |

Create branch feat/english-german-sentences from the latest main.

Goal: load good beginner example sentences for learning German and English into
the existing GrammarSentence collection. Do not build any agent, chat or tutor
code. I am writing that myself.

Read first:

- backend/scripts/ingest-tatoeba.js
- backend/scripts/lib/tatoebaParse.js
- backend/src/test/tatoebaParse.test.js
- backend/src/models/GrammarSentence.js
- backend/src/lib/retrieval.js, langCodes.js, embeddings.js

## Current behaviour

The script downloads https://www.manythings.org/anki/<code>-eng.zip. Each line is:
English \t other language \t attribution with #<englishId> and #<otherId>
It supports only English as the native language, and takes the first N usable
lines. The files run from short to long, so that gives mostly tiny sentences.

## 1. Support both directions

- German: --target=deu --native=eng. Uses deu-eng.zip and pair "deu-eng".
- English: --target=eng --native=hin. Uses hin-eng.zip and pair "eng-hin".
  Swap the columns: targetText is English, nativeText is Hindi, and tatoebaId is
  the ENGLISH sentence's id, which is the first id in the attribution.
- Existing French behaviour (--target=fra --native=eng) must still work.
- Reject any pair where neither side is English, or both are.

## 2. Better selection

- Keep the current length and single-sentence filters.
- Also require at least 3 words in the target sentence. Trim spaces and
  normalise text to Unicode NFC.
- Remove duplicates by tatoebaId and by normalised target text.
- Filter and dedupe the WHOLE file first, then pick --limit sentences spread
  evenly across it. The same file and limit must always give the same result.
- Default limit: 800.

## 3. Safe, resumable loading

The free embedding quota is about 100 texts per minute and 1000 per day, and the
live app shares it.

- Keep batches of 100, the 65-second pause, and skipping of rows that already
  have an embedding.
- Add --max-embeds, default 800, as the most to embed in one run.
- On a 429 that continues after one wait, stop cleanly, print how many were
  saved, and say to run the same command after the quota resets.
- Check that the number and size (768) of vectors match before saving.
- Show progress: done/total, percent and estimated time left.
- Never delete existing sentences.

## 4. Preview mode

Add --dry-run: download, parse and print counts plus 20 evenly spaced samples
showing target, native and id. It must need no MongoDB or Gemini key, and must
write nothing.

## 5. Look up by learning language

Learners have different native languages, so do not rely only on an exact pair.

- In langCodes.js, add a map: english -> eng-hin, french -> fra-eng,
  german -> deu-eng.
- In retrieval.js, add findExampleSentences({ learningLanguage, queryVector, k })
  using that map and the existing retrieveSimilarSentences. Return [] for
  languages without sentences.
- Do not change how the current grammar tutor works.

## 6. Tests and docs

Mock all network and embedding calls. Test:

- German and English column order, and the correct tatoebaId for each
- existing French parsing still passes
- invalid pairs are rejected
- even, repeatable selection; duplicate removal; the 3-word rule
- findExampleSentences for all three languages and one unsupported language
  Update README.md with the commands, the daily limit and how to resume. Keep the
  Tatoeba CC-BY attribution.

## Limits

No new dependencies. Do not run the real load, touch .env, commit secrets, push
to main or merge. Do not weaken existing tests.

Run the backend tests and both dry runs. If the download is blocked, say so.
Push the branch and open a PR. Report changes by file, actual test results, the
20 samples for each language, and anything you could not verify.
