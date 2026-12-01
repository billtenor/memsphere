// @integration-platform: native — verifies real filesystem, process or build-adapter behavior.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withNativeFileLock } from "../src/file-lock.js";
import type { MemsphereConfig } from "../src/config.js";
import { resolveAvailableProjectControlPlane } from "../src/control-plane/index.js";
import { ConfigDraftValidationError, ConfigRevisionConflictError, editableGlobalConfigDraft, editableProjectConfigDraft, readGlobalConfigDocument, readProjectConfigDocument, validateGlobalConfigDraft, validateProjectConfigDraft, writeGlobalConfigDraft, writeGlobalOperatorToken, writeProjectConfigDraft } from "../src/config-management.js";

async function fixtureConfig() {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-config-management-"));
  const home = join(dir, "home");
  const projectRoot = join(home, "projects", "demo");
  const globalConfigPath = join(home, "config.json");
  const configPath = join(projectRoot, "config.json");
  const memoryRoot = join(projectRoot, "memory");
  await mkdir(memoryRoot, { recursive: true });
  await writeFile(globalConfigPath, `${JSON.stringify({
    language: "zh-CN",
    debug: { agent_review: true },
    view: { host: "127.0.0.1", port: 30002 },
    acp_providers: { codex: { idle_timeout_ms: 90000 } }
  }, null, 2)}\n`);
  await writeFile(configPath, `${JSON.stringify({
    store: { type: "managed", branch: "master", published_revision: "abc123" },
    control_plane: {
      runner: { permissions: ["artifact.read", "decision.decide"] },
      actors: {
        human: {
          kind: "human",
          name: "Architect",
          permissions: ["artifact.read", "decision.assess"]
        },
        agent: {
          kind: "agent",
          name: "Codex reviewer",
          permissions: ["artifact.read"],
          agent: { provider: "codex" }
        }
      }
    }
  }, null, 2)}\n`);
  const resolved: MemsphereConfig = {
    configPath,
    scopeRoot: projectRoot,
    homeRoot: home,
    language: "zh-CN",
    memoryRoot,
    reviewsRoot: join(projectRoot, "reviews"),
    runsRoot: join(projectRoot, "runs"),
    archiveRoot: join(projectRoot, "archives"),
    debug: { agentReview: true, root: join(home, ".runtime", "debug") },
    view: { host: "127.0.0.1", port: 30002 },
    project: {
      name: "demo",
      revision: "abc123",
      store: { type: "managed", branch: "master", published_revision: "abc123" },
      mounted: []
    }
  };
  const globalDocument = await readGlobalConfigDocument(globalConfigPath);
  const projectDocument = await readProjectConfigDocument(configPath, resolved);
  return { dir, home, configPath, globalConfigPath, resolved, globalDocument, projectDocument };
}

