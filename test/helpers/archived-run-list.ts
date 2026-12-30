import { readdir, utimes } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { parseRunListFilter } from "../../src/context_control/run-query.js";
import type { ContextControl } from "../../src/context_control/service.js";
import { textContent } from "../../src/context_control/types.js";
import { listArchivedRuns, type ArchivePosition } from "../../src/project/archived-runs.js";
import { openContextControl } from "../../src/project/context-control.js";
import { openRunArchive } from "../../src/project/run-archive.js";
import { initializedContextFixture } from "./initialized-context.js";

export async function finishedRun(service: ContextControl, name: string, tags?: string[]) {
  const run = await service.start(name, "zh-CN", tags ? { tags } : {});
  await service.report(run.id, { name: "A", content: textContent("正文") });
  await service.finish(run.id);
  return run.id;
}

/** Five archived Runs and one that is not, with their list and control over its order. */
export async function listFixture(t: TestContext) {
  const f = await initializedContextFixture(t), service = (await openContextControl(f.root, true))!;
  const ids: string[] = [];
  for (const [name, tag] of [["甲", "a"], ["乙", "b"], ["丙", "a"], ["丁", "b"], ["戊", "a"]]) ids.push(await finishedRun(service, name, [tag]));
  await finishedRun(service, "未归档");
  for (const id of ids) await service.archive(id);
  const recordFile = async (id: string) => {
    for (const group of ["context_control", "context_control_archive"]) {
      const directory = join(f.root, "data", group, "runs");
      const name = (await readdir(directory).catch(() => [] as string[])).find(entry => entry === `${id}.json`);
      if (name) return join(directory, name);
    }
    throw new Error(`no record of ${id}`);
  };
  /** The recorded change times are the list's order, so set them instead of waiting for the clock. */
  const changedInOrder = async (order: string[]) => { for (const [i, id] of order.entries()) { const at = new Date(Date.UTC(2026, 0, 1 + i)); await utimes(await recordFile(id), at, at); } };
  const config = { runsRoot: join(f.root, "runs"), archiveRoot: join(f.root, "archives") };
  const list = async (input: { search?: string; tags?: string[] } = {}, limit = 30, after?: ArchivePosition) =>
    listArchivedRuns(config, await openRunArchive(f.root), parseRunListFilter({ ...input, archived: true }), limit, after);
  const all = async (limit: number) => { const seen: string[] = []; let after: ArchivePosition | undefined; do { const page = await list({}, limit, after); seen.push(...page.rows.map(row => row.id)); after = page.next; } while (after); return seen; };
  return { ...f, ids, list, all, changedInOrder, recordFile };
}
