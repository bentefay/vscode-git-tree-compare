'use strict';

const markdown = require('./enrichment-markdown.cjs');
const LABELS = ['behaviour', 'refactor', 'plumbing', 'configuration', 'schema', 'tests', 'docs', 'dependencies', 'generated', 'formatting', 'whitespace', 'other'];
function fail(message) { throw new Error(message); }
function object(value, keys, name) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${name}: expected an object`);
    for (const key of Object.keys(value)) if (!keys.includes(key)) fail(`${name}: unknown field ${key}`);
}
function text(value, max, name) { if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${name}: expected nonempty text of at most ${max} characters`); }
function array(value, min, max, name) { if (!Array.isArray(value) || value.length < min || value.length > max) fail(`${name}: expected ${min}–${max} entries`); }
function range(value, file, name) {
    if (!['before', 'after'].includes(value.side) || !Number.isSafeInteger(value.startLine) || !Number.isSafeInteger(value.endLine) || value.startLine < 1 || value.endLine < value.startLine || value.endLine > 1000000) fail(`${name}: invalid 1-based range`);
    if (value.scope !== undefined && !['file', 'comparison'].includes(value.scope)) fail(`${name}: invalid scope`);
    if (!file[value.side] || file.unsupported) fail(`${name}: range requires an existing regular text side`);
}
function normalize1(data) {
    return { version: 2, snapshotId: data.snapshotId, producer: data.producer, summary: data.summary,
        files: data.files.map(({ kind, ...file }) => ({ ...file, labels: [kind] })),
        guide: data.guide.map(({ path, annotation, title, description }) => ({ title, description,
            links: [{ path, label: path, ...(annotation === undefined ? {} : { annotation }) }] })),
        brief: { visuals: [], focus: [], evidence: [], unknowns: [] } };
}
function links2(data) {
    return [
        ...data.guide.flatMap(step => step.links),
        ...['focus', 'evidence', 'unknowns'].flatMap(section => data.brief[section].flatMap(item => item.links)),
        ...data.brief.visuals.flatMap(visual => visual.kind === 'flow' ? visual.steps.flatMap(step => step.links) : visual.links),
    ];
}
function validate2(data, snapshot) {
    object(data, ['version', 'snapshotId', 'producer', 'summary', 'files', 'guide', 'brief'], 'result');
    if (data.version !== 2 || data.snapshotId !== snapshot.id) fail('Expected version 2 and the exported snapshotId');
    text(data.producer, 100, 'producer'); text(data.summary, 6000, 'summary');
    array(data.files, 0, 2000, 'files'); array(data.guide, 0, 100, 'guide');
    const known = new Map(snapshot.files.map(file => [file.path, file])), files = new Map();
    let notes = 0, targets = 0;
    for (const file of data.files) {
        object(file, ['path', 'priority', 'labels', 'reason', 'annotations'], 'file');
        if (!known.has(file.path) || files.has(file.path)) fail('file.path: must be a unique path in the exported comparison');
        if (!['low', 'normal', 'important'].includes(file.priority)) fail('file.priority: expected low, normal or important');
        array(file.labels, 1, 4, 'file.labels');
        if (new Set(file.labels).size !== file.labels.length || file.labels.some(label => !LABELS.includes(label))) fail('file.labels: expected unique supported labels');
        text(file.reason, 2000, 'file.reason'); array(file.annotations, 0, 20, 'annotations');
        notes += file.annotations.length; if (notes > 200) fail('At most 200 annotations per result');
        for (const note of file.annotations) {
            object(note, ['side', 'startLine', 'endLine', 'scope', 'title', 'body'], 'annotation');
            range(note, known.get(file.path), 'annotation'); text(note.title, 200, 'annotation.title'); text(note.body, 6000, 'annotation.body');
        }
        files.set(file.path, file);
    }
    const checkLinks = (values, min = 0) => {
        array(values, min, 12, 'links');
        targets += values.length; if (targets > 500) fail('At most 500 diff links per result');
        for (const link of values) {
            object(link, ['path', 'label', 'annotation', 'range'], 'link');
            const file = files.get(link.path);
            if (!file) fail('link.path: must have a file entry in this comparison');
            text(link.label, 200, 'link.label');
            if (link.annotation !== undefined && link.range !== undefined) fail('link: choose an annotation or a range, not both');
            if (link.annotation !== undefined && (!Number.isSafeInteger(link.annotation) || link.annotation < 0 || link.annotation >= file.annotations.length)) fail('link.annotation: invalid zero-based annotation index');
            if (link.range !== undefined) {
                object(link.range, ['side', 'startLine', 'endLine', 'scope'], 'link.range');
                range(link.range, known.get(link.path), 'link.range');
            }
        }
    };
    const covered = new Set();
    for (const step of data.guide) {
        object(step, ['title', 'description', 'links'], 'guide step');
        text(step.title, 200, 'guide.title'); text(step.description, 2000, 'guide.description'); checkLinks(step.links, 1);
        for (const link of step.links) covered.add(link.path);
    }
    for (const file of data.files) if (file.priority === 'important' && !covered.has(file.path)) fail(`Important file missing from review guide: ${file.path}`);
    object(data.brief, ['visuals', 'focus', 'evidence', 'unknowns'], 'brief');
    for (const section of ['focus', 'evidence', 'unknowns']) {
        array(data.brief[section], 0, 8, `brief.${section}`);
        for (const item of data.brief[section]) {
            object(item, ['text', 'links'], `brief.${section} item`); text(item.text, 2000, `brief.${section}.text`); checkLinks(item.links);
        }
    }
    array(data.brief.visuals, 0, 3, 'visuals');
    for (const visual of data.brief.visuals) {
        object(visual, visual.kind === 'flow' ? ['kind', 'title', 'steps'] : ['kind', 'title', 'body', 'links'], 'visual');
        text(visual.title, 200, 'visual.title');
        if (visual.kind === 'flow') {
            array(visual.steps, 2, 12, 'visual.steps');
            for (const step of visual.steps) { object(step, ['label', 'links'], 'flow step'); text(step.label, 200, 'flow.label'); checkLinks(step.links); }
        } else {
            if (!['tree', 'pseudocode', 'diff'].includes(visual.kind)) fail('visual.kind: expected flow, tree, pseudocode or diff');
            text(visual.body, 4000, 'visual.body'); checkLinks(visual.links);
        }
    }
    return data;
}
// Version 3: one linked walkthrough. Steps partition the whole comparison in reading
// order, prose is the shared Markdown subset, and annotations with a severity are
// anchored findings.
const SEVERITIES = ['high', 'medium', 'low'];
const MAP_KINDS = ['flow', 'dependencies', 'journey'];
const NODE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
function list(value, min, max, name) {
    if (!Array.isArray(value) || value.length < min || value.length > max) fail(`${name}: expected ${min}–${max} entries`);
    return value;
}
function validate3(data, snapshot) {
    object(data, ['version', 'snapshotId', 'producer', 'title', 'summary', 'context', 'maps', 'steps', 'files', 'focus', 'evidence', 'questions'], 'result');
    if (data.version !== 3 || data.snapshotId !== snapshot.id) fail('Expected version 3 and the exported snapshotId');
    text(data.producer, 100, 'producer'); text(data.title, 160, 'title');
    const known = new Map(snapshot.files.map(file => [file.path, file]));
    const paths = new Set(known.keys());
    const prose = [];
    const md = (value, max, where) => { text(value, max, where); prose.push({ value, where }); };
    md(data.summary, 3000, 'summary');

    const files = new Map();
    let notes = 0;
    list(data.files, 0, 2000, 'files').forEach((file, i) => {
        const where = `files[${i}]`;
        object(file, ['path', 'priority', 'labels', 'reason', 'annotations'], where);
        if (!known.has(file.path) || files.has(file.path)) fail(`${where}.path: must be a unique path in the exported comparison`);
        if (!['low', 'normal', 'important'].includes(file.priority)) fail(`${where}.priority: expected low, normal or important`);
        list(file.labels, 1, 4, `${where}.labels`);
        if (new Set(file.labels).size !== file.labels.length || file.labels.some(label => !LABELS.includes(label))) fail(`${where}.labels: expected unique supported labels`);
        text(file.reason, 2000, `${where}.reason`);
        list(file.annotations, 0, 20, `${where}.annotations`).forEach((note, n) => {
            const at = `${where}.annotations[${n}]`;
            object(note, ['side', 'startLine', 'endLine', 'scope', 'title', 'body', 'severity'], at);
            range(note, known.get(file.path), at); text(note.title, 200, `${at}.title`); md(note.body, 4000, `${at}.body`);
            if (note.severity !== undefined && !SEVERITIES.includes(note.severity)) fail(`${at}.severity: expected high, medium or low`);
        });
        notes += file.annotations.length; if (notes > 200) fail('At most 200 annotations per result');
        files.set(file.path, file);
    });

    list(data.context, 0, 6, 'context').forEach((card, i) => {
        object(card, ['title', 'body'], `context[${i}]`); text(card.title, 120, `context[${i}].title`); md(card.body, 1500, `context[${i}].body`);
    });

    const placed = new Map();
    list(data.steps, snapshot.files.length ? 1 : 0, 60, 'steps').forEach((step, i) => {
        const where = `steps[${i}]`;
        object(step, ['title', 'body', 'files'], where);
        text(step.title, 160, `${where}.title`); md(step.body, 4000, `${where}.body`);
        for (const path of list(step.files, 1, 2000, `${where}.files`)) {
            if (!paths.has(path)) fail(`${where}.files: ${JSON.stringify(path)} is not in the exported comparison`);
            if (placed.has(path)) fail(`${where}.files: ${JSON.stringify(path)} is already in step ${placed.get(path) + 1}; each file belongs to exactly one step`);
            placed.set(path, i);
        }
    });
    const missing = [...paths].filter(path => !placed.has(path));
    if (missing.length) fail(`Every changed file must appear in exactly one step. Missing: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}`);

    list(data.maps, 0, 3, 'maps').forEach((map, i) => {
        const where = `maps[${i}]`;
        object(map, ['kind', 'title', 'nodes', 'edges'], where);
        if (!MAP_KINDS.includes(map.kind)) fail(`${where}.kind: expected flow, dependencies or journey`);
        text(map.title, 120, `${where}.title`);
        const ids = new Set();
        list(map.nodes, 2, 12, `${where}.nodes`).forEach((node, n) => {
            const at = `${where}.nodes[${n}]`;
            object(node, ['id', 'label', 'detail', 'step', 'path'], at);
            if (typeof node.id !== 'string' || !NODE_ID.test(node.id) || ids.has(node.id)) fail(`${at}.id: expected a unique lowercase id`);
            ids.add(node.id); text(node.label, 80, `${at}.label`);
            if (node.detail !== undefined) text(node.detail, 300, `${at}.detail`);
            if (node.step !== undefined && (!Number.isSafeInteger(node.step) || node.step < 1 || node.step > data.steps.length)) fail(`${at}.step: expected a 1-based step number`);
            if (node.path !== undefined && !paths.has(node.path)) fail(`${at}.path: must be a compared file`);
        });
        list(map.edges, 0, 24, `${where}.edges`).forEach((edge, e) => {
            const at = `${where}.edges[${e}]`;
            object(edge, ['from', 'to', 'label'], at);
            if (!ids.has(edge.from) || !ids.has(edge.to) || edge.from === edge.to) fail(`${at}: from and to must be different node ids in this map`);
            if (edge.label !== undefined) text(edge.label, 60, `${at}.label`);
        });
    });

    for (const section of ['focus', 'evidence', 'questions']) list(data[section], 0, 8, section).forEach((item, i) => md(item, 1500, `${section}[${i}]`));

    let count = 0;
    for (const { value, where } of prose) for (const target of markdown.targets(value)) {
        const resolved = markdown.resolve(target, paths, data.steps.length);
        if (resolved.kind === 'invalid') fail(`${where}: link ${JSON.stringify(target)}: ${resolved.reason}`);
        if (resolved.range) range(resolved.range, known.get(resolved.path), `${where}: link ${JSON.stringify(target)}`);
        if (++count > 600) fail('At most 600 links per result');
    }
    return data;
}
/** Line ranges that need content-bound checks: annotations and inline links. */
function ranges(data) {
    if (data.version !== 3) data = data.version === 2 ? data : normalize1(data);
    const result = [];
    for (const file of data.files) for (const note of file.annotations) result.push({ path: file.path, range: note });
    if (data.version !== 3) {
        for (const link of links2(data)) if (link.range) result.push({ path: link.path, range: link.range });
        return result;
    }
    const paths = new Set(data.steps.flatMap(step => step.files));
    const prose = [data.summary, ...data.context.map(card => card.body), ...data.steps.map(step => step.body),
        ...data.files.flatMap(file => file.annotations.map(note => note.body)), ...data.focus, ...data.evidence, ...data.questions];
    for (const value of prose) for (const target of markdown.targets(value)) {
        const resolved = markdown.resolve(target, paths, data.steps.length);
        if (resolved.range) result.push({ path: resolved.path, range: resolved.range });
    }
    return result;
}

