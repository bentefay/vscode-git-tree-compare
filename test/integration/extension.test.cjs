const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vscode = require('vscode');
const { Git } = require('../../out/git/git');
const { rmFile } = require('../../out/gitHelper');
const { tryDeepenForMergeBase } = require('../../out/deepenHelper');
const { pathToFileURL } = require('node:url');

const root = process.env.GTC_TEST_REPOSITORY;
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const repository = new Git({ gitPath: 'git', userAgent: '', version: '', env: process.env }).open(root, path.join(root, '.git'));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(fn) {
    const end = Date.now() + 20000;
    while (Date.now() < end) { const value = await fn(); if (value) return value; await pause(100); }
    throw new Error('Timed out waiting for extension state');
}

describe('Git Tree Compare in the extension host', () => {
    let provider, enrichment;
    before(async () => {
        assert.equal(vscode.workspace.isTrusted, true);
        const builtin = await vscode.extensions.getExtension('vscode.git').activate();
        await eventually(() => builtin.getAPI(1).repositories.length);
        ({ provider, enrichment } = await vscode.extensions.getExtension('bentefay.git-tree-compare').activate());
        await vscode.commands.executeCommand('workbench.view.extension.gitTreeCompare');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
    });

    it('activates, discovers Git, and lists changes relative to the default branch', async () => {
        const roots = await provider.getChildren();
        assert.equal(roots.length, 1);
        assert.match(roots[0].refName, /main/);
        const children = await provider.getChildren(roots[0]);
        const filenames = children.map(node => path.basename(node.dstAbsPath || ''));
        assert.ok(filenames.includes('committed.txt'), JSON.stringify(filenames));
    });

    it('refresh command resolves after newly committed changes are visible', async () => {
        await fs.writeFile(path.join(root, 'new-change.txt'), 'new\n');
        git('add', 'new-change.txt'); git('commit', '-m', 'New change');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const [base] = await provider.getChildren();
        const children = await provider.getChildren(base);
        assert.ok(children.some(node => node.dstAbsPath?.endsWith('/new-change.txt')));
        const node = children.find(node => node.dstAbsPath?.endsWith('/example.txt'));
        await vscode.commands.executeCommand('gitTreeCompare.openChanges', node);
        assert.ok(vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tab.input instanceof vscode.TabInputTextDiff)));
    });


    it('enrichment shares labels, guide and read-only native explanations and withdraws stale ranges', async () => {
        const core = require('../../shared/enrichment.cjs');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await enrichment.refresh();
        const selection = provider.getEnrichmentComparisons().find(c => c.root === root).selection;
        const snapshot = await core.context(root, selection);
        const data = { version: 1, snapshotId: snapshot.id, producer: 'Integration agent', summary: 'Explain the example edit.',
            files: [{ path: 'example.txt', priority: 'important', kind: 'behaviour', reason: 'Review this edit.', annotations: [
                { side: 'after', startLine: 1, endLine: 1, title: 'Review explanation', body: '<script>not executable</script>', scope: 'file' },
            ] }], guide: [{ path: 'example.txt', title: '1. Start with the example', description: 'Read the edit.', annotation: 0 }] };
        const output = path.join(process.env.GTC_TEST_RESULTS, 'enrichment.json');
        await fs.writeFile(output, JSON.stringify(data));
        const file = path.join(root, 'example.txt'), original = await fs.readFile(file);
        try {
            await enrichment.importFile(root, output);
            await eventually(() => enrichment.getState(root)?.data?.snapshotId === snapshot.id && enrichment.getState(root)?.current === true);
            const [base] = await provider.getChildren();
            const node = (await provider.getChildren(base)).find(n => n.dstAbsPath === file);
            const checkbox = provider.getTreeItem(node).checkboxState;
            assert.match(provider.getTreeItem(node).description, /important.*behaviour/);
            const [open, step] = enrichment.getChildren(); assert.equal(step.title, 'Start with the example');
            const openItem = enrichment.getTreeItem(open);
            assert.equal(openItem.label, 'Open Review Walkthrough', 'The walkthrough is discoverable as the first guide row');
            assert.equal(openItem.command.command, 'gitTreeCompare.enrichment.openBrief');
            assert.match(openItem.description, /^1 step$/);
            assert.deepEqual(enrichment.getChildren(open), []);
            assert.equal(enrichment.getTreeItem(step).label, '1. Start with the example');
            assert.equal(enrichment.controller.commentingRangeProvider, undefined);
            await enrichment.openFile(root, 'example.txt', 0);
            await eventually(() => enrichment.threads.length > 0);
            assert.equal(enrichment.threads[0].canReply, false);
            assert.notEqual(enrichment.threads[0].comments[0].body.isTrusted, true);
            assert.equal(enrichment.threads[0].range.start.line, 0);
            const retainedThread = enrichment.threads[0];
            enrichment.renderNotes(); enrichment.renderNotes();
            assert.equal(enrichment.threads[0], retainedThread, 'Unchanged notes must retain their native thread identity');
            assert.equal(provider.getTreeItem(node).checkboxState, checkbox);
            await fs.writeFile(file, 'agent changed this again\n');
            await enrichment.refresh();
            await eventually(() => /stale/.test(enrichment.label(root, 'example.txt')?.description ?? ''));
            assert.match(enrichment.label(root, 'example.txt').description, /stale/);
            assert.equal(enrichment.threads.length, 0);
            assert.equal(enrichment.getChildren()[1].stale, true);
            await fs.writeFile(file, original);
            await enrichment.refresh();
            await eventually(() => enrichment.getState(root)?.data?.snapshotId === snapshot.id && enrichment.getState(root)?.current === true);
            await enrichment.openFile(root, 'example.txt', 0);
            await eventually(() => enrichment.threads.length > 0);
            const document = await vscode.workspace.openTextDocument(file);
            const edit = new vscode.WorkspaceEdit(); edit.insert(document.uri, new vscode.Position(0, 0), 'unsaved');
            await vscode.workspace.applyEdit(edit);
            await enrichment.refresh();
            assert.equal(enrichment.threads.length, 0, 'Dirty buffers must never receive old line anchors');
            await eventually(() => enrichment.getState(root)?.current === false);
            await vscode.commands.executeCommand('workbench.action.files.revert');
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await fs.writeFile(file, original);
            await fs.rm(path.join(root, '.git/git-tree-compare/enrichment'), { recursive: true, force: true });
            await enrichment.refresh();
        }
    });

    it('opens every walkthrough target, file and finding at its exact side/range without changing review colours', async () => {
        const core = require('../../shared/enrichment.cjs');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await enrichment.refresh();
        const comparison = provider.getEnrichmentComparisons().find(c => c.root === root);
        const snapshot = await core.context(root, comparison.selection);
        const others = snapshot.files.map(f => f.path).filter(p => !['example.txt', 'committed.txt'].includes(p));
        const data = { version: 3, snapshotId: snapshot.id, producer: 'Walkthrough fixture', title: 'Change the contract',
            summary: 'Compare the [original contract](example.txt#L1) with the [supporting change](committed.txt#R1).',
            context: [{ title: 'Contracts', body: 'Callers depend on `example.txt`.' }],
            maps: [{ kind: 'flow', title: 'Flow', nodes: [{ id: 'a', label: 'Contract', step: 1, path: 'example.txt' }, { id: 'b', label: 'Support', step: 1 }], edges: [{ from: 'a', to: 'b', label: 'feeds' }] }],
            steps: [{ title: '1. Follow the change', body: 'Read [the contract](example.txt#L1-L1), then [the support](committed.txt#R1).', files: ['example.txt', 'committed.txt'] },
                ...(others.length ? [{ title: 'Everything else', body: 'Unrelated fixture changes.', files: others }] : [])],
            files: [
                { path: 'example.txt', priority: 'important', labels: ['behaviour', 'schema'], reason: 'Review the changed contract.', annotations: [] },
                { path: 'committed.txt', priority: 'low', labels: ['plumbing'], reason: 'Routine supporting change.', annotations: [
                    { side: 'after', startLine: 1, endLine: 1, severity: 'medium', title: 'Unchecked input', body: 'See **[the contract](example.txt#L1)** and [step 1](#step-1). <img src=x onerror=alert(1)>', scope: 'file' },
                ] },
            ], focus: ['Decide whether the contract may change.'], evidence: [], questions: ['Not run.'] };
        const output = path.join(process.env.GTC_TEST_RESULTS, 'walkthrough.json');
        await fs.writeFile(output, JSON.stringify(data));
        const [base] = await provider.getChildren();
        const nodes = await provider.getChildren(base);
        const important = nodes.find(n => n.dstAbsPath === path.join(root, 'example.txt'));
        const plumbing = nodes.find(n => n.dstAbsPath === path.join(root, 'committed.txt'));
        const originalUri = provider.getTreeItem(important).resourceUri?.toString();
        const originalIcons = [important, plumbing].map(node => provider.getTreeItem(node).iconPath);
        const expectLine = async (file, side) => {
            const uri = provider.enrichmentUris(root, file)[side];
            const editor = await eventually(() => vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri.toString()));
            assert.equal(editor.selection.start.line, 0);
            return editor;
        };
        try {
            await enrichment.importFile(root, output);
            await eventually(() => enrichment.getState(root)?.data?.snapshotId === snapshot.id && enrichment.getState(root)?.current === true);
            assert.deepEqual([important, plumbing].map(node => provider.getTreeItem(node).iconPath), originalIcons,
                'Enrichment must preserve the normal file/status icons');
            assert.equal(provider.getTreeItem(important).resourceUri?.toString(), originalUri, 'Attention must not overwrite filename decorations');
            assert.match(provider.getTreeItem(plumbing).description, /low attention.*1 finding/);
            const [open, step] = enrichment.getChildren(), files = enrichment.getChildren(step);
            assert.match(enrichment.getTreeItem(open).description, /^\d+ steps? · 1 finding$/);
            assert.deepEqual(files.map(f => f.file), ['example.txt', 'committed.txt']);
            assert.equal(enrichment.getTreeItem(step).label, '1. Follow the change');
            assert.match(enrichment.getTreeItem(step).tooltip, /Read the contract, then the support/);

            // The walkthrough page: every inline link resolves to an exact range.
            await enrichment.openStep(root, 0);
            await eventually(() => enrichment.page?.publication === enrichment.getState(root).publicationId);
            const page = enrichment.page, publication = enrichment.getState(root).publicationId;
            assert.match(page.html, /class="step" id="step-1"/);
            assert.match(page.html, /class="map-svg"/);
            assert.ok(!page.html.includes('<img src=x'), 'Agent HTML must be inert');
            const expected = [['example.txt', 'before'], ['committed.txt', 'after'], ['example.txt', 'before'], ['committed.txt', 'after']];
            assert.deepEqual(page.targets.slice(0, 4).map(t => [t.path, t.range.side]), expected);
            for (const [index, [file, side]] of expected.entries()) {
                await enrichment.handlePageMessage({ action: 'target', index, publication });
                await expectLine(file, side);
            }
            await enrichment.handlePageMessage({ action: 'line', file: page.files.indexOf('committed.txt'), side: 'after', line: 1, publication });
            await expectLine('committed.txt', 'after');

            // Findings render as Markdown with only the controller's navigation command trusted.
            await enrichment.handlePageMessage({ action: 'note', file: page.files.indexOf('committed.txt'), annotation: 0, publication });
            const thread = await eventually(() => enrichment.threads.find(t => t.label === 'Medium: Unchecked input'));
            const body = thread.comments[0].body;
            assert.deepEqual(body.isTrusted, { enabledCommands: ['gitTreeCompare.enrichment.openTarget'] });
            assert.equal(body.supportHtml, false);
            assert.match(body.value, /\*\*\[the contract\]\(command:gitTreeCompare\.enrichment\.openTarget\?/);
            assert.match(body.value, /\\<img src=x/);
            assert.match(thread.comments[0].author.name, /Medium finding/);

            for (const [index, target] of files.entries()) {
                const command = enrichment.getTreeItem(target).command;
                await vscode.commands.executeCommand(command.command, ...command.arguments);
                await eventually(() => vscode.window.visibleTextEditors.some(e => e.document.uri.toString() === provider.enrichmentUris(root, files[index].file).after.toString()));
            }
            // Stale tree, page and comment commands must not resolve in a newer publication.
            let opened = 0;
            const originalOpen = provider.openEnrichmentFile;
            provider.openEnrichmentFile = async () => { opened++; };
            try {
                await enrichment.handlePageMessage({ action: 'target', index: 0, publication: 'superseded-publication' });
                await vscode.commands.executeCommand('gitTreeCompare.enrichment.openTarget', { root, publication: 'superseded-publication', path: 'example.txt' });
                await vscode.commands.executeCommand('gitTreeCompare.enrichment.openTarget', { root, publication, path: '../outside' });
                await enrichment.openStep(root, 0, 'superseded-publication');
                assert.equal(opened, 0);
            } finally { provider.openEnrichmentFile = originalOpen; }
        } finally {
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await fs.rm(path.join(root, '.git/git-tree-compare/enrichment'), { recursive: true, force: true });
            await enrichment.refresh();
        }
    });

    it('keeps the walkthrough readable while commits move HEAD and while a reload fails', async () => {
        const core = require('../../shared/enrichment.cjs');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await enrichment.refresh();
        const comparison = provider.getEnrichmentComparisons().find(c => c.root === root);
        const snapshot = await core.context(root, comparison.selection);
        const data = { version: 3, snapshotId: snapshot.id, producer: 'Stability fixture', title: 'Stable', summary: 'Stays visible.', context: [], maps: [],
            steps: [{ title: 'Everything', body: 'All files.', files: snapshot.files.map(f => f.path) }], files: [], focus: [], evidence: [], questions: [] };
        const output = path.join(process.env.GTC_TEST_RESULTS, 'stability.json');
        await fs.writeFile(output, JSON.stringify(data));
        const head = git('rev-parse', 'HEAD');
        let samples = 0, lost = 0, sampler;
        const call = enrichment.worker.call.bind(enrichment.worker);
        try {
            await enrichment.importFile(root, output);
            await eventually(() => enrichment.getState(root)?.data?.snapshotId === snapshot.id);
            await enrichment.openBrief();
            const publication = enrichment.getState(root).publicationId;
            await eventually(() => enrichment.page?.publication === publication);
            const page = enrichment.page;
            sampler = setInterval(() => { samples++; if (!enrichment.getState(root)?.data) { lost++; } }, 5);
            // A commit moves HEAD; the same walkthrough still applies and must stay on screen.
            git('commit', '--allow-empty', '-qm', 'Move HEAD under the reader');
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            await eventually(() => enrichment.entries.get(root)?.comparison.head === git('rev-parse', 'HEAD'));
            await enrichment.refresh();
            assert.equal(enrichment.getState(root).publicationId, publication);
            // A reload can fail while Git is busy; the last good walkthrough stays.
            let failed = 0;
            enrichment.worker.call = (method, ...args) => method === 'load' && failed++ === 0 ? Promise.reject(new Error('simulated index.lock')) : call(method, ...args);
            await enrichment.refresh();
            assert.equal(failed >= 1, true);
            assert.ok(enrichment.getState(root)?.data, 'A failed reload keeps the last good walkthrough');
            await eventually(() => failed >= 2, 'The failed reload is retried');
            clearInterval(sampler);
            assert.ok(samples > 10, `sampled ${samples} times`);
            assert.equal(lost, 0, 'The walkthrough never disappeared');
            assert.equal(enrichment.page, page, 'The open page updates in place rather than re-rendering');
        } finally {
            clearInterval(sampler);
            enrichment.worker.call = call;
            git('reset', '--soft', head);
            await vscode.commands.executeCommand('workbench.action.closeAllEditors');
            await fs.rm(path.join(root, '.git/git-tree-compare/enrichment'), { recursive: true, force: true });
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            await enrichment.refresh();
        }
    });

    it('reveals editor resources inside collapsed, compact and list views without cached parents', async () => {
        const config = vscode.workspace.getConfiguration('gitTreeCompare');
        const old = Object.fromEntries(['autoReveal', 'collapsed', 'compactFolders', 'viewMode'].map(key => [key, config.get(key)]));
        const file = path.join(root, 'generated/nested/path/reveal.ts');
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, '// reveal this file\n');
        try {
            await config.update('autoReveal', false, vscode.ConfigurationTarget.Workspace);
            await config.update('collapsed', true, vscode.ConfigurationTarget.Workspace);
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(root, 'example.txt')));
            for (const [compact, mode] of [[false, 'tree'], [true, 'tree'], [false, 'list']]) {
                await config.update('compactFolders', compact, vscode.ConfigurationTarget.Workspace);
                await config.update('viewMode', mode, vscode.ConfigurationTarget.Workspace);
                await eventually(() => provider.compactFolders === compact && provider.viewAsList === (mode === 'list'));
                await vscode.commands.executeCommand('workbench.view.explorer');
                provider.fireTreeDataChange();
                assert.ok(JSON.parse(provider.revealContextValue).includes(vscode.Uri.file(file).toString()));
                await vscode.commands.executeCommand('gitTreeCompare.revealInTree', vscode.Uri.file(file));
                assert.equal(provider.treeView.visible, true);
                assert.equal(provider.treeView.selection[0]?.dstAbsPath, file);
                assert.ok(provider.getParent(provider.treeView.selection[0]), 'Reveal must materialize the parent chain');
            }
            const gitApi = vscode.extensions.getExtension('vscode.git').exports.getAPI(1);
            const committed = path.join(root, 'committed.txt');
            const revision = gitApi.toGitUri(vscode.Uri.file(committed), 'HEAD');
            await vscode.workspace.openTextDocument(revision);
            await eventually(() => JSON.parse(provider.revealContextValue).includes(revision.toString()));
            await vscode.commands.executeCommand('gitTreeCompare.revealInTree', revision);
            assert.equal(provider.treeView.selection[0]?.dstAbsPath, committed);
        } finally {
            for (const [key, value] of Object.entries(old)) await config.update(key, value, vscode.ConfigurationTarget.Workspace);
            await fs.rm(path.join(root, 'generated/nested'), { recursive: true, force: true });
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        }
    });

    it('opens editor resources using the current comparison endpoints and rejects stale menu actions', async () => {
        const file = path.join(root, 'example.txt');
        const uri = vscode.Uri.file(file);
        const comparison = provider.activeComparison;
        const gitApi = vscode.extensions.getExtension('vscode.git').exports.getAPI(1);
        const assertDiff = () => {
            const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
            assert.ok(input instanceof vscode.TabInputTextDiff);
            const { leftRef, rightRef } = comparison.getDiffEndpoints();
            assert.equal(input.original.toString(), gitApi.toGitUri(uri, leftRef).toString());
            assert.equal(input.modified.toString(), (rightRef === null ? uri : gitApi.toGitUri(uri, rightRef)).toString());
            assert.equal(provider.treeView.selection[0]?.dstAbsPath, file);
        };
        // Explicit resources must win over the active editor (e.g. an inactive tab).
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(root, 'other.txt')));
        await vscode.commands.executeCommand('gitTreeCompare.openDiffFromEditor', uri);
        assertDiff();
        // Git revision documents and the command-palette fallback use the same comparison.
        await vscode.commands.executeCommand('gitTreeCompare.openDiffFromEditor', gitApi.toGitUri(uri, 'HEAD'));
        assertDiff();
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri));
        await vscode.commands.executeCommand('gitTreeCompare.openDiffFromEditor');
        assertDiff();
        try {
            const unrelated = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(path.join(root, 'other.txt')));
            comparison.searchFilter = 'committed.txt';
            provider.fireTreeDataChange();
            await vscode.commands.executeCommand('gitTreeCompare.openDiffFromEditor', uri);
            assert.equal(vscode.window.activeTextEditor, unrelated, 'A stale menu must not open a filtered-out file');
        } finally {
            comparison.searchFilter = undefined;
            provider.fireTreeDataChange();
        }
    });

    it('only offers reveal for included files and rechecks filters when a menu command executes', async () => {
        const comparison = provider.activeComparison;
        const file = path.join(root, 'example.txt');
        const uri = vscode.Uri.file(file);
        const offered = () => JSON.parse(provider.revealContextValue).includes(uri.toString());
        await vscode.commands.executeCommand('gitTreeCompare.revealInTree', vscode.Uri.file(path.join(root, 'committed.txt')));
        try {
            assert.equal(offered(), true);
            assert.equal(JSON.parse(provider.revealContextValue).includes(vscode.Uri.file(path.join(root, 'other.txt')).toString()), false);
            comparison.searchFilter = 'committed.txt';
            provider.fireTreeDataChange();
            assert.equal(offered(), false);
            await vscode.commands.executeCommand('gitTreeCompare.revealInTree', uri);
            assert.notEqual(provider.treeView.selection[0]?.dstAbsPath, file, 'A stale menu must not reveal a filtered-out file');
            comparison.searchFilter = undefined;
            provider.fireTreeDataChange();
            await vscode.commands.executeCommand('gitTreeCompare.revealInTree', uri);
            const node = provider.treeView.selection[0];
            await eventually(async () => {
                await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] });
                return provider.getTreeItem(node).checkboxState === vscode.TreeItemCheckboxState.Checked;
            });
            provider.setHideCheckedFiles(true);
            assert.equal(offered(), false);
            provider.setHideCheckedFiles(false);
            assert.equal(offered(), true);
            await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Unchecked]] });
            await provider.setCommitFilter({ kind: 'empty' });
            assert.equal(offered(), false);
        } finally {
            comparison.searchFilter = undefined;
            provider.setHideCheckedFiles(false);
            await provider.setCommitFilter({ kind: 'all' });
            provider.fireTreeDataChange();
        }
    });

    it('restores and removes only the literal wildcard filename', async () => {
        const special = path.join(root, '*.txt');
        await fs.writeFile(special, 'literal base\n');
        git('--literal-pathspecs', 'add', '--', special); git('commit', '-m', 'Literal filename');
        await fs.writeFile(special, 'literal edited\n');
        await fs.writeFile(path.join(root, 'other.txt'), 'keep these edits\n');
        await repository.checkout('HEAD', [special]);
        assert.equal(await fs.readFile(special, 'utf8'), 'literal base\n');
        assert.equal(await fs.readFile(path.join(root, 'other.txt'), 'utf8'), 'keep these edits\n');
        await rmFile(repository, special);
        assert.equal(await fs.readFile(path.join(root, 'other.txt'), 'utf8'), 'keep these edits\n');
        await assert.rejects(fs.access(special));
    });

    it('rejects Git options as revisions without writing arbitrary output', async () => {
        const output = path.join(process.env.GTC_TEST_RESULTS, 'must-not-exist');
        await assert.rejects(repository.getCommit(`--output=${output}`));
        await assert.rejects(fs.access(output));
        const commit = await repository.getCommit('HEAD~1');
        assert.equal(commit.hash, git('rev-parse', 'HEAD~1'));
    });

    it('cancels PR comparison when cleanliness cannot be established', async () => {
        const comparison = provider.activeComparison;
        const originalExec = comparison.repository.exec;
        const originalError = vscode.window.showErrorMessage;
        const originalInput = vscode.window.showInputBox;
        let prompted = false, message;
        try {
            comparison.repository.exec = async () => { throw new Error('simulated unreadable Git index'); };
            vscode.window.showErrorMessage = async text => { message = text; };
            vscode.window.showInputBox = async () => { prompted = true; return undefined; };
            await vscode.commands.executeCommand('gitTreeCompare.compareGitHubPullRequest');
            assert.equal(prompted, false);
            assert.match(message, /Cannot verify.*clean/);
        } finally {
            comparison.repository.exec = originalExec;
            vscode.window.showErrorMessage = originalError;
            vscode.window.showInputBox = originalInput;
        }
    });

    it('unshallows without merging or changing HEAD, the index, or working files', async () => {
        const clone = path.join(process.env.GTC_TEST_RESULTS, 'shallow');
        execFileSync('git', ['clone', '--depth=1', '--no-single-branch', pathToFileURL(root).href, clone], { stdio: 'pipe' });
        const localGit = (...args) => execFileSync('git', args, { cwd: clone, encoding: 'utf8' }).trim();
        const shallow = new Git({ gitPath: 'git', userAgent: '', version: '', env: process.env }).open(clone, path.join(clone, '.git'));
        const head = localGit('rev-parse', 'HEAD');
        const index = await fs.readFile(path.join(clone, '.git/index'));
        await fs.writeFile(path.join(clone, 'other.txt'), 'preserve dirty worktree\n');
        const originalError = vscode.window.showErrorMessage;
        let depthAttempts = 0;
        try {
            vscode.window.showErrorMessage = async (_message, action) => action;
            // Force the last-resort path while retaining real Git merge-base
            // queries and the real final fetch against our local-only origin.
            const api = { fetch: async () => { depthAttempts++; }, pull: async () => { throw new Error('Must never pull'); } };
            const base = await tryDeepenForMergeBase(shallow, api, 'HEAD', 'feature', 'origin/main', () => {});
            assert.ok(depthAttempts > 0);
            assert.equal(base, localGit('rev-parse', 'origin/main'));
            assert.equal(localGit('rev-parse', '--is-shallow-repository'), 'false');
            assert.equal(localGit('rev-parse', 'HEAD'), head);
            assert.deepEqual(await fs.readFile(path.join(clone, '.git/index')), index);
            assert.equal(await fs.readFile(path.join(clone, 'other.txt'), 'utf8'), 'preserve dirty worktree\n');
        } finally { vscode.window.showErrorMessage = originalError; }
    });
});

