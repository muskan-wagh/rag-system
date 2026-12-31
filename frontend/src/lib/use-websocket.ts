"use client"

import { useEffect, useRef } from "react"

type EventHandler = (payload: Record<string, unknown>) => void

const listeners = new Map<string, Set<EventHandler>>()

export const PRODUCTION_API_FALLBACK = "https://rag-system-lcwf.onrender.com"

const LOCAL_HOSTS = new Set(["localhost:3000", "127.0.0.1:3000"])
const LOCAL_WS_URL = "ws://localhost:8080/ws"

/**
 * Resolve the WebSocket endpoint of the backend. Pure — exported for tests.
 *
 * The `/ws` upgrade is served by the Express server on Render. It is NOT part
 * of the Next.js rewrite (which only proxies `/api/:path*`), so a browser can
 * never reach it through the Vercel origin. Falling back to
 * `window.location.host` therefore pointed production at
 * `wss://hirestack-vert.vercel.app/ws`, which 404s — the socket never opened,
 * so live-coding, assessment-run and progress events silently stopped
 * arriving for every deployed user.
 *
 * Resolution order:
 *   1. `NEXT_PUBLIC_API_URL` — set this in Vercel. Authoritative.
 *   2. localhost dev → the local backend.
 *   3. production → `NEXT_PUBLIC_API_FALLBACK_ORIGIN`, then the known
 *      production backend. NEVER the page origin.
 */
export function resolveWsUrl(input: {
  apiUrl?: string
  fallbackOrigin?: string
  pageHost: string
}): string {
  const proto = (origin: string) => (origin.startsWith("https") ? "wss:" : "ws:")
  const hostOnly = (origin: string) => origin.replace(/^https?:\/\//, "").replace(/\/+$/, "")

  const configured = input.apiUrl?.trim()
  if (configured) return `${proto(configured)}//${hostOnly(configured)}/ws`

  if (LOCAL_HOSTS.has(input.pageHost)) return LOCAL_WS_URL

  // Deployed: the API is on a different origin, so point at it directly.
  // next.config.ts applies the identical fallback for the /api rewrite, so
  // the HTTP and WebSocket halves of the backend never disagree.
  const fallback = input.fallbackOrigin?.trim() || PRODUCTION_API_FALLBACK
  return `${proto(fallback)}//${hostOnly(fallback)}/ws`
}

function getWsUrl(): string {
  if (typeof window === "undefined") return ""
  return resolveWsUrl({
    apiUrl: process.env.NEXT_PUBLIC_API_URL,
    fallbackOrigin: process.env.NEXT_PUBLIC_API_FALLBACK_ORIGIN,
    pageHost: window.location.host,
  })
}

let ws: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null

function connect() {
  if (ws?.readyState === WebSocket.OPEN || ws?.readyState === WebSocket.CONNECTING) return

  ws = new WebSocket(getWsUrl())

  ws.onmessage = (event) => {
    try {
      const { event: name, payload } = JSON.parse(event.data)
      const handlers = listeners.get(name)
      if (handlers) {
        handlers.forEach((fn) => fn(payload ?? {}))
      }
    } catch {
      // ignore malformed messages
    }
  }

  ws.onclose = () => {
    ws = null
    reconnectTimer = setTimeout(connect, 3000)
  }

  ws.onerror = () => {
    ws?.close()
  }
}

function disconnect() {
  if (reconnectTimer) clearTimeout(reconnectTimer)
  if (ws) {
    ws.onclose = null
    ws.close()
    ws = null
  }
}

export function onEvent(event: string, handler: EventHandler): () => void {
  if (!listeners.has(event)) {
    listeners.set(event, new Set())
  }
  listeners.get(event)!.add(handler)
  return () => {
    listeners.get(event)?.delete(handler)
  }
}

export function useWebSocket(event: string, handler: EventHandler) {
  const handlerRef = useRef(handler)

  useEffect(() => {
    handlerRef.current = handler
  }, [handler])

  useEffect(() => {
    connect()
    const unsubscribe = onEvent(event, (payload) => handlerRef.current(payload))
    return () => {
      unsubscribe()
      if (listeners.size === 0) disconnect()
    }
  }, [event])
}
