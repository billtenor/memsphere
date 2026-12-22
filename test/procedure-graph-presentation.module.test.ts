import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { parseMemoryYaml } from '../src/memory/yaml.js';
import { conditionSummary, procedureEdges, procedureLayoutInput, type ProcedureDefinition } from '../modules/shared/view/procedure-graph.js';
import { layoutGraph } from '../modules/shared/view/graph-layout.js';
import {
    backEdgeCorridorViolations, backEdgeCrossings, backEdgeShapeViolations, cardCrossings, forwardBends, forwardDirectionViolations,
    labelOverlaps, mainPath, mainPathOffsets, sharedSegments, totalCrossings
} from './support/graph-layout-metrics.js';

// Frozen sample library and baseline from the requirement contract; sizes use the baseline's measure.
const fixtures = new URL('./fixtures/procedure-graph-layout/', import.meta.url);
const baseline = JSON.parse(await readFile(new URL('baseline.json', fixtures), 'utf8')) as { crossings: Record<string, number>; layoutCrossings: Record<string, number>; forwardBends: Record<string, { max: number; total: number }> };
const load = async (url: URL) => parseMemoryYaml(await readFile(url, 'utf8')) as ProcedureDefinition & { mode?: string };
const labelSize = (text: string) => ({ width: [...text].length * 6 + 12, height: 18 });
async function layoutProcedure(definition: ProcedureDefinition) {
    const edges = procedureEdges(definition);
    const sizes = new Map([['START', { width: 44, height: 44 }], ...definition.actions.map(a => [a.id, { width: 178, height: 130 }] as const)]);
    const labels = new Map(edges.filter(e => e.when).map(e => [e.id, labelSize(conditionSummary(e))]));
    const nodes = procedureLayoutInput(definition, { nodes: sizes, labels });
    return { nodes, edges, labels, layout: await layoutGraph(nodes) };
}
const samples = await Promise.all(Object.keys(baseline.crossings).map(async name => ({ name, definition: await load(new URL(`${name}.yaml`, fixtures)) })));

test('procedureLayoutInput keeps START first, declaration order and one dependency per expanded edge', async () => {
    const definition: ProcedureDefinition = { actions: [
        { id: 'a', description: 'a', dependencies: [{ from: 'START' }] },
        { id: 'b', description: 'b', dependencies: [{ from: 'a' }] },
        { id: 'c', description: 'c', dependencies: [{ from: ['a', 'b'], when: 'artifacts.a.ok = true' }], collect: ['a'] }
    ] };
    const nodes = procedureLayoutInput(definition, { nodes: new Map(), labels: new Map([['c:0:a', { width: 40, height: 18 }], ['c:0:b', { width: 50, height: 18 }]]) });
    assert.deepEqual(nodes.map(n => n.id), ['START', 'a', 'b', 'c']);
    assert.deepEqual(nodes[3].dependencies, ['a', 'b', 'a']);
    assert.deepEqual(nodes[3].dependencyIds, ['c:0:a', 'c:0:b', 'c:collect:a']);
    assert.deepEqual(nodes[3].dependencyLabels, [{ width: 40, height: 18 }, { width: 50, height: 18 }, undefined]);
});

// One test per readability criterion over the whole sample library, so a failure names the violated criterion and the procedure.
const laidOut = await Promise.all(samples.map(async ({ name, definition }) => ({ name, ...await layoutProcedure(definition) })));
const each = (check: (sample: (typeof laidOut)[number]) => unknown) => Object.fromEntries(laidOut.map(sample => [sample.name, check(sample)]));
const none = (check: (sample: (typeof laidOut)[number]) => unknown[]) => assert.deepEqual(Object.entries(each(check)).filter(([, found]) => (found as unknown[]).length), []);

test('sample library: every dependency becomes one routed edge', () => {
    assert.deepEqual(each(({ layout }) => layout.edges.map(e => e.id)), each(({ edges }) => edges.map(e => e.id)));
});

