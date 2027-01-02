# Deployment runbook — assessment workspace

Status of every claim below was verified against the **live** services on
2026-10-18/19. Commands and URLs are reproducible.

---

## 1. What is actually deployed right now

### Backend — `https://rag-system-lcwf.onrender.com` — LIVE and healthy

| Check | Result |
|---|---|
| `GET /health` | `200` `{"status":"ok","checks":{"qdrant":true,"supabase":true}}` |
| `GET /api/jobs` (no token) | `401` `application/json` — correct, not HTML |
| `GET /api/jobs/:id/workspace` (no token) | `401` `application/json` |
| `GET /api/assessments` (no token) | `401` `application/json` |
| `GET /api/nonexistent` (no token) | `401` `application/json` |

**The original symptom — HTML instead of JSON — is gone.** Every `/api/*`
response, including unmatched routes, is JSON. `backend/src/middleware/notFound.ts`
(`apiNotFoundHandler`) answers unmatched `/api/*` with
`{"success":false,"code":"NOT_FOUND"}` and `Content-Type: application/json`.

> Limitation, stated honestly: `authMiddleware` runs **before** route matching,
> so an unauthenticated request returns `401` whether or not the route exists.
> That means the probe above proves the JSON contract is in force on the
> deployed build, but it **cannot** prove `GET /api/jobs/:jobId/workspace` is
> individually registered on that build. Confirming that needs a real
> recruiter session token — see step 4.

### Frontend — `https://hirestack-vert.vercel.app` — **STALE. This is the blocker.**

| Route | Live status |
|---|---|
| `/` | `200` |
| `/how-it-works` | `200` |
| `/dashboard` | **`404` (HTML)** |
| `/candidates` | **`404` (HTML)** |
| `/assessments` | **`404` (HTML)** |
| `/assessments/new` | **`404` (HTML)** |
| `/jobs` | **`404` (HTML)** |
| `/performance` | **`404` (HTML)** |

The Vercel deployment only contains the two public marketing routes. The
entire recruiter application — including the whole assessment workspace — is
**absent from production**. That, not the backend, is why "the assessment
workspace routes only appear after a redeploy".

Confirmed from the current source: `npm run build` in `frontend/` emits all 28
routes, `/assessments` among them. The code is correct; the deployed artefact
is old.

---

## 2. Required Vercel configuration

In **Vercel → your project → Settings → Environment Variables**:

| Variable | Scope | Value |
|---|---|---|
| `NEXT_PUBLIC_API_URL` | Production, Preview, Development | `https://rag-system-lcwf.onrender.com` |
| `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY` | all | your Clerk publishable key |
| `CLERK_SECRET_KEY` | all | your Clerk secret key |

**Format: the backend ORIGIN ONLY.** No trailing slash, **no `/api` suffix** —
`next.config.ts` appends `/api/:path*` itself, so `/api` would produce
`/api/api/...`. `next.config.ts` now logs a build warning if either mistake is
present.

`NEXT_PUBLIC_*` values are **inlined into the client bundle at build time**.
Setting the variable does not rebuild an existing deployment — you must
redeploy (step 3).

`frontend/.env.example` documents all of this and is safe to commit.

---

## 3. Redeploy both services

Vercel deploys automatically on push to the connected branch. If the Vercel
project is not wired to this repo, redeploy manually:

1. Push/merge the current branch to the branch Vercel tracks.
   **Nothing here is committed or pushed** — that is left to you.
2. Vercel → **Deployments → ⋯ → Redeploy**.
   Use *Redeploy* (rebuild), not *Redeploy (no cache)* semantics if you want
   the new env vars read — a redeploy re-runs the build and therefore re-reads
   `NEXT_PUBLIC_*`.
3. Render → the backend service → it rebuilds on push to `main`, or trigger
   **Manual Deploy → Deploy latest commit**.

### Verify after redeploying

```bash
# 1. Every recruiter route must exist (expect 200, NOT 404).
for p in / /dashboard /candidates /assessments /assessments/new /jobs /performance; do
  printf "%-22s " "$p"
  curl -s -o /dev/null -w "%{http_code} %{content_type}\n" "https://hirestack-vert.vercel.app$p"
done

# 2. The API proxy must reach the backend and return JSON, not HTML.
curl -s -o /dev/null -w "%{http_code} %{content_type}\n" \
  https://hirestack-vert.vercel.app/api/jobs     # expect 401 application/json

# 3. Backend health.
curl -s https://rag-system-lcwf.onrender.com/health
```

