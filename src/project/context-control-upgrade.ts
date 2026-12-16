import { deriveBindings } from "./store-sets/effective.js";
import { automaticOutputs, outputOverrides } from "../context_control/outputs.js";
import { join, relative, resolve } from "node:path";
import { stat } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { readBusinessProject, openBusinessStore, getBusinessBinding } from "./business-stores.js";
import { optionalFileBytes, type ModelFileChange } from "./model-operation.js";
import { underContextControlAccess } from "./context-control-access.js";
import { openContextControl } from "./context-control.js";
import { definitionHash, readContextControlModels, storeId } from "../context_control/model-assets.js";
import { checkModelDefinition } from "./model-validation.js";
import { failure } from "../context_control/service.js";
import type { Artifact, Step } from "../context_control/types.js";

const previous = {
  run: ["7d0612cb7ece147e5475fba998cabd5fb35f6f58a315db4c8ac4014e247990a3", "e8766633d676456f375c3bca66ab43d7ce02917d0d49ff3aafa193b9e201bc02"],
  artifact: ["fd4b6bcad2dc712fe0e99d0c8a92fc2bd98acabf3e7ea62c2c8f90e9cbadc9b5", "f029c436c88238c2f3df3faf804a65c2725e1d99758eb8fbd93384c37ec74c9c"]
};
// Known context model versions compatible with the current additive upgrade.
const additiveBaselines = {
  artifact: ["645f7af89e01f3a1b7b5ffc15754cc86d7dcb9e9118fa09c89db9f17d1e83e20", "e03ff883ebb3bf84ee49348d8ebdaf3b4c346775f3c597b6c950610f249c7cb0", "875e20287dd6cdfb151b9acc569990c0b7da9bd0a3472a05c08fb71de9fabc20"],
  review: ["c23e2f33a07c4dcedd0abb878571af6917317c36ccb785698295f37988216a30", "e839d8a0c16e1b668bb03063cab252eed95bc48cfeb02f91543a67eba2a40407", "099b094d127fcfa7966ae78965c4f481fa1de837d2f888cbad4a8d7ea286173d", "4c500bea9bfb501d8199b0e17df1ee4c498c34b1a03b0a6995fff1cf327403e8", "11ea5f424c3c698c5c4f9e1d4a9551f40250024ee4b69904f78834fd2848ed2b", "79d284240fd9b34bb0bf388552b72249ed418dbdbd744a0d7a3ad367c84051ab", "32bb75280c78df3ca24e59c8c2da186e51f0511d5d0e18cb39c113d06e8b14ed", "b094fc3caaeb735dede7a3929a02aa3c9047b037a60d29866e85d65fa431aa88", "1e1baa78eddaf7b70f8e1bde5d5bbc937282e2cd305a56d8387a500482641f20", "00da1c181fde26db0a5b76323dc6595891f1fd35b1ad5eecb7f2e2d26d8ed75d"],
  run: ["412b08ac48eb49067a110b5710817b40555f764294e9274ec74c16cebec1d199", "5b99d424f1e60d2ecc6e49c0c85cf175166d2561ceb0fd40e66ec69ece51fdfc", "edc72333e9994d3af34efb5c214c94cccaadf868bd25cc6fc243d3b7901696c3", "f406ca9ffc3115d0f82cde97337a63e82ff5417fa8b0512f3f5ce043b71abd00", "fceec83638157a4968d5d89ffb16518f91049d84733ac059a77d23872756f027", "e5602c2afa9081c9d39abf2cd279216bcd3f4cb68e840c66104bc00d1e86feea", "8b4604ece26b05fc674f5de3ff24a8dc95a9650fbbedbbefcad81783128b676b", "594768274b52adbb4897cb50a84f9346b4784cdfdc58330e1eab51bfc40e5835", "d8e723a1995158102a7d66ead4e8d793d8f6c1f450b88880d0671fcce599d9ba", "7793b68a6e57412971a39ee6b0178ba166afa45db7aa1ab251de61b92693e3c3", "cdcf23d320468ae8bfd327b7314493c67d5393bb9d900d1cd168ea0c42ec5026"],
  step: ["59cc0df1bb0b87a27c4b0e41a67e1f5b67eb228027705804136f222b7e3854b7", "117f80200d4713763b646a31fef72153cb899779f5ae1ece795f01bfd7cab2fc", "8545aa4a0153c87ea9a1e157a0e8542c3bd96c5a566623cca98b3ccde621c480", "6b70cc48053ae663bb848a229fc6e87297df9873784feb3efd8c591aa53ad7ec", "521778e1ee71afeccb41eaa5f07e3b11479baaf676b6a745f70119e463be4b12", "a8bcdf5da03ef45a813c4d956c545067686e49cee99047426fb0a3c4fa63eecd", "9a39b10e98c9d5a3f2d48d4caf8dad5f18e0b1b04cebd45ab8014ffecf295a9a", "43f43c0a5470b3f07f43702a9ac7c6d83a23a7678230a8a2816b989e5ded1053", "7dc7c88dd1d0908628385179c460c523e9ee4ca184156238fd665242c077056c", "b3822616c73a901ba2766247d2ea1ccd2512b7b443aa5954cd27093ca1175834"]
};
type InstalledRecord = { id: string; origin: string; path: string; registration: { modelRef: string } };
export type ContextControlModelUpgrade = {
  changes: ModelFileChange[];
  /** Project registration files that the plan deletes; the system model install replaces them. */
  releasedRegistrations: string[];
  result: { status: "upgraded" | "unchanged"; records: number; recordConversion?: "not_applicable" };
};
/** A definition changed in this Project: the upgrade stops, keeps every file and names the model and file (relative to the Project root). */
const conflict = (root: string, id: string, location: string) => Object.assign(failure("MODEL_INCOMPATIBLE",
  `Context control model ${id} at ${location} differs from every known release; it is now a read-only system model. Move the changes to a model with another ID or restore the file, then rerun memsphere project upgrade`),
  { details: { contextModelConflict: { model: id, file: relative(root, location) } } });