test('sample library criterion 1 (H1): forward edges leave the right side and enter the left side of a downstream card', () => {
    none(({ nodes, layout }) => forwardDirectionViolations(nodes, layout));
});

test('sample library criterion 2 (H2): no edge crosses an unrelated card', () => {
    none(({ nodes, layout }) => cardCrossings(nodes, layout));
});

test('sample library criterion 2 (H2): distinct edges never share a segment', () => {
    none(({ layout }) => sharedSegments(layout));
});

test('sample library criterion 2 (H2): condition labels stay clear of cards and of each other', () => {
    none(({ nodes, layout, labels }) => labelOverlaps(nodes, layout, id => labels.get(id)!));
});

test('sample library criterion 3 (H3): laying out the same input twice gives the same layout', async () => {
    for (const { name, nodes, layout } of laidOut)
        assert.deepEqual(await layoutGraph(nodes), layout, name);
});

test('sample library criterion 4: the main path runs on one centre line', () => {
    none(({ nodes, layout }) => mainPathOffsets(nodes, layout, mainPath(nodes, layout)));
});

test('sample library criterion 5: forward-edge bends do not exceed the frozen counts', () => {
    // As few bends as possible: no fixed limit (External a0daa62c), but the frozen counts of this layout must not grow.
    const counts = each(({ layout }) => {
        const bends = forwardBends(layout).map(e => e.bends);
        return { max: Math.max(0, ...bends), total: bends.reduce((sum, b) => sum + b, 0) };
    }) as Record<string, { max: number; total: number }>;
    assert.deepEqual(Object.entries(counts).filter(([name, c]) => c.max > baseline.forwardBends[name].max || c.total > baseline.forwardBends[name].total), []);
});

test('sample library criterion 6: back edges are three segments in outer corridors, nested without crossing', () => {
    none(({ layout }) => backEdgeShapeViolations(layout));
    none(({ nodes, layout }) => backEdgeCorridorViolations(nodes, layout));
    none(({ layout }) => backEdgeCrossings(layout));
});

test('sample library criterion 8: total crossings do not exceed the frozen counts of this layout', () => {
    // The frozen counts are at most the requirement's baseline of the previous layout (`crossings`).
    const counts = each(({ layout }) => totalCrossings(layout)) as Record<string, number>;
    assert.deepEqual(Object.entries(counts).filter(([name, c]) => c > baseline.layoutCrossings[name] || baseline.layoutCrossings[name] > baseline.crossings[name]), []);
});

// The same hard constraints guard every graph procedure currently in the repository.
const repository = new URL('../.memsphere/memory/procedures/', import.meta.url);
const repositoryLaidOut = (await Promise.all((await readdir(repository)).filter(f => f.endsWith('.yaml')).sort().map(async file => ({ file, definition: await load(new URL(file, repository)) }))))
    .filter(({ definition }) => definition.mode === 'graph');
const repositoryLayouts = await Promise.all(repositoryLaidOut.map(async ({ file, definition }) => ({ file, ...await layoutProcedure(definition) })));
const repositoryNone = (check: (sample: (typeof repositoryLayouts)[number]) => unknown[]) =>
    assert.deepEqual(repositoryLayouts.map(sample => [sample.file, check(sample)] as const).filter(([, found]) => found.length), []);

test('repository graph procedures (H1): forward edges keep the reading direction', () => {
    assert.ok(repositoryLayouts.length > 0);
    repositoryNone(({ nodes, layout }) => forwardDirectionViolations(nodes, layout));
});

test('repository graph procedures (H2): no card crossing, shared segment or label overlap', () => {
    repositoryNone(({ nodes, layout }) => cardCrossings(nodes, layout));
    repositoryNone(({ layout }) => sharedSegments(layout));
    repositoryNone(({ nodes, layout, labels }) => labelOverlaps(nodes, layout, id => labels.get(id)!));
});

test('repository graph procedures (H3): identical input yields an identical layout', async () => {
    for (const { file, nodes, layout } of repositoryLayouts)
        assert.deepEqual(await layoutGraph(nodes), layout, file);
});
