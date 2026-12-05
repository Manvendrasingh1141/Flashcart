/**
 * Token Bucket Rate Limiting Lua Script
 * 
 * Keys:
 * KEYS[1] = flashcart:ratelimit:<identifier>
 * 
 * Arguments:
 * ARGV[1] = capacity (maximum burst tokens, e.g. 10)
 * ARGV[2] = refillRate (tokens added per millisecond, e.g. 0.005 for 5/sec)
 * ARGV[3] = requested (cost in tokens, usually 1)
 * ARGV[4] = now (current timestamp in milliseconds)
 * ARGV[5] = ttlSeconds (TTL to expire key when inactive)
 * 
 * Returns:
 * [1, remaining_tokens, retry_after_seconds, reset_seconds] -> Allowed
 * [0, remaining_tokens, retry_after_seconds, reset_seconds] -> Denied (Rate Limited)
 */

export const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refillRate = tonumber(ARGV[2])
local requested = tonumber(ARGV[3])
local now = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])

local currentTokens = capacity
local lastRefill = now

local data = redis.call("HMGET", key, "tokens", "last_refill")

if data[1] and data[2] then
    local storedTokens = tonumber(data[1])
    local storedTime = tonumber(data[2])
    
    local elapsed = math.max(0, now - storedTime)
    currentTokens = math.min(capacity, storedTokens + (elapsed * refillRate))
    lastRefill = now
else
    currentTokens = capacity
    lastRefill = now
end

local allowed = 0
local retryAfter = 0

if currentTokens >= requested then
    allowed = 1
    currentTokens = currentTokens - requested
else
    allowed = 0
    local missing = requested - currentTokens
    retryAfter = math.ceil(missing / (refillRate * 1000))
end

-- Time until bucket is fully refilled to capacity
local missingToFull = capacity - currentTokens
local resetSeconds = math.ceil(missingToFull / (refillRate * 1000))

redis.call("HMSET", key, "tokens", currentTokens, "last_refill", lastRefill)
redis.call("EXPIRE", key, ttl)

return { allowed, math.floor(currentTokens), retryAfter, resetSeconds }
`;
