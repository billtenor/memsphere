import { reviewNodePromptModel } from "./review-nodes.js";
import type { PromptInputMap, PromptTemplateId, ReviewPromptAction, ReviewerArtifactPromptModel, ReviewerContractPromptModel, ReviewerRuleLine, ReviewPromptComment } from "./models.js";
import { toEffectiveRuleDisplayEntries, type EffectiveRuleDisplayEntry, type EffectiveRuleDisplaySection } from "../memory/serializer.js";
import type { EffectiveRuleTree } from "../memory/rules.js";

type Comment = { commentId?: string; id?: string; body: string; severity?: string; anchor?: { location?: string; target?: string } };
type Artifact = {
  name: string; format?: { name: string }; contentType?: string; fileName?: string; value?: unknown;
  dependencies?: Array<{ kind: string; id: string }>; business?: { destination: Destination; value?: unknown };
};
type Destination = { storeId: string; dataId: string; modelRef: string; operation: string };

/**
 * Reviewer CLI scenarios whose default text is organized by a dedicated template. JSON output keeps the
 * public fields; the text states the same facts in reading order and expresses state flags in words.
 */
const scenes: Record<string, PromptTemplateId> = {
  "reviewer-run-review-show-2": "acp.review-v3.node",
  "reviewer-continue-continue-show-1": "acp.review-v3.node",
  "reviewer-run-review-show-3": "acp.review-v3.results",
  "reviewer-continue-continue-show-2": "acp.review-v3.results",
  "reviewer-run-review-show-4": "acp.review-v3.summary",
  "reviewer-continue-continue-show-3": "acp.review-v3.summary",
  "reviewer-run-review-list-2": "acp.review-v3.list",
  "reviewer-continue-continue-list-1": "acp.review-v3.list",
  "reviewer-run-review-report-1": "acp.review-v3.edit-receipt",
  "reviewer-continue-continue-report-1": "acp.review-v3.edit-receipt",
  "reviewer-run-review-update-1": "acp.review-v3.edit-receipt",
  "reviewer-continue-continue-update-1": "acp.review-v3.edit-receipt",
  "reviewer-run-review-comment-add-1": "acp.review-v3.edit-receipt",
  "reviewer-continue-continue-comment-add-1": "acp.review-v3.edit-receipt",
  "reviewer-run-review-comment-update-1": "acp.review-v3.edit-receipt",
  "reviewer-continue-continue-comment-update-1": "acp.review-v3.edit-receipt",
  "reviewer-run-review-comment-delete-1": "acp.review-v3.edit-receipt",
  "reviewer-continue-continue-comment-delete-1": "acp.review-v3.edit-receipt",
  "reviewer-run-review-submit-2": "acp.review-v3.submit-receipt",
  "reviewer-continue-continue-submit-1": "acp.review-v3.submit-receipt",
  "reviewer-run-review-assignment-show-1": "acp.review-v3.assignment",
  "reviewer-run-artifact-contract-show-1": "acp.review-v3.contract",
  "reviewer-run-artifact-show-2": "acp.review-v3.candidate",
  "reviewer-run-artifact-show-3": "acp.review-v3.material",
  "reviewer-run-artifact-show-4": "acp.review-v3.material",
  "reviewer-run-artifact-show-5": "acp.review-v3.material",
  "reviewer-run-artifact-show-6": "acp.review-v3.material",
  "reviewer-run-external-show-1": "acp.review-v3.material",
  "reviewer-run-external-show-2": "acp.review-v3.material",
  "reviewer-run-external-show-3": "acp.review-v3.material"
};

const comment = (item: Comment): ReviewPromptComment => {
  const id = item.commentId ?? item.id, location = item.anchor?.location ?? item.anchor?.target;
  return { ...(id ? { id } : {}), body: item.body, ...(item.severity ? { severity: item.severity } : {}), reason: false, ...(location ? { location } : {}) };
};
// Bodies end at their last line; the template supplies the line break before the next fact.
const text = (value: unknown) => value === undefined ? undefined : typeof value === "string" ? value.replace(/\n+$/, "") : JSON.stringify(value, null, 2);
const reference = (ref: { kind: string; id: string }) => `${ref.kind}:${ref.id}`;
const destination = (business: { destination: Destination } | undefined) => business
  ? `${business.destination.storeId}/${business.destination.dataId} (${business.destination.modelRef}, ${business.destination.operation})` : undefined;

