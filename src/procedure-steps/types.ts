import type { ArtifactValidationPlan } from "../artifact-validation.js";
import type { ArtifactControlPlane } from "../control-plane/index.js";
import type { ArtifactFormatSpec, SchemaNode, StaticSchemaField, StepActor } from "../memory/ast.js";
import type { EffectiveRuleTree } from "../memory/rules.js";
import type { ReviewSource } from "../review-nodes.js";

/**
 * Compiled Procedure step types shared by the flow executor, graph Schema writing and Review preflight.
 * They live outside src/run so graph and migration code can use them without loading the flow runtime.
 */

export type SchemaConstraintSource = {
  path: string;
  reviewSource?: ReviewSource;
  type: string;
  format: ArtifactFormatSpec;
  defines?: string[];
  asserts?: string[];
  suggests?: string[];
  /** Frozen authority; asserts/suggests above are derived render caches. */
  assertTree?: EffectiveRuleTree;
  suggestTree?: EffectiveRuleTree;
};

export type SchemaStepContext = {
  rootName: string;
  path: string;
  sources: SchemaConstraintSource[];
};

export type RunStep = {
  store?: string;
  model?: string;
  stepExecutionId?: string;
  modelDataId?: string;
  id: string;
  kind?: "action" | "branch" | "loop" | "call" | "repeat";
  instruction: string;
  actor?: StepActor;
  artifact?: string;
  type?: string;
  format?: ArtifactFormatSpec;
  schema?: RunSchemaContract;
  /** Graph review projection only: the Action's frozen Schema contract, as `run artifact contract show` returns it. */
  frozenSchema?: unknown;
  validationPlan?: ArtifactValidationPlan;
  final?: boolean;
  reviewSlots?: string[];
  reviewPolicy?: string;
  optional?: boolean;
  asserts?: string[];
  suggests?: string[];
  /** Frozen authorities; asserts/suggests are derived render caches. */
  assertTree?: EffectiveRuleTree;
  suggestTree?: EffectiveRuleTree;
  details?: string[];
  schemaContext?: SchemaStepContext;
  controlPlane?: ArtifactControlPlane;
  target?: string;
  branches?: {
    truthy: RunStep[];
    falsy: RunStep[];
  };
  loop?: {
    body: RunStep[];
  };
  repeat?: {
    parentPath: string;
    fieldIndex: number;
    body: StaticSchemaField[];
    min: number;
    max?: number;
  };
};

export type RunSchemaContract =
  | { kind: "external"; name: string; node?: RunSchemaNode }
  | { kind: "inline"; id: string; node: RunSchemaNode };

export type RunSchemaNode = SchemaNode & {
  reviewSource?: ReviewSource;
  assertTree?: EffectiveRuleTree;
  suggestTree?: EffectiveRuleTree;
};

export type RunProcedureTemplate = {
  memoryName: string;
  defines?: string[];
  asserts?: string[];
  /** Frozen authority; asserts is derived from this tree. */
  assertTree?: EffectiveRuleTree;
  steps: RunStep[];
};

export type RunReviewPreflight = {
  reviews: Array<{
    scope: string;
    artifact: string;
    slots: string[];
    policies: string[];
  }>;
  slots: Array<{
    key: string;
    procedure: string;
    name: string;
  }>;
  actors: Array<{
    id: string;
    name: string;
    kind: "human" | "agent" | "runner";
    permissions: string[];
    /** Graph Runs only, Agent participants only: the Project default, or `unsupported` for a Provider without continuity. */
    contextContinuity?: "round" | "review" | "run" | "unsupported";
  }>;
  example: {
    reviews: Record<string, { policy: string }>;
    slots: Record<string, { actors: string[] } | { skip: true }>;
  };
};
