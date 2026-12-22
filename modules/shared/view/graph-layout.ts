/**
 * Readable layered layout for procedure and artifact graphs.
 *
 * Readability standard (requirement contract), highest priority first:
 * H1 forward edges leave the source's right side and enter the target's left side;
 * H2 edges never cross unrelated cards and distinct edges never share a segment
 *    (members of one back-edge bus share its corridor by design);
 * H3 identical input yields identical output.
 * Then: the main path stays on one centre line; back edges run in outer corridors as
 * three segments, nested by span without crossing; siblings spread around their source;
 * forward edges bend as little as possible; few crossings; compact canvas.
 */
export type Point = { x: number; y: number };
export type LabelSize = { width: number; height: number };
/**
 * Array order is declaration order. It decides back-edge classification, the main path
 * and every tie, so callers pass nodes in a stable, meaningful order (procedures: START
 * then actions; artifact graphs: creation order). `dependencyIds` and `dependencyLabels`
 * correspond one-to-one with `dependencies`; dependencies on unknown ids are ignored.
 */
export type GraphNode = {
    id: string;
    dependencies: string[];
    dependencyIds?: string[];
    dependencyLabels?: Array<LabelSize | undefined>;
    width: number;
    height: number;
};
export type GraphEdge = {
    id: string;
    from: string;
    to: string;
    kind: 'forward' | 'back';
    path: string;
    points: Point[];
    /** Top-left corner of the edge label, present when a label size was supplied. */
    label?: Point;
};
export type GraphLayout = { positions: Map<string, Point>; edges: GraphEdge[]; width: number; height: number };

const PAD = 36, NODE_GAP = 32, LANE = 14, MIN_CHANNEL = 56, PORT_GAP = 16, BACK_PORT_GAP = 24, LABEL_GAP = 6, CORRIDOR_GAP = 18, LOOP = 16, STUB = 12;
type Side = 'top' | 'bottom';
type Edge = { id: string; from: string; to: string; order: number; label?: LabelSize; back: boolean };
type Item = { id: string; node?: GraphNode; edge?: Edge; height: number; y: number; layer: number };
type Link = { a: Item; b: Item; edge: Edge };
type Box = { x: number; y: number; w: number; h: number };
const same = (a: number, b: number) => Math.abs(a - b) < .01;
const size = (value: number | undefined, fallback: number) => value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;

/** Arrowed path with small rounded corners; the arrowhead follows the last segment. */
function rounded(points: Point[]) {
    let path = `M ${points[0].x} ${points[0].y}`;
    for (let i = 1; i < points.length - 1; i++) {
        const a = points[i - 1], b = points[i], c = points[i + 1];
        const before = Math.hypot(b.x - a.x, b.y - a.y), after = Math.hypot(c.x - b.x, c.y - b.y);
        if (!before || !after)
            continue;
        const radius = Math.min(6, before / 2, after / 2);
        path += ` L ${b.x + (a.x - b.x) * radius / before} ${b.y + (a.y - b.y) * radius / before} Q ${b.x} ${b.y} ${b.x + (c.x - b.x) * radius / after} ${b.y + (c.y - b.y) * radius / after}`;
    }
    const last = points.at(-1)!;
    const previous = points.slice(0, -1).reverse().find(point => point.x !== last.x || point.y !== last.y) ?? { x: last.x - 1, y: last.y };
    const length = Math.hypot(last.x - previous.x, last.y - previous.y);
    const dx = (last.x - previous.x) / length, dy = (last.y - previous.y) / length;
    return `${path} L ${last.x} ${last.y} m ${-6 * dx + 3 * dy} ${-6 * dy - 3 * dx} l ${6 * dx - 3 * dy} ${6 * dy + 3 * dx} l ${-6 * dx - 3 * dy} ${-6 * dy + 3 * dx}`;
}
function simplify(points: Point[]) {
    const out: Point[] = [];
    for (const point of points) {
        const a = out.at(-2), b = out.at(-1);
        // Coordinates within tolerance of the previous point are taken from it, keeping segments exactly axis-parallel.
        const p = b ? { x: same(b.x, point.x) ? b.x : point.x, y: same(b.y, point.y) ? b.y : point.y } : point;
        if (b && same(b.x, p.x) && same(b.y, p.y))
            continue;
        if (a && b && ((same(a.x, b.x) && same(b.x, p.x)) || (same(a.y, b.y) && same(b.y, p.y))))
            out.pop();
        out.push(p);
    }
    return out;
}

/** Depth-first search in declaration order: edges to an ancestor on the current path, and self loops, are back edges. */
function classify(nodes: GraphNode[], edges: Edge[]) {
    const order = new Map(nodes.map((n, i) => [n.id, i]));
    const out = new Map<string, Edge[]>();
    for (const e of edges)
        out.set(e.from, [...(out.get(e.from) ?? []), e]);
    for (const list of out.values())
        list.sort((a, b) => order.get(a.to)! - order.get(b.to)! || a.order - b.order);
    const state = new Map<string, 1 | 2>();
    const roots = [...nodes.filter(n => !edges.some(e => e.to === n.id && e.from !== n.id)), ...nodes];
    for (const root of roots) {
        if (state.has(root.id))
            continue;
        const stack: Array<{ id: string; next: number }> = [{ id: root.id, next: 0 }];
        state.set(root.id, 1);
        while (stack.length) {
            const frame = stack.at(-1)!, list = out.get(frame.id) ?? [];
            if (frame.next >= list.length) {
                state.set(frame.id, 2);
                stack.pop();
                continue;
            }
            const e = list[frame.next++], seen = state.get(e.to);
            if (seen === 1)
                e.back = true;
            else if (!seen) {
                state.set(e.to, 1);
                stack.push({ id: e.to, next: 0 });
            }
        }
    }
}

/** Longest-path layering of the forward DAG, honouring per-node minimum layers. */
function assignLayers(nodes: GraphNode[], forward: Edge[], minimum: Map<string, number>) {
    const layer = new Map<string, number>(), preds = new Map<string, string[]>();
    for (const e of forward)
        preds.set(e.to, [...(preds.get(e.to) ?? []), e.from]);
    const visit = (id: string): number => {
        const known = layer.get(id);
        if (known !== undefined)
            return known;
        let value = minimum.get(id) ?? 0;
        for (const p of preds.get(id) ?? [])
            value = Math.max(value, visit(p) + 1);
        layer.set(id, value);
        return value;
    };
    nodes.forEach(n => visit(n.id));
    return layer;
}

/** Main path: the longest forward path from the first root to the flow's end step (a step with no successor; else one with no forward successor). */
function mainPath(nodes: GraphNode[], forward: Edge[], back: Edge[], layer: Map<string, number>) {
    if (!nodes.length)
        return [];
    const order = new Map(nodes.map((n, i) => [n.id, i]));
    const root = nodes.find(n => !forward.some(e => e.to === n.id)) ?? nodes[0];
    const reach = new Set([root.id]);
    for (const n of [...nodes].sort((a, b) => layer.get(a.id)! - layer.get(b.id)! || order.get(a.id)! - order.get(b.id)!))
        if (forward.some(e => e.to === n.id && reach.has(e.from)))
            reach.add(n.id);
    const sinks = nodes.filter(n => reach.has(n.id) && !forward.some(e => e.from === n.id));
    const ends = sinks.filter(n => !back.some(e => e.from === n.id));
    const end = (ends.length ? ends : sinks).sort((a, b) => layer.get(b.id)! - layer.get(a.id)! || order.get(a.id)! - order.get(b.id)!)[0];
    const path = [end.id];
    for (let current = end.id; current !== root.id;) {
        const preds = forward.filter(e => e.to === current && reach.has(e.from)).map(e => e.from)
            .sort((a, b) => layer.get(b)! - layer.get(a)! || order.get(a)! - order.get(b)!);
        if (!preds.length)
            break;
        current = preds[0];
        path.unshift(current);
    }
    return path;
}

