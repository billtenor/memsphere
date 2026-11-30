import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm, appendFile, access } from 'node:fs/promises';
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
const files = {
  cli: 'test/procedure-graph-cli.system.test.ts',
  browser: 'test/view-responsive.system.test.ts',
};
for (const file of Object.values(files)) await access(file);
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
  const cache = await mkdtemp(join(dir, key + '-cache-'));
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
    const measurement = { kind: 'test', phase, label, file: files[label], startedAt, seconds, exitCode,
      signal, error: spawnError, cpuBusy: total > 0 ? 1 - (after.idle - before.idle) / total : null, samples };
    await record(measurement);
    console.log(JSON.stringify({ ...measurement, samples: samples.length }));
    if (exitCode !== 0 || signal || spawnError) errors.push(key);
  } finally {
    clearInterval(interval);
    await rm(home, { recursive: true, force: true });
    await rm(cache, { recursive: true, force: true });
  }
}
try {
  await measure('isolated-before', 'cli');
  await measure('isolated-before', 'browser');
  await Promise.all([measure('overlap', 'cli'), measure('overlap', 'browser')]);
  await measure('isolated-after', 'browser');
  await measure('isolated-after', 'cli');
  if (errors.length) throw new Error('Test did not pass: ' + errors.join(', '));
} finally {
  await rm(dir, { recursive: true, force: true });
}