function artifact(item: Artifact, id?: string): ReviewerArtifactPromptModel {
  const content = text(item.value), business = destination(item.business), value = text(item.business?.value);
  return {
    ...(id ? { id } : {}), name: item.name, ...(item.format ? { format: item.format.name } : {}),
    ...(item.contentType ? { contentType: item.contentType } : {}), ...(item.fileName ? { fileName: item.fileName } : {}),
    ...(content !== undefined ? { content } : {}), dependencies: (item.dependencies ?? []).map(reference),
    ...(business ? { business } : {}), ...(value !== undefined ? { businessValue: value } : {})
  };
}

type Data = Record<string, any>;
type RuleNode = { asserts?: EffectiveRuleDisplayEntry[]; suggests?: EffectiveRuleDisplayEntry[]; sections?: EffectiveRuleDisplaySection[] };

/** Flattens displayed rule trees into lines: references and sections head their nested rules. */
function ruleLines(entries: EffectiveRuleDisplayEntry[], suggest = false, depth = 0, lines: ReviewerRuleLine[] = []): ReviewerRuleLine[] {
  for (const entry of entries) {
    if (typeof entry === "string") { lines.push({ indent: "  ".repeat(depth), kind: suggest ? "suggest" : "rule", text: entry }); continue; }
    lines.push({ indent: "  ".repeat(depth), kind: "reference", text: entry.reference });
    nodeLines(entry, depth + 1, lines);
  }
  return lines;
}
function nodeLines(node: RuleNode, depth: number, lines: ReviewerRuleLine[]) {
  ruleLines(node.asserts ?? [], false, depth, lines);
  ruleLines(node.suggests ?? [], true, depth, lines);
  for (const section of node.sections ?? []) {
    lines.push({ indent: "  ".repeat(depth), kind: "section", text: section.name });
    for (const define of section.defines ?? []) lines.push({ indent: "  ".repeat(depth + 1), kind: "define", text: define });
    nodeLines(section, depth + 1, lines);
  }
}
const isTree = (value: unknown): value is EffectiveRuleTree => Boolean(value) && typeof value === "object"
  && ["asserts", "suggests"].includes((value as Data).channel) && Array.isArray((value as Data).entries) && Array.isArray((value as Data).sections);

/**
 * graph contracts carry the Artifact model and Artifact-level rules as JSON strings in action.details;
 * the text reads them as the model line and Artifact rules, other details stay notes.
 */
