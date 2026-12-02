import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parse } from 'yaml';
import { ciProfile, createCiPlan, rowTests, shardedIntegration, systemShards } from '../../scripts/ci/ci-plan.mjs';
import { parseShard, selectTests, selectWindowsPackageSmokeTests, shardTests } from '../../scripts/ci/test-plan.mjs';
const workflow = parse(await readFile('.github/workflows/ci.yml', 'utf8'));
const files = ['memory.unit.test.ts', 'nested/new.unit.test.ts', 'business.module.test.ts', 'future/business.module.test.ts', 'platform/process/future-osContracts.integration.test.ts', 'platform/filesystem/future-paths.integration.test.ts', 'domain.integration.test.ts', 'browser.system.test.ts', 'journey.e2e.test.ts'];
const sources = Object.fromEntries(files.map(file => [file, file === 'browser.system.test.ts' ? 'helpers/browser' : '']));
const systems = ['ubuntu-24.04','macos-latest','windows-latest'];

test('every profile runs every unit on all systems without mixing integration into a unit job', () => {
  for (const profile of ['default', 'full']) {
    const rows = createCiPlan(profile, files, sources).include.filter(row => row.layer === 'unit');
    assert.deepEqual(rows.map(row => row.os), systems);
    for (const row of rows) {
      assert.equal(row.suite,'unit');assert.equal(row.browser,false);
      assert.deepEqual(selectTests(files,sources,row.suite),['memory.unit.test.ts','nested/new.unit.test.ts']);
    }
  }
  assert.throws(()=>createCiPlan('default',['integration.test.ts'],{'integration.test.ts':''}),/No unit tests/);
});

test('default runs portable integration on Linux and OS contracts on all systems', () => {
  const rows=createCiPlan('default',files,sources).include;
  for (const os of systems) {
    const integration=rows.filter(row=>row.os===os&&row.layer==='integration').flatMap(row=>rowTests(files,sources,row));
    const expected=os==='ubuntu-24.04'?files.filter(file=>file.endsWith('.integration.test.ts')):files.filter(file=>file.startsWith('platform/'));
    assert.deepEqual(integration.sort(),expected.sort());
  }
});

test('full assigns every discovered layer exactly once per system', () => {
  for (const os of systems) {
    const assigned=createCiPlan('full',files,sources).include.filter(row=>row.os===os).flatMap(row=>rowTests(files,sources,row));
    assert.deepEqual(assigned.sort(),[...files].sort());
  }
  // An unregistered platform directory fails the plan and names the file that no job runs.
  assert.throws(()=>createCiPlan('full',[...files,'platform/unowned/new.integration.test.ts'],{...sources,'platform/unowned/new.integration.test.ts':''}),/Unassigned or duplicate tests on windows-latest: unassigned=\[platform\/unowned\/new\.integration\.test\.ts\] duplicate=\[\]/);
});

test('unit and integration jobs are separate and retain their configured execution limits', () => {
  for (const name of ['unit-tests','module-tests','full-result'])assert.equal(workflow.jobs[name]['timeout-minutes'],5);
  const unit=workflow.jobs['unit-tests'],integration=workflow.jobs['integration-tests'];
  assert.equal(integration['timeout-minutes'],'${{ matrix.timeoutMinutes }}');
  assert.equal(unit.strategy.matrix,'${{ fromJSON(needs.plan.outputs.unit_matrix) }}');
  assert.equal(integration.strategy.matrix,'${{ fromJSON(needs.plan.outputs.integration_matrix) }}');
  assert(unit.steps.some(step=>step.run==='npm run test:ci -- --suite=unit'));
  assert(!unit.steps.some(step=>step.run?.includes('playwright install')));
  assert(integration.steps.some(step=>step.run==='npm run test:ci -- --suite=${{ matrix.suite }} --shard=${{ matrix.shardIndex }}/${{ matrix.shardCount }}'));
  assert(integration.steps.some(step=>step.run==='npx playwright install chromium'&&step.if==='matrix.browser'));
  assert.deepEqual(workflow.jobs['full-result'].needs,['plan','unit-tests','module-tests','integration-tests','system-tests','windows-package-smoke']);
  assert.equal(workflow.jobs['full-result'].name,'Full cross-platform regression');
  const result=workflow.jobs['full-result'].steps.at(-1);
  for(const name of ['UNIT_RESULT','MODULE_RESULT','INTEGRATION_RESULT','SYSTEM_RESULT','PACKAGE_RESULT'])assert(result.run.includes(`test "$${name}" = success`));
});

