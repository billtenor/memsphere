import { failure } from "./errors.js";
import { parsePurposeFilter, purposeMatchesGroup, runPurposeView, type RunPurpose, type RunPurposeGroup, type RunPurposeView } from "./purpose.js";
import type { RunOrigin } from "./types.js";

/** One row in a merged Run list, whichever storage source it came from. */
export type RunListRow = {
  id: string; name: string; status: string; createdAt: string;
  archived?: boolean; purpose?: string; tags?: string[]; origin?: RunOrigin;
};
export type RunListFilter = {
  purpose?: RunPurposeGroup | RunPurpose;
  /** undefined keeps the caller's established archive scope; true/false selects one side. */
  archived?: boolean;
  status?: string;
  tags?: string[];
  search?: string;
};
export type RunListFilterInput = { purpose?: string; archived?: boolean; status?: string; tags?: string[]; search?: string };

export function parseRunListFilter(input: RunListFilterInput): RunListFilter {
  const filter: RunListFilter = {};
  const purpose = parsePurposeFilter(input.purpose);
  if (purpose) filter.purpose = purpose;
  if (input.archived !== undefined) filter.archived = input.archived;
  if (input.status !== undefined) {
    if (!["running", "done", "abandoned"].includes(input.status)) throw failure("INVALID_ARGUMENT", `Unsupported Run status filter: ${input.status}`);
    filter.status = input.status;
  }
  if (input.tags?.length) filter.tags = [...new Set(input.tags)];
  const search = input.search?.trim();
  if (search) filter.search = search;
  return filter;
}

/** The public view of one row: purpose is always resolved, unknown values read as uncategorized. */
export function runListView(row: RunListRow): RunListRow & { purposeView: RunPurposeView } {
  return { ...row, purposeView: runPurposeView(row) };
}

/**
 * The single filter used by CLI, API, View, counts and export. Callers merge all
 * sources first, filter here, then count and paginate the returned list.
 */
export function filterRuns<T extends RunListRow>(rows: T[], filter: RunListFilter): T[] {
  const search = filter.search?.toLowerCase();
  return rows.filter(row =>
    (filter.purpose === undefined || purposeMatchesGroup(runPurposeView(row), filter.purpose)) &&
    (filter.archived === undefined || Boolean(row.archived) === filter.archived) &&
    (filter.status === undefined || row.status === filter.status) &&
    (!filter.tags || filter.tags.every(tag => row.tags?.includes(tag))) &&
    (!search || row.id.toLowerCase().includes(search) || row.name.toLowerCase().includes(search)));
}

/** Cursor and count scope: a filter change must not reuse an old cursor. */
export function runListFilterScope(filter: RunListFilter): Record<string, unknown> {
  return {
    purpose: filter.purpose ?? null, archived: filter.archived ?? null, status: filter.status ?? null,
    tags: filter.tags ? [...filter.tags].sort() : null, search: filter.search ?? null
  };
}

export function isFilterEmpty(filter: RunListFilter): boolean {
  return Object.values(runListFilterScope(filter)).every(value => value === null);
}

/** An opaque list cursor that carries the filter it was issued for; another filter rejects it. */
export function encodeRunListCursor(id: string, filter: RunListFilter): string {
  return Buffer.from(JSON.stringify({ id, scope: runListFilterScope(filter) }), "utf8").toString("base64url");
}
export function decodeRunListCursor(cursor: string, filter: RunListFilter): string {
  let value: { id?: unknown; scope?: unknown };
  try { value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")); } catch { throw failure("INVALID_ARGUMENT", "Unknown Run list cursor"); }
  if (typeof value?.id !== "string" || JSON.stringify(value.scope) !== JSON.stringify(runListFilterScope(filter))) throw failure("INVALID_ARGUMENT", "This cursor belongs to another Run list filter; start from the first page");
  return value.id;
}
