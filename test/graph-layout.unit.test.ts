import test from 'node:test';
import assert from 'node:assert/strict';
import { layoutGraph, type GraphLayout, type GraphNode } from '../modules/shared/view/graph-layout.js';
import { conditionSummary } from '../modules/shared/view/procedure-graph.js';
import {
    backEdgeCrossings, backEdgeShapeViolations, cardCrossings, forwardDirectionViolations, labelOverlaps, mainPath, mainPathOffsets, sharedSegments
} from './support/graph-layout-metrics.js';

/** Nodes from `id: dependencies` pairs in declaration order. */
const graph = (spec: Record<string, string[]>, width = 178, height = 112): GraphNode[] =>
    Object.entries(spec).map(([id, dependencies]) => ({ id, dependencies, width, height }));
const kinds = (layout: GraphLayout) => Object.fromEntries(layout.edges.map(e => [`${e.from}>${e.to}`, e.kind]));
function assertHard(nodes: GraphNode[], layout: GraphLayout) {
    assert.deepEqual(forwardDirectionViolations(nodes, layout), []);
    assert.deepEqual(cardCrossings(nodes, layout), []);
    assert.deepEqual(sharedSegments(layout), []);
    for (const edge of layout.edges) {
        assert.ok(edge.points.length >= 2 && !edge.path.includes('NaN'));
        for (let i = 1; i < edge.points.length; i++)
            assert.ok(edge.points[i].x === edge.points[i - 1].x || edge.points[i].y === edge.points[i - 1].y, `${edge.id} is orthogonal`);
        assert.ok(edge.points.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)));
    }
}

test('back edges are the edges that close a cycle in declaration order; self loops are back edges', async () => {
    const layout = await layoutGraph(graph({ s: [], a: ['s', 'b'], b: ['a'], c: ['b', 'c'] }));
    assert.deepEqual(kinds(layout), { 's>a': 'forward', 'b>a': 'back', 'a>b': 'forward', 'b>c': 'forward', 'c>c': 'back' });
});

test('the main path runs to the flow end step on one centre line, falling back to a step without forward successor', async () => {
    // d is the real end; the side branch x is shorter and ends earlier.
    const ended = graph({ s: [], a: ['s'], x: ['a'], b: ['a'], c: ['b'], d: ['c'] });
    const layout = await layoutGraph(ended);
    assert.deepEqual(mainPath(ended, layout), ['s', 'a', 'b', 'c', 'd']);
    assert.deepEqual(mainPathOffsets(ended, layout, ['s', 'a', 'b', 'c', 'd']), []);
    // Every sink loops back (no true end): the deepest step without forward successor ends the main path.
    const looping = graph({ s: [], a: ['s', 'c'], b: ['a'], c: ['b'] });
    const loopLayout = await layoutGraph(looping);
    assert.deepEqual(mainPathOffsets(looping, loopLayout, ['s', 'a', 'b', 'c']), []);
});

test('interleaving back edges to different targets keep three segments without crossing each other', async () => {
    const nodes = graph({ s: [], a: ['s', 'c'], b: ['a', 'd'], c: ['b'], d: ['c'], e: ['d'] });
    const layout = await layoutGraph(nodes);
    assertHard(nodes, layout);
    assert.deepEqual(backEdgeShapeViolations(layout), []);
    assert.deepEqual(backEdgeCrossings(layout), []);
});

test('a branch end sandwiched between corridors moves right without reversing any dependency', async () => {
    // x, c and y share a layer and each starts a back edge; c (to b) would be sandwiched between x and y (to a).
    const nodes = graph({ s: [], a: ['s', 'x', 'y'], b: ['a', 'c'], x: ['b'], y: ['b'], c: ['b'], d: ['c'] });
    const layout = await layoutGraph(nodes);
    const column = (id: string) => layout.positions.get(id)!.x;
    assert.ok(column('x') > column('c') || column('y') > column('c'), 'one branch end moved right');
    assertHard(nodes, layout);
    assert.deepEqual(backEdgeShapeViolations(layout), []);
    assert.deepEqual(backEdgeCrossings(layout), []);
});

