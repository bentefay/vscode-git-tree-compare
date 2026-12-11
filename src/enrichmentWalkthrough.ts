import { randomBytes } from 'crypto';
import type { Annotation, DiffHunk, DiffRow, EnrichmentState, FileDiff, FileInfo, LineRange, ReviewMap } from '../shared/enrichment.cjs';
import type { Block, Inline } from '../shared/enrichment-markdown.cjs';
import { blocks, inline, resolve } from '../shared/enrichment-markdown.cjs';
import { fileTags, findings, guideTitle, SEVERITY_ORDER, severityName } from './enrichmentPresentation';

/** Navigation the page may request. Messages carry only indices into these tables. */
export interface PageTarget { path: string; range?: LineRange }
export interface WalkthroughPage { html: string; targets: PageTarget[]; files: string[] }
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
const OPEN_ROWS = 400;
const MAP_TITLES: Record<ReviewMap['kind'], string> = { flow: 'Data flow', dependencies: 'Dependencies', journey: 'User journey' };

class Renderer {
    readonly targets: PageTarget[] = [];
    readonly files: string[] = [];
    private readonly fileIndex = new Map<string, number>();
    private rowBudget = MAX_PAGE_ROWS;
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

    /** Real diff rows with the file's annotations placed under the lines they describe. */
    diff(path: string, diff: FileDiff | undefined, notes: { note: Annotation; index: number }[], fileId: number, stale: boolean): { html: string; placed: Set<number> } {
        const placed = new Set<number>();
        if (stale || !diff || diff.status !== 'ok') {
            const message = stale ? 'This file changed after the walkthrough was written. Open the current diff to review it.'
                : diff?.status === 'unsupported' ? 'Binary, oversized or non-regular file: open the diff to inspect it.'
                    : diff?.status === 'stale' ? 'This file changed after the walkthrough was written. Open the current diff to review it.'
                        : diff ? 'The diff is unavailable here. Open it in the editor.' : 'Diff not shown on this page. Open it in the editor.';
            return { html: `<p class="diff-empty">${message}</p>`, placed };
        }
        if (!diff.hunks.length) { return { html: '<p class="diff-empty">No textual line changes (for example a mode-only change).</p>', placed }; }
        const after = (row: DiffRow, side: 'before' | 'after') => side === 'before' ? row.o : row.n;
        const ranges = notes.map(({ note }) => note);
        const marked = (row: DiffRow) => ranges.find(range => { const line = after(row, range.side); return line !== undefined && line >= range.startLine && line <= range.endLine; });
        const out: string[] = [];
        let previous: DiffHunk | undefined;
        for (const hunk of diff.hunks) {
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
                    if (placed.has(index) || after(row, note.side) !== note.endLine) { continue; }
                    placed.add(index);
                    out.push(`<tr class="note-row"><td colspan="3">${this.note(path, note, index, fileId)}</td></tr>`);
                }
            }
            previous = hunk;
        }
        if (diff.truncated) { out.push('<tr class="gap"><td colspan="3">This diff is truncated here. Open it in the editor for the remaining changes.</td></tr>'); }
        return { html: `<div class="diff-scroll"><table class="diff"><tbody>${out.join('')}</tbody></table></div>`, placed };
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