/**
 * Corridor side per back edge: both endpoints must be outermost on that side of their layer, and
 * same-side edges to different targets must nest rather than interleave. Exhaustive (first
 * feasible mask) for up to 12 edges, greedy by span beyond that.
 */
function chooseSides(back: Edge[], layer: Map<string, number>, layerSize: (l: number) => number, main: Set<string>, order: Map<string, number>) {
    const evaluate = (sides: Array<Side | undefined>) => {
        const need = new Map<number, Record<Side, Set<string>>>();
        back.forEach((e, i) => {
            const side = sides[i];
            if (!side)
                return;
            for (const id of [e.from, e.to]) {
                const l = layer.get(id)!, entry = need.get(l) ?? { top: new Set<string>(), bottom: new Set<string>() };
                entry[side].add(id);
                need.set(l, entry);
            }
        });
        let conflicts = 0, culprit: string | undefined;
        const byOrder = (a: string, b: string) => order.get(a)! - order.get(b)!;
        for (const [l, entry] of need) {
            for (const s of ['top', 'bottom'] as const)
                if (entry[s].size > 1) {
                    conflicts++;
                    culprit ??= [...entry[s]].filter(id => !main.has(id) && back.some(e => e.from === id)).sort(byOrder)[0] ?? [...entry[s]].filter(id => !main.has(id)).sort(byOrder)[0];
                }
            if (layerSize(l) > 1)
                for (const id of entry.top)
                    if (entry.bottom.has(id))
                        conflicts++;
        }
        for (let i = 0; i < back.length; i++)
            for (let j = i + 1; j < back.length; j++) {
                if (!sides[i] || sides[i] !== sides[j] || back[i].to === back[j].to)
                    continue;
                const a1 = layer.get(back[i].to)!, a2 = layer.get(back[i].from)!, b1 = layer.get(back[j].to)!, b2 = layer.get(back[j].from)!;
                if ((a1 < b1 && b1 < a2 && a2 < b2) || (b1 < a1 && a1 < b2 && b2 < a2))
                    conflicts++;
            }
        return { conflicts, culprit };
    };
    if (back.length <= 12) {
        // The culprit to move comes from the least-conflicting assignment that names one.
        let best: { sides: Side[]; conflicts: number; culprit?: string } | undefined, movable: { conflicts: number; culprit?: string } | undefined;
        for (let mask = 0; mask < 1 << back.length; mask++) {
            const sides = back.map((_, i): Side => (mask >> i) & 1 ? 'bottom' : 'top');
            const result = evaluate(sides);
            if (!best || result.conflicts < best.conflicts)
                best = { sides, ...result };
            if (result.culprit && (!movable || result.conflicts < movable.conflicts))
                movable = result;
            if (!result.conflicts)
                break;
        }
        return { ...best!, culprit: best!.conflicts ? movable?.culprit : undefined };
    }
    const sides: Array<Side | undefined> = back.map(() => undefined);
    const spanOf = (i: number) => layer.get(back[i].from)! - layer.get(back[i].to)!;
    for (const i of back.map((_, i) => i).sort((a, b) => spanOf(a) - spanOf(b) || a - b)) {
        sides[i] = 'top';
        const top = evaluate(sides).conflicts;
        sides[i] = 'bottom';
        if (top <= evaluate(sides).conflicts)
            sides[i] = 'top';
    }
    return { sides: sides as Side[], ...evaluate(sides) };
}

/** Weighted isotonic regression (pool adjacent violators): nondecreasing z minimising Σ w (z − t)². */
function isotonic(targets: number[], weights: number[]) {
    const blocks: Array<{ value: number; weight: number; count: number }> = [];
    targets.forEach((t, i) => {
        blocks.push({ value: t, weight: weights[i], count: 1 });
        while (blocks.length > 1 && blocks.at(-2)!.value > blocks.at(-1)!.value) {
            const b = blocks.pop()!, a = blocks.pop()!, weight = a.weight + b.weight;
            blocks.push({ value: (a.value * a.weight + b.value * b.weight) / weight, weight, count: a.count + b.count });
        }
    });
    return blocks.flatMap(b => Array<number>(b.count).fill(b.value));
}

/** Crossings between orthogonal paths, with collinear horizontal overlaps weighted heavily. */
function crossings(paths: Point[][]) {
    let total = 0;
    const segs = paths.map(points => points.slice(1).map((b, i) => [points[i], b] as const));
    for (let i = 0; i < segs.length; i++)
        for (let j = i + 1; j < segs.length; j++)
            for (const [a1, a2] of segs[i])
                for (const [b1, b2] of segs[j]) {
                    const ah = a1.y === a2.y, bh = b1.y === b2.y;
                    if (ah && bh) {
                        // Collinear overlap reads as one line (H2): far worse than any crossing.
                        if (same(a1.y, b1.y) && Math.min(Math.max(a1.x, a2.x), Math.max(b1.x, b2.x)) - Math.max(Math.min(a1.x, a2.x), Math.min(b1.x, b2.x)) > .5)
                            total += 1000;
                        continue;
                    }
                    if (ah === bh)
                        continue;
                    const [h1, h2, v1, v2] = ah ? [a1, a2, b1, b2] : [b1, b2, a1, a2];
                    if (v1.x > Math.min(h1.x, h2.x) && v1.x < Math.max(h1.x, h2.x) && h1.y > Math.min(v1.y, v2.y) && h1.y < Math.max(v1.y, v2.y))
                        total++;
                }
    return total;
}

/** Spread `count` ports along a side around `center`; the `anchor` port (if any) sits exactly on the centre. */
function spread(count: number, center: number, length: number, gap: number, anchor = -1) {
    const base = anchor >= 0 ? anchor : (count - 1) / 2;
    const positions = Array.from({ length: count }, (_, i) => center + (i - base) * gap);
    if (positions.every(p => p >= center - length / 2 + 4 && p <= center + length / 2 - 4))
        return positions;
    return Array.from({ length: count }, (_, i) => center - length / 2 + length * (i + 1) / (count + 1));
}

