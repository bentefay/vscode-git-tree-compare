import { randomBytes } from 'crypto';
import type { Annotation, DiffHunk, DiffRow, EnrichmentState, FileDiff, FileInfo, LineRange, ReviewMap } from '../shared/enrichment.cjs';
import type { Block, Inline } from '../shared/enrichment-markdown.cjs';
import { blocks, inline, resolve, targets } from '../shared/enrichment-markdown.cjs';
import { fileTags, findings, guideTitle, SEVERITY_ORDER, severityName } from './enrichmentPresentation';

/** Navigation the page may request. Messages carry only indices into these tables. */
export interface PageTarget { path: string; range?: LineRange }
export interface WalkthroughPage {
    html: string; targets: PageTarget[]; files: string[];
    /** Renders a file's diff body on request: its focused hunks, or the whole diff. */
    expand(file: number, full: boolean): string | undefined;
}
export interface WalkthroughInput {
    state: EnrichmentState | undefined;
    diffs?: ReadonlyMap<string, FileDiff>;
    reviewed?: readonly string[];
    step?: number;
}

const escape = (value: string) => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const lines = (range: LineRange) => range.startLine === range.endLine ? `line ${range.startLine}` : `lines ${range.startLine}–${range.endLine}`;
const MAX_PAGE_ROWS = 20000;
/** Diffs up to this size are shown whole; larger ones start with their focused hunks. */
const WHOLE_ROWS = 80;
const PREVIEW_ROWS = 30;
const MAP_TITLES: Record<ReviewMap['kind'], string> = { flow: 'Data flow', dependencies: 'Dependencies', journey: 'User journey' };

class Renderer {
    readonly targets: PageTarget[] = [];
    readonly files: string[] = [];
    private readonly fileIndex = new Map<string, number>();
    rowBudget = MAX_PAGE_ROWS;
    constructor(private readonly paths: ReadonlySet<string>, private readonly steps: number) {}

    file(path: string): number {
        let index = this.fileIndex.get(path);
        if (index === undefined) { index = this.files.push(path) - 1; this.fileIndex.set(path, index); }
        return index;
    }
    target(target: PageTarget): number { return this.targets.push(target) - 1; }

    markdown(source: string): string {
        return blocks(source).map(block => this.block(block)).join('');
    }
    private block(block: Block): string {
        switch (block.type) {
            case 'paragraph': return `<p>${this.inline(inline(block.text))}</p>`;
            case 'heading': return `<p class="md-heading">${this.inline(inline(block.text))}</p>`;
            case 'code': return `<pre class="md-code"><code>${escape(block.text)}</code></pre>`;
            case 'quote': return `<blockquote>${block.children.map(child => this.block(child)).join('')}</blockquote>`;
            case 'list': {
                const tag = block.ordered ? 'ol' : 'ul';
                return `<${tag}${block.ordered && block.start !== 1 ? ` start="${block.start}"` : ''}>${block.items.map(item => `<li>${this.inline(inline(item))}</li>`).join('')}</${tag}>`;
            }
        }
    }
    private inline(tokens: Inline[]): string {
        return tokens.map(token => {
            switch (token.type) {
                case 'text': return escape(token.value);
                case 'code': return `<code>${escape(token.value)}</code>`;
                case 'break': return '<br>';
                case 'strong': return `<strong>${this.inline(token.children)}</strong>`;
                case 'em': return `<em>${this.inline(token.children)}</em>`;
                case 'link': {
                    const label = this.inline(token.children);
                    const target = resolve(token.target, this.paths, this.steps);
                    if (target.kind === 'step') { return `<a class="step-link" href="#step-${target.step}" data-jump="${target.step}">${label}</a>`; }
                    if (target.kind === 'file') {
                        const index = this.target({ path: target.path, ...(target.range ? { range: target.range } : {}) });
                        const where = `${target.path}${target.range ? ` · ${target.range.side}, ${lines(target.range)}` : ''}`;
                        return `<a class="code-link" href="#" data-target="${index}" title="Open diff: ${escape(where)}">${label}</a>`;
                    }
                    return `<span class="dead-link" title="${escape(target.reason)}">${label}</span>`;
                }
            }
        }).join('');
    }

    /**
     * Real diff rows with the file's annotations placed under the lines they describe.
     * In focus mode a large diff shows only hunks containing notes or linked lines
     * (or its first hunks), with a control to load the rest on request.
     */
    diff(path: string, diff: FileDiff | undefined, notes: { note: Annotation; index: number }[], fileId: number, stale: boolean, focus: readonly LineRange[] | 'all'): { html: string; placed: Set<number> } {
        const placed = new Set<number>();
        if (stale || !diff || diff.status !== 'ok') {
            const message = stale ? 'This file changed after the walkthrough was written. Open the current diff to review it.'
                : diff?.status === 'unsupported' ? 'Binary, oversized or non-regular file: open the diff to inspect it.'
                    : diff?.status === 'stale' ? 'This file changed after the walkthrough was written. Open the current diff to review it.'
                        : diff ? 'The diff is unavailable here. Open it in the editor.' : 'Diff not shown on this page. Open it in the editor.';
            return { html: `<p class="diff-empty">${message}</p>`, placed };
        }
        if (!diff.hunks.length) { return { html: '<p class="diff-empty">No textual line changes (for example a mode-only change).</p>', placed }; }
        const line = (row: DiffRow, side: 'before' | 'after') => side === 'before' ? row.o : row.n;
        const inRange = (row: DiffRow, range: LineRange) => { const n = line(row, range.side); return n !== undefined && n >= range.startLine && n <= range.endLine; };
        const total = diff.hunks.reduce((n, h) => n + h.rows.length, 0);
        let hunks = diff.hunks;
        if (focus !== 'all' && total > WHOLE_ROWS) {
            hunks = diff.hunks.filter(h => h.rows.some(row => focus.some(range => inRange(row, range))));
            if (!hunks.length) {
                let rows = 0;
                hunks = diff.hunks.filter(h => { const keep = rows < PREVIEW_ROWS; rows += h.rows.length; return keep; });
            }
        }
        const changed = (list: DiffHunk[]) => list.reduce((n, h) => n + (h.context ? 0 : h.rows.filter(r => r.t !== ' ').length), 0);
        const partial = hunks.length < diff.hunks.length;
        const ranges = notes.map(({ note }) => note);
        const marked = (row: DiffRow) => ranges.find(range => inRange(row, range));
        const out: string[] = [];
        let previous: DiffHunk | undefined;
        for (const hunk of hunks) {
            if (this.rowBudget <= 0) { out.push('<tr class="gap"><td colspan="3">Remaining changes are not shown on this page. Open the diff to continue.</td></tr>'); break; }
            const firstNew = hunk.rows.find(r => r.n)?.n ?? hunk.newStart + 1;
            const lastNew = previous ? [...previous.rows].reverse().find(r => r.n)?.n ?? previous.newStart : 0;
            const gap = firstNew - lastNew - 1;
            if (gap > 0) { out.push(`<tr class="gap"><td colspan="3">${hunk.context ? 'Unchanged lines referenced by a note' : `${plural(gap, 'unchanged line')} hidden`}${hunk.header ? ` <span class="hunk-scope">${escape(hunk.header)}</span>` : ''}</td></tr>`); }
            for (const row of hunk.rows) {
                if (this.rowBudget-- <= 0) { break; }
                const kind = row.t === '+' ? 'add' : row.t === '-' ? 'del' : 'ctx';
                const note = marked(row);
                out.push(`<tr class="${kind}${note ? ` marked${note.severity ? ` sev-${note.severity}` : ''}` : ''}">`
                    + `<td class="ln" ${row.o ? `data-line="${row.o}" data-side="before" data-file="${fileId}" title="Open the before side at line ${row.o}"` : ''}>${row.o ?? ''}</td>`
                    + `<td class="ln" ${row.n ? `data-line="${row.n}" data-side="after" data-file="${fileId}" title="Open the after side at line ${row.n}"` : ''}>${row.n ?? ''}</td>`
                    + `<td class="code"><span class="sign">${row.t === ' ' ? '' : row.t === '+' ? '+' : '−'}</span>${escape(row.s) || ' '}</td></tr>`);
                for (const { note, index } of notes) {
                    if (placed.has(index) || line(row, note.side) !== note.endLine) { continue; }
                    placed.add(index);
                    out.push(`<tr class="note-row"><td colspan="3">${this.note(path, note, index, fileId)}</td></tr>`);
                }
            }
            previous = hunk;
        }
        if (diff.truncated && !partial) { out.push('<tr class="gap"><td colspan="3">This diff is truncated here. Open it in the editor for the remaining changes.</td></tr>'); }
        const more = partial ? `<div class="diff-more"><span>Showing ${plural(changed(hunks), 'changed line')} of ${changed(diff.hunks)}, around the notes and links</span><button class="link-button" data-expand-file="${fileId}">Show the full diff</button></div>` : '';
        return { html: `<div class="diff-scroll"><table class="diff"><tbody>${out.join('')}</tbody></table></div>${more}`, placed };
    }
    note(path: string, note: Annotation, index: number, fileId: number): string {
        const kind = note.severity ? `sev-${note.severity}` : 'explain';
        return `<aside class="note ${kind}" id="note-${fileId}-${index}"><header>`
            + (note.severity ? `<span class="badge ${kind}">${severityName(note.severity)}</span>` : '<span class="badge explain">Note</span>')
            + `<strong class="note-title">${escape(note.title)}</strong><span class="note-where">${escape(path.split('/').pop()!)} · ${note.side} · ${lines(note)}</span>`
            + `<button class="link-button" data-note="${index}" data-file="${fileId}" title="Open this note in the diff editor">Open in editor ↗</button></header>`
            + `<div class="prose">${this.markdown(note.body)}</div></aside>`;
    }
}

