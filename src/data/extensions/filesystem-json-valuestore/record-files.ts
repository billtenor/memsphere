import type { Context } from "../../api/context.js";
import { isCode, listRelativeFiles, resolveFileParent } from "../shared/filesystem.js";
import { assertMetadataDirectory } from "./revision-state.js";

/**
 * List record IDs with their file modification time, without reading any record.
 * `parent` limits the listing to the IDs `<parent>/…` and only visits that directory. Not part of the package exports.
 */
export async function listRecordFiles(context: Context, directory: string, parent?: string): Promise<Array<{ id: string; modifiedAt: number }>> {
  await assertMetadataDirectory(context, directory);
  let root = directory;
  if (parent !== undefined) {
    const target = await resolveFileParent(context, directory, `${parent}/_`);
    if (!target) return [];
    root = target.directory;
  }
  let files: Awaited<ReturnType<typeof listRelativeFiles>>;
  try { files = await listRelativeFiles(context, root); }
  catch (error) {
    if (parent !== undefined && isCode(error, "ENOENT")) return [];
    throw error;
  }
  return files.filter(file => file.name.endsWith(".json"))
    .map(file => ({ id: `${parent === undefined ? "" : `${parent}/`}${file.name.slice(0, -5)}`, modifiedAt: file.modifiedAt }));
}