/** Last-resort orthogonal route around cards, avoiding segments already drawn. */
function detour(start: Point, end: Point, obstacles: Box[], drawn: Point[][]): Point[] {
    const xs = [...new Set([start.x, end.x, ...obstacles.flatMap(b => [b.x - STUB, b.x + b.w + STUB])])].sort((a, b) => a - b);
    const ys = [...new Set([start.y, end.y, ...obstacles.flatMap(b => [b.y - STUB, b.y + b.h + STUB])])].sort((a, b) => a - b);
    const blocked = (a: Point, b: Point) => obstacles.some(o => a.y === b.y
        ? a.y > o.y - 1 && a.y < o.y + o.h + 1 && Math.max(a.x, b.x) > o.x - 1 && Math.min(a.x, b.x) < o.x + o.w + 1
        : a.x > o.x - 1 && a.x < o.x + o.w + 1 && Math.max(a.y, b.y) > o.y - 1 && Math.min(a.y, b.y) < o.y + o.h + 1);
    const shared = (a: Point, b: Point) => drawn.some(points => points.slice(1).some((d, i) => {
        const c = points[i];
        return a.y === b.y ? c.y === d.y && c.y === a.y && Math.min(Math.max(a.x, b.x), Math.max(c.x, d.x)) - Math.max(Math.min(a.x, b.x), Math.min(c.x, d.x)) > 0
            : c.x === d.x && c.x === a.x && Math.min(Math.max(a.y, b.y), Math.max(c.y, d.y)) - Math.max(Math.min(a.y, b.y), Math.min(c.y, d.y)) > 0;
    }));
    const key = (x: number, y: number, d: number) => `${x},${y},${d}`;
    const cost = new Map<string, number>(), parent = new Map<string, string>();
    const queue: Array<{ x: number; y: number; d: number; c: number }> = [];
    const push = (x: number, y: number, d: number, c: number, from?: string) => {
        const k = key(x, y, d);
        if (c >= (cost.get(k) ?? Infinity))
            return;
        cost.set(k, c);
        if (from)
            parent.set(k, from);
        let lo = 0, hi = queue.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (queue[mid].c <= c)
                lo = mid + 1;
            else
                hi = mid;
        }
        queue.splice(lo, 0, { x, y, d, c });
    };
    const sx = xs.indexOf(start.x), sy = ys.indexOf(start.y), ex = xs.indexOf(end.x), ey = ys.indexOf(end.y);
    push(sx, sy, 0, 0);
    let finish: string | undefined;
    while (queue.length) {
        const cur = queue.shift()!, k = key(cur.x, cur.y, cur.d);
        if (cur.c !== cost.get(k))
            continue;
        if (cur.x === ex && cur.y === ey) {
            finish = k;
            break;
        }
        for (const [dx, dy, d] of [[1, 0, 1], [-1, 0, 1], [0, 1, 2], [0, -1, 2]] as const) {
            const nx = cur.x + dx, ny = cur.y + dy;
            if (nx < 0 || ny < 0 || nx >= xs.length || ny >= ys.length)
                continue;
            const a = { x: xs[cur.x], y: ys[cur.y] }, b = { x: xs[nx], y: ys[ny] };
            if (blocked(a, b))
                continue;
            push(nx, ny, d, cur.c + Math.abs(b.x - a.x) + Math.abs(b.y - a.y) + (cur.d && cur.d !== d ? 40 : 0) + (shared(a, b) ? 1e6 : 0), k);
        }
    }
    if (!finish)
        return [start, { x: start.x, y: end.y }, end];
    const points: Point[] = [];
    for (let k: string | undefined = finish; k; k = parent.get(k)) {
        const [x, y] = k.split(',').map(Number);
        points.unshift({ x: xs[x], y: ys[y] });
    }
    return points;
}


/**
 * The layered graph shared by the phases below: cards and long-edge dummies per layer, the links between them,
 * and the east/west port offsets of every forward edge. Phases refine `layers` order, item heights and offsets in place.
 */
type Model = {
    nodes: GraphNode[];
    order: Map<string, number>;
    edges: Edge[];
    forward: Edge[];
    back: Edge[];
    selfLoops: Edge[];
    layer: Map<string, number>;
    mainSet: Set<string>;
    sideOf: Map<Edge, Side>;
    layers: Item[][];
    itemOf: Map<string, Item>;
    links: Link[];
    position: Map<Item, number>;
    eastOffset: Map<Edge, number>;
    westOffset: Map<Edge, number>;
    width: (id: string) => number;
    height: (id: string) => number;
    labelWidth: (e: Edge) => number;
    labelHeight: (e: Edge) => number;
    mainEdge: (e: Edge) => boolean;
    isMain: (item: Item) => boolean;
    startY: (k: Link) => number;
    endY: (k: Link) => number;
    gapBetween: (a: Item, b: Item) => number;
    fits: (item: Item, y: number) => boolean;
};
/** Horizontal geometry: columns for cards, channels between them with label room and one lane per bending link. */
type Channels = {
    columnX: number[];
    columnWidth: number[];
    labelShift: Map<Edge, number>;
    laneX: Map<Link, number>;
    cardLeft: (item: Item) => number;
    cardTop: (item: Item) => number;
    exitX: (item: Item) => number;
    entryX: (item: Item) => number;
};

/** Edges in declaration order, classified; dependencies on unknown ids are dropped. */
function graphEdges(nodes: GraphNode[]) {
    const known = new Set(nodes.map(n => n.id));
    let edgeOrder = 0;
    const edges: Edge[] = nodes.flatMap(node => node.dependencies.map((from, index) => ({
        id: node.dependencyIds?.[index] ?? `${node.id}:${index}:${from}`, from, to: node.id, order: edgeOrder++, label: node.dependencyLabels?.[index], back: false
    })).filter(e => known.has(e.from)));
    classify(nodes, edges);
    return { edges, forward: edges.filter(e => !e.back), back: edges.filter(e => e.back && e.from !== e.to), selfLoops: edges.filter(e => e.from === e.to) };
}

/** Layers, main path and corridor sides; a conflicting branch end moves right until each back edge fits three segments. */
function layerAndSides(nodes: GraphNode[], forward: Edge[], back: Edge[], order: Map<string, number>) {
    const minimum = new Map<string, number>();
    let layer = assignLayers(nodes, forward, minimum);
    const main = mainPath(nodes, forward, back, layer), mainSet = new Set(main);
    let sides: Side[] = [];
    for (let attempt = 0; ; attempt++) {
        const counts = new Map<number, number>();
        for (const n of nodes)
            counts.set(layer.get(n.id)!, (counts.get(layer.get(n.id)!) ?? 0) + 1);
        const result = chooseSides(back, layer, l => counts.get(l) ?? 0, mainSet, order);
        sides = result.sides;
        if (!result.conflicts || !result.culprit || attempt === 20)
            break;
        minimum.set(result.culprit, layer.get(result.culprit)! + 1);
        layer = assignLayers(nodes, forward, minimum);
    }
    return { layer, main, mainSet, sideOf: new Map(back.map((e, i) => [e, sides[i]])) };
}

