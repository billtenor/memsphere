import { createBuiltInArtifactValidatorRegistry, type ArtifactValidatorRegistration, type CompiledArtifactContract } from "../artifact-validation.js";
import type { ArtifactControlPlane } from "../control-plane/index.js";
import type { DefinitionPart, MemoryRefNode, RepeatNode, SchemaNode, StaticSchemaField } from "../memory/ast.js";
import { flattenEffectiveRules } from "../memory/rules.js";
import { inheritSchemaFormat, resolveSchemaContract } from "../memory/schema.js";
import type { RunSchemaNode, RunStep, SchemaConstraintSource, SchemaStepContext } from "../procedure-steps/types.js";

/** Schema writing step compilation shared by flow and graph; the validator registry is the single shared instance. */

export const artifactValidatorRegistry = createBuiltInArtifactValidatorRegistry();

export function registerArtifactValidator(registration: ArtifactValidatorRegistration): void {
  artifactValidatorRegistry.register(registration);
}

export function assertSchemaNode(value: SchemaNode | MemoryRefNode, path: string): SchemaNode {
  if (value.tag === "!schema") return value;
  throw new Error(`unresolved Memory reference at ${path}: ${value.target}`);
}

export function compileSchemaSteps(
  schema: SchemaNode,
  rootName: string,
  parentContract: CompiledArtifactContract,
  controlPlane?: ArtifactControlPlane
): RunStep[] {
  const steps: RunStep[] = [];
  walkSchema(schema, rootName, steps, parentContract, controlPlane, rootName, []);
  return steps;
}

function schemaStepContract(
  schema: SchemaNode,
  parent: CompiledArtifactContract,
  name: string
): CompiledArtifactContract {
  const resolved = resolveSchemaContract(schema, parent.format);
  return {
    name,
    type: resolved.type,
    format: structuredClone(resolved.format),
    final: false
  };
}

function walkSchema(
  node: SchemaNode,
  path: string,
  steps: RunStep[],
  parentContract: CompiledArtifactContract,
  controlPlane: ArtifactControlPlane | undefined,
  rootName: string,
  ancestors: SchemaConstraintSource[]
): void {
  const contract = schemaStepContract(node, parentContract, path);
  const sources = [...ancestors, schemaConstraintSource(node, path, contract)];
  steps.push(compileSchemaValueStep({
    id: `schema:${path}`,
    instruction: `Write ${path}`,
    artifact: path,
    contract,
    controlPlane,
    details: definitionDetails(node.defines),
    schemaContext: { rootName, path, sources },
    optional: node.optional === true
  }));

  if (!(contract.type === "object" && contract.format.name === "markdown" && contract.format.options.layout === "outline")) {
    return;
  }

  for (const [fieldIndex, child] of (node.fields ?? []).entries()) {
    if (typeof child === "string") {
      const childPath = `${path}.${child}`;
      steps.push(compileStringSchemaStep(
        childPath,
        contract,
        controlPlane,
        stringSchemaStepContext(rootName, childPath, contract, sources)
      ));
      continue;
    }
    if (child.tag === "!repeat") {
      steps.push(compileRepeatStep(child, path, fieldIndex, controlPlane, {
        rootName,
        path: `${path}.fields[${fieldIndex + 1}].repeat`,
        sources
      }));
      continue;
    }
    const childSchema = assertSchemaNode(child, `${path}.fields[${fieldIndex}]`);
    walkSchema(childSchema, `${path}.${childSchema.names[0]}`, steps, contract, controlPlane, rootName, sources);
  }
}

function compileStringSchemaStep(
  path: string,
  parent: CompiledArtifactContract,
  controlPlane?: ArtifactControlPlane,
  schemaContext?: SchemaStepContext
): RunStep {
  return compileSchemaValueStep({
    id: `schema:${path}`,
    instruction: `Write ${path}`,
    artifact: path,
    controlPlane,
    contract: {
      name: path,
      type: "string",
      format: inheritSchemaFormat(parent.format, "string"),
      final: false
    },
    schemaContext
  });
}

