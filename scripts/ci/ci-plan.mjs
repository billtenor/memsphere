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
const nativeSuites = ["platform-process", "platform-locks", "platform-cli", "platform-rewind", "platform-filesystem", "platform-git", "platform-memory-publication", "platform-upgrade", "platform-context", "platform-artifacts", "platform-models"];
/**
 * One runner has a fixed CPU count, so the system layer is split across runners.
 * Counts follow each platform's relative cost and the account's concurrent-job
 * limits (macOS has the fewest slots); they are not derived from a duration table.
 */
export const systemShards = { "ubuntu-24.04": 3, "macos-latest": 2, "windows-latest": 4 };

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
  const include = systems.flatMap(os => ["unit", "module", ...(profile === "full" ? ["system", "e2e"] : []), ...nativeSuites, ...(profile === "full" || os === "ubuntu-24.04" ? portableSuites : [])].flatMap(suite => {
    const selected = selectTests(files, sources, suite);
    if (!selected.length) return [];
    const runsInDefault = ["unit", "module"].includes(suite) || nativeSuites.includes(suite)
      || (os === "ubuntu-24.04" && portableSuites.includes(suite));
    const layer = ["unit", "module", "system", "e2e"].includes(suite) ? suite : "integration";
    const count = suite === "system" ? Math.min(systemShards[os], selected.length) : 1;
    return Array.from({ length: count }, (_, position) => {
      const row = { os, suite, layer, title: testSuites[suite].title + (count > 1 ? ` ${position + 1}/${count}` : ""),
        shardIndex: position + 1, shardCount: count, timeoutMinutes: runsInDefault ? 5 : 30 };
      // Chromium is installed only for rows whose own files drive a browser.
      row.browser = !["unit", "module"].includes(suite) && rowTests(files, sources, row).some(file => sources[file].includes("helpers/browser") || /from ["']playwright["']/.test(sources[file]));
      return row;
    });
  }));
  const packagedTests = selectWindowsPackageSmokeTests(files);
  for (const os of systems) {
    const runsPackagedTests = profile === "full" && os === "windows-latest";
    const expected = files.filter(file => isWindowsPackageSmokeTest(file) ? runsPackagedTests
      : profile === "full" || (!isSystemTest(file) && !isE2ETest(file) && (os === "ubuntu-24.04" || isUnitTest(file) || isModuleTest(file) || isPlatformTest(file, sources[file])))).sort();
    const assigned = include.filter(row => row.os === os).flatMap(row => rowTests(files, sources, row));
    if (runsPackagedTests) assigned.push(...packagedTests);
    assigned.sort();
    if (JSON.stringify(assigned) !== JSON.stringify(expected)) throw new Error(`Unassigned or duplicate tests on ${os}`);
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