/**
 * Plan, without writing, the takeover of the five context_control models by the system model area.
 * Called inside the project upgrade model operation, which commits these changes together with the
 * system install. Known earlier releases also get their record conversion; unknown definitions block
 * the upgrade and keep every file.
 */
export function planContextControlModelUpgrade(root: string, records: InstalledRecord[], paths: { modelsDirectory: string; registrationDirectory: string }): Promise<ContextControlModelUpgrade> {
  return underContextControlAccess(root, async () => {
    // A root without config.json has no context_control bindings, hence no records to convert.
    const config = await optionalFileBytes(join(root, "config.json")) ? await readBusinessProject(root) : undefined;
    const assets = readContextControlModels();
    const changes: ModelFileChange[] = [];
    const releasedRegistrations: string[] = [];
    const installed = new Map<string, string>();
    for (const asset of assets) {
      const record = records.find(item => item.registration.modelRef === asset.id);
      const projectPath = join(paths.modelsDirectory, asset.id);
      const projectBytes = await optionalFileBytes(projectPath);
      if (record?.origin === "system") {
        if (projectBytes) throw conflict(root, asset.id, projectPath);
        const systemPath = join(paths.registrationDirectory, "system/definitions/json-schema/draft-07", asset.id);
        const systemBytes = await optionalFileBytes(systemPath);
        if (systemBytes) installed.set(asset.id, systemBytes.toString("utf8"));
        continue;
      }
      if (record && record.origin !== "project") throw conflict(root, asset.id, record.path);
      if (!projectBytes) {
        if (record) throw failure("MODEL_INCOMPATIBLE", `Context control model registration has no definition: ${asset.id}`);
        continue;
      }
      installed.set(asset.id, projectBytes.toString("utf8"));
      changes.push({ path: projectPath, before: projectBytes, after: undefined });
      if (record) {
        changes.push({ path: record.path, before: await optionalFileBytes(record.path), after: undefined });
        releasedRegistrations.push(record.path);
      }
    }
    let oldRun = false, oldArchive = false;
    const additive = [] as Array<typeof assets[number] & { oldSource: string }>;
    for (const asset of assets) {
      const source = installed.get(asset.id);
      if (source === undefined) continue;
      const hash = definitionHash(JSON.parse(source.replace(/^\uFEFF/, "")));
      if (isDeepStrictEqual(JSON.parse(source.replace(/^\uFEFF/, "")), asset.definition)) continue;
      if (asset.entity in additiveBaselines && additiveBaselines[asset.entity as keyof typeof additiveBaselines].includes(hash)) { additive.push({ ...asset, oldSource: source }); continue; }
      const archiveCandidate = asset.entity === "run" && hash === "a40aab6755c9b48e29a453125d71f96c5bea758552d46e3ab761003550b814a7";
      const archiveCompatible = asset.entity === "run" && hash === "afbb72e1e4ad2a4f66b39d0f1a2ccd10d26a5b9dab668cc62cfefd0e8fe8b396";
      if (!archiveCandidate && !archiveCompatible && (!(asset.entity in previous) || !previous[asset.entity as keyof typeof previous].includes(hash)))
        throw conflict(root, asset.id, records.find(item => item.registration.modelRef === asset.id)?.origin === "system"
          ? join(paths.registrationDirectory, "system/definitions/json-schema/draft-07", asset.id) : join(paths.modelsDirectory, asset.id));
      if (archiveCandidate) oldArchive = true;
      if (asset.entity === "run" && !archiveCompatible && !archiveCandidate) oldRun = true;
    }
    // Applies to filesystem-json context_control groups only (legacy dataStores or an active StoreSet);
    // TOS groups only ever hold records written in the current format.
    const derived = config && deriveBindings(config);
    const bound = Boolean(derived?.get(storeId("run")));
    const convertible = bound && (["run", "step", "artifact"] as const).every(entity => derived!.get(storeId(entity))?.binding.factory === "memsphere/filesystem-json");
    let count = 0;
    if (convertible) count = await convertRecords(root, config!, assets, additive, oldRun, oldArchive, changes);
    const changed = changes.length > 0 || additive.length > 0 || oldRun || oldArchive;
    return { changes, releasedRegistrations, result: { status: changed ? "upgraded" : "unchanged", records: count,
      ...(bound && !convertible && (additive.length || oldRun || oldArchive) ? { recordConversion: "not_applicable" as const } : {}) } };
  });
}

