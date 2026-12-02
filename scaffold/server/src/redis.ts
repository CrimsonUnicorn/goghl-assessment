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
