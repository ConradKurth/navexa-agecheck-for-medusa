// Hourly counters for the public start/refresh routes. They live in Medusa's cache module when the
// host has one (shared across instances with the Redis cache), else in this process's memory, so a
// multi-instance host without a shared cache gets per-instance limits (the README says so). A
// counter that cannot be read fails closed: the shopper is told AgeCheck is unavailable.
import { Modules } from "@medusajs/framework/utils"

type Container = { resolve: (key: string) => any }
type CacheLike = { get: (key: string) => Promise<unknown>; set: (key: string, value: unknown, ttl?: number) => Promise<void> }

export type RateResult = "ok" | "limited" | "unavailable"

const WINDOW_SECONDS = 3600
const memory = new Map<string, { count: number; resetAt: number }>()

function cacheOf(container: Container): CacheLike | null {
  try {
    const cache = container.resolve(Modules.CACHE) as CacheLike
    return cache && typeof cache.get === "function" && typeof cache.set === "function" ? cache : null
  } catch {
    return null
  }
}

function memoryHit(key: string, limit: number, now: number): RateResult {
  const entry = memory.get(key)
  if (!entry || entry.resetAt <= now) {
    memory.set(key, { count: 1, resetAt: now + WINDOW_SECONDS * 1000 })
    if (memory.size > 50_000) {
      for (const [k, v] of memory) if (v.resetAt <= now) memory.delete(k)
    }
    return "ok"
  }
  if (entry.count >= limit) return "limited"
  entry.count += 1
  return "ok"
}

/** Counts one hit on `key` (fixed hourly window); "limited" once `limit` hits were counted. */
export async function hit(container: Container, key: string, limit: number, now = Date.now()): Promise<RateResult> {
  const cache = cacheOf(container)
  const bucket = `agecheck:rl:${key}:${Math.floor(now / 1000 / WINDOW_SECONDS)}`
  if (!cache) return memoryHit(bucket, limit, now)
  try {
    const current = Number((await cache.get(bucket)) ?? 0) || 0
    if (current >= limit) return "limited"
    await cache.set(bucket, current + 1, WINDOW_SECONDS)
    return "ok"
  } catch {
    return "unavailable"
  }
}

/** Every check in order; the first that is not "ok" wins. */
export async function hitAll(container: Container, checks: Array<[key: string, limit: number]>, now = Date.now()): Promise<RateResult> {
  for (const [key, limit] of checks) {
    const r = await hit(container, key, limit, now)
    if (r !== "ok") return r
  }
  return "ok"
}

/** Tests only. */
export function resetMemoryRateLimits(): void {
  memory.clear()
}

/** The client IP: the configured proxy header (first hop), else req.ip. */
export function clientIp(req: { headers?: Record<string, unknown>; ip?: string }, header: string): string {
  if (header) {
    const raw = req.headers?.[header]
    const value = Array.isArray(raw) ? raw[0] : raw
    if (typeof value === "string" && value.trim()) return value.split(",")[0].trim().slice(0, 64)
  }
  return (req.ip ?? "unknown").slice(0, 64)
}
