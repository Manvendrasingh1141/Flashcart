/*
|--------------------------------------------------------------------------
| Password-Reset OTP & Grant Atomic Redis Lua Scripts
|
| Namespaces (strictly isolated from auth:email-otp:*):
| - auth:pwd-reset:user:<userId>
| - auth:pwd-reset-delivery:<deliveryId>
| - auth:pwd-reset-grant:<grantHash>
|--------------------------------------------------------------------------
*/

/**
 * 1. CREATE OR RESEND PASSWORD RESET OTP CHALLENGE
 *
 * KEYS[1] = auth:pwd-reset:user:<userId>
 *
 * ARGV:
 * 1 = challengeId
 * 2 = email (normalized lowercase)
 * 3 = purpose ("password_reset")
 * 4 = otpHash
 * 5 = otpCiphertext
 * 6 = otpIv
 * 7 = otpAuthTag
 * 8 = now (ms)
 * 9 = ttlMs
 * 10 = maxAttempts
 * 11 = cooldownMs
 * 12 = maxSends
 * 13 = deliveryId
 *
 * Returns:
 * {1, "CREATED", challengeId, deliveryId, 1}
 * {1, "RESEND_ALLOWED", existingChallengeId, deliveryId, sendCount}
 * {0, "LOCKED"}
 * {0, "COOLDOWN", remainingMs}
 * {0, "SEND_LIMIT"}
 * {0, "INVALID_STATUS"}
 */
export const REQUEST_RESET_OTP_SCRIPT = `
    local key = KEYS[1]

    local challengeId = ARGV[1]
    local email = ARGV[2]
    local purpose = ARGV[3]
    local otpHash = ARGV[4]
    local ciphertext = ARGV[5]
    local iv = ARGV[6]
    local authTag = ARGV[7]
    local now = tonumber(ARGV[8])
    local ttl = tonumber(ARGV[9])
    local maxAttempts = tonumber(ARGV[10])
    local cooldown = tonumber(ARGV[11])
    local maxSends = tonumber(ARGV[12])
    local deliveryId = ARGV[13]

    if redis.call("EXISTS", key) == 1 then
        local expiresAt = tonumber(redis.call("HGET", key, "expires_at") or "0")

        if expiresAt > now then
            local status = redis.call("HGET", key, "status")
            if status == "locked" then
                return {0, "LOCKED"}
            end
            if status ~= "pending" then
                return {0, "INVALID_STATUS"}
            end

            local lastDelivery = tonumber(redis.call("HGET", key, "last_delivery_at") or "0")
            local remaining = cooldown - (now - lastDelivery)
            if remaining > 0 then
                return {0, "COOLDOWN", remaining}
            end

            local sendCount = tonumber(redis.call("HGET", key, "send_count") or "0")
            if sendCount >= maxSends then
                return {0, "SEND_LIMIT"}
            end

            sendCount = redis.call("HINCRBY", key, "send_count", 1)
            redis.call("HSET", key, "last_delivery_at", now)
            local existingChallengeId = redis.call("HGET", key, "challenge_id")
            return {1, "RESEND_ALLOWED", existingChallengeId, deliveryId, sendCount}
        end

        redis.call("DEL", key)
    end

    redis.call(
        "HSET",
        key,
        "challenge_id", challengeId,
        "email", email,
        "purpose", purpose,
        "otp_hash", otpHash,
        "otp_ciphertext", ciphertext,
        "otp_iv", iv,
        "otp_auth_tag", authTag,
        "attempts", 0,
        "max_attempts", maxAttempts,
        "status", "pending",
        "expires_at", now + ttl,
        "last_delivery_at", now,
        "send_count", 1
    )

    redis.call("PEXPIRE", key, ttl)

    return {1, "CREATED", challengeId, deliveryId, 1}
`;

/**
 * 2. ATOMICALLY VERIFY OTP, CONSUME CHALLENGE & ISSUE SINGLE-USE GRANT
 *
 * KEYS[1] = auth:pwd-reset:user:<userId>
 * KEYS[2] = auth:pwd-reset-grant:<grantHash>
 *
 * ARGV:
 * 1 = expectedChallengeId
 * 2 = expectedEmail
 * 3 = expectedPurpose ("password_reset")
 * 4 = now (ms)
 * 5 = isMatch ("1" or "0", computed via timingSafeEqual in Node)
 * 6 = grantPayloadJson
 * 7 = grantTtlMs
 */
export const VERIFY_RESET_OTP_AND_ISSUE_GRANT_SCRIPT = `
    local challengeKey = KEYS[1]
    local grantKey = KEYS[2]

    local expectedChallengeId = ARGV[1]
    local expectedEmail = ARGV[2]
    local expectedPurpose = ARGV[3]
    local now = tonumber(ARGV[4])
    local isMatch = ARGV[5]
    local grantJson = ARGV[6]
    local grantTtlMs = tonumber(ARGV[7])

    if redis.call("EXISTS", challengeKey) == 0 then
        return {0, "MISSING"}
    end

    local challengeId = redis.call("HGET", challengeKey, "challenge_id")
    if challengeId ~= expectedChallengeId then
        return {0, "STALE_CHALLENGE"}
    end

    local email = redis.call("HGET", challengeKey, "email")
    local purpose = redis.call("HGET", challengeKey, "purpose")
    if email ~= expectedEmail or purpose ~= expectedPurpose then
        return {0, "PURPOSE_MISMATCH"}
    end

    local expiresAt = tonumber(redis.call("HGET", challengeKey, "expires_at") or "0")
    if expiresAt <= now then
        redis.call("DEL", challengeKey)
        return {0, "EXPIRED"}
    end

    local status = redis.call("HGET", challengeKey, "status")
    if status == "locked" then
        return {0, "LOCKED"}
    end
    if status ~= "pending" then
        return {0, "INVALID_STATUS"}
    end

    local attempts = tonumber(redis.call("HGET", challengeKey, "attempts") or "0")
    local maxAttempts = tonumber(redis.call("HGET", challengeKey, "max_attempts") or "5")
    if attempts >= maxAttempts then
        redis.call("HSET", challengeKey, "status", "locked")
        redis.call("HDEL", challengeKey, "otp_ciphertext", "otp_iv", "otp_auth_tag")
        return {0, "MAX_ATTEMPTS"}
    end

    if isMatch ~= "1" then
        attempts = redis.call("HINCRBY", challengeKey, "attempts", 1)
        if attempts >= maxAttempts then
            redis.call("HSET", challengeKey, "status", "locked")
            redis.call("HDEL", challengeKey, "otp_ciphertext", "otp_iv", "otp_auth_tag")
            return {0, "MAX_ATTEMPTS"}
        end
        return {0, "INVALID", maxAttempts - attempts}
    end

    -- Atomic one-time consumption of OTP challenge + creation of single-use reset grant
    redis.call("DEL", challengeKey)
    redis.call("SET", grantKey, grantJson, "PX", grantTtlMs)

    return {1, "VERIFIED"}
`;

/**
 * 3. ATOMICALLY CONSUME SINGLE-USE PASSWORD RESET GRANT
 *
 * KEYS[1] = auth:pwd-reset-grant:<grantHash>
 *
 * ARGV:
 * 1 = now (ms)
 */
export const CONSUME_RESET_GRANT_SCRIPT = `
    local grantKey = KEYS[1]
    local raw = redis.call("GET", grantKey)
    if not raw then
        return {0, "MISSING"}
    end
    redis.call("DEL", grantKey)
    return {1, raw}
`;
