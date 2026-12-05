import crypto from "crypto";
import { redisClient } from "../configs/redis.js";
import { AppError } from "../utils/app-error.js";
import { withTransaction } from "../utils/db-transaction.js";
import {
  RESERVE_INVENTORY_LUA,
  RELEASE_INVENTORY_LUA,
} from "../redis-scripts/inventory-reservation.script.js";
import { InventoryReservationRepository } from "../repositories/inventory-reservation.repository.js";
import { scheduleReservationExpiry } from "../queues/reservation-expiry.queue.js";
import { recordReservationMetric } from "./metrics.service.js";

const DEFAULT_LEASE_TTL_SECONDS = 300; // 5 minutes
const ITEM_META_TTL_SECONDS = 10;

// In-process single-flight maps prevent cache-miss / cold-start PG thundering herds
const inflightItemMeta = new Map();
const inflightStockWarms = new Map();

export class InventoryReservationService {
  /**
   * Key formatting conventions
   */
  static getStockKey(itemId) {
    return `flashcart:flashsale:stock:${itemId}`;
  }

  static getUserClaimKey(itemId, userId) {
    return `flashcart:flashsale:user_claim:${itemId}:${userId}`;
  }

  static getResvKey(reservationId) {
    return `flashcart:flashsale:resv:${reservationId}`;
  }

  static getItemMetaKey(itemId) {
    return `flashcart:flashsale:item_meta:${itemId}`;
  }

  static getClaimsHydratedKey(itemId) {
    return `flashcart:flashsale:claims_hydrated:${itemId}`;
  }

  /**
   * Fetch flash sale item metadata via short-TTL Redis cache so high-concurrency bursts
   * do not hit PostgreSQL on rejected SOLD_OUT attempts.
   */
  static async getItemMeta(flashSaleItemId) {
    const metaKey = this.getItemMetaKey(flashSaleItemId);
    const cached = await redisClient.get(metaKey);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {
        // Fall through to DB lookup if cache entry is corrupt
      }
    }

    const inflightKey = String(flashSaleItemId);
    if (inflightItemMeta.has(inflightKey)) {
      return inflightItemMeta.get(inflightKey);
    }

    const loadPromise = (async () => {
      const item = await InventoryReservationRepository.getFlashSaleItemDetails(flashSaleItemId);
      if (!item) {
        return null;
      }

      const dbNowMs = item.db_now ? Date.parse(item.db_now) : Date.now();
      const enriched = {
        ...item,
        db_offset_ms: Number.isFinite(dbNowMs) ? dbNowMs - Date.now() : 0,
      };

      await redisClient.set(metaKey, JSON.stringify(enriched), "EX", ITEM_META_TTL_SECONDS);
      return enriched;
    })().finally(() => {
      inflightItemMeta.delete(inflightKey);
    });

