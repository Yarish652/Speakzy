# Speakzy

> A full-stack language-exchange platform where learners connect, chat and video-call in real time, and practice vocabulary with AI-generated flashcards.

[![CI](https://github.com/Yarish652/Speakzy/actions/workflows/ci.yml/badge.svg)](https://github.com/Yarish652/Speakzy/actions/workflows/ci.yml)

**Live demo:** https://speakzy-9rkd.onrender.com

Speakzy pairs people who want to learn each other's languages. You pick your native and target languages during onboarding, get matched with other learners, send friend requests, and then chat or jump on a video call to practice. A built-in AI tutor generates a fresh set of beginner vocabulary flashcards each day.

---

## Screenshots

**Home - AI daily vocab with study stats and daily goal:**

![Home: daily vocab flashcards and study stats](docs/screenshots/home.png)

**Spaced-repetition review deck (Leitner system, zero LLM calls):**

![Review deck below the daily flashcards](docs/screenshots/review.png)

**Find language partners and manage friends:**

![Friends page with partner recommendations](docs/screenshots/friends.png)

**Admin LLM observability - latency percentiles, cache-hit rate, cost per model:**

![Admin dashboard with per-model LLM stats](docs/screenshots/admin.png)

---

## Features

- **JWT authentication** with secure `httpOnly` cookies, bcrypt-hashed passwords, and a NoSQL-injection-safe validation layer.
- **Onboarding flow** to set native language, target language, bio, and location.
- **Friend system** - matchmaking recommendations, send / accept / decline friend requests, and remove friends. Requests and recommendations are paginated and bounded server-side.
- **Real-time 1:1 chat** with typing indicators and unread-message notifications (powered by Stream Chat).
- **Video calling** with a shareable in-chat call link (powered by Stream Video).
- **AI vocabulary flashcards** - generates 5 beginner (A1) cards per themed set for your language pair, with:
  - a **free-tier primary/fallback strategy** (direct Google Gemini, then OpenRouter Gemma) so a single provider outage doesn't break the feature,
  - a **per-user daily quota** to bound usage,
  - **response caching** so repeat views are served from the database instead of re-calling the LLM, and
  - **schema-validated LLM output** (Zod) so malformed generations are retried instead of reaching users.
- **Study tracking** - every card you reveal is recorded server-side, so your "words studied" stats follow your account across devices (and feed personalization).
- **RAG-personalized generation** - new flashcard sets are grounded in your study history: words you've already studied are excluded (prompt rule + server-side post-filter with one replacement retry), and words you know that are semantically related to the day's theme are retrieved by vector similarity and woven into example sentences (comprehensible input). Degrades gracefully on cold start or when embeddings are unconfigured.
- **Spaced-repetition review deck (Leitner system)** - studied words come back for revision at growing intervals (1/2/4/7/14 days); right answers push a word up a box, wrong answers reset it to tomorrow. Cards replay from stored snapshots - the review loop makes zero LLM calls.
- **Grammar tutor with citations** - tap "Why is this sentence built this way?" on any flashcard example and get a beginner-level grammar explanation grounded in real Tatoeba sentences retrieved by vector similarity, each cited with a link to the source. Free-text follow-up questions are length-capped and instruction-fenced; 10 explanations/day per user.
- **Gemini-powered AI tutor** - protected multi-turn chat at `POST /api/ai/tutor`, with bounded conversation history, tool execution, token usage, and per-step traces. The `lookup_examples` and `get_past_mistakes` tools currently use placeholder data; example lookup is not connected to a retrieval corpus. See the [tutor agent documentation](backend/src/agent/README.md).
- **Theming** with a daisyUI theme selector, and a responsive layout that stacks cleanly on mobile.

**Where this is heading:** retrieval-augmented personalized flashcards, a citation-backed grammar tutor, LLM observability, and a CI eval suite - see the [AI Roadmap](docs/AI_ROADMAP.md).

---

## Tech stack

| Layer      | Technologies |
|------------|--------------|
| Frontend   | React 19, Vite, React Router 7, TanStack Query, Zustand, Tailwind CSS + daisyUI, Stream Chat/Video React SDKs |
| Backend    | Node.js, Express, MongoDB + Mongoose, JWT, bcryptjs, Zod, Helmet, express-rate-limit |
| AI         | Google Gemini free tier (primary and embeddings), OpenRouter free models (fallback and eval judge) |
| Realtime   | Stream Chat & Stream Video |
| Testing/CI | Vitest, Supertest, GitHub Actions (with a MongoDB service container) |
| Hosting    | Render |

---

## Architecture

```
Speakzy/
|-- backend/                  # Express API server
|   `-- src/
|       |-- controllers/      # Route handlers (auth, user, chat, ai)
|       |-- models/           # Mongoose schemas (User, FriendRequest, StudiedWord)
|       |-- routes/           # API route definitions
|       |-- middleware/       # protectRoute (JWT) + rate limiters
|       |-- lib/              # DB connection, Stream client, Zod schemas
|       |-- test/             # Vitest + Supertest integration tests
|       |-- app.js            # Express app (CORS, Helmet, routes)
|       `-- server.js         # Entry point + static frontend serving
`-- frontend/                 # React + Vite SPA
    `-- src/
        |-- pages/            # Route-level screens
        |-- components/       # Reusable UI (Navbar, Sidebar, FlashCardWidget...)
        |-- hooks/            # useAuthUser, useLogin, useInitStreamChat...
        |-- context/          # StudyStatsContext (study tracking)
        |-- store/            # Zustand stores (theme, chat)
        `-- lib/              # axios instance + API client
```

**Request flow:** the React SPA calls the Express API over `axios` (cookies carry the JWT). `protectRoute` middleware verifies the JWT on every protected route and attaches the user. Chat and video are handled client-side by the Stream SDKs, authenticated with a short-lived token minted by `GET /api/chat/token`. In production the backend also serves the built frontend as static assets.

---

## Getting started

### Prerequisites

- Node.js v18+ and npm
- MongoDB (local, or a MongoDB Atlas connection string)
- A [Stream](https://getstream.io/) account (API key + secret)
- A [Google AI Studio](https://aistudio.google.com/) API key (for primary generation and embeddings)
- An [OpenRouter](https://openrouter.ai/) API key (for the free-tier fallback and eval judge)

### 1. Clone and install

```bash
git clone https://github.com/Yarish652/Speakzy.git
cd Speakzy

# backend
cd backend && npm install

# frontend
cd ../frontend && npm install
```

### 2. Configure environment variables

Copy [`backend/.env.example`](backend/.env.example) to `backend/.env` and replace
the placeholders. The following shows the main settings:

```env
PORT=5001
NODE_ENV=development
MONGO_URI=mongodb://localhost:27017/speakzy
JWT_SECRET_KEY=your_strong_random_secret
STREAM_API_KEY=your_stream_api_key
STREAM_API_SECRET=your_stream_api_secret
# OpenRouter key for free-tier fallback and judge
OPENROUTER_API_KEY=your_openrouter_api_key
# optional: comma-separated emails allowed to view /admin LLM stats
ADMIN_EMAILS=you@example.com
# Google AI Studio key for Gemini generation, embeddings/RAG, and the tutor
GEMINI_API_KEY=your_gemini_api_key
# optional tutor model override (defaults to gemini-2.5-flash)
GEMINI_MODEL=gemini-2.5-flash
# defaults to true; blocks paid OpenRouter model IDs
FREE_TIER_ONLY=true
# optional model ID overrides; leave unset to use backend/src/lib/models.js defaults
# PRIMARY_MODEL=
# FALLBACK_MODEL=
# JUDGE_MODEL=
# optional: "memory" (default, works everywhere) or "atlas" ($vectorSearch,
# requires an Atlas vector index named studiedword_embedding)
VECTOR_DRIVER=memory
```

Speakzy defaults to direct Google `gemini-3.5-flash-lite`, with
`google/gemma-4-31b-it:free` as the OpenRouter fallback and
`z-ai/glm-5.3:free` as the eval judge. `FREE_TIER_ONLY=true` blocks any
OpenRouter model ID that does not end in `:free` before making a request.
Do not disable this guard for a free-only deployment. Google project billing
must also be disabled: the application cannot determine whether Google will
bill a key's project.

OpenRouter free models are limited to 20 requests/minute and 50/day on
accounts with little or no purchased credit; fallback and judge requests share
that allowance. Google limits vary by model and project. When both providers
are rate-limited, Speakzy shows a retry-later message without decrementing the
user's daily generation quota.

Free-tier Gemini prompts may be used by Google to improve its products. Grammar
questions and example sentences are sent to third-party AI services; don't
include personal information. Speakzy does not add account names, emails, IDs,
or bios to AI prompts.

Run `cd backend && npm run canary` to check both configured providers
independently. The canary requires both API keys.

> Generate a strong JWT secret with:
> `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`

Create `frontend/.env`:

```env
VITE_STREAM_API_KEY=your_stream_api_key
```

### 3. Run in development

```bash
# terminal 1 - backend (http://localhost:5001)
cd backend && npm run dev

# terminal 2 - frontend (http://localhost:5173)
cd frontend && npm run dev
```

---

## Testing

The backend has an integration test suite (Vitest + Supertest) covering auth, friend requests, study tracking, and the flashcard controller - including regression tests for a password-hash leak and NoSQL-injection attempts. The provider-independent tutor orchestration, Gemini adapter, request schema, and controller also have focused tests.

```bash
cd backend
npm test          # run once
npm run test:watch
```

CI runs the full backend suite against a real MongoDB service container and builds the frontend on every push and pull request - see [`.github/workflows/ci.yml`](.github/workflows/ci.yml).

### AI evals

The LLM pipeline has its own regression suite ([`backend/evals/`](backend/evals/)) that drives the real generation code against a 16-case golden dataset spanning non-Latin scripts:

```bash
cd backend
npm run eval          # Tier 1: deterministic checks (schema, category,
                      # romanization, script sanity, duplicates, exclusions)
npm run eval:judge    # Tier 2: LLM-as-judge quality scoring with baselines
                      # keyed by prompt, generator, and judge
```

The generator is direct Google Gemini and the judge is OpenRouter GLM, from different model families to reduce self-preference bias. Tier 1 disables fallback to measure the primary honestly; calls run sequentially with spacing, bounded 429 `Retry-After` handling, and up to two retries for temporary provider failures. Reports distinguish `PASS`, `FLAKY_PASS` (quality failed then passed on regeneration), `QUALITY_FAIL`, `PROVIDER_ERROR`, `QUOTA_EXHAUSTED`, and `NOT_RUN`, and separate completion from quality. Judge runs apply the same provider retries and require exactly one score per generated card. They also require an explicitly created matching baseline (`npm run eval:judge -- --write-baseline`); the legacy `v2.json` is not compared to the new judge. Unresolved cases exit non-zero. These live scripts are not part of the regular backend tests. Tier 1 runs in CI for AI implementation/prompt/eval changes (not test-only changes); Tier 2 runs weekly and manually. Both provider keys are required where the workflow runs. A daily/manual canary checks primary and fallback independently and prints each provider's latency. See [`.github/workflows/ai-evals.yml`](.github/workflows/ai-evals.yml) and [`.github/workflows/ai-canary.yml`](.github/workflows/ai-canary.yml).

---

## API reference

All protected routes require the JWT cookie set at login.

### Auth - `/api/auth`
| Method | Endpoint      | Description |
|--------|---------------|-------------|
| POST   | `/signup`     | Create an account (rate-limited, validated) |
| POST   | `/login`      | Log in, sets the JWT cookie (rate-limited) |
| POST   | `/logout`     | Clear the session cookie |
| POST   | `/onboarding` | Complete profile (languages, bio, location) |
| GET    | `/me`         | Get the current authenticated user |

### Users - `/api/users`
| Method | Endpoint                        | Description |
|--------|---------------------------------|-------------|
| GET    | `/?page=&limit=`                | Paginated learner recommendations |
| GET    | `/friends`                      | List my friends |
| POST   | `/friend-request/:id`           | Send a friend request |
| PUT    | `/friend-request/:id/accept`    | Accept a request |
| DELETE | `/friend-request/:id`           | Decline a request |
| GET    | `/friend-requests`              | Incoming + accepted requests |
| GET    | `/outgoing-friend-requests`     | Pending outgoing requests |
| DELETE | `/friends/:id`                  | Remove a friend |

### Chat - `/api/chat`
| Method | Endpoint  | Description |
|--------|-----------|-------------|
| GET    | `/token`  | Mint a Stream token for the current user |

### AI - `/api/ai`
| Method | Endpoint            | Description |
|--------|---------------------|-------------|
| GET    | `/flashcards`       | Today's flashcard set (cached, or generated) |
| POST   | `/flashcards/next`  | Generate the next set (counts against daily quota) |
| POST   | `/study`            | Record a study event (card reveal / "I knew it") |
| GET    | `/study/today`      | Distinct words studied today (account-wide) |
| GET    | `/review`           | Due revision cards (Leitner scheduling, LLM-free) |
| POST   | `/review`           | Submit a review result (moves the word between boxes) |
| POST   | `/explain`          | Grammar explanation with Tatoeba citations (daily quota) |
| POST   | `/tutor`             | Gemini tutor turn with optional conversation history (JWT required) |

### Admin - `/api/admin`
| Method | Endpoint     | Description |
|--------|--------------|-------------|
| GET    | `/llm-stats?days=1\|7\|30\|90` | LLM observability for the selected range: current and retired models, latency percentiles, cache-hit/fallback rates, estimated cost (gated by `ADMIN_EMAILS`; defaults to 7 days) |

---

## Engineering highlights

These are the decisions I'd want a reviewer to notice:

- **Tested and CI-gated.** Integration tests run against a real MongoDB in GitHub Actions, so the auth, friend, study, and flashcard flows are exercised end-to-end on every push - not just unit-mocked.
- **Security-first auth.** Passwords are bcrypt-hashed and stripped from every serialized response via a `toJSON` override; all request bodies pass through Zod schemas; route params are validated as Mongo ObjectIds; and login/signup are protected by tiered `express-rate-limit` limiters (with `skipSuccessfulRequests` so real users aren't punished for a typo). Helmet sets security headers.
- **Resilient AI feature.** The flashcard endpoint validates LLM output against a Zod schema, falls back to a second LLM provider on failure, caps usage per user per day, and caches generated sets in the database - turning a potentially expensive, flaky call into a fast, bounded one.
- **Bounded queries.** Recommendation results are paginated server-side (`page`/`limit`, capped) so the endpoint never returns the entire users collection as the app grows.
- **Idempotent study tracking.** Study events upsert into a uniquely-indexed collection (one doc per user/language/word), so repeat reveals increment counters instead of duplicating rows - and double-fired client events are harmless.
- **LLM observability.** Every model call (including cache hits and fallbacks) is logged fire-and-forget to a TTL'd `LlmCall` collection with provider, latency, token usage, estimated cost, and prompt version - surfaced in an admin dashboard (`/admin`) with selectable 24-hour/7/30/90-day ranges, current setup health, and retired models separated from the active setup. Cache rows are excluded from model latency and success metrics. Eval and health-check calls are not included. Logging failures never break user responses.
- **Pragmatic vector search.** Retrieval runs behind a two-driver interface: brute-force cosine in Node for a user's own words (hundreds of vectors - an index would be overkill, and it runs identically in CI), with an Atlas `$vectorSearch` driver for corpora that outgrow it. The generation pipeline never trusts the model to respect its exclusion list - a server-side post-filter enforces it.

An [AI Roadmap](docs/AI_ROADMAP.md) documents the next phases: RAG-personalized generation, a grammar tutor with citations, LLM observability, and a CI eval suite - each with a mandatory verification gate.

---

## Grammar corpus (Tatoeba)

The sentence corpus contains beginner examples with embeddings. The loader
supports German learners using English (`deu-eng`), English learners using
Hindi (`eng-hin`), and the existing French/English pair (`fra-eng`). Preview
the downloaded, filtered corpus without MongoDB or a Gemini key:

```bash
cd backend
node scripts/ingest-tatoeba.js --target=deu --native=eng --dry-run
node scripts/ingest-tatoeba.js --target=eng --native=hin --dry-run
```

To load sentences, set `MONGO_URI` and `GEMINI_API_KEY` in `backend/.env`,
then run the corresponding command without `--dry-run`:

```bash
node scripts/ingest-tatoeba.js --target=deu --native=eng --limit=800 --max-embeds=800
node scripts/ingest-tatoeba.js --target=eng --native=hin --limit=800 --max-embeds=800
node scripts/ingest-tatoeba.js --target=fra --native=eng --limit=800 --max-embeds=800
```

Both `--limit` and `--max-embeds` default to 800. The loader filters and
deduplicates the complete file before selecting sentences evenly across it.
It embeds in batches of 100 with a 65-second pause between batches, and skips
sentences that already have embeddings. The free embedding allowance is about
100 texts per minute and 1,000 per day, shared with the live app; `--max-embeds`
caps the number of new texts embedded by one run. If rate limiting continues
after a retry, the loader stops and reports the saved count. Run the same
command again after the quota resets to resume; existing sentences are never
deleted. In production, create an Atlas vector index named
`grammarsentence_embedding` (path `embedding`, 768 dims, cosine, filter field
`pair`) and set `VECTOR_DRIVER=atlas`.

**Attribution:** example sentences are from [Tatoeba](https://tatoeba.org) contributors, licensed [CC-BY 2.0 FR](https://creativecommons.org/licenses/by/2.0/fr/), via the pair files at [manythings.org/anki](https://www.manythings.org/anki/). Attribution is also shown in the app wherever sentences appear.

---

## License

ISC - this is a personal learning project. Tatoeba sentence data is CC-BY 2.0 FR (see above).