function compileSchemaValueStep(input: {
  id: string;
  instruction: string;
  artifact: string;
  contract: CompiledArtifactContract;
  details?: string[];
  schemaContext?: SchemaStepContext;
  controlPlane?: ArtifactControlPlane;
  optional?: boolean;
}): RunStep {
  const contract = input.contract;
  return {
    id: input.id,
    instruction: input.instruction,
    actor: "agent",
    artifact: input.artifact,
    type: contract.type,
    format: contract.format,
    validationPlan: artifactValidatorRegistry.resolvePlan(contract),
    details: input.details,
    schemaContext: input.schemaContext ? structuredClone(input.schemaContext) : undefined,
    controlPlane: input.controlPlane ? structuredClone(input.controlPlane) : undefined,
    optional: input.optional || undefined
  };
}

function compileRepeatStep(
  node: RepeatNode,
  parentPath: string,
  fieldIndex: number,
  controlPlane?: ArtifactControlPlane,
  schemaContext?: SchemaStepContext
): RunStep {
  const min = node.limit?.min ?? 0;
  const max = node.limit?.max;
  return {
    id: `schema:${parentPath}.fields[${fieldIndex + 1}].repeat`,
    kind: "repeat",
    instruction: `Choose how many times to repeat the field group in ${parentPath}`,
    actor: "agent",
    details: [
      `min: ${min}`,
      `max: ${max === undefined ? "unbounded" : max}`,
      `body fields: ${node.body.length}`
    ],
    schemaContext: schemaContext ? structuredClone(schemaContext) : undefined,
    controlPlane: controlPlane ? structuredClone(controlPlane) : undefined,
    repeat: {
      parentPath,
      fieldIndex,
      body: JSON.parse(JSON.stringify(node.body)) as StaticSchemaField[],
      min,
      max
    }
  };
}

export function compileRepeatBody(
  repeat: NonNullable<RunStep["repeat"]>,
  count: number,
  controlPlane?: ArtifactControlPlane,
  schemaContext?: SchemaStepContext
): RunStep[] {
  const steps: RunStep[] = [];
  for (let iteration = 1; iteration <= count; iteration += 1) {
    for (const child of repeat.body) {
      if (typeof child === "string") {
        const childPath = `${repeat.parentPath}.${child}[${iteration}]`;
        const parentContract = {
          name: repeat.parentPath,
          type: "object",
          format: { name: "markdown", options: { layout: "outline" } },
          final: false
        } satisfies CompiledArtifactContract;
        steps.push(compileStringSchemaStep(
          childPath,
          parentContract,
          controlPlane,
          stringSchemaStepContext(
            schemaContext?.rootName ?? repeat.parentPath,
            childPath,
            parentContract,
            schemaContext?.sources ?? []
          )
        ));
      } else {
        const childSchema = assertSchemaNode(child, `${repeat.parentPath}.repeat[${iteration}]`);
        walkSchema(childSchema, `${repeat.parentPath}.${childSchema.names[0]}[${iteration}]`, steps, {
          name: repeat.parentPath,
          type: "object",
          format: { name: "markdown", options: { layout: "outline" } },
          final: false
        }, controlPlane, schemaContext?.rootName ?? repeat.parentPath, schemaContext?.sources ?? []);
      }
    }
  }
  return steps;
}

function schemaConstraintSource(
  node: SchemaNode,
  path: string,
  contract: CompiledArtifactContract
): SchemaConstraintSource {
  const defines = definitionDetails(node.defines);
  const frozen = node as RunSchemaNode;
  const asserts = frozen.assertTree
    ? flattenEffectiveRules(frozen.assertTree).map((rule) => rule.text)
    : undefined;
  const suggests = frozen.suggestTree
    ? flattenEffectiveRules(frozen.suggestTree).map((rule) => rule.text)
    : undefined;
  return {
    path,
    reviewSource: frozen.reviewSource,
    type: contract.type,
    format: structuredClone(contract.format),
    defines: defines.length ? defines : undefined,
    asserts,
    suggests,
    assertTree: frozen.assertTree ? structuredClone(frozen.assertTree) : undefined,
    suggestTree: frozen.suggestTree ? structuredClone(frozen.suggestTree) : undefined
  };
}

function stringSchemaStepContext(
  rootName: string,
  path: string,
  parent: CompiledArtifactContract,
  ancestors: SchemaConstraintSource[]
): SchemaStepContext {
  return {
    rootName,
    path,
    sources: [...ancestors, {
      path,
      type: "string",
      format: inheritSchemaFormat(parent.format, "string")
    }]
  };
}

function definitionDetails(defines: DefinitionPart[]): string[] {
  return defines.map((definition) => `defines: ${definition}`);
}
