import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, appendFile, access, readFile, writeFile } from 'node:fs/promises';
import { cpus, availableParallelism, freemem, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';

const target = '810fb328ac7a1e183b95acebbe97558376f431a6';
const ref = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
if (process.platform !== 'win32' || ref.status !== 0 || ref.stdout.trim() !== target) {
  throw new Error('This diagnostic must run on Windows in the exact target checkout.');
}
const root = resolve('..', 'diagnostic-results');
await mkdir(root, { recursive: true });
const dir = await mkdtemp(join(process.env.RUNNER_TEMP, 'windows-system-1001-'));
const named = "Step configuration changes only selected fields and Continue rejects another Run's targets";
const files = {
  named: 'test/exploration-schema-review.system.test.ts',
  evidence: 'test/graph-review-cli-evidence.system.test.ts',
  schema: 'test/graph-schema-cli.system.test.ts',
  browser: 'test/graph-schema-view-browser.system.test.ts',
};
for (const file of Object.values(files)) await access(file);
const original = await readFile(files.named, 'utf8');
const normalized = original.replaceAll('\r\n', '\n');
const startAt = normalized.indexOf('test("' + named + '"');
const endAt = normalized.indexOf('\n});', startAt);
if (startAt < 0 || endAt < 0) throw new Error('Target case not found');
let block = normalized.slice(startAt, endAt);
function insertOnce(before, after) {
  if (block.split(before).length !== 2) throw new Error('Unexpected target source: ' + before);
  block = block.replace(before, after);
}
insertOnce('  const f = await fixture(t);', '  const phaseStarted = performance.now();\n'
  + '  const phase = (label: string) => console.error("MSPHERE_PHASE " + label + " " + Math.round(performance.now() - phaseStarted) + " " + new Date().toISOString());\n'
  + '  phase("fixture-start");\n  const f = await fixture(t);\n  phase("fixture-complete");');
for (const [line, stage] of [
  ['  const configured =', 'configuration-start'],
  ['  for (const [option, field]', 'configure-clear-start'],
  ['  const other =', 'bound-continue-start'],
  ['  const repository =', 'repository-checks-start'],
]) insertOnce(line, '  phase("' + stage + '");\n' + line);
insertOnce('  assert.deepEqual(await repository.list(other), []);',
  '  assert.deepEqual(await repository.list(other), []);\n  phase("checks-complete");');
const instrumented = normalized.slice(0, startAt) + block + normalized.slice(endAt);
const trace = join(root, 'results.jsonl');
const record = value => appendFile(trace, JSON.stringify(value) + '\n');
const cpuSnapshot = () => cpus().reduce((s, c) => ({
  idle: s.idle + c.times.idle,
  total: s.total + Object.values(c.times).reduce((a, b) => a + b, 0),
}), { idle: 0, total: 0 });
await record({ kind: 'runner', target, image: process.env.ImageVersion ?? null, imageOS: process.env.ImageOS ?? null,
  node: process.version, cores: availableParallelism(), memory: totalmem() });
const errors = [];
async function measure(phase, label) {
  const key = phase + '-' + label;
  const home = await mkdtemp(join(dir, key + '-home-'));
  const cache = join(dir, phase + '-shared-cache');
  await mkdir(cache, { recursive: true });
  const stdout = createWriteStream(join(root, key + '.tap'));
  const stderr = createWriteStream(join(root, key + '.stderr'));
  const args = ['--import', 'tsx', '--test', '--test-concurrency=1', files[label]];
  const before = cpuSnapshot();
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const child = spawn(process.execPath, args, {
    env: { ...process.env, MEMSPHERE_HOME: home, NODE_COMPILE_CACHE: cache },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  let spawnError;
  child.on('error', e => { spawnError = e.message; });
  const stdoutDone = once(stdout, 'finish');
  const stderrDone = once(stderr, 'finish');
  const closed = new Promise(ok => child.once('close', (...result) => ok(result)));
  const samples = [];
  const interval = setInterval(() => {
    samples.push({ seconds: (performance.now() - start) / 1000, cpu: cpuSnapshot(), freeBytes: freemem() });
  }, 5000);
  try {
    const [exitCode, signal] = await closed;
    const seconds = (performance.now() - start) / 1000;
    const after = cpuSnapshot();
    const total = after.total - before.total;
    await Promise.all([stdoutDone, stderrDone]);
    const measurement = { kind: 'test', phase, label, file: files[label] ?? 'dist/cli.js --version', startedAt, seconds, exitCode,
      signal, error: spawnError, cpuBusy: total > 0 ? 1 - (after.idle - before.idle) / total : null, samples };
    await record(measurement);
    console.log(JSON.stringify({ ...measurement, samples: samples.length }));
    if (exitCode !== 0 || signal || spawnError) errors.push(key);
  } finally {
    clearInterval(interval);
    await rm(home, { recursive: true, force: true });
  }
}
const wait = (ms) => new Promise(resolve => setTimeout(resolve, ms));
try {
  await writeFile(files.named, instrumented);
  await measure('isolated-before', 'named');
  await Promise.all([
    measure('four-files', 'named'),
    wait(13000).then(() => measure('four-files', 'evidence')),
    wait(27000).then(() => measure('four-files', 'schema')),
    wait(65000).then(() => measure('four-files', 'browser')),
  ]);
  await measure('isolated-after', 'named');
  if (errors.length) throw new Error('Test did not pass: ' + errors.join(', '));
} finally {
  await writeFile(files.named, original);
  await rm(dir, { recursive: true, force: true });
}
