import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { discoverTestFiles, parseShard, selectTests, shardTests, testSuites } from "./test-plan.mjs";
import { runTestFiles } from "./test-runner.mjs";

async function main(args) {
  const testDirectory = fileURLToPath(new URL("../../test/", import.meta.url));
  const files = (await discoverTestFiles(testDirectory)).map(name => resolve(testDirectory, name));
  const nodeArguments = [];
  let concurrency = availableParallelism();
  let suite = "regression";
  let listOnly = false;
  let resultsPath = process.env.CI_TEST_RESULTS;
  let shard = { index: 1, count: 1 };
  for (const argument of args) {
    if (argument.startsWith("--test-concurrency=")) concurrency = Number(argument.split("=")[1]);
    else if (argument.startsWith("--suite=")) suite = argument.slice(8);
    else if (argument.startsWith("--shard=")) shard = parseShard(argument.slice(8));
    else if (argument === "--list") listOnly = true;
    else if (argument.startsWith("--results=")) resultsPath = argument.slice(10);
    else nodeArguments.push(argument);
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("Concurrency must be a positive integer");
  const sources = Object.fromEntries(await Promise.all(files.map(async file => [file, await readFile(file, "utf8")])));
  const selected = shardTests(selectTests(files, sources, suite), shard);
  const title = (suite === "all" ? "All tests" : testSuites[suite].title)
    + (shard.count > 1 ? ` ${shard.index}/${shard.count}` : "");
  if (listOnly) {
    console.log(JSON.stringify({ suite, title, files: selected }, null, 2));
    return 0;
  }
  return (await runTestFiles({ testDirectory, selected, fileCount: files.length, suite, title,
    concurrency, nodeArguments, resultsPath, shard })).exitCode;
}

process.exitCode = await main(process.argv.slice(2));