/** Layered left-to-right layout for small directed maps; no external diagram runtime. */
function layoutMap(map: ReviewMap) {
    const width = 184, gapY = 26, pad = 20;
    // Columns leave room for the longest edge label so labels never sit on a node.
    const gapX = Math.max(72, ...map.edges.map(edge => (edge.label?.length ?? 0) * 6.8 + 44));
    const index = new Map(map.nodes.map((node, i) => [node.id, i]));
    const forward = map.edges.map(() => true);
    // Depth-first order breaks cycles: an edge back to an open node is drawn as a return edge.
    const stateOf = map.nodes.map(() => 0);
    const visit = (i: number) => {
        stateOf[i] = 1;
        map.edges.forEach((edge, e) => {
            if (index.get(edge.from) !== i) { return; }
            const j = index.get(edge.to)!;
            if (stateOf[j] === 1) { forward[e] = false; } else if (stateOf[j] === 0) { visit(j); }
        });
        stateOf[i] = 2;
    };
    map.nodes.forEach((_, i) => { if (!stateOf[i]) { visit(i); } });
    const layer = map.nodes.map(() => 0);
    for (let pass = 0; pass < map.nodes.length; pass++) {
        map.edges.forEach((edge, e) => {
            if (!forward[e]) { return; }
            const a = index.get(edge.from)!, b = index.get(edge.to)!;
            layer[b] = Math.max(layer[b], layer[a] + 1);
        });
    }
    const wrap = (label: string) => {
        const words = label.split(/\s+/), out: string[] = [];
        for (const word of words) {
            const last = out[out.length - 1];
            if (last !== undefined && (last + ' ' + word).length <= 24) { out[out.length - 1] = last + ' ' + word; } else { out.push(word); }
        }
        return out.length > 3 ? [...out.slice(0, 2), out.slice(2).join(' ').slice(0, 21) + '…'] : out;
    };
    const labels = map.nodes.map(node => wrap(node.label));
    const heights = labels.map(l => 26 + l.length * 17);
    const columns: number[][] = [];
    map.nodes.forEach((_, i) => { (columns[layer[i]] ??= []).push(i); });
    const position = new Map<number, { x: number; y: number; h: number }>();
    const columnHeights = columns.map(column => (column ?? []).reduce((sum, i) => sum + heights[i] + gapY, -gapY));
    const tallest = Math.max(...columnHeights);
    columns.forEach((column, c) => {
        let y = pad + (tallest - columnHeights[c]) / 2;
        for (const i of column ?? []) { position.set(i, { x: pad + c * (width + gapX), y, h: heights[i] }); y += heights[i] + gapY; }
    });
    const backEdges = map.edges.filter((_, e) => !forward[e] || layer[index.get(_.to)!] === layer[index.get(_.from)!]).length;
    return { width, labels, position, forward, layer, index, totalWidth: pad * 2 + columns.length * width + (columns.length - 1) * gapX,
        totalHeight: pad * 2 + tallest + (backEdges ? 52 : 0), bottom: pad + tallest };
}
function mapSvg(map: ReviewMap, id: number, renderer: Renderer): string {
    const l = layoutMap(map);
    const edgeLabel = (x: number, y: number, label?: string) => label
        ? `<g class="edge-label"><rect x="${x - label.length * 3.4 - 6}" y="${y - 10}" width="${label.length * 6.8 + 12}" height="18" rx="9"/><text x="${x}" y="${y + 3}" text-anchor="middle">${escape(label)}</text></g>` : '';
    const edges = map.edges.map((edge, e) => {
        const a = l.position.get(l.index.get(edge.from)!)!, b = l.position.get(l.index.get(edge.to)!)!;
        if (l.forward[e] && b.x > a.x) {
            const x1 = a.x + l.width, y1 = a.y + a.h / 2, x2 = b.x - 2, y2 = b.y + b.h / 2, dx = Math.max(24, (x2 - x1) / 2);
            const midX = (x1 + 3 * (x1 + dx) + 3 * (x2 - dx) + x2) / 8, midY = (y1 + y2) / 2;
            return `<g class="edge" data-from="${escape(edge.from)}" data-to="${escape(edge.to)}"><path d="M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}" marker-end="url(#arrow-${id})"/>${edgeLabel(midX, midY, edge.label)}</g>`;
        }
        // Return and same-column edges route below the map so direction stays explicit.
        const x1 = a.x + l.width / 2, y1 = a.y + a.h, x2 = b.x + l.width / 2 + 8, y2 = b.y + b.h + 2, low = l.bottom + 40;
        return `<g class="edge back" data-from="${escape(edge.from)}" data-to="${escape(edge.to)}"><path d="M${x1},${y1} C${x1},${low} ${x2},${low} ${x2},${y2}" marker-end="url(#arrow-${id})"/>${edgeLabel((x1 + x2) / 2, low - 8, edge.label)}</g>`;
    }).join('');
    const nodes = map.nodes.map((node, i) => {
        const p = l.position.get(i)!;
        const text = l.labels[i].map((line, n) => `<tspan x="${p.x + 14}" y="${p.y + 22 + n * 17}">${escape(line)}</tspan>`).join('');
        const action = node.step ? `data-jump="${node.step}"` : node.path ? `data-file="${renderer.file(node.path)}"` : '';
        const detail = node.detail ?? (node.step ? `Explained in step ${node.step}.` : node.path ?? '');
        const step = node.step ? `<g class="node-step"><circle cx="${p.x + l.width - 2}" cy="${p.y + 2}" r="10"/><text x="${p.x + l.width - 2}" y="${p.y + 6}" text-anchor="middle">${node.step}</text></g>` : '';
        return `<g class="map-node${action ? ' actionable' : ''}" data-node="${escape(node.id)}" ${node.step ? `data-node-step="${node.step}"` : ''} ${action} data-detail="${escape(detail)}" tabindex="0" role="button" aria-label="${escape(node.label)}${detail ? `: ${escape(detail)}` : ''}">`
            + `<rect x="${p.x}" y="${p.y}" width="${l.width}" height="${p.h}" rx="8"/><text>${text}</text>${node.path ? `<text class="node-path" x="${p.x + 14}" y="${p.y + p.h - 9}">${escape(node.path.split('/').pop()!)}</text>` : ''}${step}<title>${escape(detail)}</title></g>`;
    }).join('');
    return `<svg class="map-svg" viewBox="0 0 ${l.totalWidth} ${l.totalHeight}" width="${l.totalWidth}" height="${l.totalHeight}" role="img" aria-label="${escape(map.title)}">`
        + `<defs><marker id="arrow-${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>${edges}${nodes}</svg>`;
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
.map-frame{overflow-x:auto;border:1px solid var(--border);border-radius:8px;background:var(--surface);padding:6px}
.map-svg{display:block;max-width:100%;height:auto;margin:0 auto}
.map-node rect{fill:var(--bg);stroke:var(--border);stroke-width:1.2}.map-node text{fill:var(--vscode-foreground);font-size:13px;font-family:var(--sans)}
.map-node .node-path{fill:var(--muted);font-family:var(--mono);font-size:10.5px}.map-node.actionable{cursor:pointer}
.map-node:hover rect,.map-node:focus rect{stroke:var(--accent)}.map-node:focus{outline:none}
.map-node.active rect{stroke:var(--accent);stroke-width:2.4;fill:var(--subtle)}
.node-step circle{fill:var(--accent)}.node-step text{fill:var(--bg);font-size:11px;font-weight:700}
.edge path{fill:none;stroke:var(--muted);stroke-width:1.4;opacity:.8}.edge.back path{stroke-dasharray:5 4}marker path{fill:var(--muted)}
.edge-label rect{fill:var(--bg);stroke:var(--border)}.edge-label text{fill:var(--muted);font-size:11px;font-family:var(--sans)}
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
@media (max-width:900px){.layout{display:block}.rail{display:none}main{padding:24px 20px 60px}.step-body,.step-nav{margin-left:0}.note-row td{padding-left:14px}}
`;

const SCRIPT = `
const vscode=acquireVsCodeApi();const post=m=>vscode.postMessage({...m,publication:PUBLICATION});
const steps=[...document.querySelectorAll('.step')];let active=0;
function jump(n,smooth){const el=document.getElementById('step-'+n);if(!el)return;el.scrollIntoView({behavior:smooth===false?'auto':'smooth',block:'start'});setActive(n);}
function setActive(n){active=n;for(const s of steps)s.classList.toggle('active',Number(s.dataset.step)===n);
 for(const a of document.querySelectorAll('[data-rail-step]'))a.classList.toggle('active',Number(a.dataset.railStep)===n);
 for(const g of document.querySelectorAll('.map-node'))g.classList.toggle('active',Number(g.dataset.nodeStep)===n);}
document.addEventListener('click',e=>{const t=e.target.closest('[data-target],[data-jump],[data-note],[data-line],[data-file],[data-tab],[data-finding]');if(!t)return;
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
document.addEventListener('keydown',e=>{if(e.target.closest('input,select,textarea'))return;
 if((e.key==='Enter'||e.key===' ')&&e.target.classList&&e.target.classList.contains('map-node')){e.preventDefault();e.target.dispatchEvent(new MouseEvent('click',{bubbles:true}));return;}
 if(e.metaKey||e.ctrlKey||e.altKey)return;
 if(e.key==='j'||e.key==='n'){e.preventDefault();jump(Math.min(steps.length,(active||0)+1));}
 if(e.key==='k'||e.key==='p'){e.preventDefault();jump(Math.max(1,(active||1)-1));}});
const detail=document.querySelectorAll('.map-detail');
for(const g of document.querySelectorAll('.map-node')){const show=()=>{const out=g.closest('[data-map]').querySelector('.map-detail');out.textContent=g.dataset.detail||'';};g.addEventListener('mouseenter',show);g.addEventListener('focus',show);}
if('IntersectionObserver' in window){const seen=new Map();const io=new IntersectionObserver(entries=>{for(const en of entries)seen.set(Number(en.target.dataset.step),en.isIntersecting);
 const first=[...seen].filter(([,v])=>v).map(([k])=>k).sort((a,b)=>a-b)[0];if(first)setActive(first);},{rootMargin:'0px 0px -60% 0px'});for(const s of steps)io.observe(s);}
function progress(reviewed){const on=Array.isArray(reviewed);const set=new Set(on?reviewed:[]);
 for(const m of document.querySelectorAll('[data-reviewed-file]'))m.hidden=!set.has(Number(m.dataset.reviewedFile));
 for(const s of steps){const files=(s.dataset.files||'').split(' ').filter(Boolean).map(Number);const done=files.filter(f=>set.has(f)).length;
  const label=s.querySelector('.step-progress');label.hidden=!on||!files.length;label.textContent=done+' of '+files.length+' reviewed';
  const complete=on&&files.length>0&&done===files.length;s.classList.toggle('done',complete);
  const rail=document.querySelector('[data-rail-step="'+s.dataset.step+'"]');if(rail)rail.parentElement.classList.toggle('done',complete);}}
window.addEventListener('message',e=>{const m=e.data||{};if(m.type==='reviewed')progress(m.files);if(m.type==='reveal')jump(m.step);});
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
        return { html: page('<div class="empty"><h1>No walkthrough yet</h1><p>Run the enrich-pr skill for this comparison, or import its validated JSON from the Review Guide menu.</p></div>'), targets: [], files: [] };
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

    const title = data.title || guideTitle(data.steps[0]?.title ?? '') || 'Review walkthrough';
    const right = snapshot.right ? `<code>${snapshot.right.slice(0, 8)}</code>` : 'working tree';
    const header = `<header><p class="eyebrow">Review walkthrough</p><h1>${escape(title)}</h1>
<div class="meta"><span>${escape(snapshot.branch)}</span><span><code>${snapshot.left.slice(0, 8)}</code> → ${right}</span><span>${plural(snapshot.files.length, 'file')} · ${plural(steps.length, 'step')}</span><span>Written by ${escape(data.producer)}</span></div>
${state!.current ? '' : '<p class="banner">This comparison has changed since the walkthrough was written. Changed files show the current diff link instead of old line anchors; re-enrich to update the explanation.</p>'}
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
${data.maps.map((map, i) => `<div data-map="${i}"${i ? ' hidden' : ''}>${data.maps.length === 1 ? `<p class="md-heading">${escape(map.title)}</p>` : ''}<div class="map-frame">${mapSvg(map, i, r)}</div><p class="map-detail" aria-live="polite">${map.nodes.some(n => n.step) ? 'Select a node to jump to its step.' : ''}</p></div>`).join('')}</section>` : '';

    const stepHtml = steps.map((step, s) => {
        const number = s + 1;
        const fileIds = step.files.map(path => r.file(path));
        const bodyHtml = r.markdown(step.body); // Before the files, so link indices follow document order.
        const blocksHtml = step.files.map(path => {
            const id = r.file(path), info = infos.get(path), isFresh = fresh.has(path);
            const diff = input.diffs?.get(path);
            const notes = (info?.annotations ?? []).map((note, index) => ({ note, index }));
            const rendered = r.diff(path, diff, isFresh ? notes : [], id, !isFresh);
            const rest = notes.filter(n => !rendered.placed.has(n.index));
            const rows = diff?.status === 'ok' ? diff.hunks.reduce((n, h) => n + h.rows.length, 0) : 0;
            const open = info?.priority !== 'low' && !info?.labels.some(l => ['generated', 'whitespace', 'formatting'].includes(l)) && rows <= OPEN_ROWS || (info ? findings(info).length > 0 : false);
            const stat = diff?.status === 'ok' ? `<span class="stat"><span class="plus">+${diff.added}</span> <span class="minus">−${diff.removed}</span></span>` : '';
            return `<details class="file-block" data-path="${escape(path)}"${open ? ' open' : ''}><summary>${splitPath(path)}${tagsHtml(info, isFresh)}${isFresh ? '' : '<span class="tag">changed since</span>'}${stat}<span class="reviewed-mark" data-reviewed-file="${id}" hidden>✓ Reviewed</span><span class="spacer"></span><button class="link-button" data-file="${id}" title="Open this file's diff in the editor">Open diff ↗</button></summary>
${info ? `<p class="reason">${escape(info.reason)}</p>` : ''}${rendered.html}${rest.length ? `<div class="unplaced">${rest.map(n => r.note(path, n.note, n.index, id)).join('')}</div>` : ''}</details>`;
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
<p class="footer">Explanations and findings are agent suggestions, not approvals. Review checkboxes remain yours.</p></main></div>`;
    return { html: page(body, r, input.reviewed ? reviewed : undefined), targets: r.targets, files: r.files };
}
