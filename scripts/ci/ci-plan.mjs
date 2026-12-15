import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { discoverTestFiles, selectTests, shardTests, testSuites, isUnitTest, isModuleTest, isIntegrationTest, isSystemTest, isE2ETest, isPlatformTest, isWindowsPackageSmokeTest, selectWindowsPackageSmokeTests } from "./test-plan.mjs";

export function ciProfile(event, input = "default") {
  if (event === "push") return "full";
  if (event !== "workflow_dispatch") return "default";
  if (!["default", "full"].includes(input)) throw new Error(`Unknown CI profile: ${input}`);
  return input;
}

const systems = ["ubuntu-24.04", "macos-latest", "windows-latest"];
const portableSuites = ["integration-model-ui", "integration-review-ui", "integration-cli", "integration-memory-and-projects", "integration-runtime-core"];
const osContractSuites = ["platform-process", "platform-locks", "platform-cli", "platform-rewind", "platform-filesystem", "platform-git", "platform-memory-publication"];
/**
 * One runner has a fixed CPU count, so the system layer is split across runners.
 * Counts follow each platform's relative cost and the account's concurrent-job
 * limits (macOS has the fewest slots); they are not derived from a duration table.
 * Linux also runs the system layer in default, which makes PR CI about a minute
 * longer. Its shards keep the slowest one as short as the Linux job budget allows;
 * the heaviest single file (about 2.5 minutes) sets the floor that more shards cannot lower.
 */
export const systemShards = { "ubuntu-24.04": 7, "macos-latest": 2, "windows-latest": 4 };
/**
 * Test files are organized by business responsibility; CI jobs are grouped by
 * execution policy (OS, profile, deadline) and sharded by capacity.
 * - macOS has the scarcest runners and spends most of a small job on setup: its
 *   OS contracts (default and full) and its portable integration (full only)
 *   each run as one group; shard counts live in the table below.
 * - Linux runs all integration in default and full under one deadline, so it is a
 *   single group. Its files are short, so few shards suffice and the runner slots
 *   go to the Linux system layer, which default also runs.
 * Windows keeps its per-responsibility jobs until its shard balance is measured.
 */
export const shardedIntegration = {
  "macos-latest": { platform: 1, "integration-portable": 1 },
  "ubuntu-24.04": { integration: 6 }
};
const defaultIntegration = { "macos-latest": ["platform"], "ubuntu-24.04": ["integration"] };
const integrationSuites = (os, profile) => shardedIntegration[os]
  ? Object.keys(shardedIntegration[os]).filter(suite => profile === "full" || defaultIntegration[os].includes(suite))
  : [...osContractSuites, ...(profile === "full" ? portableSuites : [])];
/**
 * Default runs every layer on Linux, so a change that breaks a system or
 * end-to-end test fails before merge. Other systems run these layers only in
 * full, keeping PR CI short.
 */
const defaultSystemAndE2eLayers = { "ubuntu-24.04": ["system", "e2e"] };
/** Job deadlines: fast layers, system and end-to-end layers that default runs, and full-only additions. */
const timeouts = { fast: 5, systemAndE2e: 10, fullOnly: 30 };
const shardCount = (os, suite) => suite === "system" ? systemShards[os] : shardedIntegration[os]?.[suite] ?? 1;

/** The files a matrix row executes: its suite selection, narrowed to its shard. */
export function rowTests(files, sources, row) {
  const selected = selectTests(files, sources, row.suite);
  return row.shardCount > 1 ? shardTests(selected, { index: row.shardIndex, count: row.shardCount }) : selected;
}

