// Simple in-memory limiter for login attempts. LIMITATION: per-process; Phase 7 moves this to Redis.
const hits = new Map<string, number[]>();
export function tooMany(key: string, max = 10, windowMs = 15 * 60_000): boolean {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now); hits.set(key, recent);
  return recent.length > max;
}
export const resetLimit = (key: string) => hits.delete(key);
