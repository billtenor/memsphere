import assert from "node:assert/strict";
import { installSystemModels } from "./context-control.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { TestContext } from "node:test";
import { businessFixture } from "./business-data.js";
import { ownTestProcess } from "./owned-process.js";
import { activateDefaultContextControl } from "../../src/project/store-sets/bootstrap.js";

const cliPath = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
export type Fixture = Awaited<ReturnType<typeof businessFixture>>;
export type Result = { code: number | null; stdout: string; stderr: string };

/** Run the built CLI against the fixture's Home and Project. */
export function cli(t: TestContext, fixture: Fixture, args: string[], env: Record<string, string> = {}): Promise<Result> {
  t.signal.throwIfAborted();
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd: fixture.cwd, env: { ...process.env, MEMSPHERE_HOME: fixture.home, MEMSPHERE_PROJECT: "test-project", ...env }, stdio: ["ignore", "pipe", "pipe"]
  });
  ownTestProcess(child, t.signal, fixture.beforeCleanup);
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout.on("data", chunk => stdout.push(chunk)); child.stderr.on("data", chunk => stderr.push(chunk));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
  });
}
export function ok(result: Result): any {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}
export function fails(result: Result, code: string): void {
  assert.equal(result.code, 1, result.stdout);
  assert.equal(JSON.parse(result.stderr).error.code, code);
}
/** Execute a returned nextAction exactly as given (its args already carry --project). */
export function runAction(t: TestContext, fixture: Fixture, action: { launcher: string; args: string[] }) {
  assert.equal(action.launcher, "memsphere");
  return cli(t, fixture, [...action.args, "--output", "json"]);
}
export async function migratedFixture(t: TestContext, schemas: Parameters<typeof businessFixture>[1] = {}) {
  const fixture = await businessFixture(t, schemas);
  await installSystemModels(fixture.root); await activateDefaultContextControl(fixture.root, { writer: "project-create" });
  return fixture;
}
export const ccDefinition = (root: string, overrides: Record<string, string> = {}) => ({
  template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: `${root}/{{name}}` } },
  members: Object.fromEntries(["runs", "steps", "artifacts", "externals", "reviews"].map(name => [`context_control/${name}`, { entity: name.replace(/s$/, ""), name: overrides[name] ?? name }]))
});
