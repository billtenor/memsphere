import type { Context } from "../../data/api/context.js";
import type { ValueStore } from "../../data/api/value-store.js";
import type { AppProject } from "../../app/state.js";
import { openBusinessStore, preflightBusinessBinding } from "../business-stores.js";
import { createProjectModelHost } from "../models.js";
import type { ProjectConfigFile } from "../model.js";
import { isReservedContextControlId } from "./definitions.js";
import { contextControlCoverage, resolveEffectiveBindings } from "./effective.js";
import type { ActivationDeps, RuntimeImpact } from "./activation.js";

const PAGE_LIMIT = 50, PAGE_SIZE = 200, BUDGET_MS = 10_000;

/** Budgeted, read-only scan; stops with incomplete at the budget. Read errors propagate to the caller. */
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

/** Running Runs (listed when context_control Stores change) and those whose frozen business write targets change.
 * Frozen targets are recorded on the Run at start and on business artifacts when first submitted. */
async function scanRunningRuns(context: Context, root: string, listRuns: boolean, frozenCandidates: string[]): Promise<Pick<RuntimeImpact, "runs" | "procedures">> {
  const running = new Set<string>(), frozen = new Set<string>();
  let runs: RuntimeImpact["runs"];
  try {
    const store = (await openBusinessStore(context, root, "context_control/runs")).store as ValueStore;
    const result = await scan(context, store, (id, value) => {
      const run = value as { status?: string; businessTargets?: Record<string, { storeId?: string }> };
      if (run?.status !== "running") return;
      running.add(id);
      if (Object.values(run.businessTargets ?? {}).some(target => target?.storeId && frozenCandidates.includes(target.storeId))) frozen.add(id);
    });
    runs = { status: result.status, ids: listRuns ? [...running].sort() : [], ...(result.reason ? { reason: result.reason } : {}) };
  } catch (error) {
    // Without the running Runs, frozen targets cannot be checked either, for the same reason.
    const failed = { status: "unknown" as const, ids: [], reason: String((error as Error).message ?? error) };
    return { runs: failed, procedures: failed };
  }
  try {
    const store = (await openBusinessStore(context, root, "context_control/artifacts")).store as ValueStore;
    const result = await scan(context, store, (_id, value) => {
      const artifact = value as { runId?: string; business?: { destination?: { storeId?: string } } };
      const storeId = artifact?.business?.destination?.storeId;
      if (storeId && frozenCandidates.includes(storeId) && artifact.runId && running.has(artifact.runId)) frozen.add(artifact.runId);
    });
    const incomplete = runs.status === "incomplete" ? runs : result.status === "incomplete" ? result : undefined;
    return { runs, procedures: { status: incomplete ? "incomplete" : "known", ids: [...frozen].sort(), ...(incomplete?.reason ? { reason: incomplete.reason } : {}) } };
  } catch (error) {
    // Keep the frozen targets already found in the Runs scan.
    return { runs, procedures: { status: "unknown", ids: [...frozen].sort(), reason: String((error as Error).message ?? error) } };
  }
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
    async runtimeImpact(context, root, project: ProjectConfigFile, affected, frozenAffected = affected): Promise<RuntimeImpact> {
      const impact: RuntimeImpact = { runs: { status: "known", ids: [] }, apps: { status: "known", ids: [] }, procedures: { status: "known", ids: [] } };
      if (!affected.length && !frozenAffected.length) return impact;
      // Frozen write targets are always business Stores (context_control Stores are refused at freeze time).
      const frozenCandidates = frozenAffected.filter(id => !isReservedContextControlId(id));
      if (contextControlCoverage(resolveEffectiveBindings(project)).state === "none") {
        // No Run is readable now, so none is affected now; Runs kept in an inactive location may still
        // have frozen a business Store that changes here, which cannot be checked.
        if (frozenCandidates.length) impact.procedures = { status: "unknown", ids: [], reason: "No active StoreSet provides context_control; running Runs cannot be checked" };
      } else {
        const scanned = await scanRunningRuns(context, root, affected.some(isReservedContextControlId), frozenCandidates);
        impact.runs = scanned.runs;
        if (frozenCandidates.length) impact.procedures = scanned.procedures;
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
