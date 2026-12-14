import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, mkdir, symlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import core from '../../shared/enrichment.cjs';
import format from '../../shared/enrichment-format.cjs';
import { root as extensionRoot } from '../lib/process.mjs';

async function fixture(t) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'gtc-enrich-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'repo space'); await mkdir(root);
    const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } }).trim();
    git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    await writeFile(path.join(root, 'file [x].txt'), 'one\ntwo\n');
    git('add', '.'); git('commit', '-qm', 'Base'); const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'feature'); await writeFile(path.join(root, 'file [x].txt'), 'one\nthree\n');
    const selection = { left: base, right: null };
    const snapshot = await core.context(root, selection);
    const data = { version: 1, snapshotId: snapshot.id, producer: 'Fixture agent', summary: 'Change the second line.',
        files: [{ path: 'file [x].txt', priority: 'important', kind: 'behaviour', reason: 'Changes the returned word.', annotations: [
            { side: 'after', startLine: 2, endLine: 2, title: 'New word', body: 'This replaces two with three.', scope: 'file' },
        ] }], guide: [{ path: 'file [x].txt', title: 'Review the word', description: 'Read the changed line.', annotation: 0 }] };
    const output = path.join(directory, 'result.json');
    const save = () => writeFile(output, JSON.stringify(data)); await save();
    return { root, directory, git, base, selection, snapshot, data, output, save };
}
test('enrichment publishes atomic data, detects edits and restores the original approved analysis', async t => {
    const f = await fixture(t);
    await core.publish(f.root, f.output);
    let state = await core.load(f.root, f.selection);
    assert.equal(state.current, true); assert.deepEqual(state.fresh, ['file [x].txt']);
    await writeFile(path.join(f.root, 'file [x].txt'), 'different\n');
    state = await core.load(f.root, f.selection); assert.equal(state.current, false); assert.deepEqual(state.fresh, []);
    await assert.rejects(core.publish(f.root, f.output), /changed|outside the text/i);
    await writeFile(path.join(f.root, 'file [x].txt'), 'one\nthree\n');
    assert.equal((await core.load(f.root, f.selection)).current, true);
    f.git('checkout', '-qb', 'other'); assert.equal((await core.load(f.root, f.selection)).data, null);
    f.git('checkout', '-q', 'feature'); assert.equal((await core.load(f.root, f.selection)).current, true);
    await writeFile(path.join(f.root, 'new.txt'), 'new file');
    await assert.rejects(core.publish(f.root, f.output), /Comparison changed/);
});
test('validation rejects unsafe paths, unknown properties, false whitespace and invalid anchors', async t => {
    const f = await fixture(t);
    for (const value of ['../escape', '/tmp/escape', '.git/config', 'nested/../escape', 'a\\b', 'a\nb']) assert.throws(() => core.relative(value));
    f.data.command = 'execute'; await f.save(); await assert.rejects(core.validateFile(f.root, f.output), /unknown field/); delete f.data.command;
    f.data.files[0].kind = 'whitespace'; await f.save(); await assert.rejects(core.validateFile(f.root, f.output), /Whitespace label/);
    await writeFile(path.join(f.root, 'file [x].txt'), 'one\n  two\n');
    const whitespace = await core.context(f.root, f.selection); f.data.snapshotId = whitespace.id; await f.save();
    await core.validateFile(f.root, f.output);
    f.data.files[0].kind = 'plumbing'; f.data.files[0].annotations[0].endLine = 500; await f.save();
    await assert.rejects(core.validateFile(f.root, f.output), /outside the text/);
    f.data.files[0].annotations = []; f.data.guide = [];
    await symlink('/etc/passwd', path.join(f.root, 'external'));
    const context = await core.context(f.root, f.selection);
    assert.ok(context.files.find(file => file.path === 'external').unsupported);
    f.data.snapshotId = context.id; f.data.files[0].path = 'external'; f.data.files[0].annotations = [{ side: 'after', startLine: 1, endLine: 1, title: 'bad', body: 'bad' }]; await f.save();
    await assert.rejects(core.validateFile(f.root, f.output), /regular text/);
});
test('worktree-local storage and CLI explicit targeting do not contaminate the source checkout', async t => {
    const f = await fixture(t);
    const linked = path.join(f.directory, 'linked'); f.git('worktree', 'add', '-q', '-b', 'linked', linked, f.base);
    const loc = await core.location(linked); assert.notEqual(loc.gitDir, path.join(f.root, '.git'));
    await core.saveSelection(linked, { left: f.base, right: null });
    const run = (...args) => execFileSync(process.execPath, [path.join(extensionRoot, 'cli/bin/run.mjs'), ...args], {
        cwd: f.directory, encoding: 'utf8', env: { ...process.env, GTC_DEVENV: '1', GTC_INVOCATION_CWD: f.directory },
    });
    const context = JSON.parse(run('enrich', 'context', '--repo', 'linked'));
    assert.equal(context.repo, linked); assert.equal(context.files.length, 0);
    assert.equal(JSON.parse(run('enrich', 'validate', '--repo', f.root, '--file', f.output)).valid, true);
    assert.equal(JSON.parse(run('enrich', 'publish', '--repo', f.root, '--file', f.output)).snapshotId, f.snapshot.id);
    assert.equal(JSON.parse(run('enrich', 'schema')).properties.version.const, 3);
    const { devDependencies } = JSON.parse(await readFile(path.join(extensionRoot, 'package.json'), 'utf8'));
    assert.ok(run('skills', 'install', '--global', '--dry-run').includes(`skills@${devDependencies.skills}`));
});
test('the pinned skills installer installs functional helpers in an isolated user home', async t => {
    const f = await fixture(t);
    const home = path.join(f.directory, 'home'); await mkdir(home);
    const env = { ...process.env, GTC_DEVENV: '1', HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), XDG_CONFIG_HOME: path.join(home, '.config'), DISABLE_TELEMETRY: '1', CI: '1' };
    execFileSync(process.execPath, [path.join(extensionRoot, 'cli/bin/run.mjs'), 'skills', 'install', '--global'], { env, encoding: 'utf8', timeout: 30000 });
    for (const agent of ['.agents', '.claude']) {
        const skill = path.join(home, agent, 'skills/enrich-pr');
        assert.match(await readFile(path.join(skill, 'SKILL.md'), 'utf8'), /enrich context/);
        const output = execFileSync(process.execPath, [path.join(skill, 'scripts/run.cjs'), 'enrich', 'context', '--repo', f.root, '--base', f.base], { env, cwd: home, encoding: 'utf8' });
        assert.equal(JSON.parse(output).id, f.snapshot.id);
    }
});

