import type { GraphLayout, GraphNode, Point } from '../../modules/shared/view/graph-layout.js';

/** Readability metrics for a computed layout, one function per standard item of the requirement contract. */
type Segment = { edge: string; a: Point; b: Point };
const segments = (layout: GraphLayout): Segment[] => layout.edges.flatMap(edge => edge.points.slice(1).map((b, i) => ({ edge: edge.id, a: edge.points[i], b })));
const size = (nodes: GraphNode[], id: string) => nodes.find(n => n.id === id)!;
const near = (a: number, b: number) => Math.abs(a - b) < .01;

/** H1: forward edges that do not leave the source's right side rightward or enter the target's left side rightward. */
export function forwardDirectionViolations(nodes: GraphNode[], layout: GraphLayout) {
    return layout.edges.filter(edge => edge.kind === 'forward').filter(edge => {
        const s = layout.positions.get(edge.from)!, t = layout.positions.get(edge.to)!;
        const [p0, p1] = edge.points, pn = edge.points.at(-1)!, pm = edge.points.at(-2)!;
        const leaves = near(p0.x, s.x + size(nodes, edge.from).width) && near(p1.y, p0.y) && p1.x > p0.x;
        const enters = near(pn.x, t.x) && near(pm.y, pn.y) && pm.x < pn.x;
        return !(leaves && enters && t.x > s.x);
    }).map(edge => edge.id);
}

/** H2 (cards): segments passing through a card other than their own endpoints. */
export function cardCrossings(nodes: GraphNode[], layout: GraphLayout) {
    const hits: string[] = [];
    for (const { edge, a, b } of segments(layout)) {
        const route = layout.edges.find(e => e.id === edge)!;
        for (const node of nodes) {
            if (node.id === route.from || node.id === route.to)
                continue;
            const p = layout.positions.get(node.id)!;
            const crosses = a.y === b.y
                ? a.y > p.y && a.y < p.y + node.height && Math.min(a.x, b.x) < p.x + node.width && Math.max(a.x, b.x) > p.x
                : a.x > p.x && a.x < p.x + node.width && Math.min(a.y, b.y) < p.y + node.height && Math.max(a.y, b.y) > p.y;
            if (crosses)
                hits.push(`${edge} × ${node.id}`);
        }
    }
    return hits;
}

/** H2 (edges): collinear overlapping segments of different edges, except members of one back-edge bus (same target). */
export function sharedSegments(layout: GraphLayout) {
    const list = segments(layout), found: string[] = [];
    const kind = new Map(layout.edges.map(e => [e.id, e]));
    for (let i = 0; i < list.length; i++)
        for (let j = i + 1; j < list.length; j++) {
            const x = list[i], y = list[j];
            if (x.edge === y.edge)
                continue;
            const ex = kind.get(x.edge)!, ey = kind.get(y.edge)!;
            if (ex.kind === 'back' && ey.kind === 'back' && ex.to === ey.to)
                continue;
            const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.min(Math.max(a0, a1), Math.max(b0, b1)) - Math.max(Math.min(a0, a1), Math.min(b0, b1)) > .5;
            const horizontal = x.a.y === x.b.y && y.a.y === y.b.y && near(x.a.y, y.a.y) && overlap(x.a.x, x.b.x, y.a.x, y.b.x);
            const vertical = x.a.x === x.b.x && y.a.x === y.b.x && near(x.a.x, y.a.x) && overlap(x.a.y, x.b.y, y.a.y, y.b.y);
            if (horizontal || vertical)
                found.push(`${x.edge} ∥ ${y.edge}`);
        }
    return found;
}

/** Main path cards whose centre lines differ. */
export function mainPathOffsets(nodes: GraphNode[], layout: GraphLayout, main: string[]) {
    const centre = (id: string) => layout.positions.get(id)!.y + size(nodes, id).height / 2;
    return main.filter(id => !near(centre(id), centre(main[0])));
}

export function forwardBends(layout: GraphLayout) {
    return layout.edges.filter(e => e.kind === 'forward').map(e => ({ id: e.id, bends: e.points.length - 2 }));
}

/** Back edges that are not exactly three segments outside their endpoint cards. */
export function backEdgeShapeViolations(layout: GraphLayout) {
    return layout.edges.filter(e => e.kind === 'back' && e.from !== e.to && e.points.length !== 4).map(e => e.id);
}

/** Pairs of back edges (to different targets) whose segments cross. */
export function backEdgeCrossings(layout: GraphLayout) {
    const back = layout.edges.filter(e => e.kind === 'back'), found: string[] = [];
    for (let i = 0; i < back.length; i++)
        for (let j = i + 1; j < back.length; j++)
            if (back[i].to !== back[j].to && crossingCount([back[i].points, back[j].points]))
                found.push(`${back[i].id} × ${back[j].id}`);
    return found;
}

