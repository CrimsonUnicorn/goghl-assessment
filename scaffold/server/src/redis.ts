import { Redis } from 'ioredis';
import { config } from './config.js';

let redis: Redis | undefined;
let subscriber: Redis | undefined;

// Connects on first use. Call from anywhere: const redis = getRedis();
// Used for: sessions, OIDC state, per-workspace rate limiting, the claim
// lock, the `seq` counter, and publishing WebSocket events.
export function getRedis(): Redis {
  if (!redis) redis = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
  return redis;
}

// ioredis puts a connection in subscriber mode once it calls SUBSCRIBE; it
// can then only run pub/sub commands. So pub/sub gets its own connection,
// separate from the one used for ordinary commands.
export function getSubscriber(): Redis {
  if (!subscriber) subscriber = new Redis(config.redisUrl, { lazyConnect: false, maxRetriesPerRequest: null });
  return subscriber;
}

// For graceful shutdown and test teardown (Task 8.2).
export async function closeRedis(): Promise<void> {
  if (redis) {
    await redis.quit();
    redis = undefined;
  }
  if (subscriber) {
    await subscriber.quit();
    subscriber = undefined;
  }
}

// --- Task 4.6: per-workspace send rate limit (shared across copies) --------
//
// Pigeon's own limit: 8-burst, 4/s refill, per workspace. We mirror it on
// our side with a Redis token bucket keyed `ratelimit:<workspace>` so every
// server copy draws from the same bucket (level 3 requirement) instead of
// each process getting its own 8-burst allowance.
//
// Lua script makes the read-refill-decrement-write sequence atomic — two
// copies racing to take the last token can't both succeed.
const BUCKET_CAPACITY = 8;
const REFILL_PER_SECOND = 4;

const TOKEN_BUCKET_SCRIPT = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillPerSecond = tonumber(ARGV[2])
local now = tonumber(ARGV[3])

local bucket = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(bucket[1])
local ts = tonumber(bucket[2])
if tokens == nil then
  tokens = capacity
  ts = now
end

local elapsedMs = math.max(0, now - ts)
tokens = math.min(capacity, tokens + (elapsedMs * refillPerSecond / 1000))

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

redis.call('HMSET', key, 'tokens', tokens, 'ts', now)
redis.call('EXPIRE', key, 60)
return allowed
`;

// How long to wait before trying again when the bucket is empty: the time
// for one more token to refill.
export const SEND_TOKEN_RETRY_SECONDS = 1 / REFILL_PER_SECOND;

export async function takeSendToken(workspace: string): Promise<boolean> {
  const key = `ratelimit:${workspace}`;
  const result = await getRedis().eval(TOKEN_BUCKET_SCRIPT, 1, key, BUCKET_CAPACITY, REFILL_PER_SECOND, Date.now());
  return result === 1;
}