test('publication rejects modified history and redirected storage; HTML renders model text inert', async t => {
    const f = await fixture(t);
    const pointer = await core.publish(f.root, f.output);
    const { run } = JSON.parse(await readFile(pointer.file, 'utf8'));
    const loc = await core.location(f.root);
    const runFile = path.join(loc.directory, 'runs', run + '.json');
    const document = JSON.parse(await readFile(runFile, 'utf8')); document.data.summary = 'tampered';
    await writeFile(runFile, JSON.stringify(document));
    await assert.rejects(core.load(f.root, f.selection), /identity mismatch/);
    await rm(loc.directory, { recursive: true });
    const outside = path.join(f.directory, 'outside'); await mkdir(outside);
    await symlink(outside, loc.directory);
    await assert.rejects(core.context(f.root, f.selection), /symbolic link/);
    const { createRequire } = await import('node:module');
    const { walkthroughHtml } = createRequire(import.meta.url)('../../out/enrichmentWalkthrough.js');
    const malicious = '<img src=x onerror="alert(1)">';
    const { html } = walkthroughHtml({ state: { current: true, fresh: ['file [x].txt'], snapshot: f.snapshot,
        data: format.normalize({ ...f.data, summary: malicious, producer: malicious }) } });
    assert.ok(!html.includes(malicious));
    assert.match(html, /&lt;img/);
    assert.match(html, /default-src 'none'/);
});