describe('Repository review workflow', () => {
    let provider, comparison;
    const reviewPath = path.join(root, 'review-progress.txt');
    async function nodes(parent) {
        const result = [];
        for (const node of await provider.getChildren(parent)) {
            result.push(node);
            if (provider.getTreeItem(node).collapsibleState !== vscode.TreeItemCollapsibleState.None) result.push(...await nodes(node));
        }
        return result;
    }
    async function find(file) { return (await nodes()).find(node => node.dstAbsPath === file); }
    const checked = node => provider.getTreeItem(node).checkboxState === vscode.TreeItemCheckboxState.Checked;
    async function mark(node, state = vscode.TreeItemCheckboxState.Checked) {
        await eventually(async () => {
            await provider.handleChangeCheckboxState({ items: [[node, state]] });
            return checked(node) === (state === vscode.TreeItemCheckboxState.Checked);
        });
    }
    before(async () => {
        ({ provider } = await vscode.extensions.getExtension('bentefay.git-tree-compare').activate());
        await vscode.workspace.getConfiguration('gitTreeCompare').update('showCheckboxes', true, vscode.ConfigurationTarget.Workspace);
        await fs.writeFile(reviewPath, 'review this version\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        comparison = provider.activeComparison;
    });

    it('retains reviews across commit filters and branch switches', async () => {
        const node = await find(reviewPath);
        await mark(node);
        await provider.setCommitFilter({ kind: 'empty' });
        assert.equal(await find(reviewPath), undefined);
        await provider.setCommitFilter({ kind: 'all' });
        await eventually(() => checked(node));
        git('switch', '-c', 'review-other-branch');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        assert.equal(checked(node), false);
        git('switch', 'feature');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await eventually(() => checked(node));
    });

    it('keeps validated checks visible during focus and view revalidation', async () => {
        const node = await find(reviewPath);
        await mark(node);
        const original = comparison.fingerprinter.fingerprint.bind(comparison.fingerprinter);
        let release, entered = false;
        const gate = new Promise(resolve => { release = resolve; });
        comparison.fingerprinter.fingerprint = async (...args) => {
            if (args[0].dstAbsPath === reviewPath) { entered = true; await gate; }
            return original(...args);
        };
        try {
            provider.handleWorkspaceChange(vscode.Uri.file(root));
            assert.equal(checked(node), true, 'Repository status alone must not clear checks');
            provider.revalidateOnResume();
            assert.equal(provider.pendingRefreshTimer, undefined, 'Resume must bypass the write debounce');
            await eventually(() => entered);
            assert.equal(checked(node), true, 'Keep the check while its replacement fingerprint is computed');
            release();
            await eventually(() => !provider.refreshInProgress);
            assert.equal(checked(node), true);
        } finally {
            release();
            comparison.fingerprinter.fingerprint = original;
        }
    });

    it('keeps a reviewed file checked across clean document close events', async () => {
        const document = await vscode.workspace.openTextDocument(reviewPath);
        await vscode.window.showTextDocument(document, { preview: false });
        const node = await find(reviewPath);
        await mark(node);
        await eventually(() => !provider.refreshInProgress);
        const approved = provider.reviewStore.get(comparison.keyForReview(node)).fingerprint;
        const original = comparison.fingerprinter.fingerprint.bind(comparison.fingerprinter);
        let release, entered = false, closed = false;
        const gate = new Promise(resolve => { release = resolve; });
        comparison.fingerprinter.fingerprint = async (...args) => {
            if (args[0].dstAbsPath === reviewPath) { entered = true; await gate; }
            return original(...args);
        };
        const renders = [];
        const renderListener = provider.onDidChangeTreeData(() => renders.push(checked(node)));
        const closeListener = vscode.workspace.onDidCloseTextDocument(doc => {
            if (doc === document) { closed = true; }
        });
        try {
            // Tab closure may retain VS Code's document model in its cache.
            // Changing language guarantees a real onDidCloseTextDocument event
            // without changing bytes, so this regression does not depend on GC.
            await vscode.languages.setTextDocumentLanguage(document, 'markdown');
            await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
            await eventually(() => closed);
            assert.equal(checked(node), true, 'Closing the document must not invalidate its review');
            assert.equal(provider.pendingRefreshTimer, undefined, 'Closing must bypass the write debounce');
            await eventually(() => entered);
            assert.equal(checked(node), true, 'Keep the check while close validation is pending');
            release();
            await eventually(() => !provider.refreshInProgress);
            assert.equal(checked(node), true);
            assert.ok(renders.every(Boolean), 'No intermediate render may clear the tick');
            assert.equal(provider.reviewStore.get(comparison.keyForReview(node)).fingerprint, approved);
        } finally {
            release();
            comparison.fingerprinter.fingerprint = original;
            renderListener.dispose();
            closeListener.dispose();
        }
    });

    it('restores the approved check when unsaved edits are discarded on close', async () => {
        const document = await vscode.workspace.openTextDocument(reviewPath);
        await vscode.window.showTextDocument(document, { preview: false });
        const node = await find(reviewPath);
        await mark(node);
        const approved = provider.reviewStore.get(comparison.keyForReview(node)).fingerprint;
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, new vscode.Position(0, 0), 'discard this edit ');
        await vscode.workspace.applyEdit(edit);
        await eventually(() => !checked(node));
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
        await eventually(() => checked(node));
        assert.equal(provider.reviewStore.get(comparison.keyForReview(node)).fingerprint, approved);
    });

    it('detects agent edits through VS Code watchers and returns hidden files to the tree', async () => {
        await vscode.workspace.getConfiguration('gitTreeCompare').update('autoRefresh', true, vscode.ConfigurationTarget.Workspace);
        await vscode.commands.executeCommand('workbench.view.extension.gitTreeCompare');
        const node = await find(reviewPath);
        await mark(node);
        provider.hideCheckedFiles = true;
        assert.equal(await find(reviewPath), undefined);
        await fs.writeFile(reviewPath, 'changed by an external process\n');
        await eventually(async () => !checked(node) && await find(reviewPath));
        assert.equal(checked(node), false);
        provider.hideCheckedFiles = false;
        await vscode.workspace.getConfiguration('gitTreeCompare').update('autoRefresh', false, vscode.ConfigurationTarget.Workspace);
    });

    it('invalidates unsaved editor edits and does not restore a check during refresh', async () => {
        const node = await find(reviewPath);
        await mark(node);
        const approved = provider.reviewStore.get(comparison.keyForReview(node)).fingerprint;
        const document = await vscode.workspace.openTextDocument(reviewPath);
        const edit = new vscode.WorkspaceEdit();
        edit.insert(document.uri, new vscode.Position(0, 0), 'unsaved ');
        await vscode.workspace.applyEdit(edit);
        await eventually(() => !checked(node));
        await comparison.refreshReviews();
        assert.equal(checked(node), false);
        await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] });
        assert.equal(provider.reviewStore.get(comparison.keyForReview(node)).fingerprint, approved,
            'Attempting to review unsaved edits must retain the last approved hash');
        await document.save();
    });

    it('dims generated paths, respects overrides and collapses only fully de-emphasized folders', async () => {
        await fs.mkdir(path.join(root, 'generated'), { recursive: true });
        await fs.mkdir(path.join(root, 'mixed'), { recursive: true });
        await fs.writeFile(path.join(root, '.gitattributes'), 'generated/** linguist-generated=true\nmixed/generated.ts linguist-generated\n');
        await fs.writeFile(path.join(root, 'generated/one.ts'), 'generated\n');
        await fs.writeFile(path.join(root, 'generated/two.ts'), 'generated too\n');
        await fs.writeFile(path.join(root, 'mixed/generated.ts'), 'generated\n');
        await fs.writeFile(path.join(root, 'mixed/manual.ts'), 'manual\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const folder = await find(path.join(root, 'generated'));
        const item = provider.getTreeItem(folder);
        assert.equal(item.collapsibleState, vscode.TreeItemCollapsibleState.Collapsed);
        assert.equal(item.resourceUri.fragment, 'deemphasized');
        const mixed = provider.getTreeItem(await find(path.join(root, 'mixed')));
        assert.equal(mixed.collapsibleState, vscode.TreeItemCollapsibleState.Expanded);
        assert.notEqual(mixed.resourceUri?.fragment, 'deemphasized');
        // The children need not have been expanded in the actual UI.
        await mark(folder);
        for (const child of await provider.getChildren(folder)) assert.equal(checked(child), true);
        await fs.writeFile(path.join(root, 'generated/one.ts'), 'changed generated output\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        assert.equal(checked(folder), false);
        await vscode.workspace.getConfiguration('gitTreeCompare', vscode.Uri.file(root)).update('deemphasizedPaths', ['mixed/**'], vscode.ConfigurationTarget.WorkspaceFolder);
        await eventually(async () => {
            const manual = await find(path.join(root, 'mixed/manual.ts'));
            return manual && provider.getTreeItem(manual).resourceUri?.fragment === 'deemphasized';
        });
    });

    it('approves one file while unrelated edits and a blocked background validation continue', async () => {
        const file = path.join(root, 'concurrent-approval.txt');
        const other = path.join(root, 'concurrent-noise.txt');
        await fs.writeFile(file, 'review this file\n');
        await fs.writeFile(other, 'agent work\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const node = await find(file), noise = await find(other);
        await mark(noise);
        await eventually(() => !provider.refreshInProgress);
        const originalHash = comparison.fingerprinter.fingerprint.bind(comparison.fingerprinter);
        const originalSave = provider.reviewStore.setMany.bind(provider.reviewStore);
        let release, backgroundEntered = false, approvalDone = false, targetHashes = 0;
        const gate = new Promise(resolve => { release = resolve; });
        async function editOther(contents) {
            const token = comparison.reviewToken(other);
            await fs.writeFile(other, contents);
            await eventually(() => comparison.reviewToken(other) !== token);
            provider.handleWorkspaceChange(vscode.Uri.file(root)); // Git's aggregate status event
        }
        comparison.fingerprinter.fingerprint = async (...args) => {
            if (args[0].dstAbsPath === other) { backgroundEntered = true; await gate; }
            const result = await originalHash(...args);
            if (args[0].dstAbsPath === file) {
                targetHashes++;
                await editOther('agent edit during hashing\n');
            }
            return result;
        };
        provider.reviewStore.setMany = async updates => {
            await originalSave(updates);
            await editOther('agent edit while approval is being saved\n');
        };
        const background = comparison.refreshReviews();
        let approval;
        try {
            await eventually(() => backgroundEntered);
            approval = provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] })
                .then(() => { approvalDone = true; });
            await eventually(() => approvalDone);
            assert.equal(checked(node), true, 'Approval must finish while unrelated validation is still blocked');
            assert.equal(targetHashes, 1, 'The clicked file must not be hashed again to display its check');
            assert.ok(provider.reviewStore.get(comparison.keyForReview(node)).fingerprint);
            release();
            await background;
            assert.equal(checked(node), true, 'Older background results must not erase the new approval');
        } finally {
            release();
            comparison.fingerprinter.fingerprint = originalHash;
            provider.reviewStore.setMany = originalSave;
            await Promise.all([background, approval]);
        }
    });

    it('publishes stable background review results despite changes to another candidate', async () => {
        const file = path.join(root, 'concurrent-approval.txt');
        const other = path.join(root, 'concurrent-noise.txt');
        const node = await find(file), noise = await find(other);
        await mark(node); await mark(noise);
        comparison.invalidateReviews(file);
        assert.equal(checked(node), false);
        const original = comparison.fingerprinter.fingerprint.bind(comparison.fingerprinter);
        let injected = false;
        comparison.fingerprinter.fingerprint = async (...args) => {
            const result = await original(...args);
            if (!injected && args[0].dstAbsPath === other) {
                injected = true;
                const token = comparison.reviewToken(other);
                await fs.writeFile(other, 'another agent edit during background validation\n');
                await eventually(() => comparison.reviewToken(other) !== token);
                provider.handleWorkspaceChange(vscode.Uri.file(root));
            }
            return result;
        };
        try {
            await comparison.refreshReviews();
            assert.equal(injected, true);
            assert.equal(checked(node), true, 'An unchanged candidate must publish independently');
            assert.equal(checked(noise), false, 'The changed candidate must not publish an obsolete check');
        } finally { comparison.fingerprinter.fingerprint = original; }
    });

    it('keeps a pending refresh deadline when further unrelated edits arrive', async () => {
        const file = vscode.Uri.file(path.join(root, 'concurrent-noise.txt'));
        provider.handleWorkspaceChange(file);
        const timer = provider.pendingRefreshTimer;
        assert.ok(timer);
        provider.handleWorkspaceChange(file);
        provider.handleWorkspaceChange(vscode.Uri.file(root));
        assert.equal(provider.pendingRefreshTimer, timer, 'Continuous edits must not restart the delay');
    });

    it('rejects an approval if the branch switches during hashing, even at the same commit', async () => {
        const file = path.join(root, 'concurrent-approval.txt');
        const node = await find(file);
        await mark(node);
        const key = comparison.keyForReview(node);
        const previous = provider.reviewStore.get(key);
        await fs.writeFile(file, 'new version not yet approved\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const original = comparison.fingerprinter.fingerprint.bind(comparison.fingerprinter);
        let switched = false;
        comparison.fingerprinter.fingerprint = async (...args) => {
            const result = await original(...args);
            if (!switched && args[0].dstAbsPath === file) {
                switched = true;
                git('switch', '-c', 'concurrent-review-branch');
            }
            return result;
        };
        try {
            await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] });
            assert.equal(switched, true);
            assert.equal(checked(node), false);
            assert.deepEqual(provider.reviewStore.get(key), previous, 'A branch change must retain the previous approval');
        } finally {
            comparison.fingerprinter.fingerprint = original;
            git('switch', 'feature');
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        }
    });

    it('does not display a check if the selected file changes while storage is updating', async () => {
        const file = path.join(root, 'concurrent-approval.txt');
        const node = await find(file);
        await mark(node, vscode.TreeItemCheckboxState.Unchecked);
        const original = provider.reviewStore.setMany.bind(provider.reviewStore);
        let changed = false;
        provider.reviewStore.setMany = async updates => {
            await original(updates);
            const token = comparison.reviewToken(file);
            await fs.writeFile(file, 'changed during persistence\n');
            await eventually(() => comparison.reviewToken(file) !== token);
            changed = true;
        };
        try {
            // Events from the preceding branch switch may reject an approval
            // before it reaches storage. Wait until the injected race actually runs.
            await eventually(async () => {
                await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] });
                return changed;
            });
            assert.equal(changed, true);
            assert.equal(checked(node), false, 'The persisted earlier hash must not check newer contents');
            const approved = provider.reviewStore.get(comparison.keyForReview(node));
            const context = await comparison.fingerprintContext();
            assert.notEqual(approved.fingerprint, await comparison.fingerprinter.fingerprint(node, context.left, context.right, context.fileMode, approved.contentOnly));
        } finally { provider.reviewStore.setMany = original; }
    });

    it('approves stable folder children independently of a child edited during hashing', async () => {
        // Use established files so this isolates edits from folder creation.
        const folderPath = path.join(root, 'generated');
        const stable = path.join(folderPath, 'two.ts'), changing = path.join(folderPath, 'one.ts');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await eventually(() => !provider.refreshInProgress);
        const folder = await find(folderPath), stableNode = await find(stable), changingNode = await find(changing);
        const previous = provider.reviewStore.get(comparison.keyForReview(changingNode));
        const original = comparison.fingerprinter.fingerprint.bind(comparison.fingerprinter);
        let injected = false;
        // Keep the injected edit inside the approval's hash operation. A
        // background validator hashing the same path first would test a different
        // scenario (the file already changed before approval began).
        const refreshReviews = comparison.refreshReviews.bind(comparison);
        comparison.refreshReviews = async () => {};
        comparison.fingerprinter.fingerprint = async (...args) => {
            const result = await original(...args);
            if (!injected && args[0].dstAbsPath === changing) {
                injected = true;
                const token = comparison.reviewToken(changing);
                await fs.writeFile(changing, 'changed during hashing\n');
                await eventually(() => comparison.reviewToken(changing) !== token);
            }
            return result;
        };
        try {
            await provider.handleChangeCheckboxState({ items: [[folder, vscode.TreeItemCheckboxState.Checked]] });
            assert.equal(injected, true);
            assert.equal(checked(stableNode), true);
            assert.equal(checked(changingNode), false);
            assert.equal(checked(folder), false);
            assert.deepEqual(provider.reviewStore.get(comparison.keyForReview(changingNode)), previous);
        } finally {
            comparison.fingerprinter.fingerprint = original;
            comparison.refreshReviews = refreshReviews;
        }
    });

    it('retains the approved hash when an agent edits during fingerprint calculation', async () => {
        const node = await find(reviewPath);
        await mark(node);
        const approved = provider.reviewStore.get(comparison.keyForReview(node)).fingerprint;
        const original = comparison.fingerprinter.fingerprint.bind(comparison.fingerprinter);
        let injected = false;
        comparison.fingerprinter.fingerprint = async (...args) => {
            const token = comparison.reviewToken(reviewPath);
            const result = await original(...args);
            if (!injected && args[0].dstAbsPath === reviewPath) {
                injected = true;
                await fs.writeFile(reviewPath, 'agent edit during review\n');
                await eventually(() => comparison.reviewToken(reviewPath) !== token);
            }
            return result;
        };
        try {
            await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] });
            assert.equal(injected, true);
            assert.equal(checked(node), false);
            assert.equal(provider.reviewStore.get(comparison.keyForReview(node)).fingerprint, approved);
        } finally { comparison.fingerprinter.fingerprint = original; }
    });

    it('reveals the selected local path and rechecks existence before delegating', async () => {
        const node = await find(reviewPath);
        // The preceding concurrency test deliberately leaves this file modified
        // since review. Establish this test's own approved state before asserting
        // the plain local-file context, regardless of background refresh timing.
        await mark(node);
        assert.equal(checked(node), true);
        assert.equal(provider.getTreeItem(node).contextValue, 'file-local');
        const original = vscode.commands.executeCommand;
        const calls = [];
        try {
            vscode.commands.executeCommand = async (name, ...args) => {
                if (name === 'revealFileInOS' || name === 'gitTreeCompare.focus') { calls.push([name, ...args]); return; }
                return original(name, ...args);
            };
            await provider.openContainingFolder(node);
            assert.equal(calls[0][0], 'gitTreeCompare.focus');
            assert.equal(calls[1][0], 'revealFileInOS');
            assert.equal(calls[1][1].fsPath, reviewPath);
            const saved = await fs.readFile(reviewPath);
            try {
                await fs.unlink(reviewPath);
                await provider.openContainingFolder(node);
                assert.equal(calls.length, 2, 'A removed file must not launch the file manager');
            } finally { await fs.writeFile(reviewPath, saved); }
        } finally { vscode.commands.executeCommand = original; }
    });

    it('reveals local folders and rejects folders removed after the menu opened', async () => {
        const folderPath = path.join(root, 'generated');
        const moved = path.join(root, 'generated-moved');
        const folder = await find(folderPath);
        assert.equal(provider.getTreeItem(folder).contextValue, 'folder-local');
        const original = vscode.commands.executeCommand;
        const calls = [];
        try {
            vscode.commands.executeCommand = async (name, ...args) => {
                if (name === 'revealFileInOS' || name === 'gitTreeCompare.focus') { calls.push([name, ...args]); return; }
                return original(name, ...args);
            };
            await provider.openContainingFolder(folder);
            assert.equal(calls[0][0], 'gitTreeCompare.focus');
            assert.equal(calls[1][0], 'revealFileInOS');
            assert.equal(calls[1][1].fsPath, folderPath, 'Reveal the selected folder in its parent');
            await fs.rename(folderPath, moved);
            try {
                await provider.openContainingFolder(folder);
                assert.equal(calls.length, 2, 'A missing folder must not launch the file manager');
                await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
                assert.equal(provider.getTreeItem(folder).contextValue, 'folder');
            } finally { await fs.rename(moved, folderPath); }
        } finally {
            vscode.commands.executeCommand = original;
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        }
    });

    it('records progress in VS Code extension storage', async () => {
        const file = path.join(root, 'review-restart.txt');
        await fs.writeFile(file, 'survives an actual editor restart\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const node = await find(file);
        await mark(node);
        assert.ok(provider.reviewStore.get(comparison.keyForReview(node)).fingerprint);
    });

    it('highlights re-review and opens the saved commit against current contents, then advances approval', async () => {
        const file = path.join(root, 'incremental-review.txt');
        await fs.writeFile(file, 'approved commit\n');
        git('add', '--', file); git('commit', '-m', 'Review baseline');
        const baseline = git('rev-parse', 'HEAD');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const node = await find(file);
        await mark(node);
        const key = comparison.keyForReview(node);
        assert.equal(provider.reviewStore.get(key).commit, baseline);
        await fs.writeFile(file, 'agent follow-up\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await eventually(() => provider.getTreeItem(node).resourceUri?.fragment === 'review-changed');
        assert.equal(checked(node), false);
        assert.equal(provider.getTreeItem(node).resourceUri.fragment, 'review-changed');
        assert.equal(provider.getTreeItem(node).contextValue, 'file-local-review-changed');
        await vscode.commands.executeCommand('gitTreeCompare.openChangesSinceReview', node);
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
        assert.ok(tab.input instanceof vscode.TabInputTextDiff);
        assert.match(tab.label, /Last reviewed commit/);
        assert.equal(JSON.parse(tab.input.original.query).ref, baseline);
        assert.equal((await vscode.workspace.openTextDocument(tab.input.original)).getText(), 'approved commit\n');
        assert.equal((await vscode.workspace.openTextDocument(tab.input.modified)).getText(), 'agent follow-up\n');
        git('add', '--', file); git('commit', '-m', 'Agent follow-up');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await mark(node);
        assert.equal(provider.reviewStore.get(key).commit, git('rev-parse', 'HEAD'));
        assert.equal(checked(node), true);
        assert.notEqual(provider.getTreeItem(node).resourceUri?.fragment, 'review-changed');
        assert.equal(provider.getTreeItem(node).contextValue, 'file-local');
        await mark(node, vscode.TreeItemCheckboxState.Unchecked);
        assert.equal(provider.reviewStore.get(key).commit, undefined);
        assert.notEqual(provider.getTreeItem(node).resourceUri?.fragment, 'review-changed');
    });

    it('handles added and deleted files, historical filters, and unavailable baselines without substituting HEAD', async () => {
        const file = path.join(root, 'incremental-review.txt');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const node = await find(file);
        await mark(node);
        const record = provider.reviewStore.get(comparison.keyForReview(node));
        await fs.unlink(file);
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await provider.openChangesSinceReview(await find(file));
        let input = vscode.window.tabGroups.activeTabGroup.activeTab.input;
        assert.ok(input instanceof vscode.TabInputTextDiff);
        assert.equal((await vscode.workspace.openTextDocument(input.original)).getText(), 'agent follow-up\n');
        assert.equal((await vscode.workspace.openTextDocument(input.modified)).getText(), '');
        await fs.writeFile(file, 'agent follow-up\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');

        const untracked = path.join(root, 'review-restart.txt');
        const added = await find(untracked);
        await mark(added);
        await fs.writeFile(untracked, 'more edits to an uncommitted addition\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await provider.openChangesSinceReview(await find(untracked));
        input = vscode.window.tabGroups.activeTabGroup.activeTab.input;
        assert.equal((await vscode.workspace.openTextDocument(input.original)).getText(), '');
        assert.equal((await vscode.workspace.openTextDocument(input.modified)).getText(), 'more edits to an uncommitted addition\n');

        const historical = git('rev-parse', 'HEAD~1');
        await provider.setCommitFilter({ kind: 'range', leftRef: git('rev-parse', 'origin/main'), rightRef: historical });
        const filtered = await find(file);
        await mark(filtered);
        assert.equal(provider.reviewStore.get(comparison.keyForReview(filtered)).commit, historical);
        await provider.openChangesSinceReview(filtered);
        input = vscode.window.tabGroups.activeTabGroup.activeTab.input;
        assert.equal(JSON.parse(input.modified.query).ref, historical);
        await provider.setCommitFilter({ kind: 'all' });

        const originalWarning = vscode.window.showWarningMessage;
        const originalCommand = vscode.commands.executeCommand;
        let warning, opened = false;
        try {
            await provider.reviewStore.setMany([{ key: comparison.keyForReview(node), fingerprint: record.fingerprint, contentOnly: record.contentOnly, commit: 'f'.repeat(40) }]);
            vscode.window.showWarningMessage = async message => { warning = message; };
            vscode.commands.executeCommand = async (command, ...args) => {
                if (command === 'vscode.diff') { opened = true; return; }
                return originalCommand(command, ...args);
            };
            await provider.openChangesSinceReview(node);
            assert.match(warning, /unavailable/);
            assert.equal(opened, false);
        } finally {
            vscode.window.showWarningMessage = originalWarning;
            vscode.commands.executeCommand = originalCommand;
            await provider.reviewStore.setMany([{ key: comparison.keyForReview(node), fingerprint: record.fingerprint, contentOnly: record.contentOnly, commit: record.commit }]);
        }
    });

    it('keeps locally reviewed files visible when an edit completely reverts the PR change', async () => {
        const file = path.join(root, 'other.txt');
        await fs.writeFile(file, 'review this change\n');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        await mark(await find(file));
        assert.deepEqual(provider.reviewStore.paths()[comparison.keyForReview(await find(file))], { source: 'other.txt', destination: 'other.txt' });
        await fs.writeFile(file, 'keep me\n');
        assert.equal(git('diff', 'origin/main', '--', file), '');
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        const reverted = await find(file);
        assert.ok(reverted, 'A complete revert still needs review');
        await eventually(() => provider.getTreeItem(reverted).resourceUri?.fragment === 'review-changed');
        assert.equal(provider.getTreeItem(reverted).resourceUri.fragment, 'review-changed');
        await mark(reverted);
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        assert.equal(await find(file), undefined, 'An approved revert can leave the tree');
    });
});

describe('Orca inline review comments', () => {
    let comments;
    const control = path.join(process.env.GTC_TEST_RESULTS, 'orca-control.json');
    const calls = async () => (await fs.readFile(path.join(process.env.GTC_TEST_RESULTS, 'orca-calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    before(async () => {
        ({ orcaComments: comments } = await vscode.extensions.getExtension('bentefay.git-tree-compare').activate());
    });
    afterEach(async () => { await fs.writeFile(control, '{}'); });

    it('allows multiline feedback on unchanged files and sends the range to the selected worktree agent', async () => {
        const file = path.join(root, 'orca-unchanged.txt');
        await fs.writeFile(file, 'one\ntwo\nthree\nfour\n');
        git('add', file); git('commit', '-m', 'Unchanged Orca review fixture');
        const document = await vscode.workspace.openTextDocument(file);
        const ranges = await comments.controller.commentingRangeProvider.provideCommentingRanges(document);
        assert.equal(ranges[0].start.line, 0);
        assert.equal(ranges[0].end.line, 4);
        const editor = await vscode.window.showTextDocument(document);
        editor.selection = new vscode.Selection(1, 0, 2, 5);
        const thread = await vscode.commands.executeCommand('gitTreeCompare.orca.addComment');
        assert.equal(thread.range.start.line, 1); assert.equal(thread.range.end.line, 2);
        await vscode.commands.executeCommand('gitTreeCompare.orca.send', { thread, text: 'Simplify these two lines' });
        assert.equal(thread.contextValue, 'sent');
        const send = (await calls()).filter(a => a[1] === 'send').at(-1);
        const prompt = send[send.indexOf('--text') + 1];
        const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
        assert.equal(payload.worktree, root); assert.deepEqual(payload.lines, [2, 3]);
        assert.equal(payload.code, 'two\nthree'); assert.equal(payload.feedback, 'Simplify these two lines');
        assert.equal(send[send.indexOf('--terminal') + 1], 'selected-agent');
        assert.equal((await calls()).at(-1)[1], 'switch');
        await vscode.commands.executeCommand('gitTreeCompare.orca.delete', thread);
    });

    it('captures deleted Git revision content and keeps failed notes editable', async () => {
        const api = vscode.extensions.getExtension('vscode.git').exports.getAPI(1);
        const uri = api.toGitUri(vscode.Uri.file(path.join(root, 'orca-unchanged.txt')), git('rev-parse', 'HEAD'));
        await fs.unlink(path.join(root, 'orca-unchanged.txt'));
        const document = await vscode.workspace.openTextDocument(uri);
        assert.ok(await comments.controller.commentingRangeProvider.provideCommentingRanges(document));
        const thread = comments.controller.createCommentThread(uri, new vscode.Range(0, 0, 1, 0), []);
        await fs.writeFile(control, JSON.stringify({ mode: 'no-agent' }));
        await vscode.commands.executeCommand('gitTreeCompare.orca.send', { thread, text: 'Keep my failed note' });
        assert.equal(thread.contextValue, 'draft');
        assert.equal(thread.comments[0].body, 'Keep my failed note');
        assert.equal(thread.comments[0].mode, vscode.CommentMode.Editing);
        await fs.writeFile(control, '{}');
        await vscode.commands.executeCommand('gitTreeCompare.orca.sendDraft', thread.comments[0]);
        assert.equal(thread.contextValue, 'sent');
        const send = (await calls()).filter(a => a[1] === 'send').at(-1);
        assert.match(send[send.indexOf('--text') + 1], /Git revision [a-f0-9]{40}/);
        await fs.writeFile(path.join(root, 'orca-unchanged.txt'), 'one\ntwo\nthree\nfour\n');
        await vscode.commands.executeCommand('gitTreeCompare.orca.delete', thread);
    });

    it('routes a file from a linked worktree to that checkout rather than the workspace main repository', async () => {
        const linked = path.join(process.env.GTC_TEST_RESULTS, 'linked-review');
        git('worktree', 'add', '--detach', linked, 'HEAD');
        const uri = vscode.Uri.file(path.join(linked, 'orca-unchanged.txt'));
        const thread = comments.controller.createCommentThread(uri, new vscode.Range(0, 0, 0, 0), []);
        await vscode.commands.executeCommand('gitTreeCompare.orca.send', { thread, text: 'Feedback for this linked worktree' });
        assert.equal(thread.contextValue, 'sent');
        const send = (await calls()).filter(a => a[1] === 'send').at(-1);
        const prompt = send[send.indexOf('--text') + 1];
        const payload = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
        assert.equal(payload.worktree, linked);
        await vscode.commands.executeCommand('gitTreeCompare.orca.delete', thread);
    });

    it('keeps an uncertain note without allowing a duplicate submission', async () => {
        const uri = vscode.Uri.file(path.join(root, 'orca-unchanged.txt'));
        const thread = comments.controller.createCommentThread(uri, new vscode.Range(0, 0, 0, 0), []);
        await fs.writeFile(control, JSON.stringify({ mode: 'uncertain' }));
        await vscode.commands.executeCommand('gitTreeCompare.orca.send', { thread, text: 'Possibly delivered' });
        assert.equal(thread.contextValue, 'uncertain');
        const count = (await calls()).filter(a => a[1] === 'send').length;
        await vscode.commands.executeCommand('gitTreeCompare.orca.send', { thread, text: 'Possibly delivered' });
        assert.equal((await calls()).filter(a => a[1] === 'send').length, count);
        assert.equal(thread.comments[0].body, 'Possibly delivered');
        await vscode.commands.executeCommand('gitTreeCompare.orca.delete', thread);
    });
});

describe('Review base navigation', () => {
    let provider, comparison;
    const file = path.join(root, 'navigation-review.txt');
    async function find(absolute, parent) {
        for (const node of await provider.getChildren(parent)) {
            if (node.dstAbsPath === absolute) return node;
            if (provider.getTreeItem(node).collapsibleState !== vscode.TreeItemCollapsibleState.None) {
                const child = await find(absolute, node); if (child) return child;
            }
        }
    }
    before(async () => {
        ({ provider } = await vscode.extensions.getExtension('bentefay.git-tree-compare').activate());
        await vscode.commands.executeCommand('gitTreeCompare.bases.reset');
        comparison = provider.activeComparison;
    });
    after(async () => { await provider.resetReviewBase(); });

    it('keeps approvals and checkpoint history while selecting exact bases and switching branches', async () => {
        const originalBranch = git('branch', '--show-current');
        const initialHead = git('rev-parse', 'HEAD');
        const makeCommit = async text => {
            await fs.writeFile(file, text);
            git('add', '--', 'navigation-review.txt'); git('commit', '-m', text.trim());
            await provider.gitApi.getRepository(vscode.Uri.file(root)).status();
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            return git('rev-parse', 'HEAD');
        };
        const approve = async () => {
            const node = await find(file); assert.ok(node);
            await eventually(async () => {
                await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] });
                return provider.getTreeItem(node).checkboxState === vscode.TreeItemCheckboxState.Checked;
            });
            await provider.reviewHistory.flush();
            return node;
        };
        const first = await makeCommit('first review\n');
        await approve();
        const second = await makeCommit('second review\n');
        const node = await approve();
        const scope = comparison.reviewHistoryScope();
        const approved = provider.reviewStore.get(comparison.keyForReview(node));
        assert.equal(approved.contentOnly, true);
        const history = await provider.reviewHistory.list(scope);
        assert.ok(history.some(r => r.commit === first));
        assert.ok(history.some(r => r.commit === second));
        let context = provider.getReviewNavigationContext();
        const page = await provider.loadReviewPage(context, 'bases', 0);
        const candidates = page.nodes.flatMap(n => n.children || []).filter(n => n.candidate);
        assert.ok(candidates.some(n => n.label === 'origin/main'));
        assert.ok(candidates.some(n => n.label === 'main'));
        const checkpoint = candidates.find(n => n.candidate.commit === first);
        assert.ok(checkpoint);
        await provider.chooseReviewBase(provider.getReviewNavigationContext(), checkpoint.candidate);
        assert.equal(comparison.getDiffEndpoints().leftRef, first);
        const visible = await find(file);
        const fpContext = await comparison.fingerprintContext();
        const actualHash = await comparison.fingerprinter.fingerprint(visible, fpContext.left, fpContext.right, fpContext.fileMode, true);
        assert.equal(actualHash, approved.fingerprint, 'The current content hash must match the saved approval');
        await eventually(() => provider.getTreeItem(visible).checkboxState === vscode.TreeItemCheckboxState.Checked);
        assert.equal(provider.getTreeItem(visible).checkboxState, vscode.TreeItemCheckboxState.Checked,
            'A different left side must not invalidate unchanged approved contents');
        assert.equal(provider.reviewStore.get(comparison.keyForReview(node)).fingerprint, approved.fingerprint);
        const timeline = await provider.loadReviewPage(provider.getReviewNavigationContext(), 'commits', 0);
        assert.ok(timeline.nodes.some(n => n.candidate?.commit === first), 'The selected base stays in the full PR timeline');
        assert.ok(timeline.nodes.some(n => n.candidate?.commit === second));
        assert.ok(timeline.nodes.some(n => n.candidate?.commit === initialHead));
        const savedKey = comparison.selectionStorageKey();
        assert.equal(comparison.savedSelections.get(savedKey).commit, first);
        const stale = provider.getReviewNavigationContext();
        const originalGet = provider.globalState.get.bind(provider.globalState);
        provider.globalState.get = (key, ...args) => key === savedKey ? undefined : originalGet(key, ...args);
        try {
        git('switch', '-c', 'navigation-other-branch');
        await provider.gitApi.getRepository(vscode.Uri.file(root)).status();
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        assert.equal(comparison.selectedBase, undefined);
        assert.deepEqual(await provider.reviewHistory.list(comparison.reviewHistoryScope()), []);
        await provider.chooseReviewBase(stale, checkpoint.candidate);
        assert.equal(comparison.selectedBase, undefined, 'A node from another branch must not change the base');
        git('switch', originalBranch);
        await provider.gitApi.getRepository(vscode.Uri.file(root)).status();
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        assert.equal(comparison.selectedBase.commit, first, 'A delayed older Memento echo must not erase the explicit base');
        } finally { provider.globalState.get = originalGet; }
        await eventually(async () => provider.getTreeItem(await find(file)).checkboxState === vscode.TreeItemCheckboxState.Checked);
        await provider.reviewHistory.record(scope, [{ key: comparison.keyForReview(node), commit: 'f'.repeat(40), reviewedAt: Date.now() }]);
        const missing = (await provider.loadReviewPage(provider.getReviewNavigationContext(), 'bases', 0)).nodes[0].children
            .find(n => n.candidate?.commit === 'f'.repeat(40));
        assert.equal(missing.candidate.available, false);
        await provider.chooseReviewBase(provider.getReviewNavigationContext(), missing.candidate);
        assert.equal(comparison.selectedBase.commit, first, 'Unavailable history cannot silently select a different base');
        assert.ok((await provider.reviewHistory.list(scope)).some(r => r.commit === first));
    });

    it('can approve a file while navigation metadata is still loading', async () => {
        const original = comparison.navigation.bases.bind(comparison.navigation);
        let release, entered = false, finished = false;
        const gate = new Promise(resolve => { release = resolve; });
        comparison.navigation.bases = async (...args) => { entered = true; await gate; return original(...args); };
        const loading = provider.loadReviewPage(provider.getReviewNavigationContext(), 'bases', 0).then(() => { finished = true; });
        let timeout;
        try {
            await eventually(() => entered);
            const node = await find(file);
            await Promise.race([
                provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] }),
                new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Approval waited for navigation metadata')), 3000); }),
            ]);
            assert.equal(provider.getTreeItem(node).checkboxState, vscode.TreeItemCheckboxState.Checked);
            assert.equal(finished, false);
        } finally {
            clearTimeout(timeout); release(); await loading; comparison.navigation.bases = original;
        }
    });

    it('keeps the base picker usable when a restored pinned commit is unavailable', async () => {
        const originalError = vscode.window.showErrorMessage;
        const warnings = [];
        vscode.window.showErrorMessage = async message => { warnings.push(message); return undefined; };
        try {
            await comparison.saveSelectedBase({ commit: 'f'.repeat(40), label: 'Old review' });
            comparison.selectionScope = '';
            await comparison.updateRefs(comparison.baseRef);
            await comparison.updateDiff(false);
            assert.equal(comparison.selectedBase.commit, 'f'.repeat(40));
            assert.equal(comparison.reviewFiles().length, 0, 'Never substitute another comparison');
            assert.ok(warnings.some(message => message.includes('Reset Comparison Base')));
            const page = await provider.loadReviewPage(provider.getReviewNavigationContext(), 'bases', 0);
            assert.ok(page.nodes.some(n => n.id === 'branch-bases'));
            await provider.resetReviewBase();
            assert.equal(comparison.selectedBase, undefined);
            assert.ok(comparison.reviewFiles().length > 0);
        } finally { vscode.window.showErrorMessage = originalError; }
    });

    it('does no pane work while collapsed, coalesces loads, and ignores stale async results', async () => {
        const { ReviewTreeProvider } = require('../../out/reviewViews');
        const events = Array.from({ length: 4 }, () => new vscode.EventEmitter());
        let context = { key: 'first', repoRoot: root, scope: 'branch-one', head: 'a'.repeat(40), target: 'origin/main', branch: 'one' };
        let calls = 0, release;
        const gate = new Promise(resolve => { release = resolve; });
        const host = {
            onDidChangeComparison: events[0].event, onDidChangeRepository: events[1].event, onDidChangeReviewHistory: events[2].event,
            getReviewNavigationContext: () => context,
            invalidateReviewNavigationCache() {},
            async loadReviewPage(snapshot) { calls++; if (calls === 1) await gate; return { nodes: [{ id: snapshot.key, label: snapshot.key }] }; },
            async chooseReviewBase() {},
        };
        const view = { visible: false, onDidChangeVisibility: events[3].event };
        const pane = new ReviewTreeProvider(host, 'bases', { appendLine() {} }); pane.init(view);
        try {
            for (const event of events.slice(0, 3)) event.fire();
            assert.deepEqual(await pane.getChildren(), []);
            assert.equal(calls, 0);
            view.visible = true;
            const a = pane.refresh(), b = pane.refresh();
            assert.equal(calls, 1);
            let heartbeat = false; await new Promise(resolve => setImmediate(() => { heartbeat = true; resolve(); }));
            assert.equal(heartbeat, true, 'A slow Git query must not block the event loop');
            context = { ...context, key: 'second', scope: 'branch-two' };
            release(); await Promise.all([a, b]);
            const children = await pane.getChildren();
            assert.deepEqual(children.map(n => n.id), ['second']);
            const count = calls;
            await pane.getChildren();
            assert.equal(calls, count, 'Unchanged reads use cached rows');
            view.visible = false; context = { ...context, key: 'third' }; events[1].fire();
            await pane.refresh(); assert.equal(calls, count);
        } finally { release(); pane.dispose(); events.forEach(event => event.dispose()); }
    });
});