test('fan-out and fan-in keep the hard constraints', async () => {
    const nodes = graph({ a: [], b: ['a'], c: ['b'], d: ['a', 'b', 'c'], e: ['b', 'd'], f: ['a', 'b', 'd', 'e'], g: ['a', 'f'] });
    assertHard(nodes, await layoutGraph(nodes));
});

test('parallel edges between one pair stay distinct, with or without a label', async () => {
    const nodes: GraphNode[] = [
        { id: 'a', width: 178, height: 112, dependencies: [] },
        { id: 'b', width: 178, height: 112, dependencies: ['missing', 'a', 'a'], dependencyIds: ['unknown', 'conditional', 'ordinary'], dependencyLabels: [undefined, { width: 90, height: 18 }, undefined] }
    ];
    const layout = await layoutGraph(nodes);
    assert.deepEqual(layout.edges.map(e => e.id), ['conditional', 'ordinary']);
    assert.notEqual(layout.edges[0].path, layout.edges[1].path);
    assert.ok(layout.edges[0].label && !layout.edges[1].label);
    assertHard(nodes, layout);
    assert.deepEqual(labelOverlaps(nodes, layout, () => ({ width: 90, height: 18 })), []);
});

test('two steps pointing at each other draw one forward edge and one outer back edge', async () => {
    const nodes = graph({ a: [], b: ['a', 'c'], c: ['b'], d: ['c'] });
    const layout = await layoutGraph(nodes);
    assertHard(nodes, layout);
    assert.equal(kinds(layout)['c>b'], 'back');
    assert.deepEqual(backEdgeShapeViolations(layout), []);
});

test('a self loop stays on its card and its arrowhead follows the final segment', async () => {
    const layout = await layoutGraph(graph({ a: ['a'] }, 180, 100));
    const edge = layout.edges[0], position = layout.positions.get('a')!;
    assert.equal(edge.points[0].y, position.y);
    assert.equal(edge.points.at(-1)!.y, position.y);
    const tip = edge.points.at(-1)!, previous = edge.points.at(-2)!;
    assert.equal(tip.x, previous.x);
    assert.ok(tip.y > previous.y);
    assert.ok(edge.path.endsWith('l -3 -6'));
});

test('more than twelve back edges use the greedy side choice and keep the hard constraints deterministically', async () => {
    const spec: Record<string, string[]> = { n0: [] };
    for (let i = 1; i < 16; i++)
        spec[`n${i}`] = [`n${i - 1}`];
    for (let i = 0; i < 14; i++)
        spec[`n${i}`].push(`n${i + 2}`);
    const nodes = graph(spec);
    const layout = await layoutGraph(nodes);
    assert.equal(layout.edges.filter(e => e.kind === 'back').length, 14);
    assertHard(nodes, layout);
    assert.deepEqual(await layoutGraph(nodes), layout);
});

test('a back edge whose endpoints cannot both be outermost on one side detours around the cards', async () => {
    // Found by seeded search: side choice and the right-shift of branch ends cannot serve n8 → n1 with a corridor.
    const nodes = graph({ n0: [], n1: ['n0', 'n3', 'n8'], n2: ['n1', 'n6', 'n4'], n3: ['n2', 'n6', 'n1'], n4: ['n0', 'n6', 'n0'], n5: ['n0', 'n6'], n6: ['n4', 'n2', 'n8'], n7: ['n3', 'n1'], n8: ['n5'] });
    const layout = await layoutGraph(nodes);
    const detoured = layout.edges.filter(e => e.kind === 'back' && e.from !== e.to && e.points.length !== 4);
    assert.deepEqual(detoured.map(e => e.id), ['n1:2:n8'], 'the fallback route is taken');
    assertHard(nodes, layout);
    assert.deepEqual(await layoutGraph(nodes), layout);
});

