import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ValueStore } from "../data/api/value-store.js";
import { failure } from "../context_control/service.js";
import { modelId, readContextControlModels, storeId } from "../context_control/model-assets.js";
import type { Run } from "../context_control/types.js";
import { openBusinessStore, readBusinessProject } from "./business-stores.js";
import { contextControlCoverage, resolveEffectiveBindings } from "./store-sets/effective.js";
import { withContextControlViewRead } from "./context-control-access.js";
import { readModelOperationStamp } from "./model-operation.js";
import { createProjectModelHost } from "./models.js";

/** View summary index: validate changed records, retain only their lightweight summary. */
export function createContextRunReader(projectRoot: string, options: { isolateCorruptRecords?: boolean } = {}): () => Promise<Array<Run & { unavailable?: boolean; error?: string }>> {
  const root = resolve(projectRoot);
  let fingerprint: string | undefined;
  // One opened binding with its own summary cache; a switch replaces the whole object, so a request that
  // started before it keeps reading the old group consistently and never mixes it with the new one.
  type Opened = { store: ValueStore; directory: string; records: Map<string, { stamp: string; run: Run }> };
  let opened: Opened | undefined;
  return () => withContextControlViewRead(root, async () => {
    const project = await readBusinessProject(root);
    const current = JSON.stringify([await readModelOperationStamp(root), project]);
    if (current !== fingerprint) {
      // A failed replacement must never leave an old binding usable.
      opened = undefined;
      fingerprint = undefined;
      const effective = resolveEffectiveBindings(project);
      const coverage = contextControlCoverage(effective);
      if (coverage.state !== "none") {
        if (coverage.state === "legacy" && project.storeSetsMigration !== 1) throw failure("STORE_SET_MIGRATION_REQUIRED", "This Project's context_control Stores use the old configuration; run memsphere project upgrade");
        if (coverage.state === "invalid") throw failure("CONTEXT_CONTROL_INCOMPLETE", "context_control must be provided completely by one active StoreSet");
        const host = await createProjectModelHost({}, { root, ...project });
        const asset = readContextControlModels().find(asset => asset.entity === "run")!;
        if (!isDeepStrictEqual((await host.definition(asset.id)).definition, asset.definition)) {
          throw failure("MODEL_INCOMPATIBLE", `Context control models need an explicit upgrade: memsphere project models initialize (${asset.id})`);
        }
        const result = await openBusinessStore({}, root, storeId("run"));
        if (result.store.kind !== "ValueStore" || result.binding.model !== modelId("run")) {
          throw failure("STORE_INCOMPATIBLE", `Wrong context control Store: ${storeId("run")}`);
        }
        opened = { store: result.store, directory: result.directory ?? "", records: new Map() };
      }
      fingerprint = current;
    }
    if (!opened) return [];
    const { store, directory, records } = opened;
    // Remote Stores have no local stat; every record is re-read within the request budget.
    const stamp=async(id:string)=>{if(!directory)return "";const s=await lstat(join(directory,`${id}.json`),{bigint:true});return s.isFile()&&!s.isSymbolicLink()?`${s.dev}:${s.ino}:${s.mtimeNs}:${s.ctimeNs}:${s.size}`:"";};
    const runs: Array<Run & { unavailable?: boolean; error?: string }> & { incomplete?: boolean } = [];
    let cursor: string | undefined;
    const seen=new Set<string>();
    // Remote Stores pay one request per record: bound each request and mark partial results.
    const remote=!directory, deadline=Date.now()+10_000;
    do {
      if (remote && (runs.length >= 200 || Date.now() > deadline)) { runs.incomplete = true; break; }
      const page = await store.list({}, { limit: 1000, cursor });
      for (const item of page.items) {
        seen.add(item.id);
        try {
          const before=await stamp(item.id);const cached=records.get(item.id);
          if(before&&cached?.stamp===before){runs.push(cached.run);continue;}
          const row = await store.get({}, item.id);
          if (!row) continue;
          const run = row.value as Run;
          if (run.id !== item.id) throw failure("INVALID_STATE", `Stored identity mismatch: ${item.id}`);
          if (run.status === "running" && run.archived) throw failure("INVALID_STATE", "Running Run cannot be archived");
          const summary:Run={id:run.id,name:run.name,status:run.status,language:run.language,createdAt:run.createdAt,endedAt:run.endedAt,archived:run.archived,purpose:run.purpose,tags:run.tags,origin:run.origin};
          if(before&&before===await stamp(item.id))records.set(item.id,{stamp:before,run:summary});
          runs.push(summary);
        } catch (error) {
          if((error as NodeJS.ErrnoException).code==="ENOENT"){records.delete(item.id);continue;}
          if (!options.isolateCorruptRecords) throw error;
          runs.push({ id: item.id, name: item.id, status: "running", createdAt: "", language: "zh-CN", unavailable: true, error: error instanceof Error ? error.message : String(error) });
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    if (!runs.incomplete) for(const id of records.keys())if(!seen.has(id))records.delete(id);
    return runs;
  });
}