describe('Automatic bases and clearing review state', () => {
    let provider, enrichment, comparison;
    before(async () => {
        ({ provider, enrichment } = await vscode.extensions.getExtension('bentefay.git-tree-compare').activate());
        await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        comparison = provider.activeComparison;
    });
    async function find(file) {
        async function visit(parent) {
            for (const node of await provider.getChildren(parent)) {
                if (node.dstAbsPath === file) return node;
                if (provider.getTreeItem(node).collapsibleState !== vscode.TreeItemCollapsibleState.None) {
                    const found = await visit(node); if (found) return found;
                }
            }
        }
        return visit();
    }
    async function approve(node) {
        await eventually(async () => {
            await provider.handleChangeCheckboxState({ items: [[node, vscode.TreeItemCheckboxState.Checked]] });
            return provider.getTreeItem(node).checkboxState === vscode.TreeItemCheckboxState.Checked;
        });
    }
    it('follows the merge-base, names an identical origin/main, and preserves explicit full comparisons', async () => {
        const original = git('rev-parse', 'origin/main');
        const config = vscode.workspace.getConfiguration('gitTreeCompare');
        const oldMode = config.get('diffMode');
        const index = path.join(process.env.GTC_TEST_RESULTS, 'upstream-index');
        const indexGit = (...args) => execFileSync('git', args, { cwd: root, env: { ...process.env, GIT_INDEX_FILE: index }, encoding: 'utf8' }).trim();
        try {
            // Exercise migration from the Full Diff setting shown in the reported menu.
            await config.update('diffMode', 'full', vscode.ConfigurationTarget.Workspace);
            await eventually(() => provider.fullDiff === true);
            await provider.resetReviewBase();
            assert.equal(comparison.displayBase, 'origin/main');
            assert.equal(comparison.getDiffEndpoints().leftRef, original);
            const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: 'upstream only\n', encoding: 'utf8' }).trim();
            indexGit('read-tree', original);
            indexGit('update-index', '--add', '--cacheinfo', `100644,${blob},upstream-only.txt`);
            const tree = indexGit('write-tree');
            const advanced = git('commit-tree', tree, '-p', original, '-m', 'Advance main separately');
            git('update-ref', 'refs/remotes/origin/main', advanced);
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            assert.equal(comparison.getDiffEndpoints().leftRef, original);
            assert.equal(comparison.displayBase, `Merge-base · ${original.slice(0, 8)}`);
            assert.equal(comparison.reviewFiles().some(file => file.dstAbsPath.endsWith('/upstream-only.txt')), false);
            await provider.switchToFullDiff();
            assert.equal(comparison.getDiffEndpoints().leftRef, advanced);
            assert.equal(comparison.automaticBase, false);
            assert.equal(comparison.reviewFiles().some(file => file.dstAbsPath.endsWith('/upstream-only.txt')), true);
            await comparison.updateRefs();
            assert.equal(comparison.getDiffEndpoints().leftRef, advanced, 'Explicit base survives a refresh');
            await provider.resetReviewBase();
            assert.equal(comparison.getDiffEndpoints().leftRef, original);
            git('update-ref', 'refs/remotes/origin/main', git('rev-parse', 'HEAD'));
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            assert.equal(comparison.displayBase, 'origin/main');
            assert.equal(comparison.getDiffEndpoints().leftRef, git('rev-parse', 'HEAD'));
        } finally {
            git('update-ref', 'refs/remotes/origin/main', original);
            await config.update('diffMode', oldMode, vscode.ConfigurationTarget.Workspace);
            await provider.resetReviewBase();
        }
    });

    it('clears repository progress across branches, enrichment and diff selections without altering Git or unsaved buffers', async () => {
        const core = require('../../shared/enrichment.cjs');
        const file = path.join(root, 'example.txt');
        const before = await fs.readFile(file);
        const branch = git('branch', '--show-current');
        const otherBranch = 'reset-progress-other';
        const originalWarning = vscode.window.showWarningMessage;
        let warning;
        try {
            await fs.writeFile(file, 'review this reset regression\n');
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            let node = await find(file); await approve(node);
            const scope = comparison.reviewResetScope(), currentKey = comparison.keyForReview(node);
            git('checkout', '-b', otherBranch);
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            node = await find(file); await approve(node);
            const otherKey = comparison.keyForReview(node);
            const otherHistory = comparison.reviewHistoryScope();
            await comparison.saveSelectedBase({ commit: git('rev-parse', 'origin/main'), label: 'Old pinned base' });
            git('checkout', branch);
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            node = await find(file);
            comparison.selectedBase = { commit: git('rev-parse', 'origin/main'), label: 'Pinned before reset' };
            await comparison.saveSelectedBase(comparison.selectedBase);
            comparison.searchFilter = 'example';
            provider.setHideCheckedFiles(true);
            await enrichment.refresh();
            const snapshot = await core.context(root, provider.getEnrichmentComparisons().find(c => c.root === root).selection);
            const data = { version: 1, snapshotId: snapshot.id, producer: 'Reset fixture', summary: 'Review before clearing.',
                files: [{ path: 'example.txt', priority: 'important', kind: 'behaviour', reason: 'Read this.', annotations: [] }],
                guide: [{ path: 'example.txt', title: 'Review it', description: 'Inspect this change.' }] };
            const output = path.join(process.env.GTC_TEST_RESULTS, 'reset-enrichment.json');
            await fs.writeFile(output, JSON.stringify(data)); await enrichment.importFile(root, output);
            await eventually(() => enrichment.getState(root)?.data?.snapshotId === snapshot.id);
            await provider.openChanges(node);
            const document = await vscode.workspace.openTextDocument(path.join(root, 'other.txt'));
            const edit = new vscode.WorkspaceEdit(); edit.insert(document.uri, new vscode.Position(0, 0), 'unsaved reset test\n');
            await vscode.workspace.applyEdit(edit);
            const dirtyText = document.getText();
            const gitState = [git('rev-parse', 'HEAD'), git('status', '--porcelain'), git('diff', '--cached', '--binary')];
            const contents = await fs.readFile(file);
            vscode.window.showWarningMessage = async (message, options) => { warning = options.detail; return undefined; };
            await vscode.commands.executeCommand('gitTreeCompare.clearReviewState');
            assert.ok(provider.reviewStore.get(currentKey, scope)?.fingerprint, 'Cancel must preserve review progress');
            assert.ok(enrichment.getState(root)?.data, 'Cancel must preserve enrichment');
            vscode.window.showWarningMessage = async () => 'Clear State';
            await vscode.commands.executeCommand('gitTreeCompare.clearReviewState');
            assert.match(warning, /Source files.*preserved/);
            assert.equal(provider.reviewStore.get(currentKey, scope), undefined);
            assert.equal(provider.reviewStore.get(otherKey, scope), undefined);
            assert.deepEqual(await provider.reviewHistory.list(otherHistory, provider.reviewStore.resetBefore(scope)), []);
            assert.equal(provider.getTreeItem(await find(file)).checkboxState, vscode.TreeItemCheckboxState.Unchecked);
            await eventually(() => !enrichment.getState(root)?.data);
            assert.deepEqual(enrichment.getChildren(), []);
            const loc = await core.location(root);
            await assert.rejects(fs.access(path.join(loc.directory, 'runs')), /ENOENT/);
            assert.equal(comparison.selectedBase, undefined);
            assert.equal(comparison.commitFilter.kind, 'all');
            assert.equal(comparison.searchFilter, undefined);
            assert.equal(comparison.automaticBase, true);
            assert.equal(document.isDirty, true);
            assert.equal(document.getText(), dirtyText);
            assert.deepEqual(await fs.readFile(file), contents);
            assert.deepEqual([git('rev-parse', 'HEAD'), git('status', '--porcelain'), git('diff', '--cached', '--binary')], gitState);
            assert.equal(vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => !tab.isDirty && tab.input instanceof vscode.TabInputTextDiff), false);
            git('checkout', otherBranch);
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
            assert.equal(comparison.selectedBase, undefined, 'Old branch base must not return after clearing');
            node = await find(file);
            assert.equal(provider.getTreeItem(node).checkboxState, vscode.TreeItemCheckboxState.Unchecked);
            await approve(node);
            assert.ok(provider.reviewStore.get(otherKey, scope)?.commit, 'Fresh approvals work after reset');
            await vscode.window.showTextDocument(document);
            await vscode.commands.executeCommand('workbench.action.files.revert');
        } finally {
            vscode.window.showWarningMessage = originalWarning;
            git('checkout', branch);
            await fs.writeFile(file, before);
            await vscode.commands.executeCommand('gitTreeCompare.refreshAll');
        }
    });
});
