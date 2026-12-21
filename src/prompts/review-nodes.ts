import { renderPrompt } from "./renderer.js";
import type { ReviewNodePromptModel, ReviewNodePromptId, ReviewNodePromptNode, ReviewPromptComment, ReviewPromptAction } from "./models.js";
import type { PromptLocale } from "./locale.js";

type Rule = { rulePath: string; text: string };
type Comment = { commentId?: string; id?: string; body: string; severity?: string; anchor?: { location?: string; target?: string } };
type NodeView = {
  nodeId: string; name: string; kind?: string; reported: boolean; applicable?: boolean; requiresReport: boolean; complete: boolean;
  hasContent: boolean; isCurrent: boolean; source?: { path: string; memoryRef?: string }; defines?: string[]; path?: string[];
  asserts?: Rule[]; suggests?: Rule[]; ruleResults?: Array<{ rulePath: string; result: "not_satisfied" | "undetermined"; commentIds: string[] }>;
  reasonCommentId?: string; commentIds?: string[]; comments?: Comment[]; assertCount?: number; suggestCount?: number; children?: NodeView[];
};
type View = {
  progress?: { phase: string; processed: number; total: number }; node?: NodeView; nodes?: NodeView[]; tree?: NodeView; comments?: Comment[];
  guidance?: string; vote?: string | { value: string; summary?: string }; summary?: string;
  operation?: string; savedNodeId?: string; commentId?: string; savedCommentIds?: string[];
  keptRuleResult?: { rulePath: string; result: "not_satisfied" | "undetermined" }; reasonMissing?: boolean;
};

const commentId = (comment: Comment) => comment.commentId ?? comment.id;

function promptComment(comment: Comment, node?: NodeView): ReviewPromptComment {
  const id = commentId(comment);
  const rule = id ? node?.ruleResults?.find(result => result.commentIds.includes(id)) : undefined;
  const location = comment.anchor?.location ?? comment.anchor?.target;
  return {
    ...(id ? { id } : {}), body: comment.body, ...(comment.severity ? { severity: comment.severity } : {}),
    ...(rule ? { rulePath: rule.rulePath, result: rule.result } : {}),
    // Only a node that is reported can be not applicable; a comment on a grouping node is a plain comment.
    reason: Boolean(id && node?.requiresReport && id === node.reasonCommentId), ...(location ? { location } : {})
  };
}

/** One node as the reader sees it: position, rules to check and what has been recorded, without internal flags. */
function promptNode(node: NodeView, pool: readonly Comment[], depth = 0): ReviewNodePromptNode {
  const ids = node.commentIds ?? node.comments?.map(commentId).filter((id): id is string => Boolean(id)) ?? [];
  const comments = node.comments ?? ids.map(id => pool.find(comment => commentId(comment) === id)).filter((c): c is Comment => Boolean(c));
  const results = new Map((node.ruleResults ?? []).map(result => [result.rulePath, result.result]));
  const rules = (list: Rule[] | undefined) => (list ?? []).map(rule => ({ ...rule, ...(results.has(rule.rulePath) ? { result: results.get(rule.rulePath)! } : {}) }));
  // The tree root is the review itself and the last entry is the node; the position names the parents between them.
  const path = node.path && node.path.length > 2 ? node.path.slice(1, -1).join(" › ") : undefined;
  return {
    id: node.nodeId, name: node.name, ...(path ? { path } : {}), depth,
    open: node.kind === "open_review", current: node.isCurrent, needsReport: node.requiresReport,
    state: !node.reported ? node.hasContent ? "draft" : "pending" : node.applicable === false ? "not_applicable" : "reported",
    incomplete: node.reported && !node.complete,
    // Only a Memory reference helps the reader; a Procedure position is already part of every rulePath.
    ...(node.source?.memoryRef ? { source: node.source.memoryRef } : {}),
    defines: node.defines ?? [], asserts: rules(node.asserts), suggests: rules(node.suggests),
    ruleCount: (node.asserts?.length ?? node.assertCount ?? 0) + (node.suggests?.length ?? node.suggestCount ?? 0),
    // A tree projection lists comment IDs without bodies, so the count comes from the IDs.
    commentCount: Math.max(ids.length, comments.length),
    comments: comments.map(comment => promptComment(comment, node))
  };
}

/**
 * Readable model of a review node view or of its public CLI projection. Both carry the same facts; the
 * projection only omits empty lists and comment IDs that repeat the listed comments.
 */
export function reviewNodePromptModel(value: unknown, action?: ReviewPromptAction): ReviewNodePromptModel {
  const view = value as View;
  const pool = view.comments ?? [];
  // show --all lists every node in tree order; its first entry is the root, which only groups the review and is
  // left out unless a comment was added to it, so the reader still sees every recorded comment.
  const isEmptyRoot = (node: NodeView, index: number) => index === 0 && !node.requiresReport && !node.kind && !node.hasContent;
  const nodes = (view.nodes ?? []).filter((node, index) => !isEmptyRoot(node, index)).map(node => promptNode(node, pool));
  const tree: ReviewNodePromptNode[] = [];
  const visit = (node: NodeView, depth: number) => { tree.push(promptNode(node, pool, depth)); for (const child of node.children ?? []) visit(child, depth + 1); };
  // The root only groups the review; its children are the first level the reader acts on.
  for (const child of view.tree?.children ?? []) visit(child, 0);
  const listed = new Set(nodes.flatMap(node => node.comments.map(comment => comment.id)));
  const vote = typeof view.vote === "string" ? { value: view.vote } : view.vote;
  const saved = view.operation ? {
    operation: view.operation, ...(view.savedNodeId ? { nodeId: view.savedNodeId } : {}),
    ...(view.commentId ? { commentId: view.commentId } : {}), commentIds: view.savedCommentIds ?? [],
    ...(view.keptRuleResult ? { keptRule: view.keptRuleResult } : {}), ...(view.reasonMissing ? { reasonMissing: true } : {})
  } : undefined;
  return {
    open: view.node?.kind === "open_review", hasNode: Boolean(view.node),
    ...(view.progress ? { progress: view.progress } : {}),
    ...(view.node ? { node: promptNode(view.node, pool) } : {}),
    nodes, tree, hasIncomplete: nodes.some(node => node.incomplete),
    comments: pool.filter(comment => !listed.has(commentId(comment))).map(comment => promptComment(comment)),
    ...(view.guidance ? { guidance: view.guidance } : {}),
    ...(vote ? { vote: { value: vote.value, ...(vote.summary ? { summary: vote.summary } : {}) } } : {}),
    ...(view.summary ? { summary: view.summary } : {}),
    ...(saved ? { saved } : {}),
    ...(action ? { action } : {})
  };
}

export function renderReviewNodeOutput(operation: string, value: unknown, locale: PromptLocale) {
  const view = value as { node?: unknown };
  const name = operation === "submit" ? "submit-receipt" : operation === "list" ? "list" : operation === "show-all" ? "results" : ["show", "report"].includes(operation) ? view.node ? "node" : "summary" : "edit-receipt";
  return renderPrompt(`acp.review-v3.${name}` as ReviewNodePromptId, locale, reviewNodePromptModel(value));
}
