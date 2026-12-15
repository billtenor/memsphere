import type { ZodTypeAny } from "zod";
import type { MemoryKind } from "./kinds.js";

export const startMemorySyntax = "start";
export const firstStableMemorySyntax = "memsphere-20260719-stable";
export const controlPlaneMemorySyntax = "memsphere-20260721-stable";
export const graphMemorySyntax = "memsphere-20261027-stable";
export const graphStoreMemorySyntax = "memsphere-20261118-stable";
// Keep the bundled Memory baseline until the explicit graph Store syntax is adopted.
export const currentMemorySyntax = graphMemorySyntax;

export type MemorySyntaxVersion = string;

/** Memory without a declared syntax predates the stable syntaxes; only an old memsphere can still upgrade it. */
export const startSyntaxRetiredMessage = "Memory without a declared syntax is no longer supported; upgrade its syntax with "
  + "memsphere migrate syntax --write in memsphere 0.1.5 first, then convert any flow Procedure with this version";

export type MemorySyntaxDefinition = {
  version: MemorySyntaxVersion;
  schemas: Readonly<Record<MemoryKind, ZodTypeAny>>;
};

const formalSyntaxPattern = /^memsphere-(\d{4})(\d{2})(\d{2})-(?:draft|stable)$/;

export class MemorySyntaxRegistry {
  readonly #definitions = new Map<MemorySyntaxVersion, MemorySyntaxDefinition>();

  register(definition: MemorySyntaxDefinition): void {
    assertMemorySyntaxIdentifier(definition.version);
    if (this.#definitions.has(definition.version)) {
      throw new Error(`Duplicate Memory syntax registration: ${definition.version}`);
    }
    this.#definitions.set(definition.version, definition);
  }

  get(version: MemorySyntaxVersion): MemorySyntaxDefinition | undefined {
    return this.#definitions.get(version);
  }

  require(version: MemorySyntaxVersion): MemorySyntaxDefinition {
    const definition = this.get(version);
    if (!definition && version === startMemorySyntax) throw new Error(startSyntaxRetiredMessage);
    if (!definition) {
      throw new Error(
        `Unsupported Memory syntax ${version}; current syntax is ${currentMemorySyntax}. ` +
        "Upgrade memsphere if the Memory uses a newer syntax."
      );
    }
    return definition;
  }

  versions(): MemorySyntaxVersion[] {
    return [...this.#definitions.keys()];
  }
}

export function readMemorySyntax(value: unknown): MemorySyntaxVersion {
  if (!value || typeof value !== "object" || Array.isArray(value)) return startMemorySyntax;
  const syntax = (value as Record<string, unknown>).syntax;
  if (syntax === undefined) return startMemorySyntax;
  if (typeof syntax !== "string") {
    throw new Error("Memory syntax must be a string");
  }
  assertMemorySyntaxIdentifier(syntax);
  return syntax;
}

export function assertMemorySyntaxIdentifier(value: string): void {
  if (value === startMemorySyntax) return;
  const match = formalSyntaxPattern.exec(value);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) return;
  }
  throw new Error(
    `Invalid Memory syntax ${JSON.stringify(value)}; expected start or memsphere-YYYYMMDD-draft|stable`
  );
}

export function isCurrentMemorySyntax(value: MemorySyntaxVersion): boolean {
  return value === currentMemorySyntax;
}
