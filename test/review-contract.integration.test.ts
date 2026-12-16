// The frozen Review contract of a graph candidate, as the Agent Reviewer and the View read it:
// it carries the Action's frozen Schema exactly as `run artifact contract show` returns it, and it
// stays readable after the Run ends.
import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { initializedContextFixture } from './helpers/initialized-context.js';
import { openContextControl } from '../src/project/context-control.js';
import { graphMemorySyntax } from '../src/memory/syntax.js';
import { serializeMemoryYaml } from '../src/memory/serializer.js';
import type { GraphAction, GraphProcedureMemory } from '../src/memory/ast.js';
import type { Run } from '../src/context_control/types.js';
import * as reviews from '../src/context_control/review-repository.js';
import { buildAgentReviewContract } from '../src/acp/review-contract.js';

/** A graph Run whose reviewed candidate Action produces a memsphere/schema.json Artifact. */
async function schemaReview(t: test.TestContext) {
  const f = await initializedContextFixture(t), service = (await openContextControl(f.root))!;
  const ids = ['upstream', 'candidate'];
  const schema = (id: string) => `!schema\nsyntax: ${graphMemorySyntax}\nnames: [${id}]\ndefines: [${id} frozen definition]\ntype: object\nfields: [summary]\nasserts: [${id} frozen requirement]\n`;
  const memories = Object.fromEntries(ids.map(id => [`schemas/${id}`, { memoryRef: `schemas/${id}`, payload: { contentType: 'application/yaml', content: schema(id) } }]));
  const actions: GraphAction[] = ids.map(id => ({ tag: '!action', id, description: id,
    dependencies: [{ tag: '!dependency', from: id === 'candidate' ? 'upstream' : 'START' }],
    artifact: { name: id, model: { definedBy: 'memsphere/schema.json', ref: `schemas/${id}` }, payload: { contentType: 'application/json' }, ...(id === 'candidate' ? { review: ['reader'] } : {}) } }));
  const p: GraphProcedureMemory = { tag: '!procedure', syntax: graphMemorySyntax, mode: 'graph', names: ['schema-reader'], defines: ['Frozen contracts'], actions };
  memories['procedures/schema-reader'] = { memoryRef: 'procedures/schema-reader', payload: { contentType: 'application/yaml', content: serializeMemoryYaml(p) } };
  const initial = await service.withGraph(g => g.start({ name: 'Frozen Schema', procedure: p, memorySnapshot: { memories },
    controlPlane: { runner: { permissions: ['artifact.read', 'artifact.submit', 'decision.decide'] }, actors: { reader: { kind: 'agent', name: 'Reader', permissions: ['artifact.read', 'decision.assess'], agent: { provider: 'test', providerType: 'traex', command: process.execPath, args: [], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: null, maxRuntimeMs: null } } }, acpProviders: {} },
    reviewConfiguration: { reviews: { 'schema-reader#actions[candidate]': { policy: 'artifact_acceptance.unanimous' } }, slots: { 'schema-reader::reader': { actorIds: ['reader'] } } } }));
  const run = initial.run.id;
  const produce = (id: string) => service.withGraph(async g => {
    const step = (await g.snapshot(run)).steps.find(s => s.source?.actionId === id)!;
    await g.enter(run, step.id); return g.report(run, step.id, { text: '{"summary":"fixed"}' });
  });
  await produce('upstream');
  const candidate = await produce('candidate');
  const input = { service, runsRoot: join(f.root, 'runs'), reviewId: reviews.graphReviewHandle(run, candidate.step.id), roundId: candidate.step.reviewRounds![0].id, actorId: 'reader' };
  return { service, run, read: () => reviews.readArtifactReviewForActor(input) };
}

test('graph Agent Review contract carries the candidate frozen Schema like contract show', async t => {
  const { service, run, read } = await schemaReview(t);
  const contract = buildAgentReviewContract(await read());
  const frozen = ((await service.findRun(run)) as Run).schemaContracts!.candidate;
  assert.equal((contract.artifact.schema as typeof frozen).sources.source.memoryRef, 'schemas/candidate');
  assert.deepEqual(contract.artifact.schema, frozen);
});

test('a Review keeps its frozen contract after the Run is abandoned', async t => {
  const { service, run, read } = await schemaReview(t);
  const before = buildAgentReviewContract(await read());
  await service.abandon(run, 'stopped');
  assert.deepEqual(buildAgentReviewContract(await read()), before);
});
