import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createPromptRenderer } from "../src/prompts/renderer.js";
import { cliShell, formatCliLauncher } from "../src/prompts/cli-command.js";
import { promptAssetFixture } from "./support/prompt-assets.js";
import { goldenCases, normalizeLauncher } from "./helpers/acp-review-golden-models.js";

const { renderPrompt } = createPromptRenderer(promptAssetFixture());
const golden: Record<string, string> = JSON.parse(readFileSync(new URL("./fixtures/acp-review-round-golden.json", import.meta.url), "utf8"));

// Context continuity must not change what a round-mode Reviewer is told: the system prompt, the first message and
// the reminder stay byte-identical to the samples recorded before continuity existed, in every combination.
test("round mode renders the recorded system prompt, first message and reminder byte for byte", () => {
  const cases = goldenCases();
  assert.deepEqual(cases.map(item => item.id).sort(), Object.keys(golden).sort());
  for (const item of cases) {
    const rendered = normalizeLauncher(renderPrompt(item.template as never, item.locale, item.model as never), formatCliLauncher("reviewer", cliShell()));
    assert.equal(rendered, golden[item.id], item.id);
  }
});
