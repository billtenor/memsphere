import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Observation-only test cost report. It never decides pass/fail, never feeds
 * scheduling and keeps no duration table: it only makes each Full run's actual
 * cost, and its change against the latest successful master Full, visible.
 */

/** Top-level node:test cases with their own duration; nested subtests are indented and ignored. */
export function parseTopLevelTests(tap) {
  const tests = [];
  let current;
  for (const line of tap.split(/\r?\n/)) {
    const result = /^(not ok|ok) \d+ - (.*?)(?: # (?:SKIP|TODO)\b.*)?$/.exec(line);
    if (result) { current = { name: result[2], ok: result[1] === "ok" }; continue; }
    const duration = /^ {2}duration_ms: ([\d.]+)$/.exec(line);
    if (duration && current) {
      tests.push({ ...current, seconds: Number(duration[1]) / 1000 });
      current = undefined;
    }
  }
  return tests;
}

const PLATFORMS = { linux: "Linux", darwin: "macOS", win32: "Windows" };
const layerOf = suite => ["unit", "module", "system", "e2e"].includes(suite) ? suite : "integration";

/** Read every runner results JSON below a directory (artifacts are one folder each). */
export async function readResults(directory) {
  let entries;
  try { entries = await readdir(directory, { recursive: true, withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const documents = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const document = JSON.parse(await readFile(join(entry.parentPath ?? entry.path, entry.name), "utf8"));
    if (document && Array.isArray(document.results) && PLATFORMS[document.platform]) documents.push(document);
  }
  return documents;
}

/** Flatten results into per-platform file and case costs. */
export function summarize(documents) {
  const files = new Map(), cases = new Map(), layers = new Map();
  for (const document of documents) {
    const platform = PLATFORMS[document.platform], layer = layerOf(document.suite);
    for (const result of document.results) {
      const layerKey = `${platform}\u0000${layer}`;
      const totals = layers.get(layerKey) ?? { platform, layer, files: 0, cases: 0, seconds: 0 };
      totals.files++; totals.seconds += result.seconds; totals.cases += result.tests?.length ?? 0;
      layers.set(layerKey, totals);
      files.set(`${platform}\u0000${result.file}`, result.seconds);
      for (const test of result.tests ?? []) cases.set(`${platform}\u0000${result.file}\u0000${test.name}`, test.seconds);
    }
  }
  return { files, cases, layers, hasCases: [...documents].some(d => d.results.some(r => Array.isArray(r.tests))) };
}

const cell = text => String(text).replace(/[\r\n]+/g, " ").replace(/[|\\`*_<>[\]]/g, character => `\\${character}`);
const seconds = value => value === undefined ? "–" : `${value.toFixed(1)}s`;
const delta = (now, before) => now === undefined || before === undefined ? "new" : `${now - before >= 0 ? "+" : ""}${(now - before).toFixed(1)}s`;
const platformsInOrder = Object.values(PLATFORMS);

/** Render the Markdown summary. `limit` bounds each table; thresholds only select rows to show. */
export function renderReport(current, baseline, { limit = 20, slowCase = 10, growth = 0.5, minGrowth = 5, baselineLabel } = {}) {
  const now = summarize(current), before = baseline.length ? summarize(baseline) : undefined;
  const lines = ["## Test cost (observation only)", "",
    "Actual CPU seconds per file and case from this run. This report never gates the run; runner timing varies, so read changes as signals to investigate.", ""];
  lines.push(before ? `Baseline: ${baselineLabel ?? "latest successful master Full"}.` : "Baseline: unavailable; deltas are omitted.", "");

  lines.push("### Layers", "", "| Platform | Layer | Files | Cases | CPU time | Δ vs baseline |", "| --- | --- | ---: | ---: | ---: | ---: |");
  const layerRows = [...now.layers.values()].sort((a, b) => platformsInOrder.indexOf(a.platform) - platformsInOrder.indexOf(b.platform) || a.layer.localeCompare(b.layer));
  for (const row of layerRows) {
    const previous = before?.layers.get(`${row.platform}\u0000${row.layer}`);
    lines.push(`| ${row.platform} | ${row.layer} | ${row.files} | ${row.cases || "–"} | ${seconds(row.seconds)} | ${before ? delta(row.seconds, previous?.seconds) : "–"} |`);
  }
  lines.push("");

  if (!now.hasCases) {
    lines.push("Per-case durations were not recorded in this run.");
    return lines.join("\n") + "\n";
  }
  // Group case costs by file and case so the three platforms appear on one row.
  const rows = new Map();
  for (const [key, value] of now.cases) {
    const [platform, file, name] = key.split("\u0000");
    const id = `${file}\u0000${name}`;
    const row = rows.get(id) ?? { file, name, now: {}, before: {} };
    row.now[platform] = value;
    row.before[platform] = before?.cases.get(key);
    rows.set(id, row);
  }
  const peak = row => Math.max(...Object.values(row.now));
  const table = (title, selected, note) => {
    lines.push(`### ${title}`, "");
    if (note) lines.push(note, "");
    if (!selected.length) { lines.push("None.", ""); return; }
    lines.push(`| File | Case | ${platformsInOrder.join(" | ")} | Δ (slowest platform) |`, `| --- | --- | ${platformsInOrder.map(() => "---:").join(" | ")} | ---: |`);
    for (const row of selected.slice(0, limit)) {
      const slowest = Object.entries(row.now).sort((a, b) => b[1] - a[1])[0][0];
      lines.push(`| ${cell(row.file)} | ${cell(row.name)} | ${platformsInOrder.map(p => seconds(row.now[p])).join(" | ")} | ${before && before.hasCases ? delta(row.now[slowest], row.before[slowest]) : "–"} |`);
    }
    lines.push("");
  };
  const all = [...rows.values()].sort((a, b) => peak(b) - peak(a));
  table(`Slowest ${limit} cases`, all);
  if (before?.hasCases) {
    const changed = all.filter(row => Object.entries(row.now).some(([platform, value]) => {
      const previous = row.before[platform];
      return previous === undefined ? value >= slowCase : value - previous >= minGrowth && value >= previous * (1 + growth);
    }));
    table("New or slower cases", changed, `New cases taking at least ${slowCase}s on a platform, or existing cases at least ${Math.round(growth * 100)}% and ${minGrowth}s slower than the baseline.`);
  }
  return lines.join("\n") + "\n";
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [currentDirectory, baselineDirectory, baselineLabel] = process.argv.slice(2);
  if (!currentDirectory) throw new Error("Usage: test-cost-report.mjs <current-results-dir> [baseline-results-dir] [baseline-label]");
  const current = await readResults(currentDirectory);
  const baseline = baselineDirectory ? await readResults(baselineDirectory) : [];
  process.stdout.write(renderReport(current, baseline, { baselineLabel }));
}
