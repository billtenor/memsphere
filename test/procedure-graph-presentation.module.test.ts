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
const baseline = JSON.parse(await readFile(new URL('baseline.json', fixtures), 'utf8')) as { crossings: Record<string, number>; forwardBends: Record<string, { max: number; total: number }> };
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

for (const { name, definition } of samples)
    test(`${name}: layout meets the readability standard`, async () => {
        const { nodes, edges, labels, layout } = await layoutProcedure(definition);
        assert.equal(layout.edges.length, edges.length, 'no edge lost');
        // 1. H1 direction.
        assert.deepEqual(forwardDirectionViolations(nodes, layout), []);
        // 2. H2 no card crossing, no shared segment, labels clear of cards and of each other.
        assert.deepEqual(cardCrossings(nodes, layout), []);
        assert.deepEqual(sharedSegments(layout), []);
        assert.deepEqual(labelOverlaps(nodes, layout, id => labels.get(id)!), []);
        // 3. H3 stability.
        assert.deepEqual(await layoutGraph(nodes), layout);
        // 4. Main path on one centre line.
        const main = mainPath(nodes, layout);
        assert.deepEqual(mainPathOffsets(nodes, layout, main), []);
        // 5. As few bends as possible: no fixed limit, but the frozen bend counts of this layout must not grow.
        const bends = forwardBends(layout).map(e => e.bends), frozen = baseline.forwardBends[name];
        assert.ok(Math.max(0, ...bends) <= frozen.max, `max bends ${Math.max(0, ...bends)} > ${frozen.max}`);
        assert.ok(bends.reduce((sum, b) => sum + b, 0) <= frozen.total, `total bends ${bends.reduce((sum, b) => sum + b, 0)} > ${frozen.total}`);
        // 6. Back edges: three segments, outside the band, nested, not crossing each other.
        assert.deepEqual(backEdgeShapeViolations(layout), []);
        assert.deepEqual(backEdgeCorridorViolations(nodes, layout), []);
        assert.deepEqual(backEdgeCrossings(layout), []);
        // 8. Total crossings not above the baseline.
        assert.ok(totalCrossings(layout) <= baseline.crossings[name], `${totalCrossings(layout)} > ${baseline.crossings[name]}`);
    });

test('every graph procedure in the repository keeps the hard constraints H1-H3', async () => {
    const directory = new URL('../.memsphere/memory/procedures/', import.meta.url);
    for (const file of (await readdir(directory)).filter(f => f.endsWith('.yaml'))) {
        const definition = await load(new URL(file, directory));
        if (definition.mode !== 'graph')
            continue;
        const { nodes, labels, layout } = await layoutProcedure(definition);
        assert.deepEqual(forwardDirectionViolations(nodes, layout), [], file);
        assert.deepEqual(cardCrossings(nodes, layout), [], file);
        assert.deepEqual(sharedSegments(layout), [], file);
        assert.deepEqual(labelOverlaps(nodes, layout, id => labels.get(id)!), [], file);
        assert.deepEqual(await layoutGraph(nodes), layout, file);
    }
});
