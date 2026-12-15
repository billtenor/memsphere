import assert from "node:assert/strict";
import test from "node:test";
import { sessionHolderName } from "../modules/org.memsphere.run/adapter/view/session-holder.js";

test("a session holder is named by its Step and round from the Run's graph work, falling back to the Step ID", () => {
  const work = [
    { id: "step-a", action: { description: "Write the apple note", artifact: { name: "Apple note" } }, reviewRounds: [{ id: "round-a1" }, { id: "round-a2" }] },
    { id: "step-b", action: { description: "Write the pear note" } }
  ];
  assert.deepEqual(sessionHolderName(work, { stepId: "step-a", roundId: "round-a2" }), { step: "Apple note", round: 2 });
  // The overview lists no rounds: the round is left out rather than shown as an ID.
  assert.deepEqual(sessionHolderName(work, { stepId: "step-b", roundId: "round-b1" }), { step: "Write the pear note" });
  assert.deepEqual(sessionHolderName(work, { stepId: "step-gone", roundId: "round-x" }), { step: "step-gone" });
  assert.deepEqual(sessionHolderName(undefined, { stepId: "step-a", roundId: "round-a1" }), { step: "step-a" });
  // The server's names win, and stand even when the page has no graph work (inline cards, a directly opened review).
  assert.deepEqual(sessionHolderName(undefined, { stepId: "step-a", roundId: "round-a1", stepName: "苹果说明", roundNumber: 1 }), { step: "苹果说明", round: 1 });
  assert.deepEqual(sessionHolderName(work, { stepId: "step-a", roundId: "round-a1", stepName: "苹果说明" }), { step: "苹果说明", round: 1 });
});
