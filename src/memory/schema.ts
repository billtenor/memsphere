import { z } from "zod";
import { graphProcedureSchema } from "./graph-schema.js";
import type { MemoryKind } from "./kinds.js";
import {
  builtInArtifactFormats,
  builtInArtifactTypes,
  type ArtifactFormatSpec,
  type ConceptNode,
  type ConceptMemory,
  type DefinitionPart,
  type MemoryRefNode,
  type MemoryEntity,
  type ProcedureMemory,
  type ProcedureNode,
  type RepeatNode,
  type RulePart,
  type SchemaField,
  type SchemaMemory,
  type SchemaNode,
  type StaticSchemaField,
  type StatementMemory,
  type StatementNode
} from "./ast.js";
import {
  assertMemorySyntaxIdentifier,
  controlPlaneMemorySyntax,
  graphMemorySyntax,
  graphStoreMemorySyntax,
  firstStableMemorySyntax,
  MemorySyntaxRegistry,
  type MemorySyntaxVersion
} from "./syntax.js";
import {
  canonicalMemoryNameIssue,
  memoryAliasIssue,
  parseLogicalMemoryReference
} from "./logical-reference.js";

const nonEmptyString = z.string().min(1);
const canonicalMemoryNameSchema = z.string().superRefine((value, context) => {
  const issue = canonicalMemoryNameIssue(value);
  if (issue) context.addIssue({ code: z.ZodIssueCode.custom, message: issue });
});
const namesSchema = z.array(nonEmptyString).superRefine((names, context) => {
  const seen = new Map<string, number>();
  for (const [index, name] of names.entries()) {
    const previous = seen.get(name);
    if (previous !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index],
        message: `Memory names must be unique; first used at names[${previous}]`
      });
      continue;
    }
    seen.set(name, index);
  }
}).default([]);

function normalizeNameShorthand(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const source = value as Record<string, unknown>;
  if (!("name" in source) || "names" in source) return value;
  const normalized: Record<string, unknown> = { ...source, names: [source.name] };
  delete normalized.name;
  return normalized;
}

const memorySyntaxValueSchema = z.string().superRefine((value, context) => {
  try {
    assertMemorySyntaxIdentifier(value);
  } catch (error) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: error instanceof Error ? error.message : String(error)
    });
  }
});

function withRootSyntax<T extends { tag: string }>(
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): z.ZodType<T & { syntax: MemorySyntaxVersion }, z.ZodTypeDef, unknown> {
  return z.unknown().transform((value, context) => {
    const source = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : value;
    const syntaxInput = source && typeof source === "object" && !Array.isArray(source)
      ? (source as Record<string, unknown>).syntax
      : undefined;
    const nodeInput = source && typeof source === "object" && !Array.isArray(source)
      ? Object.fromEntries(Object.entries(source).filter(([key]) => key !== "syntax"))
      : source;
    const syntax = memorySyntaxValueSchema.safeParse(syntaxInput);
    const node = schema.safeParse(nodeInput);

    if (!syntax.success) {
      for (const issue of syntax.error.issues) context.addIssue({ ...issue, path: ["syntax", ...issue.path] });
    }
    if (!node.success) {
      for (const issue of node.error.issues) context.addIssue(issue);
    }
    if (!syntax.success || !node.success) return z.NEVER;

    const { tag, ...fields } = node.data;
    return { tag, syntax: syntax.data, ...fields } as T & { syntax: MemorySyntaxVersion };
  });
}

let definitionPartSchema: z.ZodType<DefinitionPart, z.ZodTypeDef, unknown>;
let rulePartSchema: z.ZodType<RulePart, z.ZodTypeDef, unknown>;
let staticSchemaFieldSchema: z.ZodType<StaticSchemaField, z.ZodTypeDef, unknown>;
let schemaFieldSchema: z.ZodType<SchemaField, z.ZodTypeDef, unknown>;

const definesSchema = z.array(nonEmptyString).default([]);

const logicalMemoryReferenceSchema = nonEmptyString.superRefine((value, context) => {
  if (!parseLogicalMemoryReference(value)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Memory reference target must use <kind>/<lowercase-kebab-case-canonical-name>"
    });
  }
});

const memoryRefNodeSchema: z.ZodType<MemoryRefNode, z.ZodTypeDef, unknown> = z.object({
  tag: z.literal("!ref"),
  target: logicalMemoryReferenceSchema
}).strict();

