import type { MemoryEntity } from "./ast.js";
import { randomUUID } from "node:crypto";
import { compareStrings, paginateItems, parseListLimit, decodeListCursor, type Page, type PaginationOptions, type PaginationBudget } from "../pagination.js";
import type { MemoryKind } from "./kinds.js";
import {
  canonicalMemoryNameIssue,
  canonicalMemoryReference,
  memoryAliasIssue,
  normalizeMemoryName,
  parseLogicalMemoryReference
} from "./logical-reference.js";
import type { MemoryProvider, ProviderMemoryDescriptor } from "./provider.js";
import { isRetiredFlowMemoryError, RetiredFlowMemoryError } from "./retired-flow.js";

export type MemoryDescriptor = {
  reference: string;
  kind: MemoryKind;
  names: string[];
  defines: string[];
  project_name?: string;
  revision?: string;
  frozen?: string;
  app?: ProviderMemoryDescriptor["app"];
  /** A retired flow Procedure: listed as needing migration; resolving or reading it throws RetiredFlowMemoryError. */
  retiredFlow?: true;
};

export type MemoryListQuery = PaginationOptions & {
  kind?: MemoryKind;
  query?: string;
};

export type MemoryListPage = Page<MemoryDescriptor>;

export type MemoryResolveQuery = {
  kind?: MemoryKind;
};

export interface MemoryCatalog {
  snapshot?(): Promise<MemoryCatalog>;
  readonly paginationScope?: unknown;
  list(query?: MemoryListQuery, budget?: PaginationBudget<MemoryDescriptor>): Promise<MemoryListPage>;
  resolve(referenceOrName: string, query?: MemoryResolveQuery): Promise<MemoryDescriptor>;
  read(referenceOrName: string, query?: MemoryResolveQuery): Promise<MemoryEntity>;
}

export type MemoryCatalogIssue = {
  kind: MemoryKind;
  name?: string;
  references: string[];
  message: string;
};

type IndexedMemory = {
  providerId: string;
  descriptor: MemoryDescriptor;
};

type CatalogIndex = {
  entries: IndexedMemory[];
  issues: MemoryCatalogIssue[];
};

export class MemoryNotFoundError extends Error {
  constructor(readonly input: string, readonly kind?: MemoryKind) {
    super(`memory "${input}" was not found${kind ? ` in ${kind}` : ""}. Run memsphere memory list to discover available memories.`);
    this.name = "MemoryNotFoundError";
  }
}

export class MemoryAmbiguityError extends Error {
  constructor(readonly input: string, readonly candidates: string[]) {
    const projects = new Set(candidates.flatMap((candidate) => {
      const separator = candidate.indexOf(":");
      return separator > 0 ? [candidate.slice(0, separator)] : [];
    }));
    const guidance = projects.size > 1
      ? "Select one Project with --project <name>."
      : "Read a logical reference or narrow the search with --kind.";
    super(`memory "${input}" is ambiguous. Candidates: ${candidates.join(", ")}. ${guidance}`);
    this.name = "MemoryAmbiguityError";
  }
}

export class MemoryCatalogDataError extends Error {
  constructor(message: string) {
    super(`${message}. Run memsphere validate.`);
    this.name = "MemoryCatalogDataError";
  }
}

export class MemoryReferenceKindError extends Error {
  constructor(referenceKind: MemoryKind, requestedKind: MemoryKind) {
    super(`memory reference kind "${referenceKind}" conflicts with --kind "${requestedKind}"`);
    this.name = "MemoryReferenceKindError";
  }
}

export class InvalidMemoryReferenceError extends Error {
  constructor(readonly input: string) {
    super(`invalid Memory reference "${input}"; expected <kind>/<lowercase-kebab-case-canonical-name>`);
    this.name = "InvalidMemoryReferenceError";
  }
}

export class DefaultMemoryCatalog implements MemoryCatalog {
  readonly #provider: MemoryProvider;
  readonly paginationScope: unknown;

  constructor(provider: MemoryProvider, paginationScope: unknown = { instance: randomUUID() }) {
    this.#provider = provider;
    this.paginationScope = paginationScope;
  }

