import test from "node:test";
import assert from "node:assert/strict";
import {
  RESERVATION_FSM,
  ORDER_FSM,
  PAYMENT_INTENT_FSM,
  PAYMENT_REFUND_FSM,
  WEBHOOK_EVENT_FSM,
  ALL_STATE_MACHINES,
  canTransition,
  assertValidTransition,
  isTerminalState,
} from "../../src/utils/state-machines.js";

test("Step 69 Unit — Exhaustive Finite-State Machine Transition Matrices", async (t) => {
  await t.test("Every defined legal transition passes and every illegal transition throws ILLEGAL_STATE_TRANSITION", () => {
    for (const fsm of Object.values(ALL_STATE_MACHINES)) {
      const states = Object.keys(fsm.transitions);
      assert.ok(states.includes(fsm.initial), `${fsm.entity} must define initial state`);

      for (const fromState of states) {
        const allowedTargets = fsm.transitions[fromState];
        for (const toState of states) {
          const shouldBeAllowed = allowedTargets.includes(toState);
          assert.strictEqual(
            canTransition(fsm, fromState, toState),
            shouldBeAllowed,
            `${fsm.entity}: mismatch for '${fromState}' -> '${toState}'`
          );

          if (shouldBeAllowed) {
            assert.strictEqual(assertValidTransition(fsm, fromState, toState), true);
          } else {
            assert.throws(
              () => assertValidTransition(fsm, fromState, toState),
              (err) => err.code === "ILLEGAL_STATE_TRANSITION" && err.statusCode === 409
            );
          }
        }
      }
    }
  });

  await t.test("Terminal states have zero outgoing transitions across all 5 FSMs", () => {
    assert.deepStrictEqual(RESERVATION_FSM.terminal, ["confirmed", "expired", "cancelled"]);
    assert.deepStrictEqual(ORDER_FSM.terminal, ["paid", "refunded"]);
    assert.deepStrictEqual(PAYMENT_INTENT_FSM.terminal, ["refunded"]);
    assert.deepStrictEqual(PAYMENT_REFUND_FSM.terminal, ["succeeded"]);
    assert.deepStrictEqual(WEBHOOK_EVENT_FSM.terminal, ["processed"]);

    for (const fsm of Object.values(ALL_STATE_MACHINES)) {
      for (const term of fsm.terminal) {
        assert.strictEqual(isTerminalState(fsm, term), true);
        assert.deepStrictEqual(
          fsm.transitions[term],
          [],
          `${fsm.entity} terminal state '${term}' must not allow outgoing transitions`
        );
      }
    }
  });

  await t.test("Key forbidden transitions (browser shortcut / post-terminal reversal) are explicitly blocked", () => {
    assert.strictEqual(canTransition(RESERVATION_FSM, "expired", "confirmed"), false);
    assert.strictEqual(canTransition(RESERVATION_FSM, "confirmed", "cancelled"), false);
    assert.strictEqual(canTransition(ORDER_FSM, "paid", "cancelled"), false);
    assert.strictEqual(canTransition(ORDER_FSM, "refunded", "paid"), false);
    assert.strictEqual(canTransition(PAYMENT_INTENT_FSM, "succeeded", "failed"), false);
    assert.strictEqual(canTransition(PAYMENT_INTENT_FSM, "refunded", "succeeded"), false);
    assert.strictEqual(canTransition(PAYMENT_REFUND_FSM, "succeeded", "failed"), false);
    assert.strictEqual(canTransition(WEBHOOK_EVENT_FSM, "processed", "failed"), false);
  });
});
