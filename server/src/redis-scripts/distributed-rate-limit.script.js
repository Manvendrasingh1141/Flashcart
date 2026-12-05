/**
 * Distributed Token Bucket Lua Script with Redis TIME
 * 
 * Uses the Redis server's own authoritative microsecond clock to eliminate
 * any clock skew between multiple Node.js application instances.
 * 
 * Keys:
 * KEYS[1] = flashcart:ratelimit:<prefix>:<hashedIdentifier>
 * 
 * Arguments:
 * ARGV[1] = capacity (maximum burst tokens, e.g. 10)
 * ARGV[2] = refillRatePerMs (tokens added per millisecond, e.g. 0.005 for 5/sec)
 * ARGV[3] = requested (cost in tokens, usually 1)
 * ARGV[4] = ttlSeconds (TTL to expire key when inactive)
 * 
 * Returns:
 * [1, remaining_tokens, retry_after_seconds, reset_seconds, current_now_ms] -> Allowed
 * [0, remaining_tokens, retry_after_seconds, reset_seconds, current_now_ms] -> Denied (Rate Limited)
 */

export const DISTRIBUTED_TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillRatePerMs = tonumber(ARGV[2])
local requested = tonumber(ARGV[3])
local ttl = tonumber(ARGV[4])

-- Use Redis authoritative server time: [seconds, microseconds]
local redisTime = redis.call("TIME")
local nowMs = (tonumber(redisTime[1]) * 1000) + math.floor(tonumber(redisTime[2]) / 1000)

local currentTokens = capacity
local lastRefill = nowMs

local data = redis.call("HMGET", key, "tokens", "last_refill")

if data[1] and data[2] then
    local storedTokens = tonumber(data[1])
    local storedTime = tonumber(data[2])
    
    local elapsed = math.max(0, nowMs - storedTime)
    currentTokens = math.min(capacity, storedTokens + (elapsed * refillRatePerMs))
    lastRefill = nowMs
else
    currentTokens = capacity
    lastRefill = nowMs
end

local allowed = 0
local retryAfter = 0

if currentTokens >= requested then
    allowed = 1
    currentTokens = currentTokens - requested
else
    allowed = 0
    local missing = requested - currentTokens
    retryAfter = math.ceil(missing / (refillRatePerMs * 1000))
end

-- Time until bucket is fully refilled to capacity
local missingToFull = capacity - currentTokens
local resetSeconds = math.ceil(missingToFull / (refillRatePerMs * 1000))

redis.call("HMSET", key, "tokens", currentTokens, "last_refill", lastRefill)
redis.call("EXPIRE", key, ttl)

return { allowed, math.floor(currentTokens), retryAfter, resetSeconds, nowMs }
`;