/** Wraps text into at most `max` lines of roughly `width` characters. */
function wrapText(text: string, width: number, max: number): string[] {
    const out: string[] = [];
    for (const word of text.split(/\s+/).filter(Boolean)) {
        const last = out[out.length - 1];
        if (last !== undefined && (last + ' ' + word).length <= width) { out[out.length - 1] = last + ' ' + word; } else { out.push(word); }
    }
    return out.length > max ? [...out.slice(0, max - 1), out.slice(max - 1).join(' ').slice(0, width - 1) + '…'] : out;
}
interface Box { x: number; y: number; w: number; h: number }
interface MapLayout {
    width: number; height: number; vertical: boolean;
    nodes: (Box & { lines: string[] })[];
    edges: { d: string; back: boolean; label?: { x: number; y: number; lines: string[] } }[];
}
const CHAR = 6.6, NODE_W = 196, PAD = 24, NODE_LINE = 17, LABEL_LINE = 13;
/**
 * Layered layout for small directed maps, with no external diagram runtime.
 * Each gap is sized by the labels that cross it, so one long label cannot stretch
 * the whole map. Deep chains switch to a top-to-bottom layout that fits the page
 * column; maps render at natural size and scroll rather than shrinking.
 */
export function layoutMap(map: ReviewMap, available = 860): MapLayout {
    const index = new Map(map.nodes.map((node, i) => [node.id, i]));
    const forward = map.edges.map(() => true);
    const visited = map.nodes.map(() => 0);
    const visit = (i: number) => {
        visited[i] = 1;
        map.edges.forEach((edge, e) => {
            if (index.get(edge.from) !== i) { return; }
            const j = index.get(edge.to)!;
            if (visited[j] === 1) { forward[e] = false; } else if (visited[j] === 0) { visit(j); }
        });
        visited[i] = 2;
    };
    map.nodes.forEach((_, i) => { if (!visited[i]) { visit(i); } });
    const layer = map.nodes.map(() => 0);
    for (let pass = 0; pass < map.nodes.length; pass++) {
        map.edges.forEach((edge, e) => { if (forward[e]) { const a = index.get(edge.from)!, b = index.get(edge.to)!; layer[b] = Math.max(layer[b], layer[a] + 1); } });
    }
    const depth = Math.max(...layer) + 1;
    // Order each layer by the mean position of its predecessors to reduce crossings.
    const layers: number[][] = Array.from({ length: depth }, () => []);
    map.nodes.forEach((_, i) => layers[layer[i]].push(i));
    const rank = new Map<number, number>();
    layers.forEach((nodes, l) => {
        if (l > 0) {
            const score = (i: number) => {
                const parents = map.edges.filter((edge, e) => forward[e] && index.get(edge.to) === i).map(edge => rank.get(index.get(edge.from)!) ?? 0);
                return parents.length ? parents.reduce((a, b) => a + b, 0) / parents.length : Number.MAX_SAFE_INTEGER;
            };
            nodes.sort((a, b) => score(a) - score(b) || a - b);
        }
        nodes.forEach((i, r) => rank.set(i, r));
    });
    const lines = map.nodes.map(node => wrapText(node.label, 26, 3));
    const height = (i: number) => 22 + lines[i].length * NODE_LINE + (map.nodes[i].path ? 14 : 0);
    const labels = map.edges.map(edge => edge.label ? wrapText(edge.label, 20, 3) : []);
    const labelWidth = (e: number) => Math.max(0, ...labels[e].map(l => l.length)) * CHAR + 14;

    // Horizontal: columns left to right, each gap as wide as its own labels.
    const gapX = Array.from({ length: Math.max(0, depth - 1) }, (_, c) =>
        Math.max(56, ...map.edges.map((edge, e) => forward[e] && layer[index.get(edge.from)!] === c && labels[e].length ? labelWidth(e) + 28 : 0)));
    const columnX: number[] = [];
    gapX.reduce((x, gap, c) => { columnX[c + 1] = x + NODE_W + gap; return columnX[c + 1]; }, columnX[0] = PAD);
    const horizontalWidth = PAD * 2 + depth * NODE_W + gapX.reduce((a, b) => a + b, 0);
    const vertical = depth > 2 && horizontalWidth > available;

    const boxes: Box[] = map.nodes.map(() => ({ x: 0, y: 0, w: NODE_W, h: 0 }));
    if (!vertical) {
        const columnHeight = layers.map(nodes => nodes.reduce((sum, i) => sum + height(i) + 28, -28));
        const tallest = Math.max(...columnHeight);
        layers.forEach((nodes, c) => {
            let y = PAD + (tallest - columnHeight[c]) / 2;
            for (const i of nodes) { boxes[i] = { x: columnX[c], y, w: NODE_W, h: height(i) }; y += height(i) + 28; }
        });
    } else {
        // Vertical: rows top to bottom; labels sit beside edges, so only their height matters.
        const rowWidth = layers.map(nodes => nodes.length * NODE_W + (nodes.length - 1) * 36);
        const widest = Math.max(...rowWidth);
        let y = PAD;
        layers.forEach((nodes, r) => {
            const rowHeight = Math.max(...nodes.map(height));
            let x = PAD + (widest - rowWidth[r]) / 2;
            for (const i of nodes) { boxes[i] = { x, y, w: NODE_W, h: height(i) }; x += NODE_W + 36; }
            const gap = Math.max(48, ...map.edges.map((edge, e) => forward[e] && layer[index.get(edge.from)!] === r ? labels[e].length * LABEL_LINE + 30 : 0));
            y += rowHeight + gap;
        });
    }
    // Edge geometry in layout coordinates; everything is shifted into view afterwards.
    type Cmd = ['M' | 'L', number, number] | ['C', number, number, number, number, number, number];
    const extent = { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity };
    const grow = (x: number, y: number) => { extent.minX = Math.min(extent.minX, x); extent.maxX = Math.max(extent.maxX, x); extent.minY = Math.min(extent.minY, y); extent.maxY = Math.max(extent.maxY, y); };
    boxes.forEach(b => { grow(b.x, b.y); grow(b.x + b.w, b.y + b.h); });
    const spanOf = (from: number, to: number) => boxes.filter((_, i) => layer[i] > from && layer[i] < to);
    const used = { low: 0, high: 0 };
    // Edges that skip a layer, and return edges, travel in a lane outside the nodes they pass.
    const laneFor = (nodes: Box[], towardsLow: boolean, label?: string[]) => {
        const size = label ? (vertical ? Math.max(...label.map(l => l.length)) * CHAR + 14 : label.length * LABEL_LINE + 7) : 0;
        const key = towardsLow ? 'low' : 'high', offset = used[key] + 22 + size / 2;
        used[key] += 22 + size + 6;
        if (vertical) { return towardsLow ? Math.min(...nodes.map(b => b.x)) - offset : Math.max(...nodes.map(b => b.x + b.w)) + offset; }
        return towardsLow ? Math.min(...nodes.map(b => b.y)) - offset : Math.max(...nodes.map(b => b.y + b.h)) + offset;
    };
    // Horizontal edges between adjacent columns get their own ports, ordered to avoid
    // crossings, and their labels sit beside the node they point to.
    const ports = new Map<number, { from: number; to: number }>();
    if (!vertical) {
        const adjacent = map.edges.map((edge, e) => forward[e] && layer[index.get(edge.to)!] === layer[index.get(edge.from)!] + 1);
        const centre = (i: number) => boxes[i].y + boxes[i].h / 2;
        const spread = (end: 'from' | 'to', other: 'from' | 'to') => map.nodes.forEach((_, i) => {
            const list = map.edges.map((edge, e) => ({ edge, e })).filter(({ edge, e }) => adjacent[e] && index.get(edge[end]) === i)
                .sort((a, b) => centre(index.get(a.edge[other])!) - centre(index.get(b.edge[other])!));
            list.forEach(({ e }, k) => {
                const box = boxes[i], y = box.y + box.h * (k + 1) / (list.length + 1);
                ports.set(e, { ...(ports.get(e) ?? { from: 0, to: 0 }), [end]: y });
            });
        });
        spread('from', 'to'); spread('to', 'from');
    }
    const raw = map.edges.map((edge, e) => {
        const ia = index.get(edge.from)!, ib = index.get(edge.to)!, a = boxes[ia], b = boxes[ib];
        const label = labels[e].length ? labels[e] : undefined;
        const back = !forward[e] || layer[ib] <= layer[ia];
        const between = back ? boxes : spanOf(layer[ia], layer[ib]);
        let cmds: Cmd[], at: { x: number; y: number };
        if (vertical) {
            const x1 = a.x + a.w / 2, x2 = b.x + b.w / 2;
            if (!back && !between.length) {
                const y1 = a.y + a.h, y2 = b.y - 2, dy = Math.max(24, (y2 - y1) / 2);
                const firstGap = Math.min(y2, y1 + Math.max(48, (label?.length ?? 0) * LABEL_LINE + 30)), ly = (y1 + firstGap) / 2, t = Math.min(1, (ly - y1) / Math.max(1, y2 - y1));
                cmds = [['M', x1, y1], ['C', x1, y1 + dy, x2, y2 - dy, x2, y2]]; at = { x: x1 + (x2 - x1) * t, y: ly };
            } else {
                const centre = (Math.min(...between.map(n => n.x)) + Math.max(...between.map(n => n.x + n.w))) / 2;
                const lane = laneFor(between, back ? false : x1 <= centre, label);
                const y1 = back ? a.y + a.h / 2 : a.y + a.h, y2 = back ? b.y + b.h / 2 : b.y - 2;
                const sx = back ? (lane > x1 ? a.x + a.w : a.x) : x1, ex = back ? (lane > x2 ? b.x + b.w + 2 : b.x - 2) : x2;
                const d1 = back ? 0 : 24, d2 = back ? 0 : 24;
                cmds = [['M', sx, y1], ['C', back ? lane : sx, y1 + d1, lane, y1 + (back ? 0 : 6), lane, y1 + (back ? 0 : 32)],
                    ['L', lane, y2 - (back ? 0 : 32)], ['C', lane, y2 - (back ? 0 : 6), back ? lane : ex, y2 - d2, ex, y2]];
                at = { x: lane, y: (y1 + y2) / 2 };
            }
        } else {
            const y1 = a.y + a.h / 2, y2 = b.y + b.h / 2;
            if (!back && !between.length) {
                const port = ports.get(e), py1 = port?.from ?? y1, py2 = port?.to ?? y2;
                const x1 = a.x + a.w, x2 = b.x - 2, gap = columnX[layer[ia] + 1] - x1;
                const w = label ? Math.max(...label.map(l => l.length)) * CHAR + 14 : 0, lx = x2 - 16 - w / 2;
                // Leave the source with a curve, then run level into the label and the target.
                const bend = Math.max(24, (gap - w - 16) / 2);
                cmds = label ? [['M', x1, py1], ['C', x1 + bend, py1, lx - w / 2 - bend, py2, lx - w / 2, py2], ['L', x2, py2]]
                    : [['M', x1, py1], ['C', x1 + gap / 2, py1, x2 - gap / 2, py2, x2, py2]];
                at = { x: lx, y: py2 };
            } else {
                const centre = (Math.min(...between.map(n => n.y)) + Math.max(...between.map(n => n.y + n.h))) / 2;
                const lane = laneFor(between, back ? false : y1 <= centre, label);
                const x1 = back ? a.x + a.w / 2 : a.x + a.w, x2 = back ? b.x + b.w / 2 + 8 : b.x - 2;
                const sy = back ? (lane > y1 ? a.y + a.h : a.y) : y1, ey = back ? (lane > y2 ? b.y + b.h + 2 : b.y - 2) : y2;
                cmds = back ? [['M', x1, sy], ['C', x1, lane, x2, lane, x2, ey]]
                    : [['M', x1, y1], ['C', x1 + 24, y1, x1 + 6, lane, x1 + 32, lane], ['L', x2 - 32, lane], ['C', x2 - 6, lane, x2 - 24, y2, x2, y2]];
                at = back ? { x: (x1 + x2) / 2, y: lane } : { x: (x1 + x2) / 2, y: lane };
            }
        }
        for (const c of cmds) { for (let k = 1; k < c.length; k += 2) { grow(c[k] as number, c[k + 1] as number); } }
        if (label) {
            const w = Math.max(...label.map(l => l.length)) * CHAR + 14, h = label.length * LABEL_LINE + 7;
            grow(at.x - w / 2, at.y - h / 2); grow(at.x + w / 2, at.y + h / 2);
        }
        return { cmds, back, label: label ? { ...at, lines: label } : undefined };
    });
    const dx = PAD - extent.minX, dy = PAD - extent.minY;
    const path = (cmds: Cmd[]) => cmds.map(c => c[0] + c.slice(1).map((v, k) => Math.round(((v as number) + (k % 2 ? dy : dx)) * 10) / 10).join(',')).join(' ');
    return {
        width: extent.maxX - extent.minX + PAD * 2, height: extent.maxY - extent.minY + PAD * 2, vertical,
        nodes: boxes.map((box, i) => ({ x: box.x + dx, y: box.y + dy, w: box.w, h: box.h, lines: lines[i] })),
        edges: raw.map(edge => ({ d: path(edge.cmds), back: edge.back, ...(edge.label ? { label: { x: edge.label.x + dx, y: edge.label.y + dy, lines: edge.label.lines } } : {}) })),
    };
}
function mapSvg(map: ReviewMap, id: number, renderer: Renderer): string {
    const l = layoutMap(map);
    const edgeLabel = (label: { x: number; y: number; lines: string[] }, e: number) => {
        const w = Math.max(...label.lines.map(line => line.length)) * CHAR + 14, h = label.lines.length * LABEL_LINE + 7;
        return `<g class="edge-label" data-edge="${e}"><rect x="${label.x - w / 2}" y="${label.y - h / 2}" width="${w}" height="${h}" rx="8"/>`
            + label.lines.map((line, n) => `<text x="${label.x}" y="${label.y - h / 2 + 14 + n * LABEL_LINE}" text-anchor="middle">${escape(line)}</text>`).join('') + '</g>';
    };
    // Edges first, then labels, then nodes, so labels are never hidden behind paths.
    const edges = l.edges.map((edge, e) => `<g class="edge${edge.back ? ' back' : ''}" data-edge="${e}" data-from="${escape(map.edges[e].from)}" data-to="${escape(map.edges[e].to)}"><path d="${edge.d}" marker-end="url(#arrow-${id})"/></g>`).join('');
    const labels = l.edges.map((edge, e) => edge.label ? edgeLabel(edge.label, e) : '').join('');
    const nodes = map.nodes.map((node, i) => {
        const p = l.nodes[i];
        const text = p.lines.map((line, n) => `<tspan x="${p.x + 14}" y="${p.y + 24 + n * NODE_LINE}">${escape(line)}</tspan>`).join('');
        const action = node.step ? `data-jump="${node.step}"` : node.path ? `data-file="${renderer.file(node.path)}"` : '';
        const detail = node.detail ?? (node.step ? `Explained in step ${node.step}.` : node.path ?? '');
        const step = node.step ? `<g class="node-step"><circle cx="${p.x + p.w - 2}" cy="${p.y + 2}" r="10"/><text x="${p.x + p.w - 2}" y="${p.y + 6}" text-anchor="middle">${node.step}</text></g>` : '';
        return `<g class="map-node${action ? ' actionable' : ''}" data-node="${escape(node.id)}" ${node.step ? `data-node-step="${node.step}"` : ''} ${action} data-label="${escape(node.label)}" data-detail="${escape(detail)}" ${node.path ? `data-path="${escape(node.path)}" data-path-file="${renderer.file(node.path)}"` : ''} tabindex="0" role="button" aria-label="${escape(node.label)}${detail ? `: ${escape(detail)}` : ''}">`
            + `<rect x="${p.x}" y="${p.y}" width="${p.w}" height="${p.h}" rx="8"/><text>${text}</text>${node.path ? `<text class="node-path" x="${p.x + 14}" y="${p.y + p.h - 10}">${escape(node.path.split('/').pop()!)}</text>` : ''}${step}<title>${escape(detail)}</title></g>`;
    }).join('');
    return `<svg class="map-svg${l.vertical ? ' vertical' : ''}" viewBox="0 0 ${l.width} ${l.height}" width="${l.width}" height="${l.height}" data-width="${l.width}" data-height="${l.height}" role="img" aria-label="${escape(map.title)}">`
        + `<defs><marker id="arrow-${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>${edges}${labels}${nodes}</svg>`;
}