test('CI keeps PR cancellation separate from master and manual full histories', () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.profile.default,'default');
  assert.equal(ciProfile('pull_request','full'),'default');assert.equal(ciProfile('push'),'full');
  assert.equal(ciProfile('workflow_dispatch','full'),'full');assert.throws(()=>ciProfile('workflow_dispatch','unknown'),/Unknown CI profile/);
  assert.deepEqual(workflow.on.push.branches,['master']);assert.match(workflow.concurrency['cancel-in-progress'],/github.event_name != 'push'/);
  assert.equal(workflow.jobs['full-result'].if,"always() && needs.plan.outputs.profile == 'full'");
});


test('module jobs run the full second layer on every OS, and full evidence requires all built layers', () => {
  for (const profile of ['default','full']) {
    const rows=createCiPlan(profile,files,sources).include.filter(row=>row.layer==='module');
    assert.deepEqual(rows.map(row=>row.os),systems);
    for (const row of rows) { assert.equal(row.browser,false); assert.deepEqual(selectTests(files,sources,row.suite),['business.module.test.ts','future/business.module.test.ts']); }
  }
  const moduleJob=workflow.jobs['module-tests'];
  assert.equal(moduleJob.strategy.matrix,'${{ fromJSON(needs.plan.outputs.module_matrix) }}');
  assert(moduleJob.steps.some(step=>step.run==='npm run test:ci -- --suite=module'));
  assert(!moduleJob.steps.some(step=>step.run?.includes('playwright install')));
  assert.equal(workflow.jobs['integration-tests'].if,undefined);
  assert.equal(workflow.jobs['windows-package-smoke'].if,"needs.plan.outputs.profile == 'full'");
  assert.equal(workflow.jobs['full-result'].if,"always() && needs.plan.outputs.profile == 'full'");
  assert(workflow['run-name'].includes('CI (default)'));
  assert(workflow['run-name'].includes('CI (full)'));
});


test('default excludes system and end-to-end tests while full runs every file once per OS', () => {
  assert.throws(()=>createCiPlan('default',[...files,'unclassified.test.ts'],{...sources,'unclassified.test.ts':''}),/explicit layer suffix/);
  const systemFiles=['browser.system.test.ts','platform/process/cli.system.test.ts'];
  // OS contracts are declared only by location; a header comment outside platform/ has no effect.
  const rootHeader='model-storage.integration.test.ts';
  const discovered=[...files,...systemFiles.slice(1),rootHeader];
  const texts={...sources,'platform/process/cli.system.test.ts':'', [rootHeader]:'// @integration-platform: native'};
  for(const profile of ['default','full'])for(const os of systems){
    const assigned=createCiPlan(profile,discovered,texts).include.filter(row=>row.os===os).flatMap(row=>rowTests(discovered,texts,row));
    assert.equal(assigned.includes(rootHeader),profile==='full'||os==='ubuntu-24.04',`${profile} ${os}: portable integration placement`);
    for(const file of [...systemFiles,'journey.e2e.test.ts'])assert.equal(assigned.filter(f=>f===file).length,profile==='full'?1:0);
  }
  assert.deepEqual(selectTests(discovered,texts,'system').sort(),systemFiles.sort());
  assert(!selectTests(discovered,texts,'regression').some(file=>systemFiles.includes(file)||file.endsWith('.e2e.test.ts')));
  assert.deepEqual(selectTests(discovered,texts,'e2e'),['journey.e2e.test.ts']);
});


test('full-only system and packaged tests have thirty-minute deadlines', () => {
  for(const name of ['system-tests','windows-package-smoke'])assert.equal(workflow.jobs[name]['timeout-minutes'],30);
  const job=workflow.jobs['system-tests'];
  assert.equal(job.strategy.matrix,'${{ fromJSON(needs.plan.outputs.system_matrix) }}');
  assert.equal(job.if,"needs.plan.outputs.profile == 'full'");
  assert(job.steps.some(step=>step.run==='npm run test:ci -- --suite=${{ matrix.suite }} --shard=${{ matrix.shardIndex }}/${{ matrix.shardCount }}'));
  assert(job.steps.some(step=>step.run==='npx playwright install chromium'&&step.if==='matrix.browser'));
  for(const profile of ['default','full']){
    const rows=createCiPlan(profile,files,sources).include.filter(row=>row.layer==='system');
    assert.deepEqual(rows.map(row=>row.os),profile==='full'?systems:[]);
    for(const row of rows){assert.equal(row.suite,'system');assert.equal(row.browser,true);assert.deepEqual(selectTests(files,sources,row.suite),['browser.system.test.ts']);}
  }
});