/** Cards plus one dummy item per intermediate layer of a long forward edge, linked layer to layer. */
function buildModel(nodes: GraphNode[]): Model {
    const byId = new Map(nodes.map(n => [n.id, n]));
    const order = new Map(nodes.map((n, i) => [n.id, i]));
    const width = (id: string) => size(byId.get(id)!.width, 1), height = (id: string) => size(byId.get(id)!.height, 1);
    const { edges, forward, back, selfLoops } = graphEdges(nodes);
    const { layer, main, mainSet, sideOf } = layerAndSides(nodes, forward, back, order);
    const mainEdge = (e: Edge) => mainSet.has(e.from) && main.indexOf(e.to) === main.indexOf(e.from) + 1;
    const layerCount = nodes.length ? Math.max(...layer.values()) + 1 : 0;
    const layers: Item[][] = Array.from({ length: layerCount }, () => []);
    const itemOf = new Map<string, Item>();
    for (const n of nodes) {
        const item: Item = { id: n.id, node: n, height: height(n.id), y: 0, layer: layer.get(n.id)! };
        layers[item.layer].push(item);
        itemOf.set(n.id, item);
    }
    const links: Link[] = [];
    for (const e of forward) {
        const path = [itemOf.get(e.from)!];
        for (let l = layer.get(e.from)! + 1; l < layer.get(e.to)!; l++) {
            const item: Item = { id: `${e.id}#${l}`, edge: e, height: 0, y: 0, layer: l };
            layers[l].push(item);
            path.push(item);
        }
        path.push(itemOf.get(e.to)!);
        for (let i = 1; i < path.length; i++)
            links.push({ a: path[i - 1], b: path[i], edge: e });
    }
    const eastOffset = new Map<Edge, number>(), westOffset = new Map<Edge, number>();
    const gapBetween = (a: Item, b: Item) => (a.height + b.height) / 2 + (a.node && b.node ? NODE_GAP : LANE);
    return {
        nodes, order, edges, forward, back, selfLoops, layer, mainSet, sideOf, layers, itemOf, links, position: new Map(), eastOffset, westOffset,
        width, height, mainEdge, gapBetween,
        labelWidth: e => size(e.label?.width, 0),
        labelHeight: e => size(e.label?.height, 0),
        isMain: item => item.node ? mainSet.has(item.id) : mainEdge(item.edge!),
        startY: k => k.a.node ? k.a.y + eastOffset.get(k.edge)! : k.a.y,
        endY: k => k.b.node ? k.b.y + westOffset.get(k.edge)! : k.b.y,
        fits: (item, y) => {
            const items = layers[item.layer], i = items.indexOf(item);
            return (i === 0 || y >= items[i - 1].y + gapBetween(items[i - 1], item) - .01)
                && (i === items.length - 1 || y <= items[i + 1].y - gapBetween(item, items[i + 1]) + .01);
        }
    };
}

/** Order within layers: barycentre sweeps with fixed passes; required outermost cards pinned to their side. */
function orderLayers(m: Model) {
    const { layers, links, position, order, back, sideOf } = m;
    const extreme = new Map<string, Side>();
    for (const e of back) {
        extreme.set(e.from, sideOf.get(e)!);
        extreme.set(e.to, sideOf.get(e)!);
    }
    const seq = (item: Item) => item.node ? order.get(item.id)! : order.get(item.edge!.from)! + .5;
    const pin = (items: Item[]) => {
        const top = items.filter(i => i.node && extreme.get(i.id) === 'top'), bottom = items.filter(i => i.node && extreme.get(i.id) === 'bottom');
        items.splice(0, items.length, ...top, ...items.filter(i => !top.includes(i) && !bottom.includes(i)), ...bottom);
        items.forEach((item, i) => position.set(item, i));
    };
    for (const items of layers) {
        items.sort((a, b) => seq(a) - seq(b) || (a.id < b.id ? -1 : 1));
        pin(items);
    }
    for (let pass = 0; pass < 8; pass++) {
        const down = pass % 2 === 0;
        const range = layers.map((_, i) => i).filter(i => down ? i > 0 : i < layers.length - 1);
        if (!down)
            range.reverse();
        for (const l of range) {
            const value = new Map<Item, number>();
            for (const item of layers[l]) {
                const near = links.filter(k => down ? k.b === item : k.a === item).map(k => position.get(down ? k.a : k.b)!);
                value.set(item, near.length ? near.reduce((s, v) => s + v, 0) / near.length : position.get(item)!);
            }
            layers[l].sort((a, b) => value.get(a)! - value.get(b)! || position.get(a)! - position.get(b)!);
            pin(layers[l]);
        }
    }
}

/**
 * A long edge stays on one side of the main path: when both ends lie on the same side (or both on the main path, then
 * the side most of its chain uses), dummies that the sweeps put on the other side move next to the main item.
 */
function keepLongEdgesOnOneSide(m: Model) {
    const { layers, links, position, forward, itemOf, isMain, mainEdge } = m;
    const mainIndex = (items: Item[]) => items.findIndex(isMain);
    const sideOfItem = (item: Item) => {
        const items = layers[item.layer], main = mainIndex(items);
        return main < 0 || items[main] === item ? 0 : Math.sign(items.indexOf(item) - main);
    };
    for (const e of forward) {
        if (mainEdge(e))
            continue;
        const dummies = links.filter(k => k.edge === e && k.a.edge).map(k => k.a);
        let ends = [sideOfItem(itemOf.get(e.from)!), sideOfItem(itemOf.get(e.to)!)].filter(Boolean);
        if (!ends.length) {
            // Both ends on the main path: keep the side most of the chain already uses.
            const balance = dummies.reduce((sum, d) => sum + sideOfItem(d), 0);
            ends = [balance > 0 ? 1 : -1];
        }
        if (ends.some(v => v !== ends[0]))
            continue;
        for (const item of dummies) {
            const items = layers[item.layer];
            if (mainIndex(items) < 0 || sideOfItem(item) === ends[0])
                continue;
            items.splice(items.indexOf(item), 1);
            const main = mainIndex(items);
            items.splice(ends[0] > 0 ? main + 1 : main, 0, item);
            items.forEach((it, i) => position.set(it, i));
        }
    }
}

/**
 * Neighbouring long edges keep their relative order from layer to layer, so their chains can run straight
 * side by side instead of swapping places (a crossing that also defeats straightening).
 */
function keepLongEdgeOrder(m: Model) {
    const { layers, links, position, isMain } = m;
    const predecessor = new Map(links.filter(k => k.b.edge).map(k => [k.b, k.a]));
    for (let l = 1; l < layers.length; l++)
        for (let pass = 0, swapped = true; swapped && pass < layers[l].length; pass++) {
            swapped = false;
            const items = layers[l];
            for (let i = 0; i + 1 < items.length; i++) {
                const a = items[i], b = items[i + 1], pa = predecessor.get(a), pb = predecessor.get(b);
                if (!pa || !pb || isMain(a) || isMain(b) || pa.layer !== pb.layer || position.get(pa)! < position.get(pb)!)
                    continue;
                if (pa === pb && a.edge!.order < b.edge!.order)
                    continue;
                items[i] = b;
                items[i + 1] = a;
                position.set(b, i);
                position.set(a, i + 1);
                swapped = true;
            }
        }
}

/** East/west port offsets from the card centre, in neighbour order; a main-path edge stays exactly on the centre line. */
function spreadPorts(m: Model) {
    const { nodes, links, position, forward, eastOffset, westOffset, height, labelHeight, mainEdge } = m;
    const firstLink = new Map<Edge, Link>(), lastLink = new Map<Edge, Link>();
    for (const k of links) {
        if (k.a.node)
            firstLink.set(k.edge, k);
        if (k.b.node)
            lastLink.set(k.edge, k);
    }
    for (const n of nodes) {
        const outs = forward.filter(e => e.from === n.id).sort((a, b) => position.get(firstLink.get(a)!.b)! - position.get(firstLink.get(b)!.b)! || a.order - b.order);
        const ins = forward.filter(e => e.to === n.id).sort((a, b) => position.get(lastLink.get(a)!.a)! - position.get(lastLink.get(b)!.a)! || a.order - b.order);
        const outGap = Math.max(PORT_GAP, ...outs.map(e => e.label ? labelHeight(e) + 6 : 0));
        spread(outs.length, 0, height(n.id), outGap, outs.findIndex(mainEdge)).forEach((y, i) => eastOffset.set(outs[i], y));
        spread(ins.length, 0, height(n.id), PORT_GAP, ins.findIndex(mainEdge)).forEach((y, i) => westOffset.set(ins[i], y));
    }
}

/**
 * Vertical positions layer by layer: main path on y = 0, others as close as possible to their sources.
 * A long edge first follows its source port; if a card blocks that height, a second pass aligns it with its target port.
 */