const STYLE = `
:root{--border:var(--vscode-panel-border,var(--vscode-widget-border,rgba(128,128,128,.35)));--muted:var(--vscode-descriptionForeground);--accent:var(--vscode-textLink-foreground);
--surface:var(--vscode-editorWidget-background,rgba(128,128,128,.08));--subtle:rgba(128,128,128,.1);--mono:var(--vscode-editor-font-family,monospace);--sans:var(--vscode-font-family,system-ui,sans-serif);--bg:var(--vscode-editor-background,#fff);
--high:var(--vscode-editorError-foreground,#f14c4c);--medium:var(--vscode-editorWarning-foreground,#cca700);--low:var(--vscode-editorInfo-foreground,#3794ff);
--important:var(--vscode-gitTreeCompare-importantForeground,var(--vscode-editorWarning-foreground));
--add:var(--vscode-diffEditor-insertedLineBackground,var(--vscode-diffEditor-insertedTextBackground));--del:var(--vscode-diffEditor-removedLineBackground,var(--vscode-diffEditor-removedTextBackground))}
*{box-sizing:border-box}html{scroll-behavior:smooth;scroll-padding-top:16px}
body{margin:0;font-family:var(--sans);font-size:14px;color:var(--vscode-foreground);background:var(--bg);line-height:1.6}
a{color:var(--accent);text-decoration:none}a:hover{text-decoration:underline}
button{font:inherit;cursor:pointer}:focus-visible{outline:1px solid var(--vscode-focusBorder);outline-offset:2px}[hidden]{display:none!important}
.layout{display:grid;grid-template-columns:232px minmax(0,1fr);max-width:1240px;margin:0 auto}
.rail{position:sticky;top:0;align-self:start;max-height:100vh;overflow:auto;padding:28px 18px 28px 22px;border-right:1px solid var(--border);font-size:13px}
.rail-title{text-transform:uppercase;letter-spacing:.08em;font-size:11px;color:var(--muted);margin:0 0 10px}
.rail a{display:flex;gap:8px;align-items:baseline;color:var(--vscode-foreground);padding:3px 8px;border-radius:4px;border-left:2px solid transparent}
.rail a:hover{background:var(--subtle);text-decoration:none}.rail a.active{border-left-color:var(--accent);background:var(--subtle)}
.rail ol{list-style:none;margin:4px 0 8px;padding:0}.rail .num{color:var(--muted);font-variant-numeric:tabular-nums;min-width:1.4em}
.rail .rail-label{flex:1;overflow:hidden;text-overflow:ellipsis}.rail .done .num:after{content:' ✓';color:var(--vscode-testing-iconPassed,#73c991)}
.rail .sev{font-size:10px;border-radius:8px;padding:0 6px;border:1px solid currentColor}
.keys{margin-top:18px;color:var(--muted);font-size:12px}kbd{font-family:var(--mono);font-size:11px;border:1px solid var(--border);border-bottom-width:2px;border-radius:3px;padding:0 4px}
main{padding:32px 48px 80px;min-width:0}section{margin:0 0 44px}
.eyebrow{text-transform:uppercase;letter-spacing:.1em;font-size:11px;color:var(--muted);margin:0}
h1{font-size:28px;line-height:1.25;margin:6px 0 10px;font-weight:600}h2{font-size:19px;margin:0 0 4px;font-weight:600}
.section-note{color:var(--muted);margin:0 0 16px;font-size:13px}
.meta{display:flex;flex-wrap:wrap;gap:6px 14px;color:var(--muted);font-size:12.5px}.meta code{font-size:12px}
.banner{margin:16px 0;padding:10px 14px;border-left:3px solid var(--medium);background:var(--subtle);border-radius:0 6px 6px 0}
.lead{font-size:16px;line-height:1.7;margin-top:22px;max-width:74ch}.lead p:first-child{margin-top:0}
.prose{max-width:76ch}.prose p{margin:0 0 10px}.prose ul,.prose ol{margin:0 0 10px;padding-left:22px}.prose li{margin:3px 0}
.prose code,.lead code,.card code{font-family:var(--mono);font-size:.9em;background:var(--vscode-textCodeBlock-background,var(--subtle));padding:1px 5px;border-radius:4px}
.md-code{font-family:var(--mono);font-size:12.5px;background:var(--vscode-textCodeBlock-background,var(--subtle));padding:12px 14px;border-radius:6px;overflow-x:auto;line-height:1.5}
.md-code code{background:none;padding:0}.md-heading{font-weight:600;margin-top:16px!important}
blockquote{margin:0 0 10px;padding:2px 14px;border-left:3px solid var(--border);color:var(--muted)}
.code-link{font-weight:500;border-bottom:1px dotted currentColor}.code-link:after{content:'↗';font-size:.8em;margin-left:2px;opacity:.75}.code-link:hover{text-decoration:none;border-bottom-style:solid}
.step-link{font-weight:500}.dead-link{border-bottom:1px dashed var(--muted)}
.focus-list{list-style:none;padding:0;margin:0;display:grid;gap:10px}
.focus-list li{padding:12px 16px;border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:6px;background:var(--surface)}
.focus-list li .prose p:last-child{margin:0}
.finding-list{list-style:none;padding:0;margin:14px 0 0;display:grid;gap:6px}
.finding-list a{display:flex;gap:10px;align-items:baseline;color:var(--vscode-foreground);padding:6px 10px;border-radius:6px}.finding-list a:hover{background:var(--subtle);text-decoration:none}
.finding-list .where{color:var(--muted);font-family:var(--mono);font-size:12px;margin-left:auto}
.badge{font-size:10.5px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;border-radius:10px;padding:1px 8px;border:1px solid currentColor;white-space:nowrap}
.badge.sev-high{color:var(--high)}.badge.sev-medium{color:var(--medium)}.badge.sev-low{color:var(--low)}.badge.explain{color:var(--accent)}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
.card{border:1px solid var(--border);border-radius:8px;padding:14px 16px;background:var(--surface)}.card h3{font-size:14px;margin:0 0 6px}.card .prose p:last-child{margin:0}
.tabs{display:flex;gap:4px;border-bottom:1px solid var(--border);margin-bottom:14px}
.tab{background:none;border:none;color:var(--muted);padding:6px 12px;border-bottom:2px solid transparent;margin-bottom:-1px}.tab[aria-selected=true]{color:var(--vscode-foreground);border-bottom-color:var(--accent)}
.map-toolbar{display:flex;align-items:baseline;gap:10px;margin:0 0 6px}.map-title{font-weight:600;flex:1}
.map-frame{overflow:auto;border:1px solid var(--border);border-radius:8px;background:var(--surface);padding:6px}
.map-svg{display:block;max-width:none;height:auto;margin:0 auto}
.map-node.selected rect{stroke:var(--accent);stroke-width:2.4}
body.modal-open{overflow:hidden}
.map-modal{position:fixed;inset:0;z-index:50;background:var(--bg);display:flex;flex-direction:column}
.map-modal-bar{display:flex;gap:8px;align-items:center;padding:10px 16px;border-bottom:1px solid var(--border)}
.map-modal-bar button{color:var(--vscode-foreground);background:var(--surface);border:1px solid var(--border);border-radius:4px;padding:2px 10px;min-width:32px}
.map-modal-bar button:hover{border-color:var(--accent)}.map-hint{color:var(--muted);font-size:12px;margin-right:8px}
.map-modal-body{flex:1;display:grid;grid-template-columns:minmax(0,1fr) 300px;min-height:0}
.map-modal-canvas{overflow:hidden;cursor:grab;background:var(--surface);touch-action:none}.map-modal-canvas.dragging{cursor:grabbing}
.map-modal-canvas svg{display:block;width:100%;height:100%;max-width:none}
.map-modal-detail{border-left:1px solid var(--border);padding:16px 18px;overflow:auto}.map-modal-detail h3{font-size:15px;margin:0 0 8px}
.map-modal-detail .actions{display:flex;flex-direction:column;gap:6px;margin-top:12px;align-items:flex-start}
.diff-more{display:flex;gap:12px;align-items:center;padding:7px 14px;border-top:1px solid var(--border);background:var(--subtle);color:var(--muted);font-size:12.5px}
.map-node rect{fill:var(--bg);stroke:var(--border);stroke-width:1.2}.map-node text{fill:var(--vscode-foreground);font-size:13px;font-family:var(--sans)}
.map-node .node-path{fill:var(--muted);font-family:var(--mono);font-size:10.5px}.map-node.actionable{cursor:pointer}
.map-node:hover rect,.map-node:focus rect{stroke:var(--accent)}.map-node:focus{outline:none}
.map-node.active rect{stroke:var(--accent);stroke-width:2.4;fill:var(--subtle)}
.node-step circle{fill:var(--accent)}.node-step text{fill:var(--bg);font-size:11px;font-weight:700}
.edge path{fill:none;stroke:var(--muted);stroke-width:1.4;opacity:.8}.edge.back path{stroke-dasharray:5 4}marker path{fill:var(--muted)}
.map-svg.focusing .edge:not(.hot),.map-svg.focusing .edge-label:not(.hot){opacity:.18}.map-svg.focusing .map-node:not(.hot){opacity:.55}
.edge.hot path{stroke:var(--accent);opacity:1;stroke-width:1.8}.edge-label rect{fill:var(--bg);stroke:var(--border)}.edge-label text{fill:var(--muted);font-size:11px;font-family:var(--sans)}
.map-detail{color:var(--muted);font-size:13px;min-height:1.6em;margin:8px 2px 0}
.step{border-top:1px solid var(--border);padding-top:26px;margin-top:26px}.step:first-of-type{border-top:none;margin-top:8px;padding-top:0}
.step-head{display:flex;gap:14px;align-items:flex-start;margin-bottom:8px}
.step-num{flex:none;width:30px;height:30px;border-radius:50%;display:grid;place-items:center;font-weight:700;font-size:13px;background:var(--subtle);border:1px solid var(--border)}
.step.active .step-num{background:var(--accent);color:var(--bg);border-color:var(--accent)}.step.done .step-num:after{content:'✓';font-size:11px}
.step.done .step-num{font-size:0}
.step-head h3{font-size:18px;margin:2px 0 0;line-height:1.35;flex:1}.step-progress{color:var(--muted);font-size:12px;white-space:nowrap;margin-top:6px}
.step-body{margin-left:44px}
.file-block{border:1px solid var(--border);border-radius:8px;margin:16px 0;overflow:hidden;background:var(--bg)}
.file-block>summary{list-style:none;display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:8px 12px;background:var(--surface);cursor:pointer;border-bottom:1px solid transparent}
.file-block[open]>summary{border-bottom-color:var(--border)}.file-block>summary::-webkit-details-marker{display:none}
.file-block>summary:before{content:'▸';color:var(--muted);transition:transform .1s}.file-block[open]>summary:before{transform:rotate(90deg)}
.path{font-family:var(--mono);font-size:12.5px}.path .dir{color:var(--muted)}.path .base{font-weight:600}
.tag{font-size:11px;border:1px solid var(--border);border-radius:10px;padding:0 7px;color:var(--muted)}.tag.important{color:var(--important);border-color:currentColor}.tag.finding{color:var(--medium);border-color:currentColor}
.stat{font-family:var(--mono);font-size:12px}.stat .plus{color:var(--vscode-gitDecoration-addedResourceForeground,#73c991)}.stat .minus{color:var(--vscode-gitDecoration-deletedResourceForeground,#f14c4c)}
.reviewed-mark{font-size:11.5px;color:var(--vscode-testing-iconPassed,#73c991)}.spacer{flex:1}
.link-button{background:none;border:none;color:var(--accent);padding:0 2px;font-size:12.5px;white-space:nowrap}.link-button:hover{text-decoration:underline}
.reason{margin:0;padding:10px 14px;color:var(--muted);font-size:13px;border-bottom:1px solid var(--border)}
.diff-scroll{overflow-x:auto}.diff{border-collapse:collapse;width:100%;font-family:var(--mono);font-size:12.5px;line-height:1.55}
.diff td{padding:0}.diff .ln{width:1%;min-width:44px;padding:0 8px;text-align:right;color:var(--muted);user-select:none;font-size:11.5px;opacity:.75;vertical-align:top}
.diff .ln[data-line]{cursor:pointer}.diff .ln[data-line]:hover{color:var(--accent);opacity:1}
.diff .code{white-space:pre;padding:0 14px 0 4px}.diff .sign{display:inline-block;width:14px;color:var(--muted);user-select:none}
.diff tr.add{background:var(--add)}.diff tr.del{background:var(--del)}
.diff tr.marked td.code{box-shadow:inset 3px 0 0 var(--accent)}.diff tr.marked.sev-high td.code{box-shadow:inset 3px 0 0 var(--high)}
.diff tr.marked.sev-medium td.code{box-shadow:inset 3px 0 0 var(--medium)}.diff tr.marked.sev-low td.code{box-shadow:inset 3px 0 0 var(--low)}
.diff tr.gap td{padding:3px 12px;color:var(--muted);background:var(--subtle);font-size:11.5px;font-family:var(--sans)}.hunk-scope{font-family:var(--mono);margin-left:8px}
.note-row td{padding:8px 14px 10px 64px;background:var(--bg)}
.note{font-family:var(--sans);font-size:13.5px;border:1px solid var(--border);border-left:3px solid var(--accent);border-radius:6px;padding:10px 14px;background:var(--surface);white-space:normal;max-width:84ch}
.note.sev-high{border-left-color:var(--high)}.note.sev-medium{border-left-color:var(--medium)}.note.sev-low{border-left-color:var(--low)}
.note header{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline;margin-bottom:6px}.note-where{color:var(--muted);font-size:12px;font-family:var(--mono)}
.note header .link-button{margin-left:auto}.note .prose p:last-child{margin-bottom:0}.note.flash{animation:flash 1.2s}
@keyframes flash{from{box-shadow:0 0 0 3px var(--vscode-focusBorder)}to{box-shadow:none}}
.unplaced{padding:10px 14px;display:grid;gap:10px}.diff-empty{margin:0;padding:12px 14px;color:var(--muted)}
.step-nav{display:flex;justify-content:space-between;margin:18px 0 0 44px;font-size:13px}
.points{margin:0;padding-left:20px}.points li{margin:0 0 8px}.points li p:last-child{margin:0}
.files-bar{display:flex;gap:12px;align-items:center;margin-bottom:10px;font-size:13px}
select{font:inherit;color:var(--vscode-dropdown-foreground);background:var(--vscode-dropdown-background);border:1px solid var(--vscode-dropdown-border,var(--border));padding:3px 6px;border-radius:3px}
.file-table{width:100%;border-collapse:collapse;font-size:13px}.file-table th{text-align:left;font-weight:600;color:var(--muted);font-size:11.5px;text-transform:uppercase;letter-spacing:.05em;padding:6px 8px;border-bottom:1px solid var(--border)}
.file-table td{padding:7px 8px;border-bottom:1px solid var(--border);vertical-align:top}.file-table .reason-cell{color:var(--muted)}.file-table .tags{display:flex;flex-wrap:wrap;gap:4px}
.footer{color:var(--muted);font-size:12.5px;border-top:1px solid var(--border);padding-top:14px}
.empty{max-width:60ch;margin:15vh auto;text-align:center;color:var(--muted)}
@media (max-width:900px){.map-modal-body{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) auto}.map-modal-detail{border-left:none;border-top:1px solid var(--border);max-height:30vh}.layout{display:block}.rail{display:none}main{padding:24px 20px 60px}.step-body,.step-nav{margin-left:0}.note-row td{padding-left:14px}}
`;

