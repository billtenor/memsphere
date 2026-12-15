import { reviewNodePromptModel } from "../../src/prompts/review-nodes.js";
import type { PromptLocale } from "../../src/prompts/locale.js";

/**
 * Rendering inputs for the round-mode compatibility samples: the system prompt, the first message and the
 * reminder of a v3 Agent Review under every combination named by the continuity plan. The recorded outputs in
 * test/fixtures/acp-review-round-golden.json were rendered from the templates before context continuity existed;
 * round mode must keep producing them byte for byte.
 */
export const GOLDEN_CLI = "<CLI>";

const command = (args: string) => `${GOLDEN_CLI} ${args}`;

const currentNode = {
  nodeId: "2", name: "Write the design", kind: "rule", reported: false, requiresReport: true, complete: false, hasContent: false, isCurrent: true,
  source: { path: "actions[0]", memoryRef: "procedures/design-review" }, defines: ["The design document of the feature."],
  path: ["root", "Design review", "Write the design"],
  asserts: [{ rulePath: "procedures/design-review#actions[0].asserts[0]", text: "Name every user-visible change." }],
  suggests: [{ rulePath: "procedures/design-review#actions[0].suggests[0]", text: "Keep the document short." }],
  ruleResults: [], commentIds: []
};

const finalNodes = [
  { nodeId: "1", name: "Design review", reported: true, applicable: true, requiresReport: true, complete: true, hasContent: true, isCurrent: false, commentIds: ["comment-a"] },
  { nodeId: "2", name: "Open review", kind: "open_review", reported: true, applicable: true, requiresReport: true, complete: true, hasContent: true, isCurrent: false, commentIds: [] }
];

export type GoldenCase = { id: string; template: "acp.review-v3.system" | "acp.review-v3.initial" | "acp.review-v3.reminder"; locale: PromptLocale; model: Record<string, unknown> };

export function goldenCases(): GoldenCase[] {
  const cases: GoldenCase[] = [];
  for (const locale of ["zh-CN", "en"] as const) {
    for (const unrestricted of [false, true]) for (const role of [false, true]) {
      cases.push({ id: `system/${locale}/${unrestricted ? "unrestricted" : "provider_enforced"}/${role ? "role" : "no-role"}`, template: "acp.review-v3.system", locale,
        model: { rolePrompts: role ? ["ROLE: senior reviewer persona."] : [], unrestricted } });
    }
    for (const premises of [false, true]) for (const revised of [false, true]) for (const node of [true, false]) for (const memoryRun of [false, true]) {
      const view = node
        ? { progress: { phase: "reviewing", processed: 1, total: 3 }, node: currentNode, comments: [] }
        : { progress: { phase: "final_review", processed: 2, total: 2 }, nodes: finalNodes, comments: [{ commentId: "comment-a", body: "Missing rollback plan.", severity: "risk" }] };
      cases.push({
        id: `initial/${locale}/${premises ? "premises" : "no-premises"}/${revised ? "revised" : "first"}/${node ? "node" : "final"}/${memoryRun ? "memory-run" : "project-memory"}`,
        template: "acp.review-v3.initial", locale,
        model: {
          ...reviewNodePromptModel(view),
          permissions: [{ id: "artifact.read", description: locale === "en" ? "Read the Artifact." : "读取产物。" }, { id: "decision.assess", description: locale === "en" ? "Give an advisory opinion." : "给出建议意见。" }],
          subject: {
            name: "Design", format: "markdown", readCommand: command("run artifact show --assignment review-1 --out candidate.md"),
            contractCommand: command("run artifact contract show --assignment review-1"), revised, revisionCommand: command("run artifact show --assignment review-1")
          },
          premises: { present: premises, command: command("run review assignment show --assignment review-1") },
          ...(memoryRun ? { memoryRunId: "run-1" } : {})
        }
      });
    }
    for (const permissionDenied of [false, true]) {
      cases.push({ id: `reminder/${locale}/${permissionDenied ? "denied" : "plain"}`, template: "acp.review-v3.reminder", locale, model: { permissionDenied } });
    }
  }
  return cases;
}

/** The launcher spelling depends on the current shell; samples record it as a placeholder. */
export function normalizeLauncher(text: string, launcher: string): string {
  return text.split(launcher).join(GOLDEN_CLI);
}
