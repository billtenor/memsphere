import assert from "node:assert/strict";
import test from "node:test";
import { publicCommandError } from "../src/commands/cli-errors.js";
import { renderCliError } from "../src/commands/output.js";
import { RetiredFlowMemoryError } from "../src/memory/retired-flow.js";
import { RetiredFlowRunError } from "../src/run/retired-flow-run.js";

const projectMemory = new RetiredFlowMemoryError({ kind: "procedures", names: ["old-flow"], path: "/project/memory/procedures/old.yaml" });
const appMemory = projectMemory.at({ app: "org.example.app" });

test("FLOW_MEMORY_RETIRED keeps the location for Project Memory and the App for App Memory", () => {
  assert.deepEqual(publicCommandError(projectMemory), {
    code: "FLOW_MEMORY_RETIRED", details: { reference: "procedures/old-flow", path: "/project/memory/procedures/old.yaml", app: undefined }
  });
  assert.deepEqual(publicCommandError(appMemory), {
    code: "FLOW_MEMORY_RETIRED", details: { reference: "procedures/old-flow", path: undefined, app: "org.example.app" }
  });
});

test("each retired flow error renders exactly its own next step in both languages", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const project = renderCliError(publicCommandError(projectMemory), "text", locale);
    assert.match(project, /FLOW_MEMORY_RETIRED/);
    assert.match(project, /migrate procedure-flow-graph/);
    assert.match(project, /\/project\/memory\/procedures\/old\.yaml/);
    assert.match(project, /0\.1\.5/);

    const app = renderCliError(publicCommandError(appMemory), "text", locale);
    assert.doesNotMatch(app, /procedure-flow-graph/);
    assert.match(app, /org\.example\.app/);
    assert.match(app, /0\.1\.5/);

    const running = renderCliError(publicCommandError(new RetiredFlowRunError({ id: "run-1", state: "running" })), "text", locale);
    assert.match(running, /FLOW_RUN_RETIRED/);
    assert.match(running, /0\.1\.5/);
    assert.match(running, /run-1/);
    assert.doesNotMatch(running, /run-flow-graph/);

    for (const state of ["finished", "archived"] as const) {
      const finished = renderCliError(publicCommandError(new RetiredFlowRunError({ id: "run-2", state })), "text", locale);
      assert.match(finished, /migrate run-flow-graph/);
      assert.doesNotMatch(finished, /0\.1\.5/);
    }
  }
});

test("JSON errors carry only the public facts", () => {
  const json = JSON.parse(renderCliError(publicCommandError(new RetiredFlowRunError({ id: "run-1", state: "running" })), "json", "en"));
  assert.deepEqual(json, { error: { code: "FLOW_RUN_RETIRED", details: { runId: "run-1", state: "running" } } });
  const memory = JSON.parse(renderCliError(publicCommandError(appMemory), "json", "en"));
  assert.deepEqual(memory, { error: { code: "FLOW_MEMORY_RETIRED", details: { reference: "procedures/old-flow", app: "org.example.app" } } });
});
