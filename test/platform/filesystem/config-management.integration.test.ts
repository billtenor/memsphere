import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withNativeFileLock } from "../../../src/file-lock.js";
import type { MemsphereConfig } from "../../../src/config.js";
import { ConfigRevisionConflictError, editableProjectConfigDraft, readGlobalConfigDocument, readProjectConfigDocument, validateProjectConfigDraft, writeProjectConfigDraft } from "../../../src/config-management.js";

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

test("registration directory switches require explicit migration, preserve bytes and reject stale revision", async () => {
  const fixture = await fixtureConfig();
  try {
    const { initializeProjectModelRegistrations } = await import("../../../src/project/model-registration.js");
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