function escapeLabel(value) { return value.replace(/[\\[\]*`]/g, c => `\\${c}`); }
function linkMarkdown(link, files) {
    const range = link.range ?? (link.annotation !== undefined ? files.get(link.path)?.annotations[link.annotation] : undefined);
    const anchor = range ? `#${range.side === 'before' ? 'L' : 'R'}${range.startLine}-${range.side === 'before' ? 'L' : 'R'}${range.endLine}` : '';
    return `[${escapeLabel(link.label)}](<${link.path}${anchor}>)`;
}
/** Older analyses are adapted for display only; immutable history is never rewritten. */
function normalize(data) {
    if (data.version === 3) return data;
    const v2 = data.version === 2 ? data : normalize1(data);
    const files = new Map(v2.files.map(file => [file.path, file]));
    const withLinks = (text, values) => values.length ? `${text}\n\n${values.map(link => `- ${linkMarkdown(link, files)}`).join('\n')}` : text;
    const placed = new Set();
    const steps = v2.guide.map(step => ({ title: step.title, body: withLinks(step.description, step.links),
        files: [...new Set(step.links.map(link => link.path))].filter(path => !placed.has(path) && placed.add(path)) }));
    const maps = v2.brief.visuals.filter(visual => visual.kind === 'flow').map(visual => ({ kind: 'flow', title: visual.title,
        nodes: visual.steps.map((step, i) => ({ id: `n${i + 1}`, label: step.label, ...(step.links[0] ? { path: step.links[0].path } : {}) })),
        edges: visual.steps.slice(1).map((_, i) => ({ from: `n${i + 1}`, to: `n${i + 2}` })) }));
    const context = v2.brief.visuals.filter(visual => visual.kind !== 'flow').map(visual => ({ title: visual.title,
        body: withLinks(`~~~~${visual.kind === 'diff' ? 'diff' : ''}\n${visual.body}\n~~~~`, visual.links) }));
    const items = section => v2.brief[section].map(item => withLinks(item.text, item.links));
    return { version: 3, legacy: data.version, snapshotId: v2.snapshotId, producer: v2.producer, title: '', summary: v2.summary,
        context, maps, steps, files: v2.files, focus: items('focus'), evidence: items('evidence'), questions: items('unknowns') };
}
function validate(data, snapshot) { return data?.version === 3 ? validate3(data, snapshot) : validate2(data, snapshot); }

module.exports = { LABELS, SEVERITIES, MAP_KINDS, validate, normalize, ranges };