Step 1 is the decisive check. `/assessments` returning `404` still means the
deployment is stale.

---

## 4. Verify the workspace route with a real recruiter session

This is the one thing that **cannot** be verified without credentials. With a
signed-in recruiter:

1. Open `https://hirestack-vert.vercel.app/assessments`.
2. In DevTools → Network, filter `workspace`.
3. Expect `GET /api/jobs/<uuid>/workspace` → `200`, `Content-Type:
   application/json`.
4. If you see `404`, the backend build predates the workspace route → redeploy
   Render from `main`.
5. If you see `401`, the Clerk token is not reaching the request — check
   `Authorization: Bearer …` on the request.

Failure modes are already distinguished in the UI: `frontend/src/lib/http.ts`
(`readApiResponse`) checks HTTP status **and** content type before parsing, so
an HTML error page becomes a named `ApiRequestError` ("route not deployed"),
never `Unexpected token '<'`.

---

## 5. CORS

Browser API calls go to same-origin `/api/...` and are proxied server-side by
Next, so **CORS is not on the hot path for `/api` calls**.

One real browser-side cross-origin connection remains: the **WebSocket** at
`/ws`, which the rewrite does not proxy. `backend/src/config/index.ts` adds
`https://hirestack-vert.vercel.app` to `allowedOrigins` when
`NODE_ENV === production`. If you deploy the frontend to a different domain,
add it:

```
CORS_ORIGINS=https://your-frontend.vercel.app   # Render → Environment
```

---

## 6. `CLIENT_URL` — assessment invitation links

`buildAssessmentLink` builds `${config.clientUrl}/assessments/take/<token>`.
`config.clientUrl` defaults to `http://localhost:3000`.

**If `CLIENT_URL` is not set on Render to the production frontend origin, every
assessment invitation email links to `localhost` and is unusable by
candidates.** Set it:

```
CLIENT_URL=https://hirestack-vert.vercel.app     # Render → Environment
```

This is the single highest-impact backend env var for the candidate-facing half
of the workflow. It is set in `backend/.env` locally; confirm it on Render.

---

## 7. WebSocket production fix

**Was broken.** `src/lib/use-websocket.ts` fell back to
`window.location.host` when `NEXT_PUBLIC_API_URL` was unset, i.e. production
pointed at `wss://hirestack-vert.vercel.app/ws` — a path Vercel does not
serve, because the `/api` rewrite does not cover `/ws`. Live coding,
assessment-run events and progress updates silently stopped for every
deployed user, with no visible error.

**Fixed.** Resolution order is now
`NEXT_PUBLIC_API_URL` → localhost dev → `NEXT_PUBLIC_API_FALLBACK_ORIGIN` →
the known production backend. The page origin is never used for `/ws` in
production. The same fallback constant is used by `next.config.ts`, so the
HTTP and WebSocket halves of the backend cannot drift apart.

## 2026-11-05 — regression + end-to-end verification round

New code-level verification (all against in-memory test doubles; the live
Supabase database was never touched):

| Suite | Result |
| --- | --- |
| Backend (vitest, 31 files) | **490/490 passing** (was 460 — +30 end-to-end tests in `backend/tests/e2eWorkFlow.test.ts`) |
| Frontend (vitest, 2 files) | **24/24 passing** |
| TypeScript both sides | clean |
| ESLint (frontend) | clean |
| Production builds (backend `tsc`, frontend `next build`) | clean |

The new end-to-end suite drives the REAL routers over HTTP: job lifecycle →
shortlist (idempotent, job-scoped, audited) → AI generation (all four question
types persisted with `question_type`) → publish (immutable, versioned snapshot;
edit lock) → invite (single idempotent email, snapshot pin) → candidate token
exchange (expiry/revocation enforced) → autosave → visible code run → server-side
hidden-test grading → workspace counts exact and untruncated → stepwise
decisions → interview scheduling → offer → hire.

Real bug found and fixed during verification:

