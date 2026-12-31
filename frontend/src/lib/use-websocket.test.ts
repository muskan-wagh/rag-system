import { describe, it, expect } from 'vitest'
import { resolveWsUrl } from './use-websocket'

/**
 * Regression: the `/ws` endpoint was unreachable in production.
 *
 * `next.config.ts` rewrites `/api/:path*` to the backend, but it does NOT
 * proxy a WebSocket upgrade. `use-websocket.ts` used to fall back to
 * `window.location.host` when `NEXT_PUBLIC_API_URL` was unset, so a deployed
 * browser opened `wss://hirestack-vert.vercel.app/ws` — a path Vercel does
 * not serve. The socket never opened and every live update (assessment run
 * progress, live coding, pipeline events) silently stopped arriving, with no
 * error in the UI.
 *
 * `resolveWsUrl` is pure precisely so this is testable without a DOM.
 */

const VERCEL_HOST = 'hirestack-vert.vercel.app'

describe('deployment — /ws WebSocket URL resolution', () => {
  it('uses NEXT_PUBLIC_API_URL when it is set', () => {
    expect(
      resolveWsUrl({ apiUrl: 'https://api.example.com', pageHost: VERCEL_HOST }),
    ).toBe('wss://api.example.com/ws')
  })

  it('strips a trailing slash from the configured origin', () => {
    expect(
      resolveWsUrl({ apiUrl: 'https://api.example.com/', pageHost: VERCEL_HOST }),
    ).toBe('wss://api.example.com/ws')
  })

  it('derives ws:// from a plain-http backend', () => {
    expect(
      resolveWsUrl({ apiUrl: 'http://localhost:8080', pageHost: 'localhost:3000' }),
    ).toBe('ws://localhost:8080/ws')
  })

  it('NEVER falls back to the page origin in production — this was the bug', () => {
    const url = resolveWsUrl({ pageHost: VERCEL_HOST })
    expect(url).not.toContain(VERCEL_HOST)
    expect(url).toBe('wss://rag-system-lcwf.onrender.com/ws')
  })

  it('honours NEXT_PUBLIC_API_FALLBACK_ORIGIN over the built-in fallback', () => {
    expect(
      resolveWsUrl({
        fallbackOrigin: 'https://fallback.example.com',
        pageHost: VERCEL_HOST,
      }),
    ).toBe('wss://fallback.example.com/ws')
  })

  it('points local development at the local backend, not the built-in fallback', () => {
    expect(resolveWsUrl({ pageHost: 'localhost:3000' })).toBe('ws://localhost:8080/ws')
    expect(resolveWsUrl({ pageHost: '127.0.0.1:3000' })).toBe('ws://localhost:8080/ws')
  })

  it('ignores an empty or whitespace-only configured value', () => {
    expect(resolveWsUrl({ apiUrl: '   ', pageHost: VERCEL_HOST })).toBe(
      'wss://rag-system-lcwf.onrender.com/ws',
    )
  })

  it('always produces a /ws path', () => {
    const urls = [
      resolveWsUrl({ apiUrl: 'https://a.example.com', pageHost: VERCEL_HOST }),
      resolveWsUrl({ pageHost: VERCEL_HOST }),
      resolveWsUrl({ pageHost: 'localhost:3000' }),
    ]
    for (const u of urls) expect(u.endsWith('/ws')).toBe(true)
  })
})
