import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { spawnCommand } from "../platform-process.js";
import type { MemsphereConfig } from "../config.js";
import { readBusinessProject } from "../project/business-stores.js";
import { canonicalPath } from "../project/model-storage-paths.js";
import { projectPaths as paths } from "../project/paths.js";
import { CONTEXT_CONTROL_STORE_IDS } from "../project/store-sets/definitions.js";
import { resolveEffectiveBindings } from "../project/store-sets/effective.js";

export type CliRuntimeDescriptor = {
  nodeExecutable: string;
  cliEntrypoint: string;
};

export type AgentReviewCliRuntime = {
  descriptor: CliRuntimeDescriptor;
  directory: string;
  launcherPath: string;
  commandName: string;
  source: "installed" | "development";
  cleanup(): Promise<void>;
};

export function currentCliRuntimeDescriptor(): CliRuntimeDescriptor {
  const cliEntrypoint = process.argv[1];
  if (!cliEntrypoint) throw new Error("cli_runtime_invalid: current CLI entrypoint is unavailable");
  return {
    nodeExecutable: resolve(process.execPath),
    cliEntrypoint: resolve(cliEntrypoint)
  };
}

export async function createAgentReviewCliRuntime(descriptor: CliRuntimeDescriptor): Promise<AgentReviewCliRuntime> {
  assertCliRuntimeDescriptor(descriptor);
  const directory = await mkdtemp(join(tmpdir(), "memsphere-agent-review-"));
  const commandName = "memsphere";
  const launcherPath = join(directory, process.platform === "win32" ? `${commandName}.cmd` : commandName);
  const guardPath = join(directory, "guard.mjs");
  const source = agentReviewCliSource(descriptor);
  await writeFile(guardPath, buildGuard(descriptor), "utf8");
  const launcher = process.platform === "win32"
    ? `@echo off\r\n"${escapeWindows(descriptor.nodeExecutable)}" "${escapeWindows(guardPath)}" %*\r\n`
    : `#!/bin/sh\nexec ${shellQuote(descriptor.nodeExecutable)} ${shellQuote(guardPath)} "$@"\n`;
  await writeFile(launcherPath, launcher, "utf8");
  if (process.platform === "win32") {
    const bashLauncherPath = join(directory, commandName);
    await writeFile(
      bashLauncherPath,
      `#!/bin/sh\nexec ${shellQuote(descriptor.nodeExecutable)} ${shellQuote(guardPath)} "$@"\n`,
      "utf8"
    );
    await chmod(bashLauncherPath, 0o700).catch(() => undefined);
  } else {
    await chmod(launcherPath, 0o700);
  }
  try {
    await preflightLauncher(launcherPath);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  return {
    descriptor,
    directory,
    launcherPath,
    commandName,
    source,
    cleanup: () => rm(directory, { recursive: true, force: true })
  };
}

/**
 * Directories outside the Attempt workspace that the Reviewer's Session
 * launcher writes formal comments and votes to, each taken from its own
 * authority: the Project runs root, the Project `.runtime` lock directory,
 * and the directories of the effective local context_control Stores (remote
 * Stores need none). Nothing else in the Project, such as its config, Memory
 * or archives, is included. Physical paths, because sandboxing Providers
 * reject symlinked directories. Dispatch and try-run share this so their
 * launch materials agree.
 */
export async function resolveReviewWritableRoots(config: Pick<MemsphereConfig, "scopeRoot" | "runsRoot">): Promise<string[]> {
  const projectPaths = paths(config.scopeRoot);
  await mkdir(projectPaths.runtimeRoot, { recursive: true });
  const { bindings } = resolveEffectiveBindings(await readBusinessProject(config.scopeRoot));
  const storeDirectories = CONTEXT_CONTROL_STORE_IDS.flatMap((id) => {
    const binding = bindings.get(id)?.binding;
    return binding?.factory === "memsphere/filesystem-json" || binding?.factory === "memsphere/filesystem"
      ? [resolve(config.scopeRoot, binding.config.directory)]
      : [];
  });
  const roots = await Promise.all([config.runsRoot, projectPaths.runtimeRoot, ...storeDirectories].map(canonicalPath));
  return [...new Set(roots)];
}

export function agentReviewCliSource(descriptor: CliRuntimeDescriptor): "installed" | "development" {
  return descriptor.cliEntrypoint.includes(`${join("node_modules", "memsphere")}`)
    ? "installed"
    : "development";
}

function buildGuard(descriptor: CliRuntimeDescriptor): string {
  // Authorization belongs to the real CLI. Keep its argv identity and module
  // location while avoiding a second Node process for every Reviewer command.
  return `import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
process.argv[1] = resolve(${JSON.stringify(descriptor.cliEntrypoint)});
await import(pathToFileURL(process.argv[1]).href);
`;
}

function assertCliRuntimeDescriptor(descriptor: CliRuntimeDescriptor): void {
  if (!descriptor.nodeExecutable || !resolve(descriptor.nodeExecutable)) {
    throw new Error("cli_runtime_invalid: Node executable is unavailable");
  }
  if (!descriptor.cliEntrypoint || !resolve(descriptor.cliEntrypoint)) {
    throw new Error("cli_runtime_invalid: CLI entrypoint is unavailable");
  }
}

async function preflightLauncher(launcherPath: string): Promise<void> {
  await new Promise<void>((resolveProcess, rejectProcess) => {
    const child = spawnCommand(launcherPath, ["--version"], { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", (error) => rejectProcess(new Error(`cli_launcher_failed: ${error.message}`)));
    child.once("exit", (code) => {
      if (code === 0) resolveProcess();
      else rejectProcess(new Error(`cli_launcher_failed: ${basename(launcherPath)} exited ${code}: ${stderr.trim()}`));
    });
  });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function escapeWindows(value: string): string {
  return value.replaceAll('"', '""');
}