test('labelled condition edges reserve room next to their source', async () => {
    const label = { width: 120, height: 18 };
    const nodes: GraphNode[] = [
        { id: 's', width: 178, height: 130, dependencies: [] },
        { id: 'a', width: 178, height: 130, dependencies: ['s'], dependencyLabels: [label] },
        { id: 'b', width: 178, height: 130, dependencies: ['s'], dependencyLabels: [label] },
        { id: 'c', width: 178, height: 130, dependencies: ['a', 'b'] }
    ];
    const layout = await layoutGraph(nodes);
    assertHard(nodes, layout);
    assert.deepEqual(labelOverlaps(nodes, layout, () => label), []);
    for (const edge of layout.edges.filter(e => e.label))
        assert.ok(edge.label!.x >= layout.positions.get(edge.from)!.x + 178, 'label sits right of its source');
});

test('single node, no edges, unknown dependencies and missing sizes give finite output', async () => {
    assert.deepEqual((await layoutGraph([])).edges, []);
    const single = await layoutGraph([{ id: 'a', width: 0, height: Number.NaN, dependencies: ['ghost'] }]);
    assert.equal(single.edges.length, 0);
    const p = single.positions.get('a')!;
    assert.ok(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(single.width) && Number.isFinite(single.height));
    const sizeless = await layoutGraph([{ id: 'a', width: 0, height: 0, dependencies: [] }, { id: 'b', width: Number.NaN, height: -1, dependencies: ['a'] }]);
    assert.ok(sizeless.edges.every(e => !e.path.includes('NaN')));
});

test('identical input yields identical layout', async () => {
    const nodes = graph({ s: [], a: ['s', 'd'], b: ['a'], c: ['a'], d: ['b', 'c'], e: ['d', 'e'] });
    assert.deepEqual(await layoutGraph(nodes), await layoutGraph(structuredClone(nodes)));
});

test('condition summary drops the single source prefix and truncates long text', () => {
    assert.equal(conditionSummary({ from: 'check', group: ['check'], when: 'artifacts.check.route = "rework"' }), 'route = "rework"');
    assert.equal(conditionSummary({ from: 'a', group: ['a', 'b'], when: 'artifacts.a.ok = true' }), 'artifacts.a.ok = true');
    assert.equal(conditionSummary({ from: 'a', group: ['a'], when: 'artifacts.b.ok = true' }), 'artifacts.b.ok = true');
    assert.equal(conditionSummary({ from: 'a', group: ['a'], when: 'artifacts.a = true' }), 'artifacts.a = true');
    const long = conditionSummary({ from: 'a', group: ['a'], when: 'artifacts.a.route in ["technical_acceptance", "x"]' });
    assert.equal([...long].length, 28);
    assert.ok(long.endsWith('…'));
    assert.equal(conditionSummary({ from: 'a', group: ['a'] }), '');
});

test('seeded random graphs with labels keep the hard constraints H1-H3', async () => {
    let seed = 20261221;
    const random = () => {
        seed = seed + 0x6D2B79F5 | 0;
        let t = Math.imul(seed ^ seed >>> 15, 1 | seed);
        t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
    for (let round = 0; round < 300; round++) {
        const count = 4 + Math.floor(random() * 10), labels = new Map<string, { width: number; height: number }>();
        const nodes: GraphNode[] = Array.from({ length: count }, (_, i) => {
            const dependencies: string[] = i ? [`n${Math.floor(random() * i)}`] : [];
            for (let extra = Math.floor(random() * 3); extra > 0; extra--) {
                const from = `n${Math.floor(random() * count)}`;
                if (from !== `n${i}` && !dependencies.includes(from))
                    dependencies.push(from);
            }
            const dependencyIds = dependencies.map((from, index) => `n${i}:${index}:${from}`);
            const dependencyLabels = dependencyIds.map(id => {
                if (random() < .6)
                    return undefined;
                const label = { width: 40 + Math.floor(random() * 120), height: 18 };
                labels.set(id, label);
                return label;
            });
            return { id: `n${i}`, width: 178, height: 112, dependencies, dependencyIds, dependencyLabels };
        });
        const layout = await layoutGraph(nodes);
        assertHard(nodes, layout);
        assert.deepEqual(labelOverlaps(nodes, layout, id => labels.get(id)!), [], JSON.stringify(nodes.map(n => n.dependencies)));
        assert.deepEqual(await layoutGraph(nodes), layout);
    }
});
