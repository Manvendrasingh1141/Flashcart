/**
 * Purchase Eligibility & User Limit Lua Scripts
 * 
 * Atomically checks and reserves user purchase eligibility per flash sale item:
 * - Prevents race conditions where a user sends 10 concurrent requests to exceed max_per_user.
 * - Supports safe release if reservation expires or checkout is cancelled.
 */

export const CLAIM_PURCHASE_LIMIT_LUA = `
local claimsKey = KEYS[1]
local userId = ARGV[1]
local requested = tonumber(ARGV[2])
local maxPerUser = tonumber(ARGV[3])
local ttlSeconds = tonumber(ARGV[4])

local currentClaimed = tonumber(redis.call("HGET", claimsKey, userId) or "0")

if (currentClaimed + requested) > maxPerUser then
    return { 0, currentClaimed, "PURCHASE_LIMIT_EXCEEDED" }
end

local newTotal = redis.call("HINCRBY", claimsKey, userId, requested)
redis.call("EXPIRE", claimsKey, ttlSeconds)

return { 1, newTotal, "OK" }
`;

export const RELEASE_PURCHASE_LIMIT_LUA = `
local claimsKey = KEYS[1]
local userId = ARGV[1]
local quantityToRelease = tonumber(ARGV[2])

local currentClaimed = tonumber(redis.call("HGET", claimsKey, userId) or "0")

if currentClaimed <= 0 then
    return { 1, 0, "NOTHING_TO_RELEASE" }
end

local newTotal = currentClaimed - quantityToRelease
if newTotal <= 0 then
    redis.call("HDEL", claimsKey, userId)
    return { 1, 0, "RELEASED_COMPLETELY" }
else
    redis.call("HSET", claimsKey, userId, newTotal)
    return { 1, newTotal, "RELEASED_PARTIAL" }
end
`;
