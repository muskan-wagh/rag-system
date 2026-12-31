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
  `updated_at`, and the `assessments.snapshot_version = 0` default驾照 from
  migration 20261010) so production code that reads generated columns back gets
  a faithful result.

Env gotcha unchanged from the audit:

* `frontend/.env` still has **no `NEXT_PUBLIC_API_URL`** and the Vercel project
  has no delimited env var, so the deployed frontend still needs
  `NEXT_PUBLIC_API_URL=https://rag-system-lcwf.onrender.com` set in Vercel plus
  a redeploy (see "Deployment actions" below).
