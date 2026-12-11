'use strict';

// A deliberately small Markdown subset for agent-written review prose. It is parsed
// into data and rendered by extension-owned code: no raw HTML, images, autolinks or
// external URLs. The validator and both renderers share this parser, so a link that
// validates is exactly a link that renders.

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w.+#-]*)\s*$/;
const ITEM = /^ {0,3}([-*+]|\d{1,3}[.)])\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const HEADING = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/;

function blocks(source) {
    const lines = String(source).replace(/\r\n?/g, '\n').split('\n'), out = [];
    let i = 0;
    const starts = line => FENCE.test(line) || ITEM.test(line) || QUOTE.test(line) || HEADING.test(line);
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) { i++; continue; }
        const fence = FENCE.exec(line);
        if (fence) {
            const body = [];
            const close = new RegExp(`^ {0,3}${fence[1][0] === '`' ? '`' : '~'}{${fence[1].length},}\\s*$`);
            for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
            i++;
            out.push({ type: 'code', lang: fence[2], text: body.join('\n') });
            continue;
        }
        const heading = HEADING.exec(line);
        if (heading) { out.push({ type: 'heading', text: heading[1] }); i++; continue; }
        if (QUOTE.test(line)) {
            const inner = [];
            while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) inner.push(QUOTE.exec(lines[i++])[1]);
            out.push({ type: 'quote', children: blocks(inner.join('\n')) });
            continue;
        }
        const item = ITEM.exec(line);
        if (item) {
            const ordered = /\d/.test(item[1]), items = [];
            while (i < lines.length) {
                const current = ITEM.exec(lines[i]);
                if (!current || /\d/.test(current[1]) !== ordered) break;
                const text = [current[2]];
                for (i++; i < lines.length && lines[i].trim() && !starts(lines[i]); i++) text.push(lines[i].trim());
                items.push(text.join(' '));
                // A blank line between items keeps the list together.
                if (i < lines.length - 1 && !lines[i]?.trim() && ITEM.test(lines[i + 1]) && /\d/.test(ITEM.exec(lines[i + 1])[1]) === ordered) i++;
            }
            out.push({ type: 'list', ordered, start: ordered ? Math.min(Number.parseInt(item[1], 10), 999) : 1, items });
            continue;
        }
        const text = [];
        while (i < lines.length && lines[i].trim() && (!text.length || !starts(lines[i]))) text.push(lines[i++].trim());
        out.push({ type: 'paragraph', text: text.join('\n') });
    }
    return out;
}

