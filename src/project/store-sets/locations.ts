import { isAbsolute, relative, resolve, sep } from "node:path";
import { canonicalPath, within } from "../model-storage-paths.js";
import type { BusinessStoreBinding } from "../model.js";

/**
 * Persistent location identity.
 * - Directories inside the Project root are stored relative to it, so moving or
 *   re-registering the whole Project keeps the identity.
 * - Directories outside the root use their canonical absolute path.
 * - TOS locations use region, bucket and normalized prefix; the endpoint follows the region.
 */
export type LocationId = string;

export async function locationIdOf(root: string, binding: BusinessStoreBinding): Promise<LocationId> {
  if (binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json") {
    const prefix = binding.config.prefix.replace(/\/+$/, "") + "/";
    return `tos:${binding.config.region}/${binding.config.bucket}/${prefix}`;
  }
  const canonicalRoot = await canonicalPath(root);
  const directory = await canonicalPath(resolve(root, binding.config.directory));
  if (within(directory, canonicalRoot)) return `fs:rel:${relative(canonicalRoot, directory).split(sep).join("/") || "."}`;
  return `fs:abs:${directory}`;
}

type Coordinate = { kind: "fs"; path: string } | { kind: "tos"; scope: string; prefix: string };

async function coordinateOf(root: string, id: LocationId): Promise<Coordinate> {
  if (id.startsWith("tos:")) {
    const rest = id.slice(4);
    const [region, bucket, ...prefix] = rest.split("/");
    return { kind: "tos", scope: `${region}/${bucket}`, prefix: prefix.join("/") };
  }
  if (id.startsWith("fs:rel:")) return { kind: "fs", path: resolve(await canonicalPath(root), id.slice(7)) };
  if (id.startsWith("fs:abs:")) {
    const path = id.slice(7);
    return { kind: "fs", path: isAbsolute(path) ? path : resolve(path) };
  }
  throw Object.assign(new Error(`Invalid location identity: ${id}`), { code: "STORE_BINDING_LEDGER_INVALID" });
}

/** Overlap uses the same rules as Store placement: nested directories or nested TOS prefixes overlap. */
export async function locationsOverlap(root: string, a: LocationId, b: LocationId): Promise<boolean> {
  const [x, y] = [await coordinateOf(root, a), await coordinateOf(root, b)];
  if (x.kind === "fs" && y.kind === "fs") return within(x.path, y.path) || within(y.path, x.path);
  if (x.kind === "tos" && y.kind === "tos") return x.scope === y.scope && (x.prefix.startsWith(y.prefix) || y.prefix.startsWith(x.prefix));
  return false;
}
