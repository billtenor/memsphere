import type { Context } from "../../data/api/context.js";
import type { ValueStore } from "../../data/api/value-store.js";
import type { AppProject } from "../../app/state.js";
import { openBusinessStore, preflightBusinessBinding } from "../business-stores.js";
import { createProjectModelHost } from "../models.js";
import type { ProjectConfigFile } from "../model.js";
import { isReservedContextControlId } from "./definitions.js";
import type { ActivationDeps, RuntimeImpact } from "./activation.js";

const PAGE_LIMIT = 50, PAGE_SIZE = 200, BUDGET_MS = 10_000;

/** Budgeted, read-only scan; never throws, reports unknown/incomplete instead. */
async function scan(context: Context, store: ValueStore, visit: (id: string, value: unknown) => void): Promise<{ status: "known" | "incomplete"; reason?: string }> {
  const deadline = Date.now() + BUDGET_MS;
  let cursor: string | undefined, pages = 0;
  do {
    if (Date.now() > deadline || pages >= PAGE_LIMIT) return { status: "incomplete", reason: "scan budget reached" };
    context.signal?.throwIfAborted();
    const page = await store.list(context, { limit: PAGE_SIZE, cursor });
    for (const item of page.items) {
      const record = await store.get(context, item.id);
      if (record && !("deleted" in record && record.deleted)) visit(item.id, (record as { value?: unknown }).value);
    }
    cursor = page.nextCursor; pages++;
  } while (cursor !== undefined);
  return { status: "known" };
}

export function createActivationDeps(appProject?: Pick<AppProject, "paths" | "memoryRoot">): ActivationDeps {
  return {
    async preflight(context, root, id, binding, directory) {
      const host = await createProjectModelHost(context, { root, ...(await import("../business-stores.js").then(m => m.readBusinessProject(root))) });
      await preflightBusinessBinding(context, root, id, binding, await host.runtime(binding.model), directory);
    },
    async credentialRevision(id) {
      const { tosCredentialRevision } = await import("../../tos-credentials.js");
      return tosCredentialRevision(id);
    },
    async runtimeImpact(context, root, _project: ProjectConfigFile, affected, frozenAffected = affected): Promise<RuntimeImpact> {
      const impact: RuntimeImpact = { runs: { status: "known", ids: [] }, apps: { status: "known", ids: [] }, procedures: { status: "known", ids: [] } };
      if (!affected.length && !frozenAffected.length) return impact;
      const touchesContext = affected.some(isReservedContextControlId);
      const running = new Set<string>(), frozen = new Set<string>();
      try {
        const runs = (await openBusinessStore(context, root, "context_control/runs")).store as ValueStore;
        const result = await scan(context, runs, (id, value) => {
          const run = value as { status?: string; businessTargets?: Record<string, { storeId?: string }> };
          if (run?.status !== "running") return;
          running.add(id);
          // graph Runs freeze their artifact.store targets at start, before any artifact exists.
          if (Object.values(run.businessTargets ?? {}).some(target => target?.storeId && frozenAffected.includes(target.storeId))) frozen.add(id);
        });
        impact.runs = { status: result.status, ids: touchesContext ? [...running].sort() : [], ...(result.reason ? { reason: result.reason } : {}) };
      } catch (error) {
        impact.runs = { status: "unknown", ids: [], reason: String((error as Error).message ?? error) };
      }
      try {
        const artifacts = (await openBusinessStore(context, root, "context_control/artifacts")).store as ValueStore;
        const result = await scan(context, artifacts, (_id, value) => {
          const artifact = value as { runId?: string; stepId?: string; business?: { destination?: { storeId?: string } } };
          const storeId = artifact?.business?.destination?.storeId;
          if (storeId && frozenAffected.includes(storeId) && artifact.runId && running.has(artifact.runId)) frozen.add(artifact.runId);
        });
        impact.procedures = { status: result.status === "known" ? "incomplete" : result.status, ids: [...frozen].sort(), reason: result.reason ?? "historical flow Runs are not scanned" };
      } catch (error) {
        // Keep the frozen targets already found in the Runs scan.
        impact.procedures = { status: "unknown", ids: [...frozen].sort(), reason: String((error as Error).message ?? error) };
      }
      if (!appProject) impact.apps = { status: "unknown", ids: [], reason: "App state not available for this entry" };
      else try {
        const { readAppState } = await import("../../app/state.js");
        const state = await readAppState(appProject);
        const ids = Object.values(state.installations).filter(app => app.manifest.projectStores.some(store => affected.includes(String(app.config[store.configKey])))).map(app => app.manifest.id);
        impact.apps = { status: "known", ids: ids.sort() };
      } catch (error) {
        impact.apps = { status: "unknown", ids: [], reason: String((error as Error).message ?? error) };
      }
      return impact;
    }
  };
}