function placeVertically(m: Model) {
    const { layers, links, forward, westOffset, isMain, startY, endY, gapBetween } = m;
    const followTarget = new Map<Edge, number>();
    const place = () => {
        for (const items of layers) {
            const targets = items.map(item => {
                if (isMain(item))
                    return 0;
                if (item.edge && followTarget.has(item.edge))
                    return followTarget.get(item.edge)!;
                const incoming = links.filter(k => k.b === item);
                if (!incoming.length)
                    return 0;
                const ys = incoming.map(startY).sort((a, b) => a - b), median = ys[Math.floor((ys.length - 1) / 2)];
                return item.node && incoming.length === 1 ? median - westOffset.get(incoming[0].edge)! : median;
            });
            const weights = items.map(item => isMain(item) ? 1e9 : item.edge ? 10 : 1);
            const offsets = items.reduce<number[]>((acc, item, i) => [...acc, i ? acc[i - 1] + gapBetween(items[i - 1], item) : 0], []);
            const z = isotonic(targets.map((t, i) => t - offsets[i]), weights);
            items.forEach((item, i) => item.y = z[i] + offsets[i]);
            const anchor = items.findIndex(isMain);
            if (anchor >= 0) {
                items[anchor].y = 0;
                for (let i = anchor + 1; i < items.length; i++)
                    items[i].y = Math.max(items[i].y, items[i - 1].y + gapBetween(items[i - 1], items[i]));
                for (let i = anchor - 1; i >= 0; i--)
                    items[i].y = Math.min(items[i].y, items[i + 1].y - gapBetween(items[i], items[i + 1]));
            }
        }
    };
    place();
    for (const e of forward) {
        const path = links.filter(k => k.edge === e);
        if (path.length > 1 && path.slice(1).some(k => Math.abs(k.a.y - startY(path[0])) > .01))
            followTarget.set(e, endY(path.at(-1)!));
    }
    if (followTarget.size)
        place();
}

/**
 * Straighten long edges: each dummy chain becomes one block at a single height, then separation constraints are
 * relaxed with the main path fixed. If relaxation does not reach a valid state the per-layer placement is kept.
 */
function straightenLongEdges(m: Model) {
    type Block = { y: number; weight: number; fixed: boolean };
    const { layers, itemOf, height, isMain, gapBetween } = m;
    const blockOf = new Map<Item, Block>(), chains = new Map<Edge, Block>();
    for (const items of layers)
        for (const item of items) {
            if (item.edge) {
                let block = chains.get(item.edge);
                if (!block)
                    chains.set(item.edge, block = { y: 0, weight: 0, fixed: isMain(item) });
                block.y += item.y;
                block.weight += 1;
                blockOf.set(item, block);
            } else
                blockOf.set(item, { y: item.y, weight: 100, fixed: isMain(item) });
        }
    for (const block of chains.values()) {
        block.y /= block.weight;
        block.weight *= 10;
    }
    const pairs = layers.flatMap(items => items.slice(1).map((item, i) => ({ items: [items[i], item], a: blockOf.get(items[i])!, b: blockOf.get(item)!, gap: gapBetween(items[i], item) })));
    const violated = () => pairs.filter(p => p.b.y - p.a.y < p.gap - .01);
    const relax = () => {
        for (let round = 0; round < 500 && violated().length; round++)
            for (const p of pairs) {
                const v = p.gap - (p.b.y - p.a.y);
                if (v <= 0 || (p.a.fixed && p.b.fixed))
                    continue;
                const share = p.a.fixed ? 1 : p.b.fixed ? 0 : p.a.weight / (p.a.weight + p.b.weight);
                p.a.y -= v * (1 - share);
                p.b.y += v * share;
            }
        return !violated().length;
    };
    // Chains whose order cannot be kept in every layer fall back to one block per dummy, then relaxation retries.
    const initial = new Map([...blockOf].map(([item]) => [item, item.y]));
    for (let attempt = 0; attempt < 8 && !relax(); attempt++) {
        const split = new Set<Block>(violated().flatMap(p => [p.a, p.b]).filter(b => [...chains.values()].includes(b)));
        if (!split.size)
            break;
        for (const [item, block] of blockOf)
            if (split.has(block))
                blockOf.set(item, { y: item.y, weight: 10, fixed: block.fixed });
        for (const [e, block] of chains)
            if (split.has(block))
                chains.delete(e);
        for (const [item, block] of blockOf)
            if (!block.fixed)
                block.y = initial.get(item)!;
        for (const block of chains.values())
            block.y = [...blockOf].filter(([, b]) => b === block).reduce((sum, [item]) => sum + initial.get(item)!, 0) / [...blockOf.values()].filter(b => b === block).length;
        pairs.forEach(p => {
            p.a = blockOf.get(p.items[0])!;
            p.b = blockOf.get(p.items[1])!;
        });
    }
    if (violated().length)
        return;
    // A card whose side cannot reach its straight chain moves just far enough to take the chain on its side.
    const blocks = [...new Set(blockOf.values())];
    for (let round = 0; round < 3; round++) {
        const saved = blocks.map(block => [block.y, block.weight]);
        let moved = false;
        for (const [e, chain] of chains)
            for (const id of [e.from, e.to]) {
                const card = blockOf.get(itemOf.get(id)!)!, reach = height(id) / 2 - 8;
                if (card.fixed || Math.abs(chain.y - card.y) <= reach)
                    continue;
                card.y = chain.y + (chain.y > card.y ? -reach : reach);
                card.weight = 1000;
                moved = true;
            }
        if (!moved)
            break;
        if (!relax()) {
            blocks.forEach((block, i) => [block.y, block.weight] = saved[i]);
            break;
        }
    }
    for (const [item, block] of blockOf)
        item.y = block.y;
}

/**
 * Whether port offset `value` is free for edge `e` on card `id`: on the card side and at least `gap` from the edge's
 * neighbours. Source ports keep room for the labels stacked above them.
 */
function portFree(m: Model, offsets: Map<Edge, number>, id: string, e: Edge, value: number, key: 'from' | 'to', gap = PORT_GAP) {
    const { forward, height, labelHeight } = m;
    const labelGap = Math.max(0, ...forward.filter(o => o.from === id && o.label).map(o => labelHeight(o) + 6));
    return Math.abs(value) <= height(id) / 2 - 4
        && forward.every(other => other === e || other[key] !== id || Math.abs(offsets.get(other)! - value) >= (key === 'from' ? Math.max(gap, labelGap) : gap) - .01);
}

/** Snap a long edge's ports to its straight chain when that height lies on the card side and is free. */
function snapPortsToChains(m: Model) {
    const { links, forward, itemOf, eastOffset, westOffset, fits } = m;
    for (const e of forward) {
        const dummies = links.filter(k => k.edge === e && k.a.edge).map(k => k.a);
        if (!dummies.length || dummies.some(d => !same(d.y, dummies[0].y)))
            continue;
        const source = itemOf.get(e.from)!, target = itemOf.get(e.to)!;
        const fromTakes = (y: number) => same(source.y + eastOffset.get(e)!, y) || portFree(m, eastOffset, e.from, e, y - source.y, 'from');
        const toTakes = (y: number) => same(target.y + westOffset.get(e)!, y) || portFree(m, westOffset, e.to, e, y - target.y, 'to');
        // Keep the chain's own height unless moving it onto one of its current ports lets more ends join it straight.
        const candidates = [dummies[0].y, target.y + westOffset.get(e)!, source.y + eastOffset.get(e)!]
            .filter((y, i) => i === 0 || dummies.every(d => fits(d, y)));
        const score = (y: number) => Number(fromTakes(y)) + Number(toTakes(y));
        const y = candidates.reduce((best, c) => score(c) > score(best) ? c : best);
        dummies.forEach(d => d.y = y);
        if (fromTakes(y))
            eastOffset.set(e, y - source.y);
        if (toTakes(y))
            westOffset.set(e, y - target.y);
    }
}

