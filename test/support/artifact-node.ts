import type { ArtifactNode } from "../../src/memory/ast.js";
import { schemaNodeSchema } from "../../src/memory/schema.js";

type ArtifactNodeInput = Omit<ArtifactNode, "tag" | "type" | "format" | "schema"> & {
  tag?: "!artifact";
  type?: string;
  format?: string | ({ name: string } & Record<string, unknown>);
  schema?: unknown;
};

/** Builds the normalized contract input of compileArtifactContract: type defaults to string, format to plain. */
export function artifactNode({ format, schema, ...input }: ArtifactNodeInput): ArtifactNode {
  const { name: formatName = "plain", ...options } = typeof format === "string" ? { name: format } : format ?? {};
  return {
    ...input,
    tag: "!artifact",
    type: input.type ?? "string",
    format: { name: formatName, options },
    ...(schema === undefined ? {} : { schema: typeof schema === "object" && schema && (schema as { tag?: unknown }).tag === "!schema" ? schemaNodeSchema.parse(schema) : schema as ArtifactNode["schema"] })
  };
}