/** Publish definitions only after every existing record satisfies the new model.
 * In particular, unsupported historical Step states are never silently renamed. */
async function convertRecords(root: string, config: Awaited<ReturnType<typeof readBusinessProject>>, assets: ReturnType<typeof readContextControlModels>,
  additive: Array<ReturnType<typeof readContextControlModels>[number] & { oldSource: string }>, oldRun: boolean, oldArchive: boolean, changes: ModelFileChange[]) {
  let count = 0;
  // A Store directory that was never created (no Run started yet) holds no records to convert.
  const created = async (entity: string) => {
    const directory = (deriveBindings(config).get(storeId(entity as typeof assets[number]["entity"]))?.binding.config as { directory?: string } | undefined)?.directory;
    if (directory === undefined) return false;
    try { return (await stat(resolve(root, directory))).isDirectory(); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
  };
  for (const asset of additive) {
    if (!await created(asset.entity)) continue;
    const oldModel = await checkModelDefinition({}, { modelRef: asset.id, source: asset.oldSource, definition: JSON.parse(asset.oldSource.replace(/^\uFEFF/, "")) });
    const opened = await openBusinessStore({}, root, storeId(asset.entity), { runtime: oldModel.runtime! });
    if (opened.store.kind !== "ValueStore") throw failure("STORE_INCOMPATIBLE", `Expected ValueStore: ${asset.id}`);
    const { runtime } = await checkModelDefinition({}, { modelRef: asset.id, definition: asset.definition, source: asset.source });
    let cursor: string | undefined;
    do {
      const page = await opened.store.list({}, { limit: 1000, cursor });
      for (const item of page.items) {
        const row = await opened.store.get({}, item.id);
        if (!row) throw failure("NOT_FOUND", `Record disappeared: ${item.id}`);
        const value = structuredClone(row.value) as Record<string, unknown>;
        const validation = value.validation as { draftRevision?: unknown } | undefined;
        if (asset.entity === "step" && typeof validation?.draftRevision === "number") {
          if (!Number.isSafeInteger(validation.draftRevision) || validation.draftRevision < 1) throw failure("MODEL_INCOMPATIBLE", "Invalid old draft revision");
          validation.draftRevision = String(validation.draftRevision);
        }
        runtime!.reflect(value);
        if (!isDeepStrictEqual(row.value, value)) {
          if (!opened.directory || opened.binding.factory !== "memsphere/filesystem-json") throw failure("STORE_INCOMPATIBLE", "Revision upgrade requires filesystem-json");
          const path = join(opened.directory, `${item.id}.json`), before = await optionalFileBytes(path);
          changes.push({ path, before, after: Buffer.from(JSON.stringify({ ...row, value, revision: nextPersistedRevision(before), updatedAt: Date.now() }, null, 2) + "\n") });
          count++;
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  if ((oldRun || oldArchive) && await created("run")) {
    // Redo only completes pending Steps, without mutating old or new Run records.
    const service = await openContextControl(root, false, true);
    if (!service) throw failure("INITIALIZATION_INCOMPLETE", "Context control Stores missing");
    // Preserve the old report transition if it stopped before its Run-root write.
    // Capture pending identities before redo completes their Steps; do not write old Runs.
    const pending = new Map<string, Artifact[]>(); let cursor: string | undefined;
    if (oldRun) do {
      const page = await service.stores.artifact.list({}, { limit: 1000, cursor });
      for (const item of page.items) {
        const artifact = (await service.stores.artifact.get({}, item.id))?.value as Artifact | undefined;
        if (artifact?.status !== "submitted") continue;
        const runId = item.id.split("/")[0];
        const step = (await service.stores.step.get({}, `${runId}/${artifact.stepId}`))?.value as Step | undefined;
        if (step?.status !== "done") pending.set(runId, [...(pending.get(runId) ?? []), artifact]);
      }
      cursor = page.nextCursor;
    } while (cursor);
    const runs = await service.listRuns();
    const opened = { store: service.stores.run, binding: deriveBindings(config).get(storeId("run"))!.binding, directory: (await getBusinessBinding(root, storeId("run"))).directory };
    if (opened.store.kind !== "ValueStore" || opened.binding.factory !== "memsphere/filesystem-json") throw failure("UNSUPPORTED_CAPABILITY", "This upgrade requires filesystem-json");
    const asset = assets.find(a => a.entity === "run")!;
    const { runtime } = await checkModelDefinition({}, { modelRef: asset.id, definition: asset.definition, source: asset.source });
    for (const run of runs) {
      const row = await opened.store.get({}, run.id);
      if (!row) throw failure("NOT_FOUND", `Run disappeared: ${run.id}`);
      const old = row.value as Record<string, unknown>;
      const value: Record<string, unknown> = { ...old };
      if (oldRun) {
        const snapshot = await service.snapshot(run.id);
        const automatic = automaticOutputs(snapshot.artifacts, snapshot.completeIds);
        // Preserve all previously visible roots, including deliberately empty or terminal selections.
        let selected = Object.hasOwn(old, "outputArtifactIds") ? old.outputArtifactIds
          : run.status === "running" ? automatic : old.finalArtifactIds;
        if (!Array.isArray(selected) || selected.some(id => typeof id !== "string" || !snapshot.completeIds.includes(id))) throw failure("INVALID_STATE", `Invalid old output roots: ${run.id}`);
        if (Object.hasOwn(old, "outputArtifactIds") && run.status === "running") {
          const resumed = pending.get(run.id) ?? [];
          const replaced = new Set(resumed.flatMap(a => [a.revisedFrom, ...a.dependencies.filter(r => r.kind === "artifact").map(r => r.id)]));
          selected = [...new Set([...(selected as string[]).filter(id => !replaced.has(id)), ...automatic.filter(id => resumed.some(a => a.id === id))])];
        }
        const overrides = outputOverrides(automatic, selected as string[]);

        delete value.outputArtifactIds; delete value.finalArtifactIds;
        if (overrides.addedArtifactIds.length || overrides.removedArtifactIds.length) value.outputOverrides = overrides;
      }
      if (oldArchive && Object.hasOwn(value, "archivedAt")) { value.archived = true; delete value.archivedAt; }
      if (isDeepStrictEqual(old, value)) continue;
      runtime!.reflect(value);
      if (!opened.directory) throw new Error("Context control requires a local filesystem Store");
      const path = join(opened.directory, `${run.id}.json`);
      const before = await optionalFileBytes(path);
      changes.push({ path, before, after: Buffer.from(JSON.stringify({ ...row, value, revision: nextPersistedRevision(before), updatedAt: Date.now() }, null, 2) + "\n") });
      count++;
    }
  }
  return count;
}

/** This migration writes the concrete filesystem envelope, not a public token. */
function nextPersistedRevision(bytes: Buffer | undefined): number {
  const revision: unknown = bytes && JSON.parse(bytes.toString("utf8")).revision;
  if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1 || revision === Number.MAX_SAFE_INTEGER) {
    throw failure("REVISION_OVERFLOW", "Invalid persisted filesystem revision");
  }
  return revision + 1;
}
