import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readMemoryFile } from '../src/memory/store.js';

const root = fileURLToPath(new URL('../', import.meta.url));

// agile-reviewer-context.module (workflow Review contexts) and .system (restricted
// Reviewer CLI) run their journeys once, on the shipped Procedure. That is sufficient only while the repository Procedure keeps
// the same workflow: it may differ by its names and by repository rule references
// in Action asserts, but not in its graph, Actions, dependencies or Review Slots.
// If this fails, give the repository Procedure its own journey again.
test('the repository agile Procedure keeps the shipped workflow apart from names and repository rules', async () => {
  const workflow = async (source: string) => {
    const entity = structuredClone((await readMemoryFile('procedures', join(root, source))).entity) as unknown as Record<string, unknown>;
    delete entity.names;
    for (const action of entity.actions as Array<{ asserts?: unknown[] }>)
      if (action.asserts) action.asserts = action.asserts.filter(rule => !(typeof rule === 'object' && rule !== null
        && (rule as { tag?: string }).tag === '!ref' && /^statements\/memsphere-repository-/.test((rule as { target?: string }).target ?? '')));
    return entity;
  };
  assert.deepEqual(
    await workflow('.memsphere/memory/procedures/memsphere-agile-requirement-development.yaml'),
    await workflow('reserved-memory/official-memory/procedures/generic-agile-requirement-development.yaml'));
});