/** A short edge whose only port on one side can reach the other end's height takes it, avoiding a small jog. */
function removeShortJogs(m: Model) {
    const { links, forward, eastOffset, westOffset, height, startY, endY } = m;
    for (const k of links) {
        if (!k.a.node || !k.b.node || same(startY(k), endY(k)))
            continue;
        const e = k.edge, reach = (id: string, y: number) => Math.abs(y) <= height(id) / 2 - 8;
        if (forward.filter(o => o.to === e.to).length === 1 && reach(e.to, startY(k) - k.b.y))
            westOffset.set(e, startY(k) - k.b.y);
        else if (forward.filter(o => o.from === e.from).length === 1 && reach(e.from, endY(k) - k.a.y))
            eastOffset.set(e, endY(k) - k.a.y);
    }
}

/** In a channel, link `a` must take a lane before link `b` when `b` ends at the height where `a` starts. */
const mustPrecede = (m: Model, a: Link, b: Link) => a.edge !== b.edge && same(m.endY(b), m.startY(a));

/**
 * In a channel, a bending link ending at the height where another starts must take the later lane, or their
 * horizontal pieces would overlap. Two links that swap heights demand opposite orders; such a cycle is broken by
 * nudging one edge: its whole dummy chain (with any port aligned to it) or one of its ports.
 */
function separateChannelLanes(m: Model) {
    const { links, itemOf, eastOffset, westOffset, layers, fits, startY, endY } = m;
    const nudge = (k: Link) => {
        const e = k.edge, dummies = links.filter(o => o.edge === e && o.a.edge).map(o => o.a);
        // A nudged port may sit closer to its neighbours than the regular spacing; it still stays distinct.
        const portFits = (offsets: Map<Edge, number>, id: string, key: 'from' | 'to', value: number) => portFree(m, offsets, id, e, value, key, PORT_GAP / 3);
        for (const delta of [LANE / 2, -LANE / 2, LANE, -LANE]) {
            if ((k.a.edge || k.b.edge) && dummies.every(d => fits(d, d.y + delta))) {
                const source = itemOf.get(e.from)!, target = itemOf.get(e.to)!;
                const eastAligned = same(source.y + eastOffset.get(e)!, dummies[0].y), westAligned = same(target.y + westOffset.get(e)!, dummies[0].y);
                if (eastAligned && !portFits(eastOffset, e.from, 'from', eastOffset.get(e)! + delta) || westAligned && !portFits(westOffset, e.to, 'to', westOffset.get(e)! + delta))
                    continue;
                dummies.forEach(d => d.y += delta);
                if (eastAligned)
                    eastOffset.set(e, eastOffset.get(e)! + delta);
                if (westAligned)
                    westOffset.set(e, westOffset.get(e)! + delta);
                return true;
            }
            if (k.a.node && portFits(eastOffset, e.from, 'from', eastOffset.get(e)! + delta)) {
                eastOffset.set(e, eastOffset.get(e)! + delta);
                return true;
            }
            if (k.b.node && portFits(westOffset, e.to, 'to', westOffset.get(e)! + delta)) {
                westOffset.set(e, westOffset.get(e)! + delta);
                return true;
            }
        }
        return false;
    };
    const swapCycle = (list: Link[]) => {
        const state = new Map<Link, number>(), stack: Link[] = [];
        const visit = (k: Link): Link[] | undefined => {
            state.set(k, 1);
            stack.push(k);
            for (const next of list.filter(o => mustPrecede(m, k, o))) {
                if (state.get(next) === 1)
                    return stack.slice(stack.indexOf(next));
                if (!state.has(next)) {
                    const found = visit(next);
                    if (found)
                        return found;
                }
            }
            stack.pop();
            state.set(k, 2);
            return undefined;
        };
        for (const k of list)
            if (!state.has(k)) {
                const found = visit(k);
                if (found)
                    return found;
            }
        return undefined;
    };
    for (let round = 0; round < 3; round++) {
        let changed = false;
        for (let l = 0; l < layers.length - 1; l++)
            for (let guard = 0; guard < 8; guard++) {
                const cycle = swapCycle(links.filter(k => k.a.layer === l && !same(startY(k), endY(k))));
                if (!cycle || !cycle.some(nudge))
                    break;
                changed = true;
            }
        if (!changed)
            break;
    }
}

/** Channels: labels next to the source column, then one lane per vertical segment. */
function layoutChannels(m: Model): Channels {
    const { nodes, layers, links, forward, layer, eastOffset, width, labelWidth, labelHeight, startY, endY } = m;
    const columnWidth = layers.map(items => Math.max(1, ...items.filter(i => i.node).map(i => width(i.id))));
    const bends = layers.map((_, l) => links.filter(k => k.a.layer === l && !same(startY(k), endY(k))));
    // Labels sit just above their source port; when a crowded card packs ports tighter than the labels, later
    // labels step right past the ones they would cover.
    const labelShift = new Map<Edge, number>();
    for (const n of nodes) {
        const placed: Array<{ x0: number; x1: number; y0: number; y1: number }> = [];
        for (const e of forward.filter(o => o.from === n.id && o.label).sort((a, b) => eastOffset.get(a)! - eastOffset.get(b)! || a.order - b.order)) {
            const y1 = eastOffset.get(e)! - 2, y0 = y1 - labelHeight(e);
            let x0 = 0;
            for (let moved = true; moved;) {
                moved = false;
                for (const box of placed)
                    if (box.y0 < y1 && y0 < box.y1 && box.x0 < x0 + labelWidth(e) && x0 < box.x1) {
                        x0 = box.x1 + LABEL_GAP;
                        moved = true;
                    }
            }
            placed.push({ x0, x1: x0 + labelWidth(e), y0, y1 });
            labelShift.set(e, x0);
        }
    }
    const labelRoom = layers.map((_, l) => Math.max(0, ...forward.filter(e => e.label && layer.get(e.from) === l).map(e => labelShift.get(e)! + labelWidth(e) + 2 * LABEL_GAP)));
    const channelWidth = layers.map((_, l) => Math.max(MIN_CHANNEL, labelRoom[l] + (bends[l].length + 1) * LANE));
    const columnX = layers.reduce<number[]>((acc, _, l) => [...acc, l ? acc[l - 1] + columnWidth[l - 1] + channelWidth[l - 1] : 0], []);
    const cardLeft = (item: Item) => columnX[item.layer] + (columnWidth[item.layer] - width(item.id)) / 2;
    const laneX = new Map<Link, number>();
    layers.forEach((_, l) => {
        const list = bends[l];
        if (!list.length)
            return;
        const left = columnX[l] + columnWidth[l], first = left + labelRoom[l] + LANE;
        const shape = (k: Link, x: number) => [{ x: left, y: startY(k) }, { x, y: startY(k) }, { x, y: endY(k) }, { x: left + channelWidth[l], y: endY(k) }];
        let best = list.map((_, i) => i), bestScore = Infinity;
        const permute = (prefix: number[], rest: number[]) => {
            if (!rest.length) {
                const score = crossings(prefix.map((index, lane) => shape(list[index], first + lane * LANE)));
                if (score < bestScore) {
                    bestScore = score;
                    best = prefix;
                }
                return;
            }
            rest.forEach((r, i) => permute([...prefix, r], [...rest.slice(0, i), ...rest.slice(i + 1)]));
        };
        if (list.length <= 6)
            permute([], list.map((_, i) => i));
        else {
            // Downward segments nearest the source, upward ones farthest: the classic channel heuristic.
            best.sort((a, b) => {
                const da = endY(list[a]) > startY(list[a]), db = endY(list[b]) > startY(list[b]);
                return da !== db ? (da ? -1 : 1) : da ? startY(list[b]) - startY(list[a]) : startY(list[a]) - startY(list[b]);
            });
            // Keep the heuristic order where it allows, but a link must take a lane before any link ending at its start height.
            const rest = [...best], ordered: number[] = [];
            while (rest.length) {
                const next = rest.findIndex(i => !rest.some(j => j !== i && mustPrecede(m, list[j], list[i])));
                ordered.push(...rest.splice(next < 0 ? 0 : next, 1));
            }
            best = ordered;
        }
        best.forEach((index, lane) => laneX.set(list[index], first + lane * LANE));
    });
    return {
        columnX, columnWidth, labelShift, laneX, cardLeft,
        cardTop: item => item.y - item.height / 2,
        exitX: item => item.node ? cardLeft(item) + width(item.id) : columnX[item.layer] + columnWidth[item.layer],
        entryX: item => item.node ? cardLeft(item) : columnX[item.layer]
    };
}