  async snapshot(): Promise<MemoryCatalog> {
    const descriptors = structuredClone(await this.#provider.list());
    const entities = new Map<string, MemoryEntity | RetiredFlowMemoryError>();
    for (const descriptor of descriptors) {
      entities.set(descriptor.id, descriptor.retiredFlow
        ? await this.#retiredFlowError(descriptor.id, descriptor)
        : structuredClone(await this.#provider.read(descriptor.id)));
    }
    return new DefaultMemoryCatalog({
      async list(query = {}) { return descriptors.filter(d => !query.kind || d.kind === query.kind); },
      async read(id) {
        const entity = entities.get(id);
        if (!entity) throw new MemoryCatalogDataError("Memory is absent from the snapshot");
        if (entity instanceof RetiredFlowMemoryError) throw entity;
        return structuredClone(entity);
      }
    }, this.paginationScope);
  }

  async list(query: MemoryListQuery = {}, budget?: PaginationBudget<MemoryDescriptor>): Promise<MemoryListPage> {
    const normalizedQuery = query.query === undefined ? undefined : normalizeMemoryName(query.query);
    const scope = { command: "memory list", scope: this.paginationScope, filters: { kind: query.kind, query: normalizedQuery } };
    parseListLimit(query.limit);
    decodeListCursor(query.cursor, scope);
    const index = await this.#loadIndex(query.kind);
    const memories = index.entries
      .filter((entry) => normalizedQuery === undefined || entry.descriptor.names.includes(normalizedQuery))
      .map((entry) => entry.descriptor)
      .sort(compareDescriptors);

    return paginateItems(memories, query, scope, budget);
  }

  async resolve(referenceOrName: string, query: MemoryResolveQuery = {}): Promise<MemoryDescriptor> {
    const index = await this.#loadIndex(query.kind);
    const entry = resolveEntry(index.entries, referenceOrName, query);
    if (entry.descriptor.retiredFlow) throw await this.#retiredFlowError(entry.providerId, entry.descriptor);
    return entry.descriptor;
  }

  async read(referenceOrName: string, query: MemoryResolveQuery = {}): Promise<MemoryEntity> {
    const index = await this.#loadIndex(query.kind);
    const entry = resolveEntry(index.entries, referenceOrName, query);
    if (entry.descriptor.retiredFlow) throw await this.#retiredFlowError(entry.providerId, entry.descriptor);
    if (entry.descriptor.frozen) throw new MemoryFrozenError(entry.descriptor.reference, entry.descriptor.frozen);
    try {
      return await this.#provider.read(entry.providerId);
    } catch {
      throw new MemoryCatalogDataError("memory body could not be read from the configured provider");
    }
  }

  /** The provider's own error carries the file location; the descriptor adds the owning App. */
  async #retiredFlowError(providerId: string, descriptor: Pick<MemoryDescriptor, "kind" | "names" | "app">): Promise<RetiredFlowMemoryError> {
    const error = await this.#provider.read(providerId).then(
      () => new RetiredFlowMemoryError({ kind: descriptor.kind, names: descriptor.names }),
      (cause: unknown) => isRetiredFlowMemoryError(cause) ? cause : new RetiredFlowMemoryError({ kind: descriptor.kind, names: descriptor.names })
    );
    return descriptor.app && !error.memory.app ? error.at({ app: descriptor.app.id }) : error;
  }

  async #loadIndex(kind?: MemoryKind): Promise<CatalogIndex> {
    let descriptors: ProviderMemoryDescriptor[];
    try {
      descriptors = await this.#provider.list({ kind });
    } catch {
      throw new MemoryCatalogDataError("standard memory store could not be loaded");
    }
    const index = buildCatalogIndex(descriptors);
    const fatalIssue = index.issues.find((issue) => issue.message.startsWith("invalid "));
    if (fatalIssue) throw new MemoryCatalogDataError(fatalIssue.message);
    return index;
  }
}

export class MemoryFrozenError extends Error {
  constructor(readonly reference: string, readonly reason: string) {
    super(`memory "${reference}" is frozen: ${reason}`);
    this.name = "MemoryFrozenError";
  }
}

export function analyzeMemoryDescriptors(descriptors: ProviderMemoryDescriptor[]): MemoryCatalogIssue[] {
  return buildCatalogIndex(descriptors).issues;
}