rulePartSchema = z.union([nonEmptyString, memoryRefNodeSchema]);

const formatInputSchema = z.union([
  nonEmptyString.transform((name) => ({ name, options: {} })),
  z.object({ name: nonEmptyString }).catchall(z.unknown()).transform((value) => {
    const { name, ...options } = value;
    return { name, options };
  })
]);

const schemaFormatInputSchema = z.preprocess(value => {
  // A layout alone constrains Markdown presentation; the payload still owns its MIME.
  if (value && typeof value === "object" && !Array.isArray(value) && !("name" in value) && "layout" in value) {
    return { ...value, name: "markdown" };
  }
  return value;
}, formatInputSchema.optional());

const statementNodeSchema: z.ZodType<StatementNode, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.preprocess(normalizeNameShorthand, z.object({
    tag: z.literal("!statement"),
    names: namesSchema,
    defines: definesSchema,
    asserts: z.array(rulePartSchema).min(1).optional(),
    suggests: z.array(rulePartSchema).min(1).optional(),
    sections: z.array(statementNodeSchema).min(1).optional()
  }).strict().superRefine((node, context) => {
    if (!node.asserts?.length && !node.suggests?.length && !node.sections?.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Statement must define asserts, suggests, or sections"
      });
    }

    const sectionNames = new Map<string, number>();
    for (const [index, section] of (node.sections ?? []).entries()) {
      const canonicalName = section.names[0]?.trim();
      if (!canonicalName) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sections", index, "names"],
          message: "Statement section must have a non-empty names list"
        });
        continue;
      }

      const previousIndex = sectionNames.get(canonicalName);
      if (previousIndex !== undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["sections", index, "names", 0],
          message: `Statement section canonical name must be unique among siblings; first used at sections[${previousIndex}]`
        });
        continue;
      }
      sectionNames.set(canonicalName, index);
    }
  }))
);

const schemaNodeSchema: z.ZodType<SchemaNode, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.preprocess(normalizeNameShorthand, z.object({
    tag: z.literal("!schema"),
    names: namesSchema,
    defines: definesSchema,
    asserts: z.array(rulePartSchema).optional(),
    suggests: z.array(rulePartSchema).min(1).optional(),
    optional: z.boolean().optional(),
    type: nonEmptyString.optional(),
    format: schemaFormatInputSchema,
    fields: z.lazy(() => z.array(schemaFieldSchema)).optional(),
    item: z.lazy(() => z.union([schemaNodeSchema, memoryRefNodeSchema])).optional(),
    items: z.array(z.lazy(() => z.union([schemaNodeSchema, memoryRefNodeSchema]))).min(2).optional()
  }).strict().superRefine((node, context) => {
    if (
      node.names.length === 0 &&
      node.defines.length === 0 &&
      (node.asserts?.length ?? 0) === 0 &&
      (node.suggests?.length ?? 0) === 0 &&
      node.type === undefined &&
      node.format === undefined &&
      (node.fields?.length ?? 0) === 0 &&
      node.item === undefined &&
      (node.items?.length ?? 0) === 0
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "anonymous Schema must define defines, asserts, suggests, type, format, fields, item, or items"
      });
    }
    validateSchemaLocalContract(node, context);
  }))
);

definitionPartSchema = nonEmptyString;

staticSchemaFieldSchema = z.lazy(() => z.union([
  nonEmptyString,
  memoryRefNodeSchema,
  schemaNodeSchema.superRefine((field, context) => {
    if (field.names.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["names"],
        message: "Schema used in fields must have a non-empty names list"
      });
    }
  })
]));

const repeatLimitSchema = z.object({
  min: z.number().int().nonnegative().optional(),
  max: z.number().int().nonnegative().optional()
}).strict().superRefine((limit, context) => {
  if (limit.min === undefined && limit.max === undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Repeat limit must define min or max"
    });
  }
  if (limit.min !== undefined && limit.max !== undefined && limit.min > limit.max) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["max"],
      message: "Repeat limit max must be greater than or equal to min"
    });
  }
});

function schemaContainsRepeat(node: SchemaNode): boolean {
  return (node.fields ?? []).some((field) =>
    typeof field === "object" && (
      field.tag === "!repeat" || (field.tag === "!schema" && schemaContainsRepeat(field))
    )
  ) || (node.item?.tag === "!schema" && schemaContainsRepeat(node.item)) ||
    (node.items ?? []).some((item) => item.tag === "!schema" && schemaContainsRepeat(item));
}