    inflightItemMeta.set(inflightKey, loadPromise);
    return loadPromise;
  }

  /**
   * Compute campaign-lifetime TTL (seconds) for per-user claim cache keys so confirmed
   * purchases never expire before campaign end + safety buffer.
   */
  static getClaimTtlSeconds(item, authoritativeNowMs = Date.now()) {
    const endMs = item?.end_time ? Date.parse(item.end_time) : authoritativeNowMs;
    const remainingSeconds = Math.max(0, Math.ceil((endMs - authoritativeNowMs) / 1000));
    return Math.max(DEFAULT_LEASE_TTL_SECONDS, remainingSeconds + 3600);
  }

  /**
   * Hydrate per-user claimed quota from authoritative PostgreSQL state into Redis.
   * Uses SET ... NX unless forceOverwrite=true so concurrent claims are never lowered.
   */
  static async warmUserClaim(
    flashSaleItemId,
    userId,
    claimTtlSeconds = DEFAULT_LEASE_TTL_SECONDS,
    { forceOverwrite = false } = {}
  ) {
    const claimed = await InventoryReservationRepository.getAuthoritativeUserClaim(
      userId,
      flashSaleItemId
    );
    const userClaimKey = this.getUserClaimKey(flashSaleItemId, userId);
    if (forceOverwrite) {
      await redisClient.set(userClaimKey, claimed, "EX", claimTtlSeconds);
    } else {
      await redisClient.set(userClaimKey, claimed, "EX", claimTtlSeconds, "NX");
    }
    return claimed;
  }

  /**
   * Warm stock counter AND batch-hydrate active user claims in Redis from PostgreSQL
   * in a single pipelined sequence (coalesced for concurrent cold-start requests).
   */
  static async warmStock(flashSaleItemId, explicitStock = null) {
    const executeWarm = async () => {
      const seed = await InventoryReservationRepository.getWarmSeed(flashSaleItemId);
      const itemState = seed?.item_state || null;

      let stock = explicitStock;
      if (stock === null) {
        if (!itemState) {
          throw new AppError("Flash sale item not found", 404, "ITEM_NOT_FOUND");
        }
        stock = Math.max(0, parseInt(itemState.available_quantity, 10));
      }

      const dbNowMs = itemState?.db_now ? Date.parse(itemState.db_now) : Date.now();
      const claimTtlSeconds = this.getClaimTtlSeconds(itemState, dbNowMs);

      const pipeline = redisClient.pipeline();
      for (const claimRow of seed?.claims || []) {
        if (claimRow?.user_id && Number(claimRow.claimed_quantity) > 0) {
          pipeline.set(
            this.getUserClaimKey(flashSaleItemId, claimRow.user_id),
            Number(claimRow.claimed_quantity),
            "EX",
            claimTtlSeconds
          );
        }
      }
      pipeline.set(this.getClaimsHydratedKey(flashSaleItemId), "1", "EX", claimTtlSeconds);
      pipeline.set(this.getStockKey(flashSaleItemId), stock);
      await pipeline.exec();

      return stock;
    };

    if (explicitStock === null) {
      const inflightKey = String(flashSaleItemId);
      if (inflightStockWarms.has(inflightKey)) {
        return inflightStockWarms.get(inflightKey);
      }
      const warmPromise = executeWarm().finally(() => {
        inflightStockWarms.delete(inflightKey);
      });
      inflightStockWarms.set(inflightKey, warmPromise);
      return warmPromise;
    }

    return executeWarm();
  }

  /**
   * Fast-path stock check in Redis
   */
  static async getRedisStock(flashSaleItemId) {
    const stockKey = this.getStockKey(flashSaleItemId);
    const raw = await redisClient.get(stockKey);
    return raw !== null ? parseInt(raw, 10) : null;
  }

  /**
   * Atomically reserve inventory via Redis Lua and persist durably in PostgreSQL
   */
  static async reserve({
    userId,
    flashSaleItemId,
    quantity = 1,
    reservationId = crypto.randomUUID(),
    leaseSeconds = DEFAULT_LEASE_TTL_SECONDS,
    idempotencyKey = null,
    requestHash = null,
  }) {
    if (!userId) {
      throw new AppError("User ID is required", 400, "USER_ID_REQUIRED");
    }
    if (!flashSaleItemId) {
      throw new AppError("Flash sale item ID is required", 400, "ITEM_ID_REQUIRED");
    }
    if (quantity <= 0) {
      throw new AppError("Reservation quantity must be greater than zero", 400, "INVALID_QUANTITY");
    }

    // 0. Durable idempotency pre-check before mutating Redis stock/claim counters
    if (idempotencyKey && requestHash) {
      const existingIdemp = await InventoryReservationRepository.findIdempotencyRecord(
        userId,
        idempotencyKey
      );
      if (existingIdemp && existingIdemp.reservation_id) {
        if (existingIdemp.request_hash !== requestHash) {
          throw new AppError(
            "Idempotency key was previously used with a different request payload",
            422,
            "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH"
          );
        }
        const cachedReservation = existingIdemp.response_body?.data?.reservation;
        if (cachedReservation) {
          return {
            ...cachedReservation,
            _idempotentReplay: true,
          };
        }
      }
    }

    // 1. Fetch item details via short-TTL Redis metadata cache
    const item = await this.getItemMeta(flashSaleItemId);
    if (!item) {
      throw new AppError("Flash sale item not found", 404, "ITEM_NOT_FOUND");
    }

    // Guardrail: Campaign must be active and strictly within authoritative [start_time, end_time) window
    if (item.sale_status !== "active") {
      throw new AppError(
        `Flash sale is not currently active (status: ${item.sale_status})`,
        400,
        "SALE_NOT_ACTIVE"
      );
    }
    if (item.item_status !== "active") {
      throw new AppError("Item is not active in this flash sale", 400, "ITEM_NOT_ACTIVE");
    }

    const authoritativeNowMs = Date.now() + (Number.isFinite(item.db_offset_ms) ? item.db_offset_ms : 0);
    const startMs = item.start_time ? Date.parse(item.start_time) : 0;
    const endMs = item.end_time ? Date.parse(item.end_time) : Number.POSITIVE_INFINITY;

    if (Number.isFinite(startMs) && authoritativeNowMs < startMs) {
      throw new AppError("Flash sale has not started yet.", 409, "SALE_NOT_STARTED");
    }
    if (Number.isFinite(endMs) && authoritativeNowMs >= endMs) {
      await redisClient.del(this.getItemMetaKey(flashSaleItemId)).catch(() => {});
      throw new AppError("Flash sale window has ended.", 409, "SALE_ENDED");
    }

    const claimTtlSeconds = this.getClaimTtlSeconds(item, authoritativeNowMs);
    const stockKey = this.getStockKey(flashSaleItemId);
    const userClaimKey = this.getUserClaimKey(flashSaleItemId, userId);
    const resvKey = this.getResvKey(reservationId);
    const claimsHydratedKey = this.getClaimsHydratedKey(flashSaleItemId);

    const execReserveLua = () =>
      redisClient.eval(
        RESERVE_INVENTORY_LUA,
        4,
        stockKey,
        userClaimKey,
        resvKey,
        claimsHydratedKey,
        quantity,
        item.max_per_user,
        leaseSeconds,
        reservationId,
        userId,
        flashSaleItemId,
        item.flash_sale_id,
        claimTtlSeconds
      );

    // 2. Execute Atomic Redis Lua Script (lazily warming stock or rehydrating user claim from DB if missing)
    let luaResult;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      luaResult = await execReserveLua();
      if (luaResult[0] === 1) break;
      if (luaResult[1] === "ERR_STOCK_NOT_INITIALIZED") {
        await this.warmStock(flashSaleItemId);
        continue;
      }
      if (luaResult[1] === "ERR_CLAIM_NOT_INITIALIZED") {
        await this.warmUserClaim(flashSaleItemId, userId, claimTtlSeconds);
        continue;
      }
      break;
    }

    const isSuccess = luaResult[0] === 1;

    if (!isSuccess) {
      const errCode = luaResult[1];
      if (errCode === "ERR_SOLD_OUT") {
        recordReservationMetric("sold_out");
        throw new AppError("Flash sale item is sold out", 409, "SOLD_OUT");
      }
      if (errCode === "ERR_USER_LIMIT_EXCEEDED") {
        recordReservationMetric("user_limit_exceeded");
        throw new AppError(
          `Purchase limit exceeded. Maximum allowed per customer: ${item.max_per_user}`,
          409,
          "USER_LIMIT_EXCEEDED"
        );
      }
      if (errCode === "ERR_RESERVATION_EXISTS") {
        recordReservationMetric("duplicate");
        throw new AppError(
          "Reservation with this ID already exists",
          409,
          "RESERVATION_ALREADY_EXISTS"
        );
      }
      recordReservationMetric("error");
      throw new AppError(`Reservation failed: ${errCode}`, 500, "RESERVATION_FAILED");
    }

    // 4. Redis reservation succeeded -> Persist in PostgreSQL with Compensating Rollback & deadlock retry
    let dbResult;
    try {
      const payload = {
        reservationId,
        flashSaleId: item.flash_sale_id,
        flashSaleItemId,
        userId,
        quantity,
        leaseSeconds,
        idempotencyKey,
        requestHash,
        remainingStock: luaResult[1],
      };
      dbResult = idempotencyKey
        ? await withTransaction((client) =>
            InventoryReservationRepository.createReservation(payload, client)
          )
        : await InventoryReservationRepository.createReservation(payload, null);
    } catch (pgError) {
      recordReservationMetric("db_rollback");

      // Compensating Redis Rollback
      try {
        await redisClient.eval(
          RELEASE_INVENTORY_LUA,
          3,
          stockKey,
          userClaimKey,
          resvKey,
          quantity
        );
      } catch (rollbackError) {
        console.error("[CRITICAL] Redis Compensating Rollback Failed:", rollbackError);
      }

      // Check for durable DB idempotency conflict, quota, window eligibility, or partial unique index violations
      if (pgError.code === "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH") {
        throw new AppError(pgError.message, 422, "IDEMPOTENCY_KEY_PAYLOAD_MISMATCH");
      }
      if (pgError.code === "USER_LIMIT_EXCEEDED") {
        recordReservationMetric("user_limit_exceeded");
        await this.warmUserClaim(flashSaleItemId, userId, claimTtlSeconds, {
          forceOverwrite: true,
        }).catch(() => {});
        throw new AppError(pgError.message, 409, "USER_LIMIT_EXCEEDED");
      }
      if (pgError.code === "SALE_NOT_STARTED") {
        throw new AppError(pgError.message, 409, "SALE_NOT_STARTED");
      }
      if (pgError.code === "SALE_ENDED") {
        await redisClient.del(this.getItemMetaKey(flashSaleItemId)).catch(() => {});
        throw new AppError(pgError.message, 409, "SALE_ENDED");
      }
      if (pgError.code === "SALE_NOT_ACTIVE") {
        await redisClient.del(this.getItemMetaKey(flashSaleItemId)).catch(() => {});
        throw new AppError(pgError.message, 400, "SALE_NOT_ACTIVE");
      }
      if (pgError.code === "ITEM_NOT_ACTIVE") {
        throw new AppError(pgError.message, 400, "ITEM_NOT_ACTIVE");
      }
      if (pgError.code === "ITEM_NOT_FOUND") {
        throw new AppError(pgError.message, 404, "ITEM_NOT_FOUND");
      }
      if (pgError.code === "23505") {
        throw new AppError(
          "You already have a pending reservation for this flash sale item",
          409,
          "CONCURRENT_RESERVATION_EXISTS"
        );
      }

      throw new AppError(
        `Failed to durably persist reservation: ${pgError.message}`,
        500,
        "DATABASE_RESERVATION_ERROR"
      );
    }

    // 4b. Concurrent PG duplicate caught cleanly by unique idempotency constraint -> undo redundant Redis hold
    if (dbResult.replayed) {
      await redisClient
        .eval(RELEASE_INVENTORY_LUA, 3, stockKey, userClaimKey, resvKey, quantity)
        .catch(() => {});
      const replayedResv = dbResult.idempotencyRecord?.response_body?.data?.reservation;
      if (replayedResv) {
        return {
          ...replayedResv,
          _idempotentReplay: true,
        };
      }
    }

    const { reservation } = dbResult;
    recordReservationMetric("reserved");

    // 5. Schedule BullMQ delayed expiration job (non-blocking)
    try {
      await scheduleReservationExpiry({
        reservationId: reservation.id,
        flashSaleId: item.flash_sale_id,
        flashSaleItemId,
        userId,
        quantity: reservation.quantity,
        delayMs: Math.floor(leaseSeconds * 1000),
      });
    } catch (queueError) {
      console.error("[Queue Warning] Failed to schedule reservation expiry job:", queueError);
    }

    return {
      reservation_id: reservation.id,
      flash_sale_id: item.flash_sale_id,
      flash_sale_item_id: flashSaleItemId,
      user_id: userId,
      quantity: reservation.quantity,
      status: reservation.status,
      expires_at: reservation.expires_at,
      created_at: reservation.created_at,
      remaining_stock: luaResult[1],
    };
  }

  /**
   * Release reservation explicitly (cancellation or compensating action)
   */
  static async release({ userId, flashSaleItemId, reservationId, quantity }) {
    const stockKey = this.getStockKey(flashSaleItemId);
    const userClaimKey = this.getUserClaimKey(flashSaleItemId, userId);
    const resvKey = this.getResvKey(reservationId);

    const result = await redisClient.eval(
      RELEASE_INVENTORY_LUA,
      3,
      stockKey,
      userClaimKey,
      resvKey,
      quantity
    );

    return result[0] === 1;
  }
}