test('linked guides enforce important-file coverage and validate all range links before replacing a publication', async t => {
    const f = await fixture(t);
    await writeFile(path.join(f.root, 'caller.txt'), 'forward\nargument\n');
    const snapshot = await core.context(f.root, f.selection);
    const data = { version: 2, snapshotId: snapshot.id, producer: f.data.producer, summary: f.data.summary,
        files: [{ path: 'file [x].txt', priority: 'important', labels: ['behaviour'], reason: 'Changes the returned word.', annotations: f.data.files[0].annotations }],
        guide: [{ title: 'Review the word', description: 'Read the changed line.', links: [{ path: 'file [x].txt', label: 'file [x].txt', annotation: 0 }] }],
        brief: { visuals: [], focus: [], evidence: [], unknowns: [] } };
    data.files.push({ path: 'caller.txt', priority: 'low', labels: ['plumbing', 'refactor'], reason: 'Forwards the argument to the substantive change.', annotations: [] });
    data.guide[0].links.push({ path: 'caller.txt', label: 'Follow the parameter', range: { side: 'after', startLine: 2, endLine: 2 } });
    data.brief.visuals = [{ kind: 'flow', title: 'Call path', steps: [
        { label: 'Forward parameter', links: [data.guide[0].links[1]] },
        { label: 'Change the word', links: [data.guide[0].links[0]] },
    ] }];
    data.brief.evidence = [{ text: 'Execution has not been verified.', links: [] }];
    const save = () => writeFile(f.output, JSON.stringify(data)); await save();
    const published = await core.publish(f.root, f.output);
    const pointer = await readFile(published.file, 'utf8');
    const loaded = (await core.load(f.root, f.selection)).data;
    assert.deepEqual(loaded.steps[0].files, ['file [x].txt', 'caller.txt'], 'Legacy links become the step files they cover');
    assert.deepEqual(loaded.maps[0].edges, [{ from: 'n1', to: 'n2' }]);
    assert.match(loaded.evidence[0], /Execution has not been verified/);
    const original = data.guide[0].links.shift(); await save();
    await assert.rejects(core.publish(f.root, f.output), /Important file missing.*file \[x\]/);
    assert.equal(await readFile(published.file, 'utf8'), pointer, 'Invalid publication leaves the existing analysis intact');
    data.guide[0].links.unshift(original);
    data.guide[0].links[1].range.endLine = 500; await save();
    await assert.rejects(core.validateFile(f.root, f.output), /outside the text/);
    data.guide[0].links[1].range.endLine = 2;
    data.brief.focus = [{ text: 'Look here.', links: [{ path: '../outside', label: 'Escape' }] }]; await save();
    await assert.rejects(core.validateFile(f.root, f.output), /link.path/);
    data.brief.focus = [];
    data.files[1].labels.push('plumbing'); await save();
    await assert.rejects(core.validateFile(f.root, f.output), /unique supported labels/);
    data.files[1].labels.pop(); data.brief.visuals.push({ kind: 'html', title: 'Unsafe', body: '<script>execute()</script>', links: [] }); await save();
    await assert.rejects(core.validateFile(f.root, f.output), /visual.kind/);
});