test('Windows packaged system tests belong to the existing Full CI package job exactly once', () => {
  const packaged = 'packaged-cli/windows-package-smoke.system.test.ts';
  const discovered = [...files, packaged];
  const texts = { ...sources, [packaged]: '' };
  for (const profile of ['default', 'full']) {
    const plan = createCiPlan(profile, discovered, texts);
    assert.deepEqual(plan, createCiPlan(profile, files, sources));
    for (const row of plan.include) assert(!selectTests(discovered, texts, row.suite).includes(packaged));
  }
  assert.deepEqual(selectWindowsPackageSmokeTests(discovered), [packaged]);
  const job = workflow.jobs['windows-package-smoke'];
  assert.equal(job.if, "needs.plan.outputs.profile == 'full'");
  assert.equal(job['runs-on'], 'windows-latest');
  assert.equal(job.steps.filter(step => step.run === 'node scripts/ci/windows-package-smoke.mjs').length, 1);
});


test('full retains five minutes for every default platform/suite and grants thirty only to additional jobs', () => {
  const defaults=createCiPlan('default',files,sources).include;
  const full=createCiPlan('full',files,sources).include;
  const regular=new Set(defaults.map(row=>`${row.os}/${row.suite}`));
  for(const row of defaults) assert.equal(row.timeoutMinutes,5);
  for(const row of full) assert.equal(row.timeoutMinutes,regular.has(`${row.os}/${row.suite}`)?5:30,`${row.os}/${row.suite}`);
  for(const os of systems){
    const integration=full.filter(row=>row.os===os&&row.layer==='integration');
    assert(integration.length>0);
    for(const row of integration){
      // OS contracts run in default everywhere; Linux runs all integration in default.
      const contract=row.suite==='platform'||row.suite.startsWith('platform-');
      assert.equal(row.timeoutMinutes,os==='ubuntu-24.04'||contract?5:30,`${os}/${row.suite}`);
    }
    for(const row of full.filter(row=>row.os===os&&['system','e2e'].includes(row.layer)))assert.equal(row.timeoutMinutes,30);
  }
});

test('full discovers future end-to-end tests without generating empty suites', () => {
  const withoutE2e=files.filter(file=>!file.endsWith('.e2e.test.ts'));
  assert(!createCiPlan('full',withoutE2e,sources).include.some(row=>row.layer==='e2e'));
  const rows=createCiPlan('full',files,sources).include.filter(row=>row.layer==='e2e');
  assert.deepEqual(rows.map(row=>row.os),systems);
  for(const row of rows)assert.deepEqual(selectTests(files,sources,row.suite),['journey.e2e.test.ts']);
});

test('shards split a sorted selection round-robin so each file runs in exactly one shard', () => {
  const selected = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
  const shards = [1, 2, 3].map(index => shardTests(selected, { index, count: 3 }));
  assert.deepEqual(shards, [['a', 'd', 'g'], ['b', 'e'], ['c', 'f']]);
  assert.deepEqual(shardTests(selected, parseShard('1/1')), selected);
  assert.deepEqual(parseShard('2/4'), { index: 2, count: 4 });
  for (const invalid of ['0/2', '3/2', '1/0', '1', 'a/b', '1/2/3', '-1/2']) assert.throws(() => parseShard(invalid), /Invalid test shard/);
});

test('full splits the system layer into per-platform shards that keep exactly-once coverage', () => {
  const systemFiles = Array.from({ length: 10 }, (_, index) => `case-${index}.system.test.ts`);
  const browserFile = 'case-0.system.test.ts';
  const discovered = [...files.filter(file => !file.endsWith('.system.test.ts')), ...systemFiles];
  const texts = Object.fromEntries(discovered.map(file => [file, file === browserFile ? 'helpers/browser' : '']));
  const plan = createCiPlan('full', discovered, texts);
  for (const os of systems) {
    const rows = plan.include.filter(row => row.os === os && row.layer === 'system');
    assert.equal(rows.length, systemShards[os], os);
    assert.deepEqual(rows.map(row => [row.shardIndex, row.shardCount]), rows.map((_, index) => [index + 1, systemShards[os]]));
    const assigned = rows.map(row => rowTests(discovered, texts, row));
    assert.deepEqual(assigned.flat().sort(), [...systemFiles].sort(), `${os} runs every system file once`);
    const sizes = assigned.map(shard => shard.length);
    assert(Math.max(...sizes) - Math.min(...sizes) <= 1, `${os} shard sizes stay balanced by count`);
    for (const row of rows) {
      assert.equal(row.title, `System tests ${row.shardIndex}/${row.shardCount}`);
      assert.equal(row.timeoutMinutes, 30);
      assert.equal(row.browser, rowTests(discovered, texts, row).includes(browserFile), 'Chromium only where the shard needs it');
    }
  }
  // A layer smaller than the shard count never produces empty shards.
  const single = createCiPlan('full', files, sources).include.filter(row => row.layer === 'system');
  for (const row of single) assert.equal(row.shardCount, 1);
  // Besides the system layer, only the macOS integration groups are split.
  for (const row of plan.include.filter(row => row.layer !== 'system' && !shardedIntegration[row.os]?.[row.suite])) assert.equal(row.shardCount, 1);
});