const SCRIPT = `
const vscode=acquireVsCodeApi();const post=m=>vscode.postMessage({...m,publication:PUBLICATION});
const steps=[...document.querySelectorAll('.step')];let active=0;
function jump(n,smooth){const el=document.getElementById('step-'+n);if(!el)return;el.scrollIntoView({behavior:smooth===false?'auto':'smooth',block:'start'});setActive(n);}
function setActive(n){active=n;for(const s of steps)s.classList.toggle('active',Number(s.dataset.step)===n);
 for(const a of document.querySelectorAll('[data-rail-step]'))a.classList.toggle('active',Number(a.dataset.railStep)===n);
 for(const g of document.querySelectorAll('.map-node'))g.classList.toggle('active',Number(g.dataset.nodeStep)===n);}
const modal=document.getElementById('map-modal'),canvas=document.getElementById('map-canvas'),panel=document.getElementById('map-modal-detail');
let mapView=null,mapReturn=null,dragged=false;
function esc(v){const d=document.createElement('div');d.textContent=v;return d.innerHTML;}
function applyView(){const v=mapView;v.svg.setAttribute('viewBox',v.x+' '+v.y+' '+v.w+' '+v.h);}
function fitMap(){const v=mapView,cw=canvas.clientWidth||800,ch=canvas.clientHeight||600;
 let s=Math.min(cw/v.W,ch/v.H,1.6);if(s<0.75)s=Math.min(cw/v.W,1.6);if(s<0.75)s=0.75;
 v.w=cw/s;v.h=ch/s;v.x=(v.W-v.w)/2;v.y=v.H*s<=ch?(v.H-v.h)/2:-12/s;applyView();}
function zoomMap(f,cx,cy){const v=mapView;const nw=Math.min(Math.max(v.w*f,v.W/10),v.W*4),k=nw/v.w;
 if(cx===undefined){cx=v.x+v.w/2;cy=v.y+v.h/2;}v.x=cx-(cx-v.x)*k;v.y=cy-(cy-v.y)*k;v.w=nw;v.h*=k;applyView();}
function openMap(i,from){const src=document.querySelector('[data-map="'+i+'"] svg');if(!src)return;const svg=src.cloneNode(true);
 svg.removeAttribute('width');svg.removeAttribute('height');svg.setAttribute('preserveAspectRatio','xMidYMid meet');
 for(const n of svg.querySelectorAll('.map-node'))n.classList.remove('active');
 canvas.replaceChildren(svg);mapView={svg,W:Number(svg.dataset.width),H:Number(svg.dataset.height),x:0,y:0,w:1,h:1};
 document.getElementById('map-modal-title').textContent=src.closest('[data-map]').dataset.mapTitle;mapReturn=from;
 modal.hidden=false;document.body.classList.add('modal-open');fitMap();modal.querySelector('[data-zoom="fit"]').focus();}
function closeMap(){if(modal.hidden)return;modal.hidden=true;document.body.classList.remove('modal-open');canvas.replaceChildren();mapView=null;if(mapReturn)mapReturn.focus();}
function selectNode(g){for(const n of canvas.querySelectorAll('.map-node'))n.classList.toggle('selected',n===g);highlight(g,true);
 const step=g.dataset.nodeStep,file=g.dataset.pathFile;
 panel.innerHTML='<h3>'+esc(g.dataset.label||'')+'</h3>'+(g.dataset.detail?'<p>'+esc(g.dataset.detail)+'</p>':'')+(g.dataset.path?'<p class="note-where">'+esc(g.dataset.path)+'</p>':'')
  +'<div class="actions">'+(step?'<button class="link-button" data-modal-jump="'+step+'">Go to step '+step+' →</button>':'')+(file!==undefined?'<button class="link-button" data-file="'+file+'">Open diff ↗</button>':'')+'</div>';}
if(canvas){canvas.addEventListener('wheel',e=>{if(!mapView)return;e.preventDefault();const r=canvas.getBoundingClientRect(),v=mapView,k=v.w/r.width;
  zoomMap(e.deltaY>0?1.15:1/1.15,v.x+(e.clientX-r.left)*k,v.y+(e.clientY-r.top)*k);},{passive:false});
 let start=null;canvas.addEventListener('pointerdown',e=>{if(!mapView)return;start={x:e.clientX,y:e.clientY,vx:mapView.x,vy:mapView.y,id:e.pointerId};dragged=false;});
 canvas.addEventListener('pointermove',e=>{if(!start)return;const dx=e.clientX-start.x,dy=e.clientY-start.y;if(!dragged&&Math.abs(dx)+Math.abs(dy)>4){dragged=true;canvas.classList.add('dragging');canvas.setPointerCapture(start.id);}
  if(dragged){const k=mapView.w/canvas.clientWidth;mapView.x=start.vx-dx*k;mapView.y=start.vy-dy*k;applyView();}});
 const end=()=>{start=null;canvas.classList.remove('dragging');};canvas.addEventListener('pointerup',end);canvas.addEventListener('pointercancel',end);}
function requestBody(id,full){const body=document.querySelector('[data-body="'+id+'"]');if(!body)return;body.dataset.lazy='';if(full)body.classList.add('loading');post({action:'expand',file:id,full:!!full});}
document.addEventListener('toggle',e=>{const d=e.target;if(d.tagName==='DETAILS'&&d.open&&d.dataset.fileBlock!==undefined){const body=d.querySelector('[data-body]');if(body&&body.dataset.lazy==='1')requestBody(d.dataset.fileBlock,false);}},true);
document.addEventListener('click',e=>{
 if(!modal||modal.hidden){}else if(e.target.closest('#map-modal')){const g=e.target.closest('.map-node');
  if(g&&!dragged){e.preventDefault();e.stopPropagation();selectNode(g);return;}
  const mj=e.target.closest('[data-modal-jump]');if(mj){closeMap();jump(Number(mj.dataset.modalJump));return;}
  const z=e.target.closest('[data-zoom]');if(z){z.dataset.zoom==='fit'?fitMap():zoomMap(z.dataset.zoom==='in'?1/1.3:1.3);return;}
  if(e.target.closest('[data-close-map]')){closeMap();return;}}
 const em=e.target.closest('[data-expand-map]');if(em){openMap(em.dataset.expandMap,em);return;}
 const ef=e.target.closest('[data-expand-file]');if(ef){e.preventDefault();requestBody(ef.dataset.expandFile,true);ef.disabled=true;ef.textContent='Loading…';return;}
 const t=e.target.closest('[data-target],[data-jump],[data-note],[data-line],[data-file],[data-tab],[data-finding]');if(!t)return;
 if(t.dataset.target!==undefined){e.preventDefault();post({action:'target',index:Number(t.dataset.target)});}
 else if(t.dataset.jump!==undefined){e.preventDefault();jump(Number(t.dataset.jump));}
 else if(t.dataset.note!==undefined){e.preventDefault();e.stopPropagation();post({action:'note',file:Number(t.dataset.file),annotation:Number(t.dataset.note)});}
 else if(t.dataset.line!==undefined){post({action:'line',file:Number(t.dataset.file),side:t.dataset.side,line:Number(t.dataset.line)});}
 else if(t.dataset.file!==undefined){e.preventDefault();e.stopPropagation();post({action:'file',file:Number(t.dataset.file)});}
 else if(t.dataset.tab!==undefined){for(const b of document.querySelectorAll('[data-tab]'))b.setAttribute('aria-selected',String(b===t));
  for(const p of document.querySelectorAll('[data-map]'))p.hidden=p.dataset.map!==t.dataset.tab;}
 else if(t.dataset.finding!==undefined){e.preventDefault();const note=document.getElementById(t.dataset.finding);if(!note)return;
  for(let p=note.parentElement;p;p=p.parentElement)if(p.tagName==='DETAILS')p.open=true;
  note.scrollIntoView({behavior:'smooth',block:'center'});note.classList.remove('flash');void note.offsetWidth;note.classList.add('flash');}});
document.addEventListener('keydown',e=>{if(modal&&!modal.hidden){if(e.key==='Escape'){e.preventDefault();closeMap();}
  else if(e.key==='+'||e.key==='='){zoomMap(1/1.3);}else if(e.key==='-'){zoomMap(1.3);}else if(e.key==='0'){fitMap();}
  else if(e.key==='Tab'){const f=[...modal.querySelectorAll('button,[tabindex="0"]')];const i=f.indexOf(document.activeElement);if(e.shiftKey&&i<=0){e.preventDefault();f[f.length-1].focus();}else if(!e.shiftKey&&i===f.length-1){e.preventDefault();f[0].focus();}}
  else if((e.key==='Enter'||e.key===' ')&&e.target.classList&&e.target.classList.contains('map-node')){e.preventDefault();selectNode(e.target);}
  return;}
 if(e.target.closest('input,select,textarea'))return;
 if((e.key==='Enter'||e.key===' ')&&e.target.classList&&e.target.classList.contains('map-node')){e.preventDefault();e.target.dispatchEvent(new MouseEvent('click',{bubbles:true}));return;}
 if(e.metaKey||e.ctrlKey||e.altKey)return;
 if(e.key==='j'||e.key==='n'){e.preventDefault();jump(Math.min(steps.length,(active||0)+1));}
 if(e.key==='k'||e.key==='p'){e.preventDefault();jump(Math.max(1,(active||1)-1));}});
const detail=document.querySelectorAll('.map-detail');
function highlight(g,on){const svg=g.ownerSVGElement;if(!svg)return;svg.classList.toggle('focusing',on);for(const x of svg.querySelectorAll('.hot'))x.classList.remove('hot');
 if(!on)return;const id=g.dataset.node;g.classList.add('hot');for(const ed of svg.querySelectorAll('.edge')){if(ed.dataset.from===id||ed.dataset.to===id){ed.classList.add('hot');
  const lab=svg.querySelector('.edge-label[data-edge="'+ed.dataset.edge+'"]');if(lab)lab.classList.add('hot');const other=svg.querySelector('.map-node[data-node="'+(ed.dataset.from===id?ed.dataset.to:ed.dataset.from)+'"]');if(other)other.classList.add('hot');}}}
document.addEventListener('mouseover',e=>{const g=e.target.closest&&e.target.closest('.map-node');if(g&&!(g.closest('#map-modal')&&canvas.querySelector('.map-node.selected')))highlight(g,true);});
document.addEventListener('mouseout',e=>{const g=e.target.closest&&e.target.closest('.map-node');if(g&&!g.contains(e.relatedTarget)&&!(g.closest('#map-modal')&&canvas.querySelector('.map-node.selected')))highlight(g,false);});
for(const g of document.querySelectorAll('.map-node')){const show=()=>{const out=g.closest('[data-map]').querySelector('.map-detail');out.textContent=g.dataset.detail||'';};g.addEventListener('mouseenter',show);g.addEventListener('focus',show);}
if('IntersectionObserver' in window){const seen=new Map();const io=new IntersectionObserver(entries=>{for(const en of entries)seen.set(Number(en.target.dataset.step),en.isIntersecting);
 const first=[...seen].filter(([,v])=>v).map(([k])=>k).sort((a,b)=>a-b)[0];if(first)setActive(first);},{rootMargin:'0px 0px -60% 0px'});for(const s of steps)io.observe(s);}
function progress(reviewed){const on=Array.isArray(reviewed);const set=new Set(on?reviewed:[]);
 for(const m of document.querySelectorAll('[data-reviewed-file]'))m.hidden=!set.has(Number(m.dataset.reviewedFile));
 for(const s of steps){const files=(s.dataset.files||'').split(' ').filter(Boolean).map(Number);const done=files.filter(f=>set.has(f)).length;
  const label=s.querySelector('.step-progress');label.hidden=!on||!files.length;label.textContent=done+' of '+files.length+' reviewed';
  const complete=on&&files.length>0&&done===files.length;s.classList.toggle('done',complete);
  const rail=document.querySelector('[data-rail-step="'+s.dataset.step+'"]');if(rail)rail.parentElement.classList.toggle('done',complete);}}
window.addEventListener('message',e=>{const m=e.data||{};if(m.type==='reviewed')progress(m.files);if(m.type==='reveal')jump(m.step);
 if(m.type==='freshness'){const banner=document.getElementById('stale-banner');if(banner)banner.hidden=!!m.current;const stale=new Set(m.stale||[]);
  for(const t of document.querySelectorAll('[data-stale-file]'))t.hidden=!stale.has(Number(t.dataset.staleFile));}
 if(m.type==='fileBody'){const body=document.querySelector('[data-body="'+m.file+'"]');if(body&&typeof m.html==='string'){body.innerHTML=m.html;body.classList.remove('loading');}}});
const filter=document.getElementById('filter');filter&&filter.addEventListener('change',()=>{let count=0;for(const row of document.querySelectorAll('.file-table tbody tr')){
 const v=filter.value;row.hidden=!(v==='all'||row.dataset.priority===v||(v==='findings'&&row.dataset.findings!=='0')||row.dataset.labels.split(' ').includes(v));if(!row.hidden)count++;}
 document.getElementById('count').textContent=count+(count===1?' file':' files');});
progress(REVIEWED);
const saved=vscode.getState();
if(INITIAL_STEP)requestAnimationFrame(()=>jump(INITIAL_STEP,false));else if(saved&&saved.publication===PUBLICATION&&saved.y)window.scrollTo(0,saved.y);
let pending;window.addEventListener('scroll',()=>{clearTimeout(pending);pending=setTimeout(()=>vscode.setState({publication:PUBLICATION,y:window.scrollY}),150);});
`;

