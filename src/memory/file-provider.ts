import type { MemoryEntity } from "./ast.js";
import type { MemoryProvider, MemoryProviderQuery, ProviderMemoryDescriptor } from "./provider.js";
import { RetiredFlowMemoryError, retiredFlowDescriptor } from "./retired-flow.js";
import { readMemoryRoot } from "./store.js";

export class FileMemoryProvider implements MemoryProvider {
  readonly #memoryRoot: string;
  readonly #entities = new Map<string, MemoryEntity | RetiredFlowMemoryError>();

  constructor(memoryRoot: string, readonly include?: (path: string) => boolean) {
    this.#memoryRoot = memoryRoot;
  }

  async list(query: MemoryProviderQuery = {}): Promise<ProviderMemoryDescriptor[]> {
    const { files, retiredFlowMemories } = await readMemoryRoot(this.#memoryRoot, query.kind, this.include);
    this.#entities.clear();

    const descriptors: ProviderMemoryDescriptor[] = files.map((file) => {
      this.#entities.set(file.path, file.entity);
      return {
        id: file.path,
        kind: file.kind,
        names: [...file.entity.names],
        defines: structuredClone(file.entity.defines)
      };
    });
    for (const memory of retiredFlowMemories) {
      this.#entities.set(memory.path!, new RetiredFlowMemoryError(memory));
      descriptors.push(retiredFlowDescriptor(memory.path!, memory));
    }
    return descriptors;
  }

  async read(id: string): Promise<MemoryEntity> {
    const entity = this.#entities.get(id);
    if (!entity) {
      throw new Error("memory provider id was not returned by the current list operation");
    }
    if (entity instanceof RetiredFlowMemoryError) throw entity;
    return entity;
  }
}