/** Forward routes: right side out, at most one lane per channel, left side in; labels just above the source port. */
function routeForward(m: Model, c: Channels) {
    const { forward, links, itemOf, eastOffset, labelHeight, startY, endY } = m;
    const routes = new Map<Edge, GraphEdge>();
    for (const e of forward) {
        const points: Point[] = [];
        links.filter(k => k.edge === e).forEach((k, i) => {
            if (i === 0)
                points.push({ x: c.exitX(k.a), y: startY(k) });
            else
                points.push({ x: c.entryX(k.a), y: startY(k) }, { x: c.exitX(k.a), y: startY(k) });
            const lane = c.laneX.get(k);
            if (lane !== undefined)
                points.push({ x: lane, y: startY(k) }, { x: lane, y: endY(k) });
            points.push({ x: c.entryX(k.b), y: endY(k) });
        });
        const source = itemOf.get(e.from)!;
        routes.set(e, {
            id: e.id, from: e.from, to: e.to, kind: 'forward', points: simplify(points), path: '',
            label: e.label ? { x: c.exitX(source) + LABEL_GAP + c.labelShift.get(e)!, y: source.y + eastOffset.get(e)! - labelHeight(e) - 2 } : undefined
        });
    }
    return routes;
}

const cardBoxes = (m: Model, c: Channels): Box[] => m.nodes.map(n => ({ x: c.cardLeft(m.itemOf.get(n.id)!), y: c.cardTop(m.itemOf.get(n.id)!), w: m.width(n.id), h: m.height(n.id) }));

/**
 * Back edges and self loops, added to `routes`. Back edges to one target on one side share a bus, nested from the
 * smallest span outward beyond the skyline; an edge whose endpoints are not outermost on its side detours around
 * every card. Returns the detoured edges.
 */
function routeBack(m: Model, c: Channels, routes: Map<Edge, GraphEdge>) {
    const { layers, layer, back, selfLoops, forward, sideOf, itemOf, order, width, height, labelWidth, labelHeight } = m;
    const loopSide = new Map(selfLoops.map(e => [e, (back.some(b => (b.from === e.from || b.to === e.from) && sideOf.get(b) === 'top') ? 'bottom' : 'top') as Side]));
    const outermost = (id: string, side: Side) => {
        const cards = layers[layer.get(id)!].filter(i => i.node);
        return (side === 'top' ? cards[0] : cards.at(-1))!.id === id;
    };
    type Bus = { side: Side; to: string; members: Edge[]; low: number; high: number; track: number; labelSpace: number; span: number };
    const buses: Bus[] = [];
    const detours: Edge[] = [];
    for (const e of back) {
        const side = sideOf.get(e)!;
        if (!outermost(e.from, side) || !outermost(e.to, side)) {
            detours.push(e);
            continue;
        }
        let bus = buses.find(b => b.to === e.to && b.side === side);
        if (!bus)
            buses.push(bus = { side, to: e.to, members: [], low: 0, high: 0, track: 0, labelSpace: 0, span: 0 });
        bus.members.push(e);
    }
    for (const bus of buses) {
        const target = itemOf.get(bus.to)!;
        bus.low = c.cardLeft(target);
        bus.high = Math.max(...bus.members.map(member => c.exitX(itemOf.get(member.from)!)));
        bus.labelSpace = Math.max(0, ...bus.members.map(member => member.label ? labelHeight(member) + 4 : 0));
        bus.span = Math.max(...bus.members.map(member => layer.get(member.from)! - layer.get(bus.to)!));
    }
    buses.sort((a, b) => a.span - b.span || order.get(a.to)! - order.get(b.to)!);
    const skyline = (low: number, high: number, side: Side) => {
        let value = side === 'top' ? Infinity : -Infinity;
        const take = (v: number) => value = side === 'top' ? Math.min(value, v) : Math.max(value, v);
        for (const items of layers)
            for (const item of items) {
                const left = item.node ? c.cardLeft(item) : c.columnX[item.layer], right = item.node ? left + width(item.id) : left + c.columnWidth[item.layer];
                if (right < low || left > high)
                    continue;
                const loop = selfLoops.some(e => e.from === item.id && loopSide.get(e) === side) ? LOOP + 4 : 0;
                take(side === 'top' ? c.cardTop(item) - loop : c.cardTop(item) + item.height + loop);
            }
        for (const e of forward) {
            const label = routes.get(e)!.label;
            if (label && label.x <= high && label.x + labelWidth(e) >= low)
                take(side === 'top' ? label.y : label.y + labelHeight(e));
        }
        return Number.isFinite(value) ? value : 0;
    };
    buses.forEach((bus, index) => {
        let track = bus.side === 'top' ? skyline(bus.low, bus.high, 'top') - CORRIDOR_GAP : skyline(bus.low, bus.high, 'bottom') + CORRIDOR_GAP;
        for (const inner of buses.slice(0, index))
            if (inner.side === bus.side && inner.high >= bus.low && inner.low <= bus.high)
                track = bus.side === 'top' ? Math.min(track, inner.track - inner.labelSpace - CORRIDOR_GAP) : Math.max(track, inner.track + inner.labelSpace + CORRIDOR_GAP);
        bus.track = track;
    });
    // Ports on top/bottom sides: leftward legs first (shallow to deep), then rightward legs (deep to shallow), so legs never cross.
    const sidePorts = new Map<string, Array<{ key: string; dir: -1 | 1; depth: number }>>();
    const addPort = (id: string, s: Side, key: string, dir: -1 | 1, depth: number) => {
        const k = `${id}|${s}`, list = sidePorts.get(k) ?? [];
        if (!list.some(p => p.key === key))
            list.push({ key, dir, depth });
        sidePorts.set(k, list);
    };
    for (const bus of buses) {
        const depth = bus.side === 'top' ? -bus.track : bus.track;
        addPort(bus.to, bus.side, `bus:${bus.side}`, 1, depth);
        for (const member of bus.members)
            addPort(member.from, bus.side, `src:${member.order}`, -1, depth);
    }
    for (const e of detours) {
        addPort(e.to, sideOf.get(e)!, `in:${e.order}`, 1, Infinity);
        addPort(e.from, sideOf.get(e)!, `src:${e.order}`, -1, Infinity);
    }
    for (const e of selfLoops)
        addPort(e.from, loopSide.get(e)!, `loop:${e.order}`, 1, 0);
    const portX = new Map<string, number>();
    for (const [k, list] of sidePorts) {
        const id = k.slice(0, k.lastIndexOf('|'));
        list.sort((a, b) => a.dir - b.dir || (a.dir < 0 ? a.depth - b.depth : b.depth - a.depth) || (a.key < b.key ? -1 : 1));
        const center = c.cardLeft(itemOf.get(id)!) + width(id) / 2;
        spread(list.length, center, width(id), BACK_PORT_GAP).forEach((x, i) => portX.set(`${k}|${list[i].key}`, x));
    }
    const sideY = (id: string, s: Side) => s === 'top' ? c.cardTop(itemOf.get(id)!) : c.cardTop(itemOf.get(id)!) + height(id);
    for (const bus of buses) {
        const tx = portX.get(`${bus.to}|${bus.side}|bus:${bus.side}`)!, ty = sideY(bus.to, bus.side);
        for (const member of bus.members) {
            const sx = portX.get(`${member.from}|${bus.side}|src:${member.order}`)!;
            routes.set(member, {
                id: member.id, from: member.from, to: member.to, kind: 'back', path: '',
                points: [{ x: sx, y: sideY(member.from, bus.side) }, { x: sx, y: bus.track }, { x: tx, y: bus.track }, { x: tx, y: ty }],
                label: member.label ? { x: sx - LABEL_GAP - labelWidth(member), y: bus.side === 'top' ? bus.track - labelHeight(member) - 2 : bus.track + 2 } : undefined
            });
        }
    }
    for (const e of selfLoops) {
        const s = loopSide.get(e)!, x = portX.get(`${e.from}|${s}|loop:${e.order}`)!, edgeY = sideY(e.from, s), outer = s === 'top' ? edgeY - LOOP : edgeY + LOOP;
        const half = Math.min(PORT_GAP / 2, width(e.from) / 4);
        routes.set(e, {
            id: e.id, from: e.from, to: e.to, kind: 'back', path: '',
            points: [{ x: x + half, y: edgeY }, { x: x + half, y: outer }, { x: x - half, y: outer }, { x: x - half, y: edgeY }],
            label: e.label ? { x: x + half + LABEL_GAP, y: outer - labelHeight(e) / 2 } : undefined
        });
    }
    // Fallback only when no corridor side keeps both endpoints outermost: route around every card.
    const cards = cardBoxes(m, c);
    for (const e of detours) {
        const s = sideOf.get(e)!, dir = s === 'top' ? -1 : 1;
        const start = { x: portX.get(`${e.from}|${s}|src:${e.order}`)!, y: sideY(e.from, s) }, end = { x: portX.get(`${e.to}|${s}|in:${e.order}`)!, y: sideY(e.to, s) };
        const a = { x: start.x, y: start.y + dir * STUB }, b = { x: end.x, y: end.y + dir * STUB };
        const middle = detour(a, b, cards, [...routes.values()].map(r => r.points));
        routes.set(e, {
            id: e.id, from: e.from, to: e.to, kind: 'back', path: '', points: simplify([start, ...middle, end]),
            label: e.label ? { x: a.x + LABEL_GAP, y: a.y - labelHeight(e) / 2 } : undefined
        });
    }
    return detours;
}

