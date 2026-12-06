/**
 * Exponential backoff with jitter for platform/MCP errors: base·2^(n−1), capped, then scaled by a
 * random factor in [0.5, 1] so a fleet of restarts does not hit the platform in lockstep.
 */
export const BACKOFF_BASE_MS = 5_000;
export const BACKOFF_MAX_MS = 5 * 60_000;

export function backoffDelayMs(
  consecutiveFailures: number,
  random: () => number = Math.random,
  base = BACKOFF_BASE_MS,
  max = BACKOFF_MAX_MS,
): number {
  if (consecutiveFailures <= 0) return 0;
  const exp = Math.min(max, base * 2 ** Math.min(consecutiveFailures - 1, 30));
  return Math.round(exp * (0.5 + 0.5 * Math.min(Math.max(random(), 0), 1)));
}
