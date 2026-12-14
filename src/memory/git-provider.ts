import type { MemoryEntity } from "./ast.js";
import { gitOutput, gitReadCommittedFiles } from "../git.js";
import { isMemoryKind, type MemoryKind } from "./kinds.js";
import { join } from "node:path";
import { isRetiredFlowMemoryError, retiredFlowDescriptor, type RetiredFlowMemoryError } from "./retired-flow.js";
import { parseMemoryEntity } from "./store.js";
import { assertExpectedTag, parseMemoryYaml } from "./yaml.js";
import type { MemoryProvider, MemoryProviderQuery, ProviderMemoryDescriptor } from "./provider.js";

export class GitRevisionMemoryProvider implements MemoryProvider {
  readonly #root: string;
  readonly #revision: string;
  readonly #entities = new Map<string, MemoryEntity | RetiredFlowMemoryError>();

  constructor(root: string, revision: string, readonly include?: (path: string) => boolean) {
    this.#root = root;
    this.#revision = revision;
  }

  async list(query: MemoryProviderQuery = {}): Promise<ProviderMemoryDescriptor[]> {
    this.#entities.clear();
    const output = await gitOutput(["ls-tree", "-r", "--name-only", this.#revision], this.#root);
    const paths = output.split("\n").filter(Boolean).filter((path) => path.endsWith(".yaml") || path.endsWith(".yml"));
    const selected = paths.filter((path) => {
      if (this.include && !this.include(path)) return false;
      const kindName = path.split("/")[0];
      return isMemoryKind(kindName) && (!query.kind || query.kind === kindName);
    });
    // Most commands read the catalog. One Git process per file made command
    // latency grow with the Memory size, notably where process creation is slow (Windows).
    const sources = await gitReadCommittedFiles(selected.map((path) => `${this.#revision}:${path}`), this.#root);
    const descriptors: ProviderMemoryDescriptor[] = [];
    for (const [index, path] of selected.entries()) {
      const kind = path.split("/")[0] as MemoryKind;
      const raw = parseMemoryYaml(`${sources[index].trimEnd()}\n`);
      assertExpectedTag(raw, kind, path);
      let entity: MemoryEntity;
      try {
        entity = parseMemoryEntity(kind, raw);
      } catch (error) {
        if (!isRetiredFlowMemoryError(error)) throw error;
        const retired = error.at({ path: join(this.#root, path) });
        this.#entities.set(path, retired);
        descriptors.push(retiredFlowDescriptor(path, retired.memory));
        continue;
      }
      this.#entities.set(path, entity);
      descriptors.push({ id: path, kind, names: [...entity.names], defines: structuredClone(entity.defines) });
    }
    return descriptors;
  }

  async read(id: string): Promise<MemoryEntity> {
    const entity = this.#entities.get(id);
    if (!entity) throw new Error("memory provider id was not returned by the current list operation");
    if (isRetiredFlowMemoryError(entity)) throw entity;
    return entity;
  }
}