function splitPath(path: string): string {
    const slash = path.lastIndexOf('/');
    return `<span class="path"><span class="dir">${escape(path.slice(0, slash + 1))}</span><span class="base">${escape(path.slice(slash + 1))}</span></span>`;
}
function tagsHtml(file: FileInfo | undefined, fresh: boolean): string {
    if (!file) { return ''; }
    return fileTags(file).map((tag, i) => `<span class="tag${!fresh ? '' : i === 0 && file.priority === 'important' ? ' important' : /finding/.test(tag) ? ' finding' : ''}">${escape(tag)}</span>`).join('');
}

export function walkthroughHtml(input: WalkthroughInput): WalkthroughPage {
    const nonce = randomBytes(16).toString('hex');
    const { state } = input, data = state?.data, snapshot = state?.snapshot;
    const page = (body: string, renderer?: Renderer, reviewed?: number[]) => `<!doctype html><html><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><title>Review Walkthrough</title><style nonce="${nonce}">${STYLE}</style></head>
<body>${body}<script nonce="${nonce}">const PUBLICATION=${JSON.stringify(state?.publicationId ?? '')},REVIEWED=${JSON.stringify(reviewed ?? null)},INITIAL_STEP=${JSON.stringify(input.step ?? 0)};${renderer ? SCRIPT : ''}</script></body></html>`;
    if (!data || !snapshot) {
        return { html: page('<div class="empty"><h1>No walkthrough yet</h1><p>Run the enrich-pr skill for this comparison, or import its validated JSON from the Review Guide menu.</p></div>'), targets: [], files: [], expand: () => undefined };
    }
    const paths = new Set(snapshot.files.map(file => file.path));
    const r = new Renderer(paths, data.steps.length);
    const fresh = new Set(state!.fresh);
    const infos = new Map(data.files.map(file => [file.path, file]));
    // Older analyses need not cover every file; unplaced changes still appear, in a final step.
    const placed = new Set(data.steps.flatMap(step => step.files));
    const leftover = snapshot.files.map(file => file.path).filter(path => !placed.has(path));
    const steps = [...data.steps, ...(leftover.length ? [{ title: 'Other changes', body: 'These files are not described by the walkthrough. Review them directly.', files: leftover }] : [])];
    const stepOf = new Map(steps.flatMap((step, i) => step.files.map(path => [path, i + 1] as const)));
    // Lines the reader is pointed at: annotations, plus every linked range in the prose.
    const focusRanges = new Map<string, LineRange[]>();
    const addFocus = (path: string, range: LineRange) => { if (!focusRanges.has(path)) { focusRanges.set(path, []); } focusRanges.get(path)!.push(range); };
    for (const file of data.files) { for (const note of file.annotations) { addFocus(file.path, note); } }
    for (const prose of [data.summary, ...data.context.map(c => c.body), ...data.steps.map(st => st.body), ...data.files.flatMap(f => f.annotations.map(n => n.body)), ...data.focus, ...data.evidence, ...data.questions]) {
        for (const target of targets(prose)) { const found = resolve(target, paths, data.steps.length); if (found.kind === 'file' && found.range) { addFocus(found.path, found.range); } }
    }
    const fileBody = (path: string, full: boolean): string => {
        const id = r.file(path), info = infos.get(path), isFresh = fresh.has(path);
        const notes = (info?.annotations ?? []).map((note, index) => ({ note, index }));
        const rendered = r.diff(path, input.diffs?.get(path), isFresh ? notes : [], id, !isFresh, full ? 'all' : focusRanges.get(path) ?? []);
        const rest = notes.filter(n => !rendered.placed.has(n.index));
        return `${rendered.html}${rest.length ? `<div class="unplaced">${rest.map(n => r.note(path, n.note, n.index, id)).join('')}</div>` : ''}`;
    };

    const title = data.title || guideTitle(data.steps[0]?.title ?? '') || 'Review walkthrough';
    const right = snapshot.right ? `<code>${snapshot.right.slice(0, 8)}</code>` : 'working tree';
    const header = `<header><p class="eyebrow">Review walkthrough</p><h1>${escape(title)}</h1>
<div class="meta"><span>${escape(snapshot.branch)}</span><span><code>${snapshot.left.slice(0, 8)}</code> → ${right}</span><span>${plural(snapshot.files.length, 'file')} · ${plural(steps.length, 'step')}</span><span>Written by ${escape(data.producer)}</span></div>
<p class="banner" id="stale-banner"${state!.current ? ' hidden' : ''}>This comparison has changed since the walkthrough was written. Changed files show the current diff link instead of old line anchors; re-enrich to update the explanation.</p>
<div class="lead prose">${r.markdown(data.summary)}</div></header>`;

    const allFindings = data.files.flatMap(file => file.annotations.map((note, index) => ({ file, note, index }))).filter(f => f.note.severity)
        .sort((a, b) => SEVERITY_ORDER.indexOf(a.note.severity!) - SEVERITY_ORDER.indexOf(b.note.severity!));
    const focus = data.focus.length || allFindings.length ? `<section id="focus"><h2>Where to focus</h2><p class="section-note">Decisions that need your judgement and suspected problems, before the line-by-line reading.</p>
${data.focus.length ? `<ul class="focus-list">${data.focus.map(item => `<li><div class="prose">${r.markdown(item)}</div></li>`).join('')}</ul>` : ''}
${allFindings.length ? `<ul class="finding-list">${allFindings.map(({ file, note, index }) => `<li><a href="#" data-finding="note-${r.file(file.path)}-${index}"><span class="badge sev-${note.severity}">${severityName(note.severity!)}</span><span>${escape(note.title)}</span><span class="where">${escape(file.path.split('/').pop()!)}:${note.startLine}</span></a></li>`).join('')}</ul>` : ''}</section>` : '';

    const context = data.context.length ? `<section id="context"><h2>How it works today</h2><p class="section-note">Background on the code this change touches. It holds independently of this change.</p>
<div class="cards">${data.context.map(card => `<article class="card"><h3>${escape(card.title)}</h3><div class="prose">${r.markdown(card.body)}</div></article>`).join('')}</div></section>` : '';

    const maps = data.maps.length ? `<section id="map"><h2>Map</h2><p class="section-note">How the changed pieces connect. Numbered nodes jump to the step that explains them; the current step is highlighted as you read.</p>
${data.maps.length > 1 ? `<div class="tabs" role="tablist">${data.maps.map((map, i) => `<button class="tab" role="tab" data-tab="${i}" aria-selected="${i === 0}">${escape(map.title || MAP_TITLES[map.kind])}</button>`).join('')}</div>` : ''}
${data.maps.map((map, i) => `<div data-map="${i}" data-map-title="${escape(map.title)}"${i ? ' hidden' : ''}><div class="map-toolbar"><span class="map-title">${data.maps.length === 1 ? escape(map.title) : ''}</span><button class="link-button" data-expand-map="${i}" title="Open this map full size, with zoom and pan">Expand ⤢</button></div><div class="map-frame">${mapSvg(map, i, r)}</div><p class="map-detail" aria-live="polite">${map.nodes.some(n => n.step) ? 'Select a node to jump to its step.' : ''}</p></div>`).join('')}</section>` : '';
    const mapModal = data.maps.length ? `<div class="map-modal" id="map-modal" role="dialog" aria-modal="true" aria-labelledby="map-modal-title" hidden><div class="map-modal-bar"><strong id="map-modal-title"></strong><span class="spacer"></span>
<span class="map-hint">Drag to pan · scroll to zoom</span><button data-zoom="out" title="Zoom out (-)">−</button><button data-zoom="fit" title="Fit (0)">Fit</button><button data-zoom="in" title="Zoom in (+)">+</button><button data-close-map title="Close (Esc)">Close ✕</button></div>
<div class="map-modal-body"><div class="map-modal-canvas" id="map-canvas"></div><aside class="map-modal-detail" id="map-modal-detail" aria-live="polite"><p class="section-note">Select a node to see what it does and where it is explained.</p></aside></div></div>` : '';

    const stepHtml = steps.map((step, s) => {
        const number = s + 1;
        const fileIds = step.files.map(path => r.file(path));
        const bodyHtml = r.markdown(step.body); // Before the files, so link indices follow document order.
        const blocksHtml = step.files.map(path => {
            const id = r.file(path), info = infos.get(path), isFresh = fresh.has(path), diff = input.diffs?.get(path);
            const open = info?.priority !== 'low' && !info?.labels.some(l => ['generated', 'whitespace', 'formatting'].includes(l)) || (info ? findings(info).length > 0 : false);
            const stat = diff?.status === 'ok' ? `<span class="stat"><span class="plus">+${diff.added}</span> <span class="minus">−${diff.removed}</span></span>` : '';
            // Collapsed files load their diff when first opened, keeping the page small.
            const body = open ? fileBody(path, false) : '<p class="diff-empty">Loading the diff…</p>';
            return `<details class="file-block" data-path="${escape(path)}" data-file-block="${id}"${open ? ' open' : ''}><summary>${splitPath(path)}${tagsHtml(info, isFresh)}<span class="tag" data-stale-file="${id}"${isFresh ? ' hidden' : ''}>changed since</span>${stat}<span class="reviewed-mark" data-reviewed-file="${id}" hidden>✓ Reviewed</span><span class="spacer"></span><button class="link-button" data-file="${id}" title="Open this file's diff in the editor">Open diff ↗</button></summary>
${info ? `<p class="reason">${escape(info.reason)}</p>` : ''}<div class="file-body" data-body="${id}"${open ? '' : ' data-lazy="1"'}>${body}</div></details>`;
        }).join('');
        return `<section class="step" id="step-${number}" data-step="${number}" data-files="${fileIds.join(' ')}"><div class="step-head"><span class="step-num">${number}</span><h3>${escape(guideTitle(step.title))}</h3><span class="step-progress" hidden></span></div>
<div class="step-body"><div class="prose">${bodyHtml}</div>${blocksHtml}</div>
<nav class="step-nav">${number > 1 ? `<a href="#step-${number - 1}" data-jump="${number - 1}">← ${escape(guideTitle(steps[s - 1].title))}</a>` : '<span></span>'}${number < steps.length ? `<a href="#step-${number + 1}" data-jump="${number + 1}">${escape(guideTitle(steps[s + 1].title))} →</a>` : ''}</nav></section>`;
    }).join('');
    const walkthrough = `<section id="walkthrough"><h2>Walkthrough</h2><p class="section-note">Every changed file appears once, in reading order. Click a line number to open the diff there.</p>${stepHtml}</section>`;

    const points = (id: string, heading: string, note: string, items: string[]) => items.length
        ? `<section id="${id}"><h2>${heading}</h2><p class="section-note">${note}</p><ul class="points">${items.map(item => `<li class="prose">${r.markdown(item)}</li>`).join('')}</ul></section>` : '';
    const evidence = points('evidence', 'Evidence', 'What tests or observed runs establish, and their scope.', data.evidence);
    const questions = points('questions', 'Open questions', 'Unresolved intent, missing verification and assumptions.', data.questions);

    const labels = [...new Set(data.files.flatMap(file => file.labels))];
    const fileRows = snapshot.files.map(file => {
        const info = infos.get(file.path), count = info ? findings(info).length : 0;
        return `<tr data-priority="${info?.priority ?? 'normal'}" data-labels="${escape(info?.labels.join(' ') ?? '')}" data-findings="${count}"><td><a href="#" data-file="${r.file(file.path)}">${splitPath(file.path)}</a></td>
<td><div class="tags">${tagsHtml(info, fresh.has(file.path))}</div></td><td><a href="#step-${stepOf.get(file.path)}" data-jump="${stepOf.get(file.path)}">${stepOf.get(file.path)}</a></td><td class="reason-cell">${escape(info?.reason ?? '')}</td></tr>`;
    }).join('');
    const files = `<section id="files"><h2>All files</h2><div class="files-bar"><label for="filter">Show</label><select id="filter"><option value="all">All files</option><option value="important">Important</option><option value="low">Low attention</option>${allFindings.length ? '<option value="findings">With findings</option>' : ''}${labels.map(label => `<option value="${escape(label)}">${escape(label)}</option>`).join('')}</select><span id="count">${plural(snapshot.files.length, 'file')}</span></div>
<table class="file-table"><thead><tr><th>File</th><th>Attention</th><th>Step</th><th>Why</th></tr></thead><tbody>${fileRows}</tbody></table></section>`;

    const rail = `<nav class="rail" aria-label="Contents"><p class="rail-title">Contents</p><a href="#top">Overview</a>${focus ? `<a href="#focus">Where to focus${allFindings.length ? ` <span class="sev">${allFindings.length}</span>` : ''}</a>` : ''}${context ? '<a href="#context">How it works today</a>' : ''}${maps ? '<a href="#map">Map</a>' : ''}
<a href="#walkthrough">Walkthrough</a><ol>${steps.map((step, i) => `<li><a href="#step-${i + 1}" data-jump="${i + 1}" data-rail-step="${i + 1}"><span class="num">${i + 1}</span><span class="rail-label">${escape(guideTitle(step.title))}</span></a></li>`).join('')}</ol>
${evidence ? '<a href="#evidence">Evidence</a>' : ''}${questions ? '<a href="#questions">Open questions</a>' : ''}<a href="#files">All files</a>
<p class="keys"><kbd>j</kbd> / <kbd>k</kbd> next and previous step</p></nav>`;
    const reviewed = input.reviewed?.flatMap(path => paths.has(path) ? [r.file(path)] : []);
    const body = `<div class="layout">${rail}<main id="top">${header}${focus}${context}${maps}${walkthrough}${questions}${evidence}${files}
<p class="footer">Explanations and findings are agent suggestions, not approvals. Review checkboxes remain yours.</p></main></div>${mapModal}`;
    const expand = (file: number, full: boolean) => {
        const path = r.files[file];
        if (path === undefined || !paths.has(path)) { return undefined; }
        r.rowBudget = MAX_PAGE_ROWS; // Each request is bounded on its own.
        return fileBody(path, full);
    };
    return { html: page(body, r, input.reviewed ? reviewed : undefined), targets: r.targets, files: r.files, expand };
}