const PUNCTUATION = /[!-/:-@[-`{-~]/;
function inline(source, links = true) {
    const text = String(source), out = [];
    let plain = '';
    const flush = () => { if (plain) { out.push({ type: 'text', value: plain }); plain = ''; } };
    for (let i = 0; i < text.length;) {
        const c = text[i];
        if (c === '\\' && PUNCTUATION.test(text[i + 1] || '')) { plain += text[i + 1]; i += 2; continue; }
        if (c === '`') {
            const run = /^`+/.exec(text.slice(i))[0];
            const end = text.indexOf(run, i + run.length);
            if (end > 0 && text[end + run.length] !== '`') {
                flush();
                const value = text.slice(i + run.length, end).replace(/\n/g, ' ');
                out.push({ type: 'code', value: /^ .*[^ ].* $/.test(value) ? value.slice(1, -1) : value });
                i = end + run.length; continue;
            }
            plain += run; i += run.length; continue;
        }
        if (c === '[' && links) {
            const link = parseLink(text, i);
            if (link) { flush(); out.push({ type: 'link', target: link.target, children: inline(link.label, false) }); i = link.end; continue; }
        }
        if (c === '*') {
            const strong = text.startsWith('**', i);
            const marker = strong ? '**' : '*';
            const start = i + marker.length;
            if (text[start] && !/\s/.test(text[start])) {
                let end = text.indexOf(marker, start + 1);
                while (end > 0 && (/\s/.test(text[end - 1]) || (!strong && text[end + 1] === '*'))) end = text.indexOf(marker, end + 1);
                if (end > 0) {
                    flush();
                    out.push({ type: strong ? 'strong' : 'em', children: inline(text.slice(start, end), links) });
                    i = end + marker.length; continue;
                }
            }
        }
        if (c === '\n') { flush(); out.push({ type: 'break' }); i++; continue; }
        plain += c; i++;
    }
    flush();
    return out;
}
function parseLink(text, start) {
    let depth = 0, i = start;
    for (; i < text.length; i++) {
        if (text[i] === '\\') { i++; continue; }
        if (text[i] === '[') depth++;
        else if (text[i] === ']' && --depth === 0) break;
    }
    if (i >= text.length || text[i + 1] !== '(') return undefined;
    const label = text.slice(start + 1, i);
    let j = i + 2, target;
    if (text[j] === '<') {
        const end = text.indexOf('>', j);
        if (end < 0 || text.slice(j + 1, end).includes('\n')) return undefined;
        target = text.slice(j + 1, end); j = end + 1;
    } else {
        let parens = 0; const from = j;
        for (; j < text.length && !/\s/.test(text[j]); j++) {
            if (text[j] === '(') parens++;
            else if (text[j] === ')' && parens-- === 0) break;
        }
        target = text.slice(from, j);
    }
    if (text[j] !== ')' || !label.trim() || !target) return undefined;
    return { label, target, end: j + 1 };
}

/** Every link target in a Markdown document, in document order. */
function targets(source) {
    const found = [];
    const walk = tokens => { for (const token of tokens) { if (token.type === 'link') found.push(token.target); if (token.children) walk(token.children); } };
    const visit = list => {
        for (const block of list) {
            if (block.type === 'paragraph' || block.type === 'heading') walk(inline(block.text));
            else if (block.type === 'list') block.items.forEach(item => walk(inline(item)));
            else if (block.type === 'quote') visit(block.children);
        }
    };
    visit(blocks(source));
    return found;
}

/**
 * Link grammar: `path`, `path#R12`, `path#R12-R18` (after side), `path#L4-L9`
 * (before side), or `#step-N`. Paths are literal comparison paths; wrap paths
 * containing spaces or parentheses in angle brackets.
 */
function resolve(target, known, steps) {
    const step = /^#step-(\d{1,3})$/.exec(target);
    if (step) {
        const number = Number(step[1]);
        return number >= 1 && number <= steps ? { kind: 'step', step: number } : { kind: 'invalid', reason: `step ${number} does not exist` };
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return { kind: 'invalid', reason: 'external URLs are not links here; write them as plain text' };
    const lookup = value => known.has(value) ? value : (() => { try { const decoded = decodeURIComponent(value); return known.has(decoded) ? decoded : undefined; } catch { return undefined; } })();
    const anchor = /^(.*)#([LR])(\d{1,7})(?:-([LR])?(\d{1,7}))?$/.exec(target);
    if (anchor && lookup(anchor[1]) !== undefined) {
        if (anchor[4] && anchor[4] !== anchor[2]) return { kind: 'invalid', reason: 'a range must stay on one side (L for before, R for after)' };
        const startLine = Number(anchor[3]), endLine = Number(anchor[5] ?? anchor[3]);
        if (startLine < 1 || endLine < startLine) return { kind: 'invalid', reason: 'expected a 1-based ascending line range' };
        return { kind: 'file', path: lookup(anchor[1]), range: { side: anchor[2] === 'L' ? 'before' : 'after', startLine, endLine } };
    }
    const path = lookup(target);
    if (path !== undefined) return { kind: 'file', path };
    return { kind: 'invalid', reason: 'expected a compared file path, optionally with #R12-R18 or #L4-L9, or #step-N' };
}

module.exports = { blocks, inline, targets, resolve };