export function inferSchemaType(node: SchemaNode): string {
  return node.type ?? (node.fields !== undefined ? "object" : "string");
}

export function inheritSchemaFormat(parent: ArtifactFormatSpec, type: string): ArtifactFormatSpec {
  const options = { ...parent.options };
  if (parent.name === "markdown") {
    const layout = options.layout;
    const compatibleLayout =
      (layout === "outline" && type === "object") ||
      (layout === "table" && type === "array");
    if (!compatibleLayout) delete options.layout;
  }
  return {
    name: parent.name,
    options
  };
}

export function resolveSchemaContract(
  node: SchemaNode,
  parentFormat: ArtifactFormatSpec
): { type: string; format: ArtifactFormatSpec } {
  const type = inferSchemaType(node);
  return {
    type,
    format: node.format ?? inheritSchemaFormat(parentFormat, type)
  };
}

function validateSchemaLocalContract(node: SchemaNode, context: z.RefinementCtx): void {
  const type = inferSchemaType(node);
  const formatName = node.format?.name;
  const layout = node.format?.options.layout;
  const knownType = builtInArtifactTypes.includes(type as (typeof builtInArtifactTypes)[number]);
  const knownFormat = formatName !== undefined && builtInArtifactFormats.includes(formatName as (typeof builtInArtifactFormats)[number]);

  if (formatName !== undefined && knownFormat && formatName !== "markdown" && layout !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["format", "layout"],
      message: "layout is only allowed for markdown Schema format"
    });
  }
  if (knownFormat && formatName === "markdown" && layout !== undefined && layout !== "outline" && layout !== "table") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["format", "layout"],
      message: "markdown layout must be outline or table"
    });
  }

  if (knownType && knownFormat && formatName !== undefined) {
    const validCombination =
      (["boolean", "number", "string"].includes(type) && formatName === "plain") ||
      (["boolean", "number", "string"].includes(type) && formatName === "markdown" && layout === undefined) ||
      (["boolean", "number", "string", "object", "array"].includes(type) && ["json", "yaml"].includes(formatName)) ||
      (type === "object" && formatName === "markdown" && layout === "outline") ||
      (type === "array" && formatName === "markdown" && layout === "table");
    if (!validCombination) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: formatName === "markdown" ? ["format", "layout"] : ["format"],
        message: formatName === "markdown" && type === "object"
          ? "object markdown Schema requires layout: outline"
          : formatName === "markdown" && type === "array"
            ? "array markdown Schema requires layout: table"
            : `Schema type ${type} does not support format ${formatName}`
      });
    }
  }

  if (["boolean", "number", "string", "array"].includes(type) && node.fields !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["fields"],
      message: `Schema type ${type} does not support fields`
    });
  }

  if (node.item !== undefined && node.items !== undefined) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["items"],
      message: "Schema item and items are mutually exclusive"
    });
  }

  if ((node.item !== undefined || node.items !== undefined) && node.type !== "array") {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [node.item !== undefined ? "item" : "items"],
      message: "Schema item and items require an explicit type: array"
    });
  }

  if (node.item?.tag === "!schema" && schemaContainsRepeat(node.item)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["item"],
      message: "Schema Repeat is not allowed under array item"
    });
  }
  for (const [index, item] of (node.items ?? []).entries()) {
    if (item.tag !== "!schema" || !schemaContainsRepeat(item)) continue;
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["items", index],
      message: "Schema Repeat is not allowed under array items"
    });
  }

  if (
    schemaContainsRepeat(node) &&
    (type !== "object" || (node.format !== undefined && !(formatName === "markdown" && layout === "outline")))
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["fields"],
      message: "Schema Repeat requires object + markdown + layout: outline"
    });
  }
}

const repeatBodyFieldSchema = z.lazy(() => staticSchemaFieldSchema.superRefine((field, context) => {
  if (typeof field === "object" && field.tag === "!schema" && schemaContainsRepeat(field)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Repeat body must not contain a nested Repeat"
    });
  }
}));

const repeatNodeSchema: z.ZodType<RepeatNode, z.ZodTypeDef, unknown> = z.object({
  tag: z.literal("!repeat"),
  limit: repeatLimitSchema.optional(),
  body: z.array(repeatBodyFieldSchema).min(1)
}).strict();

