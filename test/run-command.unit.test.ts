import assert from "node:assert/strict";




import test from "node:test";

import { parseRunReviewConfiguration, runStartCommand } from "../src/commands/run.js";











function ruleTree(channel: "asserts" | "suggests", ...texts: string[]) {
  return {
    channel,
    entries: texts.map((text, index) => ({ kind: "rule" as const, text, ruleId: `test:${channel}[${index}]` })),
    sections: []
  };
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n");
}

test("run start command rejects missing, blank, and control-character names", async () => {
  await assert.rejects(runStartCommand("procedure"), /run name is required/);
  await assert.rejects(runStartCommand("procedure", { name: "   " }), /run name is required/);
  await assert.rejects(
    runStartCommand("procedure", { name: "line one\nline two" }),
    /run name must not contain control characters/
  );
});

test("run start command parses skipped and Actor-bound Review Slots without requiring a control plane", () => {
  assert.deepEqual(parseRunReviewConfiguration({
    reviews: {
      "delivery#flow[1]": { policy: "artifact_acceptance.unanimous" }
    },
    slots: {
      "delivery::optional": { skip: true },
      "delivery::required": { actors: ["human"] }
    }
  }), {
    reviews: {
      "delivery#flow[1]": { policy: "artifact_acceptance.unanimous" }
    },
    slots: {
      "delivery::optional": { skip: true },
      "delivery::required": { actorIds: ["human"] }
    }
  });
  assert.throws(
    () => parseRunReviewConfiguration({ reviews: {}, slots: { "delivery::reviewer": {} } }),
    /actors must be a string array or skip must be true/
  );
});


test("a wrong --review-config or run name is a caller error naming the field, not an internal error", async () => {
  const { publicCommandError } = await import("../src/commands/cli-errors.js");
  const { normalizeRunName } = await import("../src/run/state.js");
  const refused = (fn: () => unknown) => { try { fn(); } catch (error) { return publicCommandError(error); } assert.fail("expected a rejection"); };
  for (const [input, code, path] of [
    [[], "invalid_type", []],
    [{ reviews: {}, slots: [] }, "invalid_type", ["slots"]],
    [{ reviews: { "self-check": {} }, slots: {} }, "required", ["reviews", "self-check", "policy"]],
    [{ reviews: {}, slots: { "delivery::reviewer": { actors: [1] } } }, "invalid_type", ["slots", "delivery::reviewer", "actors"]],
    [{ reviews: {}, slots: {}, participants: { actor5: {} } }, "required", ["participants", "actor5", "context_continuity"]]
  ] as const) {
    assert.deepEqual(refused(() => parseRunReviewConfiguration(input)), { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code, path: [...path] }] } }, JSON.stringify(input));
  }
  assert.deepEqual(refused(() => normalizeRunName("  ")), { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "required", path: ["--name"] }] } });
  assert.deepEqual(refused(() => normalizeRunName("a\u0007b")), { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "invalid_value", path: ["--name"] }] } });
});

test("resolving a review comment without --disposition is a caller error naming the option, not an internal error", async () => {
  const { publicCommandError } = await import("../src/commands/cli-errors.js");
  const { runReviewResolveCommand } = await import("../src/commands/run.js");
  await assert.rejects(runReviewResolveCommand({ review: "review-1", round: "round-1", comment: "comment-1" } as Parameters<typeof runReviewResolveCommand>[0]), error => {
    assert.deepEqual(publicCommandError(error), { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "required", path: ["--disposition"] }] } });
    return true;
  });
});
