# StudyVerse Backend

The server behind the StudyVerse Chrome extension: accounts, friends, study rooms with live
presence, collaborative boards, **cloud backup**, **leaderboards**, **spaced-repetition flashcards**,
**task planner** and **AI study tools**. Node 18+, Express, Socket.IO, SQLite (no external services).

## Run it

```bash
npm install
cp .env.example .env      # set JWT_SECRET and REFRESH_SECRET (openssl rand -hex 48)
npm start                 # http://localhost:4000   (health check: /health)
npm test                  # 8 end-to-end tests, in-memory DB
```

Then in the extension: **Cloud** (or **Study Together**) tab → sign in / create account. The server URL
defaults to `http://localhost:4000`; change it in the sign-in box once you deploy.

Docker: `docker build -t studyverse . && docker run -p 4000:4000 -v sv-data:/data -e JWT_SECRET=... -e REFRESH_SECRET=... studyverse`

## AI: optional API key

Without a key everything works using built-in rule-based generators (flashcards from definitions,
cloze quizzes, a deadline-aware planner). Set `ANTHROPIC_API_KEY` and the same endpoints switch to
Claude for explain / summarize / notes / quiz / flashcards / plan / tutor chat / coaching. If the LLM
call fails, it falls back automatically. `GET /health` reports the active mode.

## API (all under `/api`, Bearer token unless noted)

| Area | Endpoints |
|---|---|
| Auth (no token) | `POST auth/register · login · refresh · logout`, `GET auth/me` — refresh tokens rotate and are single-use |
| Friends | `GET friends`, `GET friends/pending`, `POST friends/request {email}`, `POST friends/:id/accept · reject`, `DELETE friends/:id` |
| Rooms | `POST rooms`, `POST rooms/join {code}`, `GET rooms`, `GET rooms/:id`, `POST rooms/:id/leave · regenerate-code`, `DELETE rooms/:id`, `DELETE rooms/:id/members/:userId`, `GET/POST rooms/:id/goals`, `GET rooms/:id/leaderboard` |
| Sessions | `POST sessions/start · :id/pause · :id/resume · :id/complete · :id/abandon`, `GET sessions/active` |
| Boards | `POST boards`, `GET boards`, `GET boards/:id` (state + lastSeq), `GET/POST boards/:id/operations` (idempotent via `clientOpId`), `POST boards/:id/ai`, `DELETE boards/:id` |
| **Cloud sync** | `GET sync`, `GET sync/meta`, `PUT sync {bundle, baseUpdatedAt, force}` — returns `409 {serverUpdatedAt}` if another device wrote newer data |
| **Focus / stats** | `POST focus/logs`, `GET stats/me?days=`, `GET leaderboard?range=week\|month\|all` |
| **Focus Lab** | `POST focus/study-daily {rows:[{day,category,minutes}]}`, `GET rank/category?category=&range=week\|month\|all&scope=friends\|global`, `GET/PUT rank/privacy` (global ranking is opt-in, off by default), `PUT focus/status {status\|null}`, `GET focus/status/friends` (friends + room-mates, in-memory, 15-min TTL) |
| **Flashcards** | `GET/POST flashcards/decks`, `DELETE flashcards/decks/:id`, `GET/POST flashcards/decks/:id/cards`, `POST flashcards/decks/:id/generate {text}`, `GET flashcards/due`, `POST flashcards/cards/:id/review {grade: again\|hard\|good\|easy}` (SM-2) |
| **Tasks / AI** | `GET/POST tasks`, `PATCH/DELETE tasks/:id`, `POST ai/plan`, `POST ai/run`, `POST ai/chat`, `POST ai/coach`, `GET ai/status` |

**Socket.IO** (`auth: { token }`): `room:join`, `room:leave`, `presence:break {on}`, `board:join`, `board:cursor`.
Server emits `room:joined`, `presence:updated {userId, presence}`, `room:member_joined/left/removed`,
`room:goal_added`, `room:deleted`, `board:operation`, `board:cursor`.

## Notes for deploying

- Put it behind HTTPS (Caddy/nginx/Render/Fly). Set `NODE_ENV=production`; it refuses to start without real secrets.
- Extension requests come from `chrome-extension://…` origins, which are always allowed; add web origins via `CORS_ORIGINS`.
- SQLite lives at `DATABASE_PATH`; mount a persistent volume and run **one instance** (presence is in-memory).
  To scale out, swap in the Socket.IO Redis adapter and move presence to Redis.
- Rate limits: 30 auth attempts / 15 min / IP; 20 AI requests / min / user.
- Backups never store extension login tokens; the in-progress mission is excluded.
