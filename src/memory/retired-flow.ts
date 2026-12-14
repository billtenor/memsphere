import type { MemoryKind } from "./kinds.js";
import type { ProviderMemoryDescriptor } from "./provider.js";
import { canonicalMemoryReference } from "./logical-reference.js";
import { controlPlaneMemorySyntax, firstStableMemorySyntax, startMemorySyntax } from "./syntax.js";

/**
 * The only place that recognizes retired flow Procedures.
 *
 * A Procedure must declare `mode: graph`; any other Procedure (mode omitted or `mode: flow`, and every Procedure of
 * the 0719/0721 syntaxes, which only had flow) is a flow Memory. A flow Memory is unusable by itself but never makes
 * other Memory fail: readers skip it and report it as a retired entry; only a write that keeps it, or a command that
 * selects it, is refused with {@link RetiredFlowMemoryError}.
 */

export const lastFlowRelease = "0.1.5";

/** Where a retired flow Memory came from. `app` is set when an installed App provides it. */
export type RetiredFlowMemory = {
  kind: MemoryKind;
  names: string[];
  /** File location as the reader saw it (an absolute path for files, the path inside a revision or snapshot otherwise). */
  path?: string;
  app?: string;
};

export class RetiredFlowMemoryError extends Error {
  readonly code = "FLOW_MEMORY_RETIRED";
  readonly memory: RetiredFlowMemory;

  constructor(memory: RetiredFlowMemory) {
    super(retiredFlowMessage(memory));
    this.name = "RetiredFlowMemoryError";
    this.memory = { ...memory, names: [...memory.names] };
  }

  /** The same Memory with a location the parser could not know. */
  at(location: { path?: string; app?: string }): RetiredFlowMemoryError {
    return new RetiredFlowMemoryError({ ...this.memory, ...definedOnly(location) });
  }

  /** Public, renderable facts of the error; the next step is chosen by the template from `app`. */
  get details(): { reference?: string; path?: string; app?: string } {
    const reference = this.memory.names[0] ? canonicalMemoryReference(this.memory.kind, this.memory.names[0]) : undefined;
    return definedOnly({ reference, path: this.memory.app ? undefined : this.memory.path, app: this.memory.app });
  }
}

function definedOnly<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
}

function retiredFlowMessage(memory: RetiredFlowMemory): string {
  const name = memory.names[0] ? `Procedure ${JSON.stringify(memory.names[0])}` : "Procedure";
  if (memory.app) {
    return `${name} from App ${memory.app} uses the retired flow mode; the App must publish a graph version, `
      + `or keep using memsphere ${lastFlowRelease}`;
  }
  const file = memory.path ?? "<file>";
  return `${name}${memory.path ? ` at ${memory.path}` : ""} uses the retired flow mode; convert it with `
    + `memsphere migrate procedure-flow-graph ${file} --out <new file>, then replace the original with memory edit `
    + `(flow is last supported by memsphere ${lastFlowRelease})`;
}

/**
 * Whether a parsed Memory entity is a retired flow Procedure. Only Procedures can be flow; Memory without a declared
 * syntax is reported as an unsupported syntax first, so it is never classified here.
 */
export function isRetiredFlowProcedure(kind: MemoryKind, entity: unknown): boolean {
  if (kind !== "procedures" || !entity || typeof entity !== "object" || Array.isArray(entity)) return false;
  const value = entity as Record<string, unknown>;
  const syntax = value.syntax ?? startMemorySyntax;
  if (syntax === startMemorySyntax) return false;
  if (syntax === firstStableMemorySyntax || syntax === controlPlaneMemorySyntax) return true;
  return value.mode !== "graph";
}

/** Names as written, for listing a Memory that is not parsed further. */
export function rawMemoryNames(entity: unknown): string[] {
  const value = entity && typeof entity === "object" ? entity as Record<string, unknown> : {};
  const names = value.names ?? value.name;
  const list = typeof names === "string" ? [names] : Array.isArray(names) ? names : [];
  return list.filter((name): name is string => typeof name === "string" && name.trim() !== "").map((name) => name.trim());
}

/** Throws {@link RetiredFlowMemoryError} for a flow Procedure; the caller adds the location it knows. */
export function assertNotRetiredFlow(kind: MemoryKind, entity: unknown): void {
  if (isRetiredFlowProcedure(kind, entity)) throw new RetiredFlowMemoryError({ kind, names: rawMemoryNames(entity) });
}

export function isRetiredFlowMemoryError(error: unknown): error is RetiredFlowMemoryError {
  return error instanceof RetiredFlowMemoryError;
}

/** A blocking validation issue for a retired flow Memory that a write would create or keep. */
export type RetiredFlowTargetIssue = { path: string; message: string; code: "FLOW_MEMORY_RETIRED" };

/**
 * Validation reports retired flow Memory apart from issues, so it never fails by itself. A targeted write
 * (ChangeSet, App install, market import) promotes the entries that fall on its own non-deleted targets.
 */
export function retiredFlowTargetIssues(
  retired: readonly RetiredFlowMemory[],
  isTarget: (memory: RetiredFlowMemory) => boolean
): RetiredFlowTargetIssue[] {
  return retired.filter(isTarget).map((memory) => ({
    path: memory.path ?? "",
    code: "FLOW_MEMORY_RETIRED",
    message: new RetiredFlowMemoryError(memory).message
  }));
}

/** The provider entry of a retired flow Memory: it keeps its names (for listing and duplicate checks) but no body. */
export function retiredFlowDescriptor(id: string, memory: RetiredFlowMemory): ProviderMemoryDescriptor {
  return { id, kind: memory.kind, names: [...memory.names], defines: [], retiredFlow: true };
}