test('legacy guides migrate without losing targets, and numbered titles are presented once', async t => {
    const f = await fixture(t);
    f.data.guide[0].title = '1. 1. Review the word'; await f.save();
    await core.publish(f.root, f.output);
    const state = await core.load(f.root, f.selection);
    assert.equal(state.data.version, 3); assert.equal(state.data.legacy, 1);
    assert.deepEqual(state.data.files[0].labels, ['behaviour']);
    assert.deepEqual(state.data.steps[0].files, ['file [x].txt']);
    assert.match(state.data.steps[0].body, /\[file \\\[x\\\]\.txt\]\(<file \[x\]\.txt#R2-R2>\)/, 'Annotation targets become exact range links');
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const { walkthroughHtml } = require('../../out/enrichmentWalkthrough.js');
    const { guideTitle } = require('../../out/enrichmentPresentation.js');
    assert.equal(guideTitle(state.data.steps[0].title), 'Review the word');
    assert.equal(guideTitle('2.0 compatibility'), '2.0 compatibility');
    const page = walkthroughHtml({ state });
    assert.match(page.html, /<h3>Review the word<\/h3>/);
    assert.deepEqual(page.targets, [{ path: 'file [x].txt', range: { side: 'after', startLine: 2, endLine: 2 } }]);
});

test('the bundled skill example validates against real captured source and range contents', async t => {
    const f = await fixture(t);
    f.git('checkout', '--', 'file [x].txt');
    const example = JSON.parse(await readFile(path.join(extensionRoot, 'skills/enrich-pr/references/example.json'), 'utf8'));
    for (const file of example.files) {
        await mkdir(path.dirname(path.join(f.root, file.path)), { recursive: true });
        await writeFile(path.join(f.root, file.path), Array.from({ length: 20 }, (_, n) => `example line ${n + 1}`).join('\n'));
    }
    example.snapshotId = (await core.context(f.root, f.selection)).id;
    await writeFile(f.output, JSON.stringify(example));
    await core.validateFile(f.root, f.output);
});


test('clearing enrichment removes all runs without touching source or following storage symlinks', async t => {
    const f = await fixture(t);
    await core.publish(f.root, f.output);
    const before = await readFile(path.join(f.root, 'file [x].txt'));
    const loc = await core.location(f.root);
    await core.clear(f.root);
    await assert.rejects(readFile(path.join(loc.directory, 'selection.json')), /ENOENT/);
    assert.equal((await core.load(f.root, f.selection)).data, null);
    assert.deepEqual(await readFile(path.join(f.root, 'file [x].txt')), before);
    const outside = path.join(f.directory, 'external-storage'); await mkdir(outside);
    await writeFile(path.join(outside, 'keep'), 'keep');
    await symlink(outside, loc.directory);
    await assert.rejects(core.clear(f.root), /symbolic link/);
    assert.equal(await readFile(path.join(outside, 'keep'), 'utf8'), 'keep');
});

async function walkthrough(t) {
    const f = await fixture(t);
    await writeFile(path.join(f.root, 'file [x].txt'), Array.from({ length: 30 }, (_, n) => n === 1 ? 'three' : n === 24 ? 'far change' : `line ${n + 1}`).join('\n') + '\n');
    f.git('add', '.'); f.git('commit', '-qm', 'Long base');
    const base = f.git('rev-parse', 'HEAD');
    await writeFile(path.join(f.root, 'file [x].txt'), Array.from({ length: 30 }, (_, n) => n === 1 ? 'four' : n === 24 ? 'far change' : `line ${n + 1}`).join('\n') + '\n');
    await writeFile(path.join(f.root, 'caller.txt'), 'forward\nargument\n');
    const selection = { left: base, right: null };
    const snapshot = await core.context(f.root, selection);
    const data = { version: 3, snapshotId: snapshot.id, producer: 'Fixture agent', title: 'Change the word',
        summary: 'The [second line](<file [x].txt#R2>) changes and the [caller](caller.txt) forwards it.',
        context: [{ title: 'Words', body: 'Words are read **line by line**.' }],
        maps: [{ kind: 'dependencies', title: 'Calls', nodes: [{ id: 'caller', label: 'Caller', step: 2, path: 'caller.txt' }, { id: 'word', label: 'Word', step: 1 }], edges: [{ from: 'caller', to: 'word', label: 'reads' }] }],
        steps: [{ title: 'Change the word', body: 'See [before](<file [x].txt#L2-L2>) and [step 2](#step-2).', files: ['file [x].txt'] },
            { title: 'Forward it', body: 'Plumbing.', files: ['caller.txt'] }],
        files: [{ path: 'file [x].txt', priority: 'important', labels: ['behaviour'], reason: 'Changes the word.', annotations: [
            { side: 'after', startLine: 2, endLine: 2, title: 'Word', body: 'Changed.' },
            { side: 'after', startLine: 20, endLine: 21, severity: 'medium', title: 'Far away', body: 'Unchanged lines this finding depends on.' },
        ] }],
        focus: [], evidence: [], questions: ['Not run.'] };
    const output = path.join(f.directory, 'walkthrough.json');
    const save = () => writeFile(output, JSON.stringify(data));
    await save();
    return { ...f, base, selection, snapshot, data, output, save };
}

test('version 3 walkthroughs partition every changed file and validate every inline link against real content', async t => {
    const w = await walkthrough(t);
    await core.validateFile(w.root, w.output);
    const expectError = async (mutate, pattern) => {
        const original = JSON.stringify(w.data); mutate(w.data); await w.save();
        await assert.rejects(core.validateFile(w.root, w.output), pattern);
        for (const key of Object.keys(w.data)) delete w.data[key];
        Object.assign(w.data, JSON.parse(original)); await w.save();
    };
    await expectError(d => { d.steps[1].files = []; }, /steps\[1\]\.files/);
    await expectError(d => { d.steps.pop(); d.maps = []; d.steps[0].body = 'x'; }, /exactly one step\. Missing: caller\.txt/);
    await expectError(d => { d.steps[1].files.push('file [x].txt'); }, /already in step 1/);
    await expectError(d => { d.steps[0].files.push('../escape'); }, /not in the exported comparison/);
    await expectError(d => { d.summary = '[x](https://example.com)'; }, /external URLs/);
    await expectError(d => { d.summary = '[x](missing.txt)'; }, /compared file path/);
    await expectError(d => { d.summary = '[x](caller.txt#L1)'; }, /existing regular text side/);
    await expectError(d => { d.summary = '[x](caller.txt#R1-L2)'; }, /one side/);
    await expectError(d => { d.focus = ['[x](caller.txt#R9)']; }, /outside the text in caller\.txt/);
    await expectError(d => { d.questions = ['[x](#step-3)']; }, /step 3 does not exist/);
    await expectError(d => { d.files[0].annotations[1].severity = 'critical'; }, /severity/);
    await expectError(d => { d.maps[0].edges[0].to = 'missing'; }, /node ids/);
    await expectError(d => { d.maps[0].nodes[0].step = 3; }, /1-based step/);
    await expectError(d => { d.files[0].annotations[0].body = '[x](caller.txt#R5)'; }, /outside the text in caller\.txt/);
    await expectError(d => { d.html = '<script>'; }, /unknown field/);
    // Published v3 data is not normalized away.
    await core.publish(w.root, w.output);
    assert.deepEqual((await core.load(w.root, w.selection)).data, w.data);
});

test('walkthrough diffs are verified, include context for annotations and withdraw when the file changes', async t => {
    const w = await walkthrough(t);
    const ranges = w.data.files[0].annotations;
    const [word, caller] = await core.diffs(w.root, w.snapshot.id, [{ path: 'file [x].txt', ranges }, { path: 'caller.txt' }]);
    assert.equal(word.status, 'ok'); assert.equal(word.added, 1); assert.equal(word.removed, 1);
    assert.deepEqual(word.hunks[0].rows.filter(r => r.t !== ' ').map(r => [r.t, r.o ?? r.n, r.s]), [['-', 2, 'three'], ['+', 2, 'four']]);
    const context = word.hunks.find(h => h.context);
    assert.deepEqual(context.rows.map(r => [r.o, r.n, r.s]), [[20, 20, 'line 20'], [21, 21, 'line 21']], 'Annotated unchanged lines are shown in place');
    assert.deepEqual(caller.hunks[0].rows.map(r => [r.t, r.n, r.s]), [['+', 1, 'forward'], ['+', 2, 'argument']], 'Untracked files are all added');
    assert.deepEqual(core.parseHunks('@@ -1 +1,2 @@\n--- not a header\n+++ also content\n+x\n\\ No newline at end of file\n').flatMap(h => h.rows.map(r => r.t + r.s)),
        ['--- not a header', '+++ also content', '+x'], 'Hunk bodies are parsed by count, not by prefix guesses');
    await writeFile(path.join(w.root, 'caller.txt'), 'edited\n');
    assert.equal((await core.diffs(w.root, w.snapshot.id, [{ path: 'caller.txt' }]))[0].status, 'stale');
    assert.equal((await core.diffs(w.root, w.snapshot.id, [{ path: '../outside' }]))[0].status, 'missing');
});

test('the walkthrough page renders Markdown as inert extension markup with indexed navigation only', async t => {
    const w = await walkthrough(t);
    await core.publish(w.root, w.output);
    const state = await core.load(w.root, w.selection);
    const diffs = await core.diffs(w.root, w.snapshot.id, [{ path: 'file [x].txt', ranges: w.data.files[0].annotations }, { path: 'caller.txt' }]);
    const { createRequire } = await import('node:module');
    const { walkthroughHtml } = createRequire(import.meta.url)('../../out/enrichmentWalkthrough.js');
    w.data.steps[1].body = 'Raw <script>alert(1)</script> and ![image](https://example.com/x.png) and `<b>` and **bold [link](caller.txt)**';
    const page = walkthroughHtml({ state: { ...state, data: w.data }, diffs: new Map(diffs.map(d => [d.path, d])), reviewed: ['caller.txt'], step: 2 });
    assert.ok(!/<script>alert|<img|<b>/.test(page.html));
    assert.match(page.html, /Raw &lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(page.html, /<strong>bold <a class="code-link" href="#" data-target="\d+"/);
    assert.ok(!page.html.includes('https://example.com/x.png"'), 'External URLs never become attributes');
    assert.match(page.html, /<a class="step-link" href="#step-2" data-jump="2">step 2<\/a>/);
    assert.match(page.html, /id="note-0-1"/, 'Findings are placed in the diff');
    assert.match(page.html, /class="badge sev-medium">Medium/);
    assert.match(page.html, /REVIEWED=\[\d\],INITIAL_STEP=2/);
    assert.match(page.html, /<g class="edge" data-edge="0" data-from="caller" data-to="word"><path d="[^"]+" marker-end="url\(#arrow-0\)"\/>/);
    assert.deepEqual(page.targets.slice(0, 3), [
        { path: 'file [x].txt', range: { side: 'after', startLine: 2, endLine: 2 } }, { path: 'caller.txt' },
        { path: 'file [x].txt', range: { side: 'before', startLine: 2, endLine: 2 } }]);
    assert.deepEqual(page.files.slice().sort(), ['caller.txt', 'file [x].txt']);
});

test('maps stay readable: deep chains go top to bottom, gaps fit their own labels and long edges avoid nodes', async () => {
    const { createRequire } = await import('node:module');
    const { layoutMap } = createRequire(import.meta.url)('../../out/enrichmentWalkthrough.js');
    const overlaps = boxes => boxes.some((a, i) => boxes.some((b, j) => i < j && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h));
    const chain = { kind: 'flow', title: 'Chain', nodes: ['a', 'b', 'c', 'd', 'e', 'f'].map(id => ({ id, label: `Stage ${id}` })),
        edges: ['ab', 'bc', 'cd', 'de', 'ef'].map(([from, to]) => ({ from, to, label: from === 'b' ? 'asks, except webhook main and HEAD' : 'then' })) };
    const deep = layoutMap(chain);
    assert.equal(deep.vertical, true, 'A deep chain fits the page column top to bottom');
    assert.ok(deep.width <= 860, `width ${deep.width}`);
    assert.ok(!overlaps(deep.nodes));
    const short = layoutMap({ ...chain, nodes: chain.nodes.slice(0, 3), edges: [{ from: 'a', to: 'b', label: 'asks, except webhook main and HEAD' }, { from: 'b', to: 'c', label: 'then' }] }, 2000);
    assert.equal(short.vertical, false);
    const [a, b, c] = short.nodes, gapAB = b.x - (a.x + a.w), gapBC = c.x - (b.x + b.w);
    assert.ok(gapAB > gapBC + 40, `a long label widens only its own gap (${gapAB} vs ${gapBC})`);
    // An edge that skips a row runs in a lane outside the node it would otherwise cross.
    const skip = layoutMap({ kind: 'flow', title: 'Skip', nodes: ['s', 'p', 'q', 'r', 't'].map(id => ({ id, label: `Node ${id}` })),
        edges: [{ from: 's', to: 'p' }, { from: 'p', to: 'q' }, { from: 'q', to: 'r' }, { from: 'r', to: 't' }, { from: 's', to: 'r', label: 'skips ahead' }] }, 300);
    assert.equal(skip.vertical, true);
    const lane = Number(/L(-?[\d.]+),/.exec(skip.edges[4].d)[1]);
    for (const node of [skip.nodes[1], skip.nodes[2]]) assert.ok(lane < node.x || lane > node.x + node.w, `lane ${lane} clears ${node.x}–${node.x + node.w}`);
    assert.ok(skip.nodes.every(n => n.x >= 0 && n.y >= 0 && n.x + n.w <= skip.width && n.y + n.h <= skip.height), 'Everything is inside the view box');
});

test('large diffs start with their annotated hunks and load the rest on request', async t => {
    const f = await fixture(t);
    const original = Array.from({ length: 300 }, (_, n) => `line ${n + 1}`);
    await writeFile(path.join(f.root, 'big.txt'), original.join('\n') + '\n');
    f.git('add', '.'); f.git('commit', '-qm', 'Big file');
    const base = f.git('rev-parse', 'HEAD');
    const changed = original.map((line, n) => n % 20 === 9 ? `changed ${n + 1}` : line);
    await writeFile(path.join(f.root, 'big.txt'), changed.join('\n') + '\n');
    const selection = { left: base, right: null }, snapshot = await core.context(f.root, selection);
    const data = { version: 3, snapshotId: snapshot.id, producer: 'Fixture agent', title: 'Big', summary: 'Changes many lines.', context: [], maps: [],
        steps: [{ title: 'Read it', body: 'See [the late change](big.txt#R250).', files: snapshot.files.map(file => file.path) }],
        files: [{ path: 'big.txt', priority: 'important', labels: ['behaviour'], reason: 'Many changes.', annotations: [
            { side: 'after', startLine: 130, endLine: 130, title: 'Middle', body: 'Explained.' }] }],
        focus: [], evidence: [], questions: [] };
    const output = path.join(f.directory, 'big.json'); await writeFile(output, JSON.stringify(data));
    await core.publish(f.root, output);
    const state = await core.load(f.root, selection);
    const diffs = await core.diffs(f.root, snapshot.id, [{ path: 'big.txt', ranges: data.files[0].annotations }]);
    const { createRequire } = await import('node:module');
    const { walkthroughHtml } = createRequire(import.meta.url)('../../out/enrichmentWalkthrough.js');
    const page = walkthroughHtml({ state, diffs: new Map(diffs.map(d => [d.path, d])) });
    const file = page.files.indexOf('big.txt');
    assert.match(page.html, /changed 130/, 'The annotated hunk is shown');
    assert.match(page.html, /changed 250/, 'Linked lines are shown');
    assert.doesNotMatch(page.html, /changed 10</, 'Unreferenced hunks wait for the full diff');
    assert.match(page.html, new RegExp(`Showing 4 changed lines of 30[^<]*<\\/span><button class="link-button" data-expand-file="${file}">`));
    const full = page.expand(file, true);
    assert.match(full, /changed 10</); assert.match(full, /changed 290</); assert.doesNotMatch(full, /data-expand-file/);
    assert.match(full, /id="note-\d+-0"/, 'Notes are placed in the full diff too');
    assert.equal(page.expand(99, true), undefined);
});
