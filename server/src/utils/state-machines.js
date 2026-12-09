/**
 * Authoritative Finite-State Machine (FSM) Definitions for FlashCart Entities
 * Used to validate legal transitions, enforce terminal state invariants, and document triggers.
 */

export const RESERVATION_FSM = Object.freeze({
  entity: "inventory_reservations",
  initial: "pending",
  terminal: Object.freeze(["confirmed", "expired", "cancelled"]),
  transitions: Object.freeze({
    pending: Object.freeze(["confirmed", "expired", "cancelled"]),
    confirmed: Object.freeze([]),
    expired: Object.freeze([]),
    cancelled: Object.freeze([]),
  }),
});

export const ORDER_FSM = Object.freeze({
  entity: "orders",
  initial: "pending_payment",
  terminal: Object.freeze(["paid", "refunded"]),
  transitions: Object.freeze({
    pending_payment: Object.freeze(["paid", "cancelled", "expired"]),
    paid: Object.freeze([]),
    cancelled: Object.freeze(["refunded"]),
    expired: Object.freeze(["refunded"]),
    refunded: Object.freeze([]),
  }),
});

export const PAYMENT_INTENT_FSM = Object.freeze({
  entity: "payment_intents",
  initial: "requires_payment_method",
  terminal: Object.freeze(["refunded"]),
  transitions: Object.freeze({
    requires_payment_method: Object.freeze(["processing", "succeeded", "failed", "cancelled", "refunded"]),
    processing: Object.freeze(["succeeded", "failed", "cancelled", "refunded"]),
    succeeded: Object.freeze(["refunded"]),
    failed: Object.freeze(["refunded"]),
    cancelled: Object.freeze(["refunded"]),
    refunded: Object.freeze([]),
  }),
});

export const PAYMENT_REFUND_FSM = Object.freeze({
  entity: "payment_refunds",
  initial: "pending",
  terminal: Object.freeze(["succeeded"]),
  transitions: Object.freeze({
    pending: Object.freeze(["succeeded", "failed"]),
    failed: Object.freeze(["pending", "succeeded"]),
    succeeded: Object.freeze([]),
  }),
});

export const WEBHOOK_EVENT_FSM = Object.freeze({
  entity: "processed_webhooks",
  initial: "processing",
  terminal: Object.freeze(["processed"]),
  transitions: Object.freeze({
    processing: Object.freeze(["processed", "failed", "processing"]),
    failed: Object.freeze(["processing"]),
    processed: Object.freeze([]),
  }),
});

export const ALL_STATE_MACHINES = Object.freeze({
  inventory_reservations: RESERVATION_FSM,
  orders: ORDER_FSM,
  payment_intents: PAYMENT_INTENT_FSM,
  payment_refunds: PAYMENT_REFUND_FSM,
  processed_webhooks: WEBHOOK_EVENT_FSM,
});

export function isTerminalState(fsm, state) {
  if (!fsm || !state) return false;
  return fsm.terminal.includes(state);
}

export function canTransition(fsm, fromState, toState) {
  if (!fsm || !fromState || !toState) return false;
  const allowed = fsm.transitions[fromState];
  if (!Array.isArray(allowed)) return false;
  return allowed.includes(toState);
}

export function assertValidTransition(fsm, fromState, toState) {
  if (!canTransition(fsm, fromState, toState)) {
    const err = new Error(
      `Illegal ${fsm?.entity || "entity"} transition: '${fromState}' -> '${toState}'`
    );
    err.code = "ILLEGAL_STATE_TRANSITION";
    err.statusCode = 409;
    err.entity = fsm?.entity;
    err.fromState = fromState;
    err.toState = toState;
    throw err;
  }
  return true;
}