test("ordinary config saves ignore the old Project gate and conflicting saves preserve the winner", async () => {
  const f = await fixtureConfig();
  try {
    await mkdir(join(f.resolved.scopeRoot, ".runtime"), { recursive: true });
    await withNativeFileLock(join(f.resolved.scopeRoot, ".runtime", "settings.lock"), async () => {
      const results = await Promise.allSettled(["first/models", "second/models"].map(modelsDirectory => writeProjectConfigDraft({
        document: f.projectDocument, expectedRevision: f.projectDocument.revision,
        draft: { ...editableProjectConfigDraft(f.projectDocument), modelsDirectory }, globalConfigPath: f.globalConfigPath
      })));
      const winners = results.filter(result => result.status === "fulfilled");
      assert.equal(winners.length, 1);
      const loser = results.find(result => result.status === "rejected");
      assert.ok(loser?.status === "rejected" && loser.reason instanceof ConfigRevisionConflictError);
      const latest = await readProjectConfigDocument(f.configPath, f.resolved);
      assert.ok(winners[0].status === "fulfilled");
      assert.equal(latest.raw.modelsDirectory, winners[0].value.raw.modelsDirectory);
      await writeGlobalConfigDraft({ document: f.globalDocument, expectedRevision: f.globalDocument.revision,
        draft: { ...editableGlobalConfigDraft(f.globalDocument), language: "en" } });
    });
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("global and Project config documents have independent revisions and drafts", async () => {
  const fixture = await fixtureConfig();
  try {
    assert.equal(fixture.globalDocument.raw.language, "zh-CN");
    assert.equal(fixture.projectDocument.raw.store.type, "managed");
    assert.match(fixture.globalDocument.revision, /^sha256:[a-f0-9]{64}$/);
    assert.match(fixture.projectDocument.revision, /^sha256:[a-f0-9]{64}$/);
    assert.notEqual(fixture.globalDocument.revision, fixture.projectDocument.revision);
    assert.equal(editableGlobalConfigDraft(fixture.globalDocument).language, "zh-CN");
    assert.equal(editableProjectConfigDraft(fixture.projectDocument).control_plane?.actors.human?.name, "Architect");
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Project model directory saves and reloads without changing Store or Home configuration", async () => {
  const fixture = await fixtureConfig();
  try {
    const draft = { ...editableProjectConfigDraft(fixture.projectDocument), modelsDirectory: "custom/models" };
    const validation = validateProjectConfigDraft(fixture.projectDocument, draft, fixture.globalDocument.raw);
    assert.equal(validation.valid, true);
    assert.equal(validation.resolvedPaths?.modelsDirectory, join(fixture.resolved.scopeRoot, "custom/models"));
    const homeBefore = await readFile(fixture.globalConfigPath, "utf8");
    const saved = await writeProjectConfigDraft({ document: fixture.projectDocument, expectedRevision: fixture.projectDocument.revision,
      draft, globalConfigPath: fixture.globalConfigPath });
    assert.equal(saved.raw.modelsDirectory, "custom/models");
    assert.deepEqual(saved.raw.store, fixture.projectDocument.raw.store);
    assert.equal((await readProjectConfigDocument(fixture.configPath, fixture.resolved)).raw.modelsDirectory, "custom/models");
    assert.equal(await readFile(fixture.globalConfigPath, "utf8"), homeBefore);
    assert.equal(validateProjectConfigDraft(saved, { ...draft, modelsDirectory: " " }, fixture.globalDocument.raw).valid, false);
    assert.equal(validateProjectConfigDraft(saved, { ...draft, modelsDirectory: "bad\0path" }, fixture.globalDocument.raw).valid, false);
    await assert.rejects(writeProjectConfigDraft({ document: fixture.projectDocument, expectedRevision: fixture.projectDocument.revision,
      draft, globalConfigPath: fixture.globalConfigPath }), ConfigRevisionConflictError);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
});

test("fixed View operator token stays secret and survives ordinary Settings saves", async () => {
  const fixture = await fixtureConfig();
  try {
    const configuredToken = "1";
    const configured = await writeGlobalOperatorToken({
      document: fixture.globalDocument,
      expectedRevision: fixture.globalDocument.revision,
      token: configuredToken
    });
    assert.equal(configured.raw.view?.operator_token, configuredToken);
    assert.deepEqual(editableGlobalConfigDraft(configured).view, { host: "127.0.0.1", port: 30002 });

    const saved = await writeGlobalConfigDraft({
      document: configured,
      expectedRevision: configured.revision,
      draft: { ...editableGlobalConfigDraft(configured), language: "en" }
    });
    assert.equal(saved.raw.view?.operator_token, configuredToken);

    const cleared = await writeGlobalOperatorToken({
      document: saved,
      expectedRevision: saved.revision
    });
    assert.equal(cleared.raw.view?.operator_token, undefined);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("global save preserves debug and never writes the Project file", async () => {
  const fixture = await fixtureConfig();
  try {
    const projectBefore = await readFile(fixture.configPath, "utf8");
    const draft = editableGlobalConfigDraft(fixture.globalDocument);
    draft.language = "en";
    const written = await writeGlobalConfigDraft({
      document: fixture.globalDocument,
      expectedRevision: fixture.globalDocument.revision,
      draft,
      projects: [{ name: "demo", config: fixture.projectDocument.raw }]
    });
    const global = JSON.parse(await readFile(fixture.globalConfigPath, "utf8"));
    assert.equal(global.language, "en");
    assert.equal(global.debug.agent_review, true);
    assert.equal(await readFile(fixture.configPath, "utf8"), projectBefore);
    assert.notEqual(written.revision, fixture.globalDocument.revision);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Project save preserves Store and never writes the global file", async () => {
  const fixture = await fixtureConfig();
  try {
    const globalBefore = await readFile(fixture.globalConfigPath, "utf8");
    const draft = editableProjectConfigDraft(fixture.projectDocument);
    draft.control_plane!.actors.human!.name = "Product owner";
    const written = await writeProjectConfigDraft({
      document: fixture.projectDocument,
      expectedRevision: fixture.projectDocument.revision,
      draft,
      globalConfigPath: fixture.globalConfigPath
    });
    const project = JSON.parse(await readFile(fixture.configPath, "utf8"));
    assert.equal(project.control_plane.actors.human.name, "Product owner");
    assert.equal(project.store.published_revision, "abc123");
    assert.equal(await readFile(fixture.globalConfigPath, "utf8"), globalBefore);
    assert.notEqual(written.revision, fixture.projectDocument.revision);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("global Provider reset is rejected when any Project still references it", async () => {
  const fixture = await fixtureConfig();
  try {
    const draft = editableGlobalConfigDraft(fixture.globalDocument);
    delete draft.acp_providers?.codex;
    const validation = validateGlobalConfigDraft(
      fixture.globalDocument,
      draft,
      [{ name: "demo", config: fixture.projectDocument.raw }]
    );
    assert.equal(validation.valid, false);
    assert.equal(validation.errors[0]?.path, "acp_providers.codex");
    assert.match(validation.errors[0]?.message ?? "", /demo.*agent/);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Project Actor references are validated against global ACP Providers", async () => {
  const fixture = await fixtureConfig();
  try {
    const draft = editableProjectConfigDraft(fixture.projectDocument);
    draft.control_plane!.actors.agent!.agent = { provider: "private-provider" };
    const validation = validateProjectConfigDraft(fixture.projectDocument, draft, fixture.globalDocument.raw);
    assert.equal(validation.valid, false);
    assert.match(validation.errors[0]?.message ?? "", /Unknown ACP Provider/);
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("settings save unrelated edits without exposing or overwriting invalid entries", async () => {
  const f = await fixtureConfig();
  try {
    const acpProviders = {
      ...f.globalDocument.raw.acp_providers, claude: { args: ["--unsupported"] }, "future-provider": {},
      qwen: { env: { PRIVATE_TOKEN: "private-provider-value" } }, ["__proto__"]: {}
    };
    const controlPlane = f.projectDocument.raw.control_plane!;
    const actors = {
      ...controlPlane.actors,
      malformed: { kind: "human", private: "private-actor-value" },
      ["__proto__"]: { kind: "human", permissions: [] },
      unavailable: { kind: "agent", permissions: ["artifact.read"], agent: { provider: "claude" } }
    };
    await writeFile(f.globalConfigPath, JSON.stringify({ ...f.globalDocument.raw, acp_providers: acpProviders }));
    await writeFile(f.configPath, JSON.stringify({ ...f.projectDocument.raw, control_plane: { ...controlPlane, actors } }));

    const global = await readGlobalConfigDocument(f.globalConfigPath);
    const project = await readProjectConfigDocument(f.configPath, f.resolved);
    const globalDraft = editableGlobalConfigDraft(global);
    const projectDraft = editableProjectConfigDraft(project);
    assert.deepEqual(Object.keys(globalDraft.acp_providers ?? {}), ["codex"]);
    assert.deepEqual(Object.keys(projectDraft.control_plane?.actors ?? {}), ["human", "agent", "unavailable"]);
    globalDraft.language = "en";
    projectDraft.control_plane!.actors.human.name = "Updated";
    const savedGlobal = await writeGlobalConfigDraft({ document: global, expectedRevision: global.revision, draft: globalDraft, projects: [{ name: "demo", config: project.raw }] });
    const savedProject = await writeProjectConfigDraft({ document: project, expectedRevision: project.revision, draft: projectDraft, globalConfigPath: f.globalConfigPath });

    assert.equal(savedGlobal.raw.language, "en");
    assert.deepEqual(savedGlobal.raw.acp_providers, acpProviders);
    assert.deepEqual(savedProject.raw.control_plane?.actors, { ...actors, human: { ...projectDraft.control_plane!.actors.human } });

    for (const [id, invalid] of [
      ["traex", null], ["codex", { idle_timeout_ms: 0 }], ["qwen", { args: ["--model=unsupported"] }]
    ] as const) {
      const draft = editableGlobalConfigDraft(savedGlobal);
      Object.assign(draft.acp_providers!, { [id]: invalid });
      await assert.rejects(writeGlobalConfigDraft({ document: savedGlobal, expectedRevision: savedGlobal.revision, draft }), error => {
        assert.ok(error instanceof ConfigDraftValidationError);
        assert.ok(error.errors.some(({ path }) => path.startsWith(`acp_providers.${id}`)));
        return true;
      });
      assert.equal(await readFile(f.globalConfigPath, "utf8"), savedGlobal.source);
      assert.equal((await readGlobalConfigDocument(f.globalConfigPath)).revision, savedGlobal.revision);
    }
    for (const [id, invalid] of [
      ["new", 17], ["human", { kind: "human", permissions: ["unknown"] }],
      ["malformed", { kind: "human", permissions: null }], ["__proto__", { kind: "human", permissions: [] }]
    ] as const) {
      const draft = editableProjectConfigDraft(savedProject);
      Object.defineProperty(draft.control_plane!.actors, id, { value: invalid, enumerable: true, configurable: true });
      await assert.rejects(writeProjectConfigDraft({ document: savedProject, expectedRevision: savedProject.revision, draft, globalConfigPath: f.globalConfigPath }), error => {
        assert.ok(error instanceof ConfigDraftValidationError);
        assert.ok(error.errors.some(({ path }) => path.includes(`actors.${id}`)));
        return true;
      });
      assert.equal(await readFile(f.configPath, "utf8"), savedProject.source);
      assert.equal((await readProjectConfigDocument(f.configPath, f.resolved)).revision, savedProject.revision);
    }

    const replacement = editableGlobalConfigDraft(savedGlobal);
    replacement.acp_providers!.qwen = { startup_timeout_ms: 1250 };
    const repairedGlobal = await writeGlobalConfigDraft({
      document: savedGlobal, expectedRevision: savedGlobal.revision, draft: replacement
    });
    const repairedDraft = editableProjectConfigDraft(savedProject);
    repairedDraft.control_plane!.actors.malformed = { kind: "agent", permissions: ["artifact.read"], agent: { provider: "qwen" } };
    const repairedProject = await writeProjectConfigDraft({
      document: savedProject, expectedRevision: savedProject.revision, draft: repairedDraft, globalConfigPath: f.globalConfigPath
    });
    const resolved = resolveAvailableProjectControlPlane(repairedProject.raw.control_plane!, repairedGlobal.raw.acp_providers);
    const recovered = resolved.actors.malformed;
    assert.equal(recovered.kind, "agent");
    assert.equal(recovered.agent.provider, "qwen");
    assert.equal(recovered.agent.startupTimeoutMs, 1250);
    assert.ok(resolved.actorErrors?.has("unavailable"));
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("each config write rejects only its own stale revision", async () => {
  const fixture = await fixtureConfig();
  try {
    const globalDraft = editableGlobalConfigDraft(fixture.globalDocument);
    globalDraft.language = "en";
    await writeFile(fixture.globalConfigPath, JSON.stringify({ language: "en" }));
    await assert.rejects(
      writeGlobalConfigDraft({
        document: fixture.globalDocument,
        expectedRevision: fixture.globalDocument.revision,
        draft: globalDraft
      }),
      ConfigRevisionConflictError
    );

    const projectDraft = editableProjectConfigDraft(fixture.projectDocument);
    const projectSaved = await writeProjectConfigDraft({
      document: fixture.projectDocument,
      expectedRevision: fixture.projectDocument.revision,
      draft: projectDraft,
      globalConfigPath: fixture.globalConfigPath
    });
    assert.equal(projectSaved.raw.store.published_revision, "abc123");
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("registration configuration selects an existing Store and retains independent Store details", async () => {
  const fixture = await fixtureConfig();
  try {
    const draft = { ...editableProjectConfigDraft(fixture.projectDocument), modelRegistration: {
      storeId: "second", stores: {
        first: { factory: "memsphere/filesystem-json" as const, directory: "models/registration-first" },
        second: { factory: "memsphere/filesystem-json" as const, directory: "models/registration-second" }
      }
    } };
    const invalid = validateProjectConfigDraft(fixture.projectDocument, { ...draft, modelRegistration: { ...draft.modelRegistration, storeId: "missing" } }, fixture.globalDocument.raw);
    assert.equal(invalid.valid, false);
    assert.equal(invalid.errors[0]?.path, "modelRegistration.storeId");
    const blank = validateProjectConfigDraft(fixture.projectDocument, { ...draft, modelRegistration: { ...draft.modelRegistration, stores: { first: draft.modelRegistration.stores.first, second: { factory: "memsphere/filesystem-json", directory: " " } } } }, fixture.globalDocument.raw);
    assert.equal(blank.valid, false);
    const saved = await writeProjectConfigDraft({ document: fixture.projectDocument, expectedRevision: fixture.projectDocument.revision, draft, globalConfigPath: fixture.globalConfigPath });
    assert.deepEqual(saved.raw.modelRegistration, draft.modelRegistration);
    assert.deepEqual(saved.raw.store, fixture.projectDocument.raw.store);
    assert.deepEqual(editableProjectConfigDraft(saved).modelRegistration, draft.modelRegistration);
    await assert.rejects(writeProjectConfigDraft({ document: saved, expectedRevision: saved.revision, draft: { ...draft, modelRegistration: { ...draft.modelRegistration, stores: { ...draft.modelRegistration.stores, second: { factory: "memsphere/filesystem-json", directory: "models/json-schema/draft-07" } } } }, globalConfigPath: fixture.globalConfigPath }), /path conflict/);
    assert.equal((await readProjectConfigDocument(fixture.configPath, fixture.resolved)).revision, saved.revision);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
});

test("registration directory switches require explicit migration, preserve bytes and reject stale revision", async () => {
  const fixture = await fixtureConfig();
  try {
    const { initializeProjectModelRegistrations } = await import("../src/project/model-registration.js");
    await mkdir(join(fixture.projectDocument.scopeRoot, "models/json-schema/draft-07"), { recursive: true });
    await writeFile(join(fixture.projectDocument.scopeRoot, "models/json-schema/draft-07/demo.json"), ' {"type":"string","title":"Original"}\n');
    const initialized = await initializeProjectModelRegistrations({}, { root: fixture.projectDocument.scopeRoot });
    let saved = await writeProjectConfigDraft({ document: fixture.projectDocument, expectedRevision: fixture.projectDocument.revision, draft: { ...editableProjectConfigDraft(fixture.projectDocument), modelRegistration: initialized.config }, globalConfigPath: fixture.globalConfigPath });
    const sameDirectory = { ...editableProjectConfigDraft(saved), modelRegistration: { storeId: "alias", stores: { alias: { factory: "memsphere/filesystem-json" as const, directory: "models/registrations" } } } };
    await assert.rejects(writeProjectConfigDraft({ document: saved, expectedRevision: saved.revision, draft: sameDirectory, globalConfigPath: fixture.globalConfigPath }), error => !!error && typeof error === "object" && "code" in error && error.code === "MODEL_REGISTRATION_MIGRATION_REQUIRED");
    const oldDirectory = await realpath(join(saved.scopeRoot, "models/registrations"));
    const oldManifest = await readFile(join(oldDirectory, "initialized.json"));
    const draft = { ...editableProjectConfigDraft(saved), modelRegistration: { storeId: "new", stores: { new: { factory: "memsphere/filesystem-json" as const, directory: "models/next-registration" } } } };
    const save = (revision: string, migrate: boolean) => writeProjectConfigDraft({ document: saved, expectedRevision: revision, draft, globalConfigPath: fixture.globalConfigPath, migrateModelRegistrations: migrate });
    await assert.rejects(save(saved.revision, false), error => !!error && typeof error === "object" && "code" in error && error.code === "MODEL_REGISTRATION_MIGRATION_REQUIRED");
    assert.equal((await readProjectConfigDocument(fixture.configPath, fixture.resolved)).revision, saved.revision);
    await assert.rejects(save("stale", true), ConfigRevisionConflictError);
    await mkdir(join(saved.scopeRoot, ".runtime"), { recursive: true });
    saved = await withNativeFileLock(join(saved.scopeRoot, ".runtime", "settings.lock"), () => save(saved.revision, true));
    assert.equal(saved.raw.modelRegistration?.storeId, "new");
    assert.deepEqual(await readFile(join(saved.scopeRoot, "models/next-registration/initialized.json")), oldManifest);
    assert.deepEqual(await readFile(join(oldDirectory, "initialized.json")), oldManifest);
    assert.ok(saved.raw.modelRegistration?.excludedDirectories?.includes(oldDirectory));
    const withoutExclusions = { ...editableProjectConfigDraft(saved), modelRegistration: { ...saved.raw.modelRegistration!, excludedDirectories: [] } };
    const validation = validateProjectConfigDraft(saved, withoutExclusions, fixture.globalDocument.raw);
    assert.ok(validation.candidate?.modelRegistration?.excludedDirectories?.includes(oldDirectory));
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
});

test("ordinary Project settings saves preserve all business Store bindings", async () => {
  const fixture = await fixtureConfig();
  try {
    const dataStores = { orders: { model: "order.json", kind: "entity", factory: "memsphere/filesystem-json", config: { directory: "data/orders" } } };
    await writeFile(fixture.configPath, JSON.stringify({ ...fixture.projectDocument.raw, dataStores }));
    const latest = await readProjectConfigDocument(fixture.configPath, fixture.resolved);
    const draft = editableProjectConfigDraft(latest); draft.control_plane!.actors.human!.name = "Changed name";
    const saved = await writeProjectConfigDraft({ document: latest, expectedRevision: latest.revision, draft, globalConfigPath: fixture.globalConfigPath });
    assert.deepEqual(saved.raw.dataStores, dataStores);
    assert.deepEqual(JSON.parse(await readFile(fixture.configPath, "utf8")).dataStores, dataStores);
    assert.equal(saved.raw.control_plane?.actors.human?.name, "Changed name");
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
});

test("Project settings reject model directories overlapping any business Store before changing config or data", async () => {
  const fixture = await fixtureConfig();
  try {
    const dataStores = { orders: { model: "order.json", kind: "entity", factory: "memsphere/filesystem-json", config: { directory: "data/orders" } } };
    await writeFile(fixture.configPath, JSON.stringify({ ...fixture.projectDocument.raw, dataStores }));
    const dataPath = join(fixture.resolved.scopeRoot, "data/orders"); await mkdir(dataPath, { recursive: true });
    await writeFile(join(dataPath, "existing.json"), "retained original data");
    const latest = await readProjectConfigDocument(fixture.configPath, fixture.resolved);
    const source = await readFile(fixture.configPath, "utf8");
    const { snapshotTree } = await import("./helpers/business-data.js"); const before = await snapshotTree(dataPath);
    for (const modelsDirectory of ["data", "data/orders", "data/orders/nested"]) {
      await assert.rejects(writeProjectConfigDraft({ document: latest, expectedRevision: latest.revision,
        draft: { ...editableProjectConfigDraft(latest), modelsDirectory }, globalConfigPath: fixture.globalConfigPath }),
      error => !!error && typeof error === "object" && "code" in error && error.code === "STORE_PATH_CONFLICT");
      assert.equal(await readFile(fixture.configPath, "utf8"), source);
      assert.deepEqual(await snapshotTree(dataPath), before);
    }
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
});

test("Runner Agent settings persist independently of ACP and Project permissions", async () => {
  const fixture = await fixtureConfig();
  try {
    const originalProject = await readFile(fixture.configPath, "utf8");
    const document = await readGlobalConfigDocument(fixture.globalConfigPath);
    const draft = editableGlobalConfigDraft(document);
    draft.runner_agents = { codex: { identity_enabled: true, async_enabled: true } };
    const validation = validateGlobalConfigDraft(document, draft);
    assert.equal(validation.valid, true);
    await writeGlobalConfigDraft({ document, expectedRevision: document.revision, draft });
    const updated = await readGlobalConfigDocument(fixture.globalConfigPath);
    assert.deepEqual(editableGlobalConfigDraft(updated).runner_agents, draft.runner_agents);
    assert.deepEqual(updated.raw.acp_providers, document.raw.acp_providers);
    assert.equal(await readFile(fixture.configPath, "utf8"), originalProject);
    assert.equal(validateGlobalConfigDraft(updated, { ...draft, runner_agents: { codex: { identity_enabled: false, async_enabled: true } } }).valid, false);
  } finally { await rm(fixture.dir, { recursive: true, force: true }); }
});

test("TOS binding drafts expose credential references, preserve omitted bindings and reject identity changes", async () => {
  const f = await fixtureConfig();
  try {
    const binding = { kind: "payload", factory: "memsphere/tos", model: "file.json", config: { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "test-bucket", prefix: "records/", mode: "revision", credentials: { source: "settings", id: "test" } } };
    await writeFile(f.configPath, JSON.stringify({ ...f.projectDocument.raw, dataStores: { images: binding } }));
    const document = await readProjectConfigDocument(f.configPath, f.resolved);
    const draft = editableProjectConfigDraft(document);
    assert.deepEqual(draft.dataStores, { images: binding });
    const valid = validateProjectConfigDraft(document, draft, f.globalDocument.raw);
    assert.equal(valid.valid, true);
    assert.ok(valid.normalizedJson?.includes('"images"'));
    const omitted = structuredClone(draft); delete omitted.dataStores;
    assert.deepEqual(validateProjectConfigDraft(document, omitted, f.globalDocument.raw).candidate?.dataStores, draft.dataStores);
    const credentials = structuredClone(draft); (credentials.dataStores!.images.config as any).credentials.id = "replacement";
    assert.equal(validateProjectConfigDraft(document, credentials, f.globalDocument.raw).valid, true);
    for (const [field, value] of [["mode", "raw"], ["bucket", "other-bucket"], ["prefix", "elsewhere/"]]) {
      const changed = structuredClone(draft); (changed.dataStores!.images.config as any)[field] = value;
      assert.equal(validateProjectConfigDraft(document, changed, f.globalDocument.raw).valid, false);
    }
    const removed = { ...draft, dataStores: {} };
    assert.equal(validateProjectConfigDraft(document, removed, f.globalDocument.raw).valid, true);
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});

test("invalid Home JSON diagnostics never include parser excerpts from the credential vault", async () => {
  const f = await fixtureConfig();
  try {
    await writeFile(f.globalConfigPath, "private-vault-material");
    await assert.rejects(readGlobalConfigDocument(f.globalConfigPath), error => {
      assert.ok(error instanceof ConfigDraftValidationError);
      assert.ok(!JSON.stringify(error).includes("private-vault-material"));
      assert.match(error.errors[0].message, /not valid JSON/); return true;
    });
  } finally { await rm(f.dir, { recursive: true, force: true }); }
});
