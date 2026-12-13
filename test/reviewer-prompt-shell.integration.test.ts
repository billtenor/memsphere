import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildArtifactReviewerPrompt, buildArtifactReviewerReminder } from "../src/acp/prompt.js";
import * as reviews from "../src/context_control/review-repository.js";
import { renderPrompt } from "../src/prompts/index.js";
import { reviewNodePromptModel } from "../src/prompts/review-nodes.js";
import { reviewNodeFixture } from "./helpers/review-nodes.js";

// Bash forms of the Session launcher and of the injected review variables.
const bashForms = /"\$MEMSPHERE_CLI"|"\$MEMSPHERE_REVIEW_[A-Z_]+"/;
const launchers = { powershell: "& $env:MEMSPHERE_CLI", cmd: "\"%MEMSPHERE_CLI%\"" } as const;

/** Render as a Windows Agent whose commands run in the given shell. */
function asWindowsShell(t: test.TestContext, shell: keyof typeof launchers): void {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const declared = process.env.MEMSPHERE_CLI_SHELL, msystem = process.env.MSYSTEM;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  process.env.MEMSPHERE_CLI_SHELL = shell;
  delete process.env.MSYSTEM;
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    if (declared === undefined) delete process.env.MEMSPHERE_CLI_SHELL; else process.env.MEMSPHERE_CLI_SHELL = declared;
    if (msystem !== undefined) process.env.MSYSTEM = msystem;
  });
}

for (const shell of ["powershell", "cmd"] as const) for (const version of ["artifact-review-v1", "artifact-review-v2", "artifact-review-v3"]) for (const locale of ["en", "zh-CN"] as const) {
  test(`${version} ${locale}: a ${shell} Reviewer gets every command in ${shell} form`, async t => {
    const f = await reviewNodeFixture(t, false);
    const context = await reviews.readArtifactReviewForActor(f.input);
    if (version !== "artifact-review-v3") { delete context.assignment.nodeTree; delete context.assignment.nodeStates; }
    asWindowsShell(t, shell);
    const prompt = await buildArtifactReviewerPrompt({ context, locale, promptVersion: version, permissionControl: "provider_enforced" });
    const texts = [prompt.systemPrompt ?? "", prompt.firstMessage, buildArtifactReviewerReminder(locale, version, { permissionControl: "provider_enforced" })];
    if (version === "artifact-review-v3") texts.push(renderPrompt("acp.review-v3.summary", locale, reviewNodePromptModel({ progress: { phase: "final_review", processed: 2, total: 2 }, nodes: [], comments: [] })));
    for (const text of texts) assert.doesNotMatch(text, bashForms);
    assert.ok(prompt.firstMessage.includes(launchers[shell]), "first message names the launcher in the Reviewer's shell");
  });
}

test("Reviewer templates leave the launcher and injected variables to the renderer", () => {
  const root = fileURLToPath(new URL("../src/prompts/templates", import.meta.url));
  const hardcoded = readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter(path => path.endsWith(".hbs") && bashForms.test(readFileSync(join(root, path), "utf8")));
  assert.deepEqual(hardcoded, []);
});
