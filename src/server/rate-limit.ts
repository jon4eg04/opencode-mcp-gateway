export type RateLimitDecision = {
  allowed: boolean;
  retryAfterSeconds: number;
};

export type RateLimiter = {
  consume: () => RateLimitDecision;
};

export const DEFAULT_MCP_RATE_LIMIT = {
  burst: 20,
  requestsPerMinute: 60
} as const;

export function createTokenBucketRateLimiter(options: {
  burst?: number;
  requestsPerMinute?: number;
  now?: () => number;
} = {}): RateLimiter {
  const burst = options.burst ?? DEFAULT_MCP_RATE_LIMIT.burst;
  const requestsPerMinute = options.requestsPerMinute ?? DEFAULT_MCP_RATE_LIMIT.requestsPerMinute;
  if (!Number.isFinite(burst) || burst < 1) throw new Error("Rate limit burst must be positive");
  if (!Number.isFinite(requestsPerMinute) || requestsPerMinute <= 0) {
    throw new Error("Rate limit rate must be positive");
  }
  const now = options.now ?? (() => Date.now());
  const refillPerMs = requestsPerMinute / 60_000;
  let tokens = burst;
  let last = now();

  return {
    consume: () => {
      const current = now();
      const elapsed = Math.max(0, current - last);
      last = current;
      tokens = Math.min(burst, tokens + elapsed * refillPerMs);
      if (tokens >= 1) {
        tokens -= 1;
        return { allowed: true, retryAfterSeconds: 0 };
      }
      const missing = 1 - tokens;
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(missing / refillPerMs / 1000))
      };
    }
  };
}