function buildCatalogIndex(descriptors: ProviderMemoryDescriptor[]): CatalogIndex {
  const entries: IndexedMemory[] = [];
  const issues: MemoryCatalogIssue[] = [];
  const providerIds = new Set<string>();

  for (const source of descriptors) {
    if (providerIds.has(source.id)) {
      issues.push({
        kind: source.kind,
        references: [],
        message: "invalid memory provider data: duplicate provider id"
      });
      continue;
    }
    providerIds.add(source.id);

    const names = [...source.names];
    const canonicalName = names[0] ?? "";
    const canonicalIssue = canonicalMemoryNameIssue(canonicalName);
    if (canonicalIssue) {
      issues.push({
        kind: source.kind,
        references: [],
        message: `invalid canonical Memory name ${JSON.stringify(canonicalName)}: ${canonicalIssue}`
      });
      continue;
    }

    const reference = canonicalMemoryReference(source.kind, canonicalName)!;
    for (const [index, alias] of names.entries()) {
      if (index === 0) continue;
      const aliasIssue = memoryAliasIssue(alias);
      if (!aliasIssue) continue;
      issues.push({
        kind: source.kind,
        references: [reference],
        message: `invalid Memory alias at names[${index}] for ${reference}: ${aliasIssue}`
      });
    }

    const duplicates = duplicateValues(names.filter(Boolean));
    for (const name of duplicates) {
      issues.push({
        kind: source.kind,
        name,
        references: [reference],
        message: `memory ${reference} repeats the normalized name "${name}"`
      });
    }

    entries.push({
      providerId: source.id,
      descriptor: {
        reference,
        kind: source.kind,
        names,
        defines: [...source.defines],
        ...(source.project_name ? { project_name: source.project_name } : {}),
        ...(source.revision ? { revision: source.revision } : {}),
        ...(source.frozen ? { frozen: source.frozen } : {}),
        ...(source.app ? { app: source.app } : {}),
        ...(source.retiredFlow ? { retiredFlow: true as const } : {})
      }
    });
  }

  const namesByKind = new Map<string, IndexedMemory[]>();
  for (const entry of entries) {
    for (const name of new Set(entry.descriptor.names.filter(Boolean))) {
      const key = `${entry.descriptor.kind}\0${name}`;
      const matches = namesByKind.get(key) ?? [];
      matches.push(entry);
      namesByKind.set(key, matches);
    }
  }

  for (const [key, matches] of namesByKind) {
    if (matches.length < 2) continue;
    const separator = key.indexOf("\0");
    const kind = key.slice(0, separator) as MemoryKind;
    const name = key.slice(separator + 1);
    const references = matches.map((entry) => entry.descriptor.reference).sort(compareStrings);
    issues.push({
      kind,
      name,
      references,
      message: `memory name "${name}" conflicts within ${kind}: ${references.join(", ")}`
    });
  }

  entries.sort((a, b) => compareDescriptors(a.descriptor, b.descriptor));
  issues.sort((a, b) => compareStrings(`${a.kind}/${a.name ?? ""}/${a.message}`, `${b.kind}/${b.name ?? ""}/${b.message}`));
  return { entries, issues };
}

function resolveEntry(
  entries: IndexedMemory[],
  referenceOrName: string,
  query: MemoryResolveQuery
): IndexedMemory {
  const input = normalizeMemoryName(referenceOrName);
  if (referenceOrName !== input && input.includes("/")) throw new InvalidMemoryReferenceError(referenceOrName);
  const explicit = parseLogicalMemoryReference(input);
  if (!explicit && input.includes("/")) throw new InvalidMemoryReferenceError(input);
  if (explicit && query.kind && explicit.kind !== query.kind) {
    throw new MemoryReferenceKindError(explicit.kind, query.kind);
  }

  const matches = entries.filter((entry) => {
    if (query.kind && entry.descriptor.kind !== query.kind) return false;
    if (explicit) {
      return entry.descriptor.reference === `${explicit.kind}/${explicit.name}`;
    }
    return entry.descriptor.names.includes(input);
  });

  if (explicit && matches.length === 0 && entries.some((entry) =>
    entry.descriptor.kind === explicit.kind && entry.descriptor.names.slice(1).includes(explicit.name)
  )) {
    throw new InvalidMemoryReferenceError(input);
  }
  if (matches.length === 0) throw new MemoryNotFoundError(input, query.kind);
  if (matches.length > 1) {
    throw new MemoryAmbiguityError(
      input,
      matches.map((entry) => `${entry.descriptor.project_name ? `${entry.descriptor.project_name}:` : ""}${entry.descriptor.reference}`).sort(compareStrings)
    );
  }
  return matches[0];
}

function duplicateValues(values: string[]): string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates].sort(compareStrings);
}

function compareDescriptors(a: MemoryDescriptor, b: MemoryDescriptor): number {
  return compareStrings(a.project_name ?? "", b.project_name ?? "") || compareStrings(a.reference, b.reference);
}