* **Re-inviting a candidate returned 409 forever.** `createInvitesHandler` ran
  the shortlist-eligibility gate BEFORE the already-invited skip logic. Because
  issuing an invitation moves the application from `Shortlisted` to
  `Assessment`, a second click could never pass the gate and got
  "Shortlist them first" — even though the candidate already held an invitation.
  The handler now resolves existing (non-revoked) invites first and skips them
  past the gate, making the advertised skip path reachable and re-invite
  idempotent.

Also hardened the test double (`backend/tests/helpers/fakeSupabase.ts`):

* `.single()` / `.maybeSingle()` now propagate PostgREST errors instead of
  swallowing them, matching supabase-js — idempotency and race-recovery paths
  (23505) are now genuinely exercised.
* INSERT/UPSERT emulate Postgres column defaults (uuid `id`, `created_at`,
  `updated_at`, and the `assessments.snapshot_version = 0` default from
  migration 20261010) so production code that reads generated columns back gets
  a faithful result.

Env gotcha unchanged from the audit:

* `frontend/.env` still has **no `NEXT_PUBLIC_API_URL`** and the Vercel project
  has no delimited env var, so the deployed frontend still needs
  `NEXT_PUBLIC_API_URL=https://rag-system-lcwf.onrender.com` set in Vercel plus
  a redeploy (see "Deployment actions" below).

## 2026-12-31 — Qdrant cluster deleted + candidate-search router bug

### Live incident (read-only verified)

`GET https://rag-system-lcwf.onrender.com/health` now returns **HTTP 503**:

```json
{ "status": "degraded", "checks": { "qdrant": false, "supabase": true } }
```

The free Qdrant cluster (`...eu-west-2-0.aws.cloud.qdrant.io`) was paused and
then deleted by Qdrant Cloud after inactivity. Supabase is healthy. Impact by
feature (verified in code):

| Feature | Depends on Qdrant? | Behaviour with the cluster gone |
| --- | --- | --- |
| Jobs, pipeline/workspace, assessments, invites, candidate take, scoring, decisions, interviews, offers | No (Supabase only) | **Unaffected** |
| AI screening per candidate | Yes, but guarded | `searchByEmbedding(...).catch(() => [])` → neutral 0.5 semantic score; skills/exp/edu scoring still run |
| Candidate compare | Yes, with fallback | `retrieveCandidateByIds` falls back to Supabase rows |
| **AI candidate search** (`POST /api/candidates/search`) | Yes, was unguarded | **Previously 500**; now keyword/skill fallback (see below) |

### Second bug found while tracing this: `/search` was shadowed by ownership middleware

`candidateRoutes.ts` mounted `router.use('/:id', requireOwnedCandidateMiddleware)`.
Middleware at `/:id` is a **prefix match**, so it also matched static routes
like `POST /search` with `req.params.id = 'search'`, ran the ownership lookup
for a candidate with id `search`, and returned **404 Candidate not found**.
AI search/compare/batch were therefore unreachable at the router layer even
with a healthy vector cluster. Fixed by switching to
`router.param('id', …)`, which only fires for routes that actually declare
`:id`. Ownership on all `/:id/*` routes is unchanged (regression-covered by
the existing ownership tests + E2E leg 6).

### Code changes (uncommitted on top of `06002c1`)

* `services/qdrant/client.ts` — cached 30s `isQdrantAvailable()` single-flight
  gate + `resetQdrantAvailability()`, so a dead cluster doesn't make every
  search wait for its timeout.
* `services/qdrant/supabaseFallbackSearch.ts` (new) — recruiter-scoped,
  filter-aware keyword/skill search over the `candidates` table returning the
  same `{ candidate, score }` shape. Tenant-scoped (never crosses recruiters).
* `controllers/candidateController.ts` — search uses the gate, tries Qdrant,
  and falls back to Supabase; response carries `degraded: true` +
  `degradedReason`.
* `server.ts` — `/health` returns **200 `degraded`** when only Qdrant is down
  (core API is functional; this also stops Render deploy health checks from
  failing on the vector outage). 503 is reserved for Supabase failure.
* Frontend candidate search page shows an amber "semantic index offline —
  keyword results" notice; API type includes the optional degraded fields.
* `scripts/reindex-candidates.cjs` (new) — **dry-run by default**, Supabase
  read-only, idempotent Qdrant upserts. `npm run qdrant:reindex` previews;
  `npm run qdrant:reindex:apply` rebuilds the 384-d collection.