export function crossingCount(paths: Point[][]) {
    let total = 0;
    const segs = paths.map(points => points.slice(1).map((b, i) => [points[i], b] as const));
    for (let i = 0; i < segs.length; i++)
        for (let j = i + 1; j < segs.length; j++)
            for (const [a1, a2] of segs[i])
                for (const [b1, b2] of segs[j]) {
                    const ah = a1.y === a2.y, bh = b1.y === b2.y;
                    if (ah === bh)
                        continue;
                    const [h1, h2, v1, v2] = ah ? [a1, a2, b1, b2] : [b1, b2, a1, a2];
                    if (v1.x > Math.min(h1.x, h2.x) + .5 && v1.x < Math.max(h1.x, h2.x) - .5 && h1.y > Math.min(v1.y, v2.y) + .5 && h1.y < Math.max(v1.y, v2.y) - .5)
                        total++;
                }
    return total;
}

export function totalCrossings(layout: GraphLayout) {
    return crossingCount(layout.edges.map(e => e.points));
}

/** Labels overlapping a card or another label. */
export function labelOverlaps(nodes: GraphNode[], layout: GraphLayout, labelSize: (edgeId: string) => { width: number; height: number }) {
    const boxes = layout.edges.filter(e => e.label).map(e => ({ id: e.id, x: e.label!.x, y: e.label!.y, w: labelSize(e.id).width, h: labelSize(e.id).height }));
    const cards = nodes.map(n => ({ id: n.id, ...layout.positions.get(n.id)!, w: n.width, h: n.height }));
    const hit = (a: { x: number; y: number; w: number; h: number }, b: typeof a) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    const found: string[] = [];
    boxes.forEach((box, i) => {
        for (const card of cards)
            if (hit(box, card))
                found.push(`${box.id} × ${card.id}`);
        for (const other of boxes.slice(i + 1))
            if (hit(box, other))
                found.push(`${box.id} × ${other.id}`);
    });
    return found;
}

/**
 * Main path per the requirement contract, derived from the layout output: the longest forward path from
 * the root to the flow end step (a reachable step with no forward and no back successor; else one with no
 * forward successor), deepest first, ties by declaration order. Columns stand in for layers.
 */
export function mainPath(nodes: GraphNode[], layout: GraphLayout) {
    const order = new Map(nodes.map((n, i) => [n.id, i]));
    const column = (id: string) => layout.positions.get(id)!.x;
    const forward = layout.edges.filter(e => e.kind === 'forward'), back = layout.edges.filter(e => e.kind === 'back' && e.from !== e.to);
    const root = nodes.find(n => !forward.some(e => e.to === n.id)) ?? nodes[0];
    const reach = new Set([root.id]);
    for (const n of [...nodes].sort((a, b) => column(a.id) - column(b.id) || order.get(a.id)! - order.get(b.id)!))
        if (forward.some(e => e.to === n.id && reach.has(e.from)))
            reach.add(n.id);
    const sinks = nodes.filter(n => reach.has(n.id) && !forward.some(e => e.from === n.id));
    const ends = sinks.filter(n => !back.some(e => e.from === n.id));
    const end = (ends.length ? ends : sinks).sort((a, b) => column(b.id) - column(a.id) || order.get(a.id)! - order.get(b.id)!)[0];
    const path = [end.id];
    for (let current = end.id; current !== root.id;) {
        const preds = forward.filter(e => e.to === current && reach.has(e.from)).map(e => e.from)
            .sort((a, b) => column(b) - column(a) || order.get(a)! - order.get(b)!);
        if (!preds.length)
            break;
        current = preds[0];
        path.unshift(current);
    }
    return path;
}

/** Back edges whose middle segment does not lie outside every card of the main band, and same-side nesting faults. */
export function backEdgeCorridorViolations(nodes: GraphNode[], layout: GraphLayout) {
    const found: string[] = [];
    const back = layout.edges.filter(e => e.kind === 'back' && e.from !== e.to && e.points.length === 4);
    for (const e of back) {
        const y = e.points[1].y, x0 = Math.min(e.points[1].x, e.points[2].x), x1 = Math.max(e.points[1].x, e.points[2].x);
        const spanned = nodes.filter(n => {
            const p = layout.positions.get(n.id)!;
            return p.x < x1 && p.x + n.width > x0;
        });
        const above = spanned.every(n => y <= layout.positions.get(n.id)!.y), below = spanned.every(n => y >= layout.positions.get(n.id)!.y + n.height);
        if (!above && !below)
            found.push(`${e.id} corridor`);
    }
    // Same side: a wider span lies farther out.
    for (const a of back)
        for (const b of back) {
            if (a === b || a.to === b.to)
                continue;
            const sideA = a.points[1].y < a.points[0].y, sideB = b.points[1].y < b.points[0].y;
            if (sideA !== sideB)
                continue;
            const span = (e: typeof a) => [Math.min(e.points[1].x, e.points[2].x), Math.max(e.points[1].x, e.points[2].x)];
            const [a0, a1] = span(a), [b0, b1] = span(b);
            if (a0 <= b0 && a1 >= b1 && (a1 - a0) > (b1 - b0) && (sideA ? a.points[1].y > b.points[1].y : a.points[1].y < b.points[1].y))
                found.push(`${a.id} inside ${b.id}`);
        }
    return found;
}
