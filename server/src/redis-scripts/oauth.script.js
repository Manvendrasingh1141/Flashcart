/**
 * Atomically consume an OAuth transaction state entry once so authorization callbacks
 * cannot replay an already-used or expired state parameter.
 *
 * KEYS[1] = auth:oauth:google:state:<sha256(state)>
 */
export const CONSUME_OAUTH_STATE_SCRIPT = `
    local key = KEYS[1]
    local raw = redis.call("GET", key)
    if not raw then
        return {0, "MISSING"}
    end
    redis.call("DEL", key)
    return {1, raw}
`;