* E2E leg 8 covers the fallback + tenant isolation + skill filters.
  Backend **492/492**, frontend **24/24**, both tsc/eslint/build clean.

### Restoring semantic search (ops steps)

1. Create a new Qdrant cluster (Qdrant Cloud free tier or self-hosted).
2. In Render → backend service → Environment, set
   `QDRANT_URL` and `QDRANT_API_KEY` to the new cluster (the old values point
   at the deleted host). Redeploy.
3. Rebuild vectors from surviving Supabase data (36 candidates; 32 with
   parsed/resume content at time of writing):
   ```bash
   # with the new QDRANT_URL/QDRANT_API_KEY in backend/.env
   cd backend
   node scripts/reindex-candidates.cjs            # preview, no writes
   node scripts/reindex-candidates.cjs --apply    # create collection + upsert
   ```
   The script recreates the `candidates` collection (384-d Cosine) and payload
   indexes exactly as the resume worker writes them.
4. Verify: `curl $API/health` → `status:"ok"`, `qdrant:true`; run an AI
   candidate search and confirm no degraded banner.

### Still-blocked production items (unchanged)

* Vercel `https://hirestack-vert.vercel.app` remains a stale deployment:
  `/dashboard`, `/candidates`, `/assessments`, `/assessments/new`, `/jobs`,
  `/performance` all return the Vercel **404 HTML** (re-verified
  2026-12-31). Set `NEXT_PUBLIC_API_URL=https://rag-system-lcwf.onrender.com`
  in the Vercel project and redeploy the current `main`.
* `CLIENT_URL` on Render should be checked — assessment invite emails build
  links from it; if it defaults to `http://localhost:3000`, set it to the real
  frontend origin.

### 2026-12-31 (later) — Upstash Vector migration IMPLEMENTED and backfilled

Decision: replace the deleted Qdrant free cluster with an **Upstash Vector
free index** (serverless — no idle cluster to delete). The user created the
index and added `UPSTASH_VECTOR_REST_URL` / `UPSTASH_VECTOR_REST_TOKEN` to
both `backend/.env` and the Render backend environment.

Index facts (verified via the Upstash API):

* URL host: `epic-wren-5973-us1-vector.upstash.io`
* **dimension 384, metric COSINE** — matches `Xenova/all-MiniLM-L6-v2`.
* Backfill: `node scripts/reindex-upstash.cjs --apply` →
  **32/32 candidate vectors upserted** (36 candidate rows; 32 with parsed
  resume content). Live semantic probes returned relevant rankings
  (`Node.js/SQL` query → Node candidates top @ ~0.73; `Figma/designer` query →
  the Figma-skilled designer top @ 0.734).

Code (uncommitted on top of `06002c1`):

* `services/vector/` — provider seam: `types.ts` (contract + TTL gate),
  `index.ts` (selects `qdrant` | `upstash`), `upstashProvider.ts`
  (`@upstash/vector` SDK), `candidateFilters.ts`, `candidateMapping.ts`.
* Call sites moved to the seam: `candidateController`, `screeningController`,
  `worker` (resume upsert), `server` (`/health` now reports
  `vector` + `vectorProvider`; 200 `degraded` when only the vector store is
  down), startup schema check.
* `config` — `VECTOR_PROVIDER` explicit override; otherwise Upstash
  auto-selected when both Upstash vars exist; Qdrant vars no longer required
  for an Upstash deployment.
* `scripts/reindex-upstash.cjs` (+ `npm run vector:reindex[:apply]`) —
  dry-run-default, Supabase read-only, idempotent upserts.
* `tests/upstashVectorProvider.test.ts` — 11 tests (mapping, filters,
  pagination, upsert shape, fetch order, vector retrieval, health/dimension).
  Backend suite now **503/503 (32 files)**, tsc + build clean.

**Remaining deploy step:** the running Render service still executes the OLD
build, which only reads `QDRANT_*` and ignores `UPSTASH_*`. The new code must
be committed and pushed to `main`; Render then auto-deploys and selects
Upstash from the env vars. Verify after deploy:

```bash
curl https://rag-system-lcwf.onrender.com/health
# expect: {"status":"ok","vectorProvider":"upstash",
#          "checks":{"vector":true,"supabase":true}, ...}
```

The Vercel frontend redeploy (`NEXT_PUBLIC_API_URL` + redeploy) is still the
separate fix for the live 404 pages.