export function createCiPlan(profile, files, sources) {
  if (!["default", "full"].includes(profile)) throw new Error(`Unknown CI profile: ${profile}`);
  if (!selectTests(files, sources, "unit").length) throw new Error("No unit tests discovered");
  const unknown = files.filter(file => !isUnitTest(file) && !isModuleTest(file) && !isIntegrationTest(file) && !isSystemTest(file) && !isE2ETest(file));
  if (unknown.length) throw new Error(`Tests need an explicit layer suffix: ${unknown.join(", ")}`);
  const include = systems.flatMap(os => ["unit", "module", ...(profile === "full" ? ["system", "e2e"] : defaultSystemAndE2eLayers[os] ?? []), ...integrationSuites(os, profile)].flatMap(suite => {
    const selected = selectTests(files, sources, suite);
    if (!selected.length) return [];
    const systemOrE2e = ["system", "e2e"].includes(suite);
    const runsInDefault = ["unit", "module"].includes(suite) || osContractSuites.includes(suite) || (defaultIntegration[os] ?? []).includes(suite) || (defaultSystemAndE2eLayers[os] ?? []).includes(suite);
    const layer = ["unit", "module", "system", "e2e"].includes(suite) ? suite : "integration";
    const timeoutMinutes = !runsInDefault ? timeouts.fullOnly : systemOrE2e ? timeouts.systemAndE2e : timeouts.fast;
    const count = Math.min(shardCount(os, suite), selected.length);
    return Array.from({ length: count }, (_, position) => {
      const row = { os, suite, layer, title: testSuites[suite].title + (count > 1 ? ` ${position + 1}/${count}` : "") + (systemOrE2e && !runsInDefault ? " · full only" : ""),
        shardIndex: position + 1, shardCount: count, timeoutMinutes };
      // Chromium is installed only for rows whose own files drive a browser.
      row.browser = !["unit", "module"].includes(suite) && rowTests(files, sources, row).some(file => sources[file].includes("helpers/browser") || /from ["']playwright["']/.test(sources[file]));
      return row;
    });
  }));
  const packagedTests = selectWindowsPackageSmokeTests(files);
  for (const os of systems) {
    const runsPackagedTests = profile === "full" && os === "windows-latest";
    const expected = files.filter(file => isWindowsPackageSmokeTest(file) ? runsPackagedTests
      : profile === "full" || os === "ubuntu-24.04" || (!isSystemTest(file) && !isE2ETest(file) && (isUnitTest(file) || isModuleTest(file) || isPlatformTest(file)))).sort();
    const assigned = include.filter(row => row.os === os).flatMap(row => rowTests(files, sources, row));
    if (runsPackagedTests) assigned.push(...packagedTests);
    assigned.sort();
    if (JSON.stringify(assigned) !== JSON.stringify(expected)) {
      const count = list => list.reduce((counts, file) => counts.set(file, (counts.get(file) ?? 0) + 1), new Map());
      const got = count(assigned), want = count(expected);
      const unassigned = [...want.keys()].filter(file => !got.has(file));
      const duplicate = [...got].filter(([file, n]) => n > (want.get(file) ?? 0)).map(([file]) => file);
      throw new Error(`Unassigned or duplicate tests on ${os}: unassigned=[${unassigned.join(", ")}] duplicate=[${duplicate.join(", ")}]`);
    }
  }
  return { include };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const directory = fileURLToPath(new URL("../../test/", import.meta.url));
  const files = await discoverTestFiles(directory);
  const sources = Object.fromEntries(await Promise.all(files.map(async file => [file, await readFile(join(directory, file), "utf8")])));
  const profile = ciProfile(process.env.GITHUB_EVENT_NAME, process.env.CI_PROFILE);
  console.log(`profile=${profile}`);
  const plan = createCiPlan(profile, files, sources);
  console.log(`matrix=${JSON.stringify(plan)}`);
  console.log(`unit_matrix=${JSON.stringify({include: plan.include.filter(row => row.layer === "unit")})}`);
  console.log(`module_matrix=${JSON.stringify({include: plan.include.filter(row => row.layer === "module")})}`);
  console.log(`system_matrix=${JSON.stringify({include: plan.include.filter(row => row.layer === "system" || row.layer === "e2e")})}`);
  console.log(`integration_matrix=${JSON.stringify({include: plan.include.filter(row => row.layer === "integration")})}`);
}