function contract(data: Data): ReviewerContractPromptModel {
  const notes: string[] = [], artifactRules: ReviewerRuleLine[] = [];
  let model: ReviewerContractPromptModel["model"];
  for (const detail of data.action.details as string[]) {
    let parsed: unknown;
    try { parsed = JSON.parse(detail); } catch { notes.push(detail); continue; }
    const record = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Data : undefined;
    if (record && typeof record.definedBy === "string") {
      const definition = typeof record.definition === "string" && record.definition.trim() !== "{}" ? record.definition : undefined;
      model = { definedBy: record.definedBy, ...(typeof record.ref === "string" ? { reference: record.ref } : {}), ...(definition ? { definition } : {}) };
    } else if (record && ["artifactAsserts", "artifactSuggests"].some(key => key in record)
      && Object.values(record).every(value => value === undefined || isTree(value))) {
      for (const tree of [record.artifactAsserts, record.artifactSuggests]) if (tree) ruleLines(toEffectiveRuleDisplayEntries(tree), tree.channel === "suggests", 0, artifactRules);
    } else notes.push(detail);
  }
  const target = data.artifact.modelTarget;
  return {
    ...(data.procedure.name ? { procedure: data.procedure.name } : {}), procedureRules: ruleLines(data.procedure.asserts),
    instruction: data.action.instruction, asserts: ruleLines(data.action.asserts), suggests: ruleLines(data.action.suggests),
    notes, ...(model ? { model } : {}),
    artifact: {
      name: data.artifact.name, ...(data.artifact.type ? { type: data.artifact.type } : {}),
      ...(data.artifact.format ? { format: data.artifact.format.name } : {}), final: data.artifact.final === true,
      ...(data.artifact.review ? { review: data.artifact.review } : {}),
      ...(target ? { target: `${target.storeId}${target.dataId ? `/${target.dataId}` : ""} (${target.modelRef})` } : {})
    },
    artifactRules, ...(data.artifact.schema !== undefined ? { schema: JSON.stringify(data.artifact.schema, null, 2) } : {})
  };
}
function model(receiptId: string, template: PromptTemplateId, data: Data, action?: ReviewPromptAction): PromptInputMap[PromptTemplateId] {
  if (template === "acp.review-v3.assignment") return {
    protocol: data.protocol, status: data.status, binding: data.binding, slots: data.slots, permissions: data.permissions,
    ...(data.artifactId ? { candidateId: data.artifactId } : {}),
    materials: (data.references ?? []).map((ref: Data) => ({
      kind: ref.kind, id: ref.id, ...(ref.confirmation ? { confirmation: ref.confirmation } : {}),
      ...(ref.source ? { source: ref.source } : {}), via: ref.viaArtifactIds ?? [],
      ...(ref.artifactId ? { artifactId: ref.artifactId } : {}), ...(ref.roundId ? { roundId: ref.roundId } : {}),
      ...(ref.stepId ? { stepId: ref.stepId } : {}), ...(ref.readCommand ? { readCommand: ref.readCommand } : {})
    })),
    memory: { project: data.memoryReads.project, ...(data.memoryReads.frozen ? { frozen: data.memoryReads.frozen } : {}) },
    ...(data.reviewProgress ? { progress: data.reviewProgress } : {}),
    comments: (data.comments ?? []).map(comment),
    ...(data.vote ? { vote: data.vote } : {}), ...(data.summary ? { summary: data.summary } : {})
  };
  if (template === "acp.review-v3.contract") return contract(data);
  if (template === "acp.review-v3.candidate") return {
    candidate: artifact(data.artifact, data.artifactId),
    premises: data.contextArtifacts.map((item: Data) => ({ ...artifact(item.artifact, item.artifactId), stepId: item.stepId })),
    externals: data.contextExternals.map((item: Data) => ({ id: item.externalId, source: item.source, via: item.viaArtifactIds })),
    confirmations: data.confirmations.map((item: Data) => ({
      id: item.id, artifactId: item.artifactId, status: item.status, ...(item.roundId ? { roundId: item.roundId } : {}),
      ...(item.actorId ? { actor: item.actorId } : {}), ...(item.kind ? { kind: item.kind } : {}),
      ...(item.vote ? { vote: { value: item.vote.value, ...(item.vote.summary ? { summary: item.vote.summary } : {}) } } : {}),
      comments: item.comments.map(comment)
    })),
    ...(data.revisionSummary ? { revision: {
      body: data.revisionSummary.body, digest: data.revisionSummary.digest, createdAt: data.revisionSummary.createdAt,
      ...(data.revisionSummary.previousSubmissionId ? { previous: data.revisionSummary.previousSubmissionId } : {})
    } } : {})
  };
  if (template === "acp.review-v3.material") {
    const business = destination(data.business);
    return {
      kind: receiptId.startsWith("reviewer-run-external-") ? "external" : "artifact",
      ...(data.runId ? { runId: data.runId } : {}), ...(data.id ? { id: data.id } : {}),
      ...(data.contentType ? { contentType: data.contentType } : {}), ...(data.source ? { source: data.source } : {}),
      via: data.viaArtifactIds ?? [], dependencies: (data.dependencies ?? []).map(reference),
      ...(data.out ? { out: data.out } : {}), ...(data.content !== undefined ? { content: text(data.content)! } : {}),
      truncated: data.truncated === true,
      ...(business ? { business } : {}),
      ...(data.business?.valuePreview !== undefined ? { businessValue: data.business.valuePreview, businessTruncated: data.business.valueTruncated === true } : {}),
      ...(action ? { action } : {})
    };
  }
  // The public receipt drops the operation name; the scenario itself says which edit was saved.
  const operation = template === "acp.review-v3.edit-receipt"
    ? receiptId.match(/-(report|update|comment-add|comment-update|comment-delete)-1$/)![1] : undefined;
  return reviewNodePromptModel(operation ? { ...data, operation } : data, action);
}

/** Dedicated text for a reviewer receipt, or undefined when the scenario keeps the generic field listing. */
export function reviewerReceiptPrompt(receiptId: string | undefined, data: Data, action?: ReviewPromptAction) {
  const template = receiptId ? scenes[receiptId] : undefined;
  return template ? { template, input: model(receiptId!, template, data, action) } : undefined;
}

export function hasReviewerReceiptText(receiptId: string) {
  return Object.hasOwn(scenes, receiptId);
}