test('system shard jobs keep distinct names, result files and timing artifacts', () => {
  const job = workflow.jobs['system-tests'];
  assert.equal(job.name, '${{ matrix.title }} · full only (${{ matrix.os }})');
  assert.equal(job.env.CI_TEST_RESULTS, 'ci-results/${{ matrix.os }}-${{ matrix.suite }}-${{ matrix.shardIndex }}.json');
  const upload = job.steps.find(step => step.name === 'Preserve test timings');
  assert.equal(upload.with.name, 'timings-${{ matrix.os }}-${{ matrix.suite }}-${{ matrix.shardIndex }}');
});

test('macOS and Linux integration run as policy groups in shards while Windows keeps responsibility jobs', () => {
  const osContracts = ['process', 'locks', 'cli', 'rewind', 'filesystem', 'git', 'memory-publication'].map(group => `platform/${group}/contract.integration.test.ts`);
  const portable = ['domain.integration.test.ts', 'other.integration.test.ts'];
  const discovered = [...files.filter(file => !file.endsWith('.integration.test.ts')), ...osContracts, ...portable];
  const texts = Object.fromEntries(discovered.map(file => [file, sources[file] ?? '']));
  for (const profile of ['default', 'full'] as const) {
    const rows = createCiPlan(profile, discovered, texts).include.filter(row => row.layer === 'integration');
    const mac = rows.filter(row => row.os === 'macos-latest');
    const contract = mac.filter(row => row.suite === 'platform');
    assert.equal(contract.length, shardedIntegration['macos-latest'].platform, `${profile}: OS-contract shards`);
    assert.deepEqual(contract.flatMap(row => rowTests(discovered, texts, row)).sort(), [...osContracts].sort(), `${profile}: each OS contract runs once on macOS`);
    for (const row of contract) { assert.equal(row.timeoutMinutes, 5, 'OS contracts also run in default and keep its deadline'); assert.match(row.title, /^Platform integration( \d\/\d)?$/); }
    const portableRows = mac.filter(row => row.suite === 'integration-portable');
    if (profile === 'default') assert.equal(portableRows.length, 0, 'portable integration stays Linux-only in default');
    else {
      assert.equal(portableRows.length, 1);
      assert.deepEqual(rowTests(discovered, texts, portableRows[0]).sort(), [...portable].sort());
      assert.equal(portableRows[0].timeoutMinutes, 30);
    }
    assert.ok(mac.every(row => row.suite === 'platform' || row.suite === 'integration-portable'), 'no per-responsibility macOS jobs remain');
    // Linux runs every integration file in default and full under one deadline: one group.
    const linux = rows.filter(row => row.os === 'ubuntu-24.04');
    assert.ok(linux.every(row => row.suite === 'integration' && row.timeoutMinutes === 5));
    assert.equal(linux.length, Math.min(shardedIntegration['ubuntu-24.04'].integration, osContracts.length + portable.length));
    assert.deepEqual(linux.flatMap(row => rowTests(discovered, texts, row)).sort(), [...osContracts, ...portable].sort(), `${profile}: each integration file runs once on Linux`);
    const windows = rows.filter(row => row.os === 'windows-latest');
    assert.ok(windows.length > 0 && windows.every(row => row.shardCount === 1 && !['platform', 'integration-portable', 'integration'].includes(row.suite)), 'Windows keeps its responsibility jobs');
  }
});

test('integration jobs keep distinct result files and timing artifacts per shard', () => {
  const job = workflow.jobs['integration-tests'];
  assert.equal(job.env.CI_TEST_RESULTS, 'ci-results/${{ matrix.os }}-${{ matrix.suite }}-${{ matrix.shardIndex }}.json');
  const upload = job.steps.find((step: { name?: string }) => step.name === 'Preserve test timings');
  assert.equal(upload.with.name, 'timings-${{ matrix.os }}-${{ matrix.suite }}-${{ matrix.shardIndex }}');
});

