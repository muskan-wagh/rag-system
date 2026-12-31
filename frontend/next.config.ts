import type { NextConfig } from "next"

/**
 * Backend origin for BOTH the `/api` rewrite and (via
 * `src/lib/use-websocket.ts`) the `/ws` WebSocket.
 *
 * Format: ORIGIN ONLY — no trailing slash, no `/api` suffix. The rewrite
 * appends `/api/:path*` itself.
 *
 * `NEXT_PUBLIC_API_URL` must be set explicitly in the Vercel environment.
 * The hardcoded fallback below is a safety net, not configuration: without
 * the env var the build still works but the deployment silently depends on a
 * hardcoded hostname, which is exactly how a workspace route 404s after the
 * backend moves. A build-time warning makes the omission visible in the
 * Vercel logs instead of at runtime.
 *
 * `src/lib/use-websocket.ts` MUST use the same fallback value — the rewrite
 * does not proxy WebSocket upgrades, so the browser connects to the backend
 * origin directly.
 */
const PRODUCTION_API_FALLBACK = "https://rag-system-lcwf.onrender.com"

const rawApiUrl = process.env.NEXT_PUBLIC_API_URL?.trim()
const API_URL = (rawApiUrl || (process.env.NODE_ENV === "production" ? PRODUCTION_API_FALLBACK : "http://localhost:8080")).replace(
  /\/+$/,
  "",
)

if (!rawApiUrl && process.env.NODE_ENV === "production") {
  console.warn(
    "[next.config] NEXT_PUBLIC_API_URL is not set — falling back to " +
      `${PRODUCTION_API_FALLBACK}. Set it in Vercel (Settings → Environment ` +
      "Variables) and redeploy so the backend origin is explicit.",
  )
}

if (/\/api\/?$/.test(API_URL)) {
  console.warn(
    `[next.config] NEXT_PUBLIC_API_URL ("${API_URL}") ends in /api. Use the ` +
      "origin only — the rewrite appends /api itself.",
  )
}

const nextConfig: NextConfig = {
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${API_URL}/api/:path*`,
      },
    ]
  },
}

export default nextConfig