schemaFieldSchema = z.lazy(() => z.union([staticSchemaFieldSchema, repeatNodeSchema]));

function requireTopLevelName<T extends { names: string[] }>(schema: z.ZodType<T, z.ZodTypeDef, unknown>): z.ZodType<T, z.ZodTypeDef, unknown> {
  return schema.superRefine((node, context) => {
    if (node.names.length === 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["names"],
        message: "top-level memory must have a non-empty names list"
      });
      return;
    }
    const canonicalIssue = canonicalMemoryNameIssue(node.names[0]);
    if (canonicalIssue) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["names", 0],
        message: canonicalIssue
      });
    }
    for (const [index, alias] of node.names.entries()) {
      if (index === 0) continue;
      const aliasIssue = memoryAliasIssue(alias);
      if (!aliasIssue) continue;
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["names", index],
        message: aliasIssue
      });
    }
  });
}

const conceptNodeSchema: z.ZodType<ConceptNode, z.ZodTypeDef, unknown> = requireTopLevelName(
  z.preprocess(normalizeNameShorthand, z.object({
    tag: z.literal("!concept"),
    names: namesSchema,
    defines: definesSchema,
    extends: z.array(canonicalMemoryNameSchema).default([]).optional()
  }).strict())
);

export const conceptMemorySchema: z.ZodType<ConceptMemory, z.ZodTypeDef, unknown> = withRootSyntax(conceptNodeSchema);
export const statementMemorySchema: z.ZodType<StatementMemory, z.ZodTypeDef, unknown> = withRootSyntax(requireTopLevelName(statementNodeSchema));
export const schemaMemorySchema: z.ZodType<SchemaMemory, z.ZodTypeDef, unknown> = withRootSyntax(requireTopLevelName(schemaNodeSchema));

const graphNodeSchema = (allowStore: boolean) => graphProcedureSchema({ names: namesSchema, rule: rulePartSchema, normalize: normalizeNameShorthand, allowStore });
const rejectRetiredFlowSchema: z.ZodType<ProcedureNode, z.ZodTypeDef, unknown> = z.unknown().superRefine((_value, context) => {
  // parseMemoryEntity rejects every flow Procedure first; this schema only guards direct schema use.
  context.addIssue({ code: z.ZodIssueCode.custom, message: "Procedure must declare mode: graph", fatal: true });
}) as z.ZodType<ProcedureNode, z.ZodTypeDef, unknown>;
const legacyProcedureMemorySchema = withRootSyntax(rejectRetiredFlowSchema);
export const procedureMemorySchema: z.ZodType<ProcedureMemory, z.ZodTypeDef, unknown> = withRootSyntax(requireTopLevelName(graphNodeSchema(false)));
const graphStoreProcedureMemorySchema = withRootSyntax(requireTopLevelName(graphNodeSchema(true)));

export {
  definitionPartSchema,
  memoryRefNodeSchema,
  repeatNodeSchema,
  rulePartSchema,
  schemaFieldSchema,
  schemaNodeSchema,
  statementNodeSchema,
  staticSchemaFieldSchema
};

export const memorySchemas = {
  procedures: procedureMemorySchema,
  concepts: conceptMemorySchema,
  statements: statementMemorySchema,
  schemas: schemaMemorySchema
} as const satisfies Record<MemoryKind, z.ZodTypeAny>;

const legacyMemorySchemas = {
  procedures: legacyProcedureMemorySchema,
  concepts: conceptMemorySchema,
  statements: statementMemorySchema,
  schemas: schemaMemorySchema
} as const satisfies Record<MemoryKind, z.ZodTypeAny>;

export const memorySyntaxRegistry = new MemorySyntaxRegistry();
memorySyntaxRegistry.register({ version: firstStableMemorySyntax, schemas: legacyMemorySchemas });
memorySyntaxRegistry.register({ version: controlPlaneMemorySyntax, schemas: legacyMemorySchemas });
memorySyntaxRegistry.register({ version: graphMemorySyntax, schemas: memorySchemas });
memorySyntaxRegistry.register({ version: graphStoreMemorySyntax, schemas: { ...memorySchemas, procedures: graphStoreProcedureMemorySchema } });

export type { MemoryEntity };
