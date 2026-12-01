import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import { parseTopLevelTests, renderReport } from '../../scripts/ci/test-cost-report.mjs';

const tap = [
  'TAP version 13',
  '# Subtest: outer case',
  '    # Subtest: nested step',
  '    ok 1 - nested step',
  '      ---',
  '      duration_ms: 900.5',
  '      ...',
  'ok 1 - outer case',
  '  ---',
  '  duration_ms: 1500.25',
  '  ...',
  'not ok 2 - failing case | with pipe',
  '  ---',
  '  duration_ms: 12000',
  '  ...',
  'ok 3 - skipped case # SKIP not on this platform',
  '  ---',
  '  duration_ms: 0.5',
  '  ...',
  '1..3'
].join('\n');

test('only top-level cases are recorded, with their own duration and outcome', () => {
  assert.deepEqual(parseTopLevelTests(tap), [
    { name: 'outer case', ok: true, seconds: 1.50025 },
    { name: 'failing case | with pipe', ok: false, seconds: 12 },
    { name: 'skipped case', ok: true, seconds: 0.0005 }
  ]);
  assert.deepEqual(parseTopLevelTests('ok 1 - no duration\n1..1\n'), []);
  assert.deepEqual(parseTopLevelTests('ok 1 - windows\r\n  duration_ms: 2000\r\n'), [{ name: 'windows', ok: true, seconds: 2 }]);
});

const document = (platform: string, suite: string, results: unknown[]) => ({ platform, suite, title: suite, seconds: 1, planned: [], results });
const result = (file: string, tests?: Array<[string, number]>) => ({ file, exitCode: 0, signal: null,
  seconds: (tests ?? []).reduce((sum, [, value]) => sum + value, 0) || 1,
  ...(tests ? { tests: tests.map(([name, seconds]) => ({ name, ok: true, seconds })) } : {}) });

test('the report shows layer totals, the slowest cases and changes against the baseline', () => {
  const current = [
    document('win32', 'system', [result('a.system.test.ts', [['stable', 20], ['grew', 30], ['brand new', 15], ['tiny new', 1]])]),
    document('linux', 'system', [result('a.system.test.ts', [['stable', 10], ['grew', 11]])]),
    document('linux', 'platform-git', [result('git.integration.test.ts', [['fast', 0.5]])])
  ];
  const baseline = [
    document('win32', 'system', [result('a.system.test.ts', [['stable', 19], ['grew', 12]])]),
    document('linux', 'system', [result('a.system.test.ts', [['stable', 10], ['grew', 10]])])
  ];
  const report = renderReport(current, baseline, { baselineLabel: 'master Full run 1 (abc1234)' });
  assert.match(report, /observation only/);
  assert.match(report, /Baseline: master Full run 1 \(abc1234\)\./);
  assert.match(report, /\| Windows \| system \| 1 \| 4 \| 66\.0s \| \+35\.0s \|/);
  assert.match(report, /\| Linux \| integration \| 1 \| 1 \| 0\.5s \| new \|/);
  const slowest = report.split('### Slowest')[1].split('###')[0];
  assert.ok(slowest.indexOf('grew') < slowest.indexOf('stable'), 'cases are ordered by their slowest platform');
  assert.match(slowest, /\| a\.system\.test\.ts \| grew \| 11\.0s \| – \| 30\.0s \| \+18\.0s \|/);
  const changed = report.split('### New or slower cases')[1];
  assert.match(changed, /grew/);
  assert.match(changed, /brand new/);
  assert.doesNotMatch(changed, /stable/, 'small drift is not reported');
  assert.doesNotMatch(changed, /tiny new/, 'fast new cases are not reported');
});

test('the report degrades without a baseline or per-case data and escapes table syntax', () => {
  const current = [document('darwin', 'system', [result('b.system.test.ts', [['x | <b>y</b>', 3]])])];
  const report = renderReport(current, []);
  assert.match(report, /Baseline: unavailable/);
  assert.doesNotMatch(report, /New or slower cases/);
  assert.match(report, /x \\\| \\<b\\>y\\<\/b\\>/);
  const legacy = renderReport([document('linux', 'unit', [result('u.unit.test.ts')])], []);
  assert.match(legacy, /Per-case durations were not recorded/);
});

test('the cost report job observes Full runs without gating them', async () => {
  const workflow = parse(await readFile('.github/workflows/ci.yml', 'utf8'));
  const job = workflow.jobs['test-cost-report'];
  assert.equal(job['continue-on-error'], true);
  assert.equal(job.if, "always() && needs.plan.outputs.profile == 'full'");
  assert.equal(job['timeout-minutes'], 5);
  assert.ok(!workflow.jobs['full-result'].needs.includes('test-cost-report'), 'the Full result never waits on the report');
  assert.equal(job.steps.find((step: { id?: string }) => step.id === 'baseline')['continue-on-error'], true);
  assert.ok(job.steps.some((step: { run?: string }) => step.run?.includes('scripts/ci/test-cost-report.mjs') && step.run.includes('GITHUB_STEP_SUMMARY')));
});