/** Fallback labels slide along their route's first horizontal run until clear of cards and other labels. */
function slideDetourLabels(m: Model, routes: Map<Edge, GraphEdge>, detours: Edge[], cards: Box[]) {
    const { edges, labelWidth, labelHeight } = m;
    const boxOf = (e: Edge) => ({ ...routes.get(e)!.label!, w: labelWidth(e), h: labelHeight(e) });
    const hits = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
    for (const e of detours.filter(e => e.label)) {
        const route = routes.get(e)!, run = route.points.findIndex((p, i) => i > 0 && same(p.y, route.points[i - 1].y));
        const step = run > 0 && route.points[run].x < route.points[run - 1].x ? -8 : 8;
        for (let tries = 0; tries < 200; tries++) {
            const box = boxOf(e);
            if (!cards.some(card => hits(box, card)) && !edges.some(o => o !== e && routes.get(o)!.label && hits(box, boxOf(o))))
                break;
            if (run > 0)
                route.label = { x: route.label!.x + step, y: route.points[run].y - labelHeight(e) - 2 };
            else
                route.label = { x: route.label!.x, y: route.label!.y + (tries % 2 ? -1 : 1) * 8 * (tries + 1) };
        }
    }
}

/** Normalise into the canvas with a uniform margin; coordinates rounded to 1/100 px keep axis-parallel segments exact. */
function normalise(m: Model, c: Channels, routes: Map<Edge, GraphEdge>, cards: Box[]): GraphLayout {
    const { nodes, edges, itemOf, labelWidth, labelHeight } = m;
    const result = edges.map(e => routes.get(e)!);
    const boxes: Box[] = [...cards, ...result.flatMap(r => r.points.map(p => ({ x: p.x, y: p.y, w: 0, h: 0 }))),
        ...edges.flatMap(e => routes.get(e)!.label ? [{ ...routes.get(e)!.label!, w: labelWidth(e), h: labelHeight(e) }] : [])];
    if (!boxes.length)
        boxes.push({ x: 0, y: 0, w: 0, h: 0 });
    const minX = Math.min(...boxes.map(b => b.x)), minY = Math.min(...boxes.map(b => b.y));
    const maxX = Math.max(...boxes.map(b => b.x + b.w)), maxY = Math.max(...boxes.map(b => b.y + b.h));
    const dx = PAD - minX, dy = PAD - minY;
    const fix = (v: number) => Math.round(v * 100) / 100;
    const positions = new Map(nodes.map(n => [n.id, { x: fix(c.cardLeft(itemOf.get(n.id)!) + dx), y: fix(c.cardTop(itemOf.get(n.id)!) + dy) }]));
    for (const r of result) {
        r.points = simplify(r.points.map(p => ({ x: fix(p.x + dx), y: fix(p.y + dy) })));
        if (r.label)
            r.label = { x: fix(r.label.x + dx), y: fix(r.label.y + dy) };
        r.path = rounded(r.points);
    }
    return { positions, edges: result, width: Math.max(400, maxX - minX + 2 * PAD), height: Math.max(330, maxY - minY + 2 * PAD) };
}

export async function layoutGraph(nodes: GraphNode[]): Promise<GraphLayout> {
    const model = buildModel(nodes);
    // Order within layers.
    orderLayers(model);
    keepLongEdgesOnOneSide(model);
    keepLongEdgeOrder(model);
    // Vertical coordinates and ports.
    spreadPorts(model);
    placeVertically(model);
    straightenLongEdges(model);
    snapPortsToChains(model);
    removeShortJogs(model);
    separateChannelLanes(model);
    // Horizontal coordinates and routes.
    const channels = layoutChannels(model);
    const routes = routeForward(model, channels);
    const detours = routeBack(model, channels, routes);
    const cards = cardBoxes(model, channels);
    slideDetourLabels(model, routes, detours, cards);
    return normalise(model, channels, routes, cards);
}
