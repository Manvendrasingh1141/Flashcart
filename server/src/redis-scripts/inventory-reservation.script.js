/**
 * Atomic Inventory Reservation Lua Script
 *
 * Keys:
 * KEYS[1] = flashcart:stock:<item_id>                   (Integer: remaining reservable quantity)
 * KEYS[2] = flashcart:user_claim:<item_id>:<user_id>    (Integer: total active units claimed by this user)
 * KEYS[3] = flashcart:resv:<reservation_id>             (Hash / Key: reservation metadata & active flag)
 * KEYS[4] = flashcart:claims_hydrated:<item_id>         (Optional sentinel: non-zero claims hydrated in Redis)
 *
 * Arguments:
 * ARGV[1] = requested_quantity (Integer, e.g. 1)
 * ARGV[2] = max_per_user (Integer, e.g. 1 or 2)
 * ARGV[3] = lease_ttl_seconds (Integer, e.g. 300 for 5 minutes)
 * ARGV[4] = reservation_id (UUID string)
 * ARGV[5] = user_id (UUID string)
 * ARGV[6] = item_id (String/Number)
 * ARGV[7] = sale_id (String/Number)
 * ARGV[8] = claim_ttl_seconds (Integer, campaign lifetime + buffer; optional defaults to lease_ttl)
 *
 * Returns Array:
 * [1, remaining_stock, claimed_units, reservation_id] -> Reservation Successful
 * [0, "ERR_STOCK_NOT_INITIALIZED"]                    -> Stock key does not exist (requires cache warming)
 * [0, "ERR_CLAIM_NOT_INITIALIZED"]                    -> User claim key missing (requires DB rehydration)
 * [0, "ERR_SOLD_OUT", remaining_stock]                -> Insufficient inventory
 * [0, "ERR_USER_LIMIT_EXCEEDED", current_claim]       -> User has already claimed maximum allowed units
 * [0, "ERR_RESERVATION_EXISTS", reservation_id]      -> Reservation with this ID already processed
 */

export const RESERVE_INVENTORY_LUA = `
local stock_key = KEYS[1]
local user_claim_key = KEYS[2]
local resv_key = KEYS[3]
local claims_hydrated_key = KEYS[4]

local requested_qty = tonumber(ARGV[1])
local max_per_user = tonumber(ARGV[2])
local lease_ttl = tonumber(ARGV[3])
local reservation_id = ARGV[4]
local user_id = ARGV[5]
local item_id = ARGV[6]
local sale_id = ARGV[7]
local claim_ttl = tonumber(ARGV[8]) or lease_ttl
if claim_ttl < lease_ttl then
    claim_ttl = lease_ttl
end

-- 1. Check if reservation ID was already used
if redis.call("EXISTS", resv_key) == 1 then
    return {0, "ERR_RESERVATION_EXISTS", reservation_id}
end

-- 2. Verify stock key exists
local stock_raw = redis.call("GET", stock_key)
if not stock_raw then
    return {0, "ERR_STOCK_NOT_INITIALIZED"}
end
local current_stock = tonumber(stock_raw)

-- 3. Check inventory sufficiency BEFORE user-claim rehydration so sold-out bursts fail in Redis
if current_stock < requested_qty then
    return {0, "ERR_SOLD_OUT", current_stock}
end

-- 4. Verify durable user claim cache is present (cold start / eviction rehydrates from PostgreSQL)
local claim_raw = redis.call("GET", user_claim_key)
local current_claim
if claim_raw then
    current_claim = tonumber(claim_raw)
elseif claims_hydrated_key and redis.call("EXISTS", claims_hydrated_key) == 1 then
    current_claim = 0
else
    return {0, "ERR_CLAIM_NOT_INITIALIZED"}
end
if (current_claim + requested_qty) > max_per_user then
    return {0, "ERR_USER_LIMIT_EXCEEDED", current_claim}
end

-- 5. Atomically decrement stock
current_stock = current_stock - requested_qty
redis.call("SET", stock_key, current_stock)

-- 6. Atomically update campaign-lifetime user claim TTL (not 5-min hold TTL)
local new_claim = current_claim + requested_qty
redis.call("SET", user_claim_key, new_claim, "EX", claim_ttl)

-- 7. Record reservation metadata with 5-minute lease TTL
redis.call("HMSET", resv_key,
    "id", reservation_id,
    "user_id", user_id,
    "item_id", item_id,
    "sale_id", sale_id,
    "quantity", requested_qty,
    "status", "pending"
)
redis.call("EXPIRE", resv_key, lease_ttl)

return {1, current_stock, new_claim, reservation_id}
`;

/**
 * Atomic Inventory Release / Compensating Rollback Lua Script
 *
 * Keys:
 * KEYS[1] = flashcart:stock:<item_id>
 * KEYS[2] = flashcart:user_claim:<item_id>:<user_id>
 * KEYS[3] = flashcart:resv:<reservation_id>
 *
 * Arguments:
 * ARGV[1] = quantity (Integer units to restore)
 *
 * Returns Array:
 * [1, restored_stock, remaining_claim] -> Successfully released
 * [0, "ERR_RESERVATION_NOT_FOUND"]     -> Reservation already expired, cancelled, or missing
 */
export const RELEASE_INVENTORY_LUA = `
local stock_key = KEYS[1]
local user_claim_key = KEYS[2]
local resv_key = KEYS[3]

local quantity = tonumber(ARGV[1])

-- Verify reservation exists before releasing
if redis.call("EXISTS", resv_key) == 0 then
    return {0, "ERR_RESERVATION_NOT_FOUND"}
end

-- 1. Remove reservation key so it cannot be released twice
redis.call("DEL", resv_key)

-- 2. Decrement user claim while preserving campaign-level TTL
local current_claim = tonumber(redis.call("GET", user_claim_key) or "0")
local new_claim = math.max(0, current_claim - quantity)
local claim_ttl = redis.call("TTL", user_claim_key)
if claim_ttl > 0 then
    redis.call("SET", user_claim_key, new_claim, "EX", claim_ttl)
elseif new_claim > 0 then
    redis.call("SET", user_claim_key, new_claim)
else
    redis.call("DEL", user_claim_key)
end

-- 3. Restore stock counter
local current_stock = tonumber(redis.call("GET", stock_key) or "0")
local restored_stock = current_stock + quantity
redis.call("SET", stock_key, restored_stock)

return {1, restored_stock, new_claim}
`;

/**
 * Atomic Compare-And-Swap (CAS) Stock Reconciliation Lua Script
 * Only writes authoritative PostgreSQL stock if Redis value has not changed since read.
 *
 * Keys:
 * KEYS[1] = flashcart:flashsale:stock:<item_id>
 *
 * Arguments:
 * ARGV[1] = observed_value ("__NIL__" if key did not exist, or integer string)
 * ARGV[2] = target_value (authoritative integer string from PostgreSQL)
 *
 * Returns Array:
 * [1, target_value]                  -> Resynchronized successfully
 * [0, "ERR_CONCURRENT_MODIFICATION"] -> Stock changed concurrently; aborted safely
 */
export const RECONCILE_STOCK_CAS_LUA = `
local stock_key = KEYS[1]
local observed = ARGV[1]
local target = ARGV[2]

local current = redis.call("GET", stock_key)
if observed == "__NIL__" then
    if current ~= false then
        return {0, "ERR_CONCURRENT_MODIFICATION"}
    end
else
    if not current or tostring(current) ~= tostring(observed) then
        return {0, "ERR_CONCURRENT_MODIFICATION"}
    end
end

redis.call("SET", stock_key, target)
return {1, tonumber(target)}
`;
