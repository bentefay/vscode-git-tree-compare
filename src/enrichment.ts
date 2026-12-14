import * as path from 'path';
import { Worker } from 'worker_threads';
import { watch, FSWatcher } from 'fs';
import { comments, commands, window, workspace, ExtensionContext, Disposable, EventEmitter, TreeDataProvider,
    TreeItem, TreeItemCollapsibleState, ThemeIcon, ThemeColor, CommentController, CommentThread, CommentThreadCollapsibleState,
    CommentMode, MarkdownString, Range, OutputChannel, WebviewPanel, ViewColumn, Uri } from 'vscode';
import type { Annotation, LineRange, EnrichmentState, FileDiff, FileInfo, Selection, Snapshot } from '../shared/enrichment.cjs';
import type { Block, Inline } from '../shared/enrichment-markdown.cjs';
import { blocks, inline, resolve } from '../shared/enrichment-markdown.cjs';
import { GitTreeCompareProvider } from './treeProvider';
import { walkthroughHtml, WalkthroughPage } from './enrichmentWalkthrough';
import { fileLabel, guideTitle, severityName, EnrichmentLabel } from './enrichmentPresentation';

const prefix = 'gitTreeCompare.enrichment.';
type Comparison = ReturnType<GitTreeCompareProvider['getEnrichmentComparisons']>[number];
interface Entry { comparison: Comparison; signature: string; revision: number; state?: EnrichmentState; files: Map<string, FileInfo>; fresh: Set<string>; watcher?: FSWatcher; failures: number }
/** Reload failures tolerated, with backoff, before a loaded walkthrough is withdrawn. */
const MAX_LOAD_FAILURES = 3;
/** A guide step, one of its files when `file` is set, or the row that opens the walkthrough. */
interface Step { root: string; index: number; open?: true; file?: string; title: string; description: string; tooltip: string; stale: boolean; publication?: string }
const MAX_PAGE_DIFFS = 400;
/** Plain text for native tooltips: Markdown punctuation is dropped, not interpreted. */
function plain(source: string): string {
    const walk = (tokens: Inline[]): string => tokens.map(t => 'value' in t ? t.value : t.type === 'break' ? ' ' : walk(t.children)).join('');
    const text = (list: Block[]): string => list.map(b => b.type === 'code' ? b.text : b.type === 'list' ? b.items.map(i => `• ${walk(inline(i))}`).join('\n')
        : b.type === 'quote' ? text(b.children) : walk(inline(b.text))).join('\n\n');
    return text(blocks(source));
}

class EnrichmentWorker implements Disposable {
    private worker?: Worker;
    private next = 0;
    private disposed = false;
    private pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    constructor(private readonly filename: string) {}
    call<T>(method: string, ...args: unknown[]): Promise<T> {
        if (this.disposed) { return Promise.reject(new Error('Enrichment is disposed')); }
        if (!this.worker) {
            const worker = this.worker = new Worker(this.filename);
            worker.on('message', message => {
                const request = this.pending.get(message.id);
                this.pending.delete(message.id);
                if (message.error) { request?.reject(new Error(message.error)); } else { request?.resolve(message.result); }
            });
            const failed = (error: Error) => {
                if (this.worker !== worker) { return; }
                for (const request of this.pending.values()) { request.reject(error); }
                this.pending.clear();
                if (this.worker === worker) { this.worker = undefined; }
            };
            worker.on('error', failed);
            worker.on('exit', () => failed(new Error('Enrichment worker stopped')));
        }
        return new Promise<T>((resolve, reject) => {
            const id = ++this.next;
            this.pending.set(id, { resolve, reject });
            this.worker!.postMessage({ id, method, args });
        });
    }
    dispose(): void { this.disposed = true; void this.worker?.terminate(); }
}

/** Cached UI only: Git, file reads, JSON validation and hashing run in the worker. */
export class EnrichmentController implements TreeDataProvider<Step>, Disposable {
    private readonly worker: EnrichmentWorker;
    private readonly entries = new Map<string, Entry>();
    private readonly changed = new EventEmitter<void>();
    readonly onDidChangeTreeData = this.changed.event;
    private readonly subscriptions: Disposable[] = [];
    private readonly controller: CommentController;
    private threads: CommentThread[] = [];
    private readonly pending = new Set<string>();
    private timer?: NodeJS.Timeout;
    private running = false;
    private readonly completed: (() => void)[] = [];
    private disposed = false;
    private readonly clearingRoots = new Set<string>();
    private panel?: WebviewPanel;
    private panelRoot?: string;
    private page?: WalkthroughPage & { key: string; publication?: string };
    private pageRender = 0;
    private progressTimer?: NodeJS.Timeout;
    private readonly diffCache = new Map<string, Promise<FileDiff[]>>();
    private readonly retryTimers = new Set<NodeJS.Timeout>();
    private activeRoot?: string;
    private readonly noteThreads = new Map<string, CommentThread>();
    private requestedNote?: { root: string; file: string; note: Annotation };
    private reconcileTimer?: NodeJS.Timeout;

    constructor(context: ExtensionContext, private readonly host: GitTreeCompareProvider, private readonly output: OutputChannel) {
        this.worker = new EnrichmentWorker(context.asAbsolutePath('shared/enrichment-worker.cjs'));
        this.controller = comments.createCommentController('git-tree-compare-enrichment', 'Review explanations');
        // No commentingRangeProvider: these are read-only notes, not another compose gutter.
        host.enrichmentLabel = (root, file) => this.label(root, file);
        this.subscriptions.push(this.controller, this.changed, this.worker,
            window.createTreeView('gitTreeCompareGuide', { treeDataProvider: this }),
            host.onDidChangeTreeData(() => { this.queueReconcile(); this.queueProgress(); }), host.onDidChangeComparison(() => this.queueReconcile()),
            host.onDidChangeRepository(() => this.queueReconcile()),
            host.onDidChangeEnrichmentFile(event => {
                const entry = this.entries.get(event.root);
                if (!entry || entry.comparison.selection.right !== null || !event.changed) { return; }
                const relative = path.relative(event.root, event.path).split(path.sep).join('/');
                if (entry.comparison.selection.files?.some(file => file.path === relative)) {
                    entry.fresh.delete(relative);
                    if (entry.state) { entry.state = { ...entry.state, current: false, fresh: [...entry.fresh] }; }
                    this.updateUI();
                }
                // Root status events may include checkout/commit changes; the descriptor
                // reconciler detects those. Coalesce actual content events into one read.
                this.schedule(event.root);
            }),
            window.onDidChangeVisibleTextEditors(() => this.renderNotes()),
            workspace.onDidChangeTextDocument(e => { if (e.contentChanges.length || e.document.isDirty) { this.renderNotes(); } }),
            workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('gitTreeCompare.enrichment.showExplanations')) { this.renderNotes(); } }),
        );
        const register = (name: string, callback: (...args: any[]) => unknown) => this.subscriptions.push(commands.registerCommand(prefix + name, async (...args) => {
            try { return await callback(...args); }
            catch (error) { this.report(error); void window.showErrorMessage(`Git Tree Compare: ${String(error instanceof Error ? error.message : error)}`); return undefined; }
        }));
        register('openBrief', () => this.openBrief());
        register('refresh', () => this.refresh());
        register('openStep', (step: Step) => step.open ? this.openBrief() : step.file === undefined
            ? this.openStep(step.root, step.index, step.publication)
            : this.openFile(step.root, step.file, this.entries.get(step.root)?.files.get(step.file)?.annotations.length ? 0 : undefined));
        // Only reachable from links inside this controller's own explanations.
        register('openTarget', (target: { root: string; publication: string; path?: string; range?: LineRange; step?: number }) => {
            const state = this.entries.get(target?.root)?.state;
            if (!state || target.publication !== state.publicationId) { return undefined; }
            if (Number.isSafeInteger(target.step)) { return this.openStep(target.root, target.step! - 1, target.publication); }
            if (!target.path || !state.snapshot?.files.some(file => file.path === target.path)) { return undefined; }
            const r = target.range;
            const range = r && ['before', 'after'].includes(r.side) && Number.isSafeInteger(r.startLine) && Number.isSafeInteger(r.endLine) && r.startLine >= 1 && r.endLine >= r.startLine
                ? { side: r.side, startLine: r.startLine, endLine: r.endLine } : undefined;
            return this.openFile(target.root, target.path, undefined, range);
        });
        register('exportContext', () => this.exportContext());
        register('import', async () => {
            const root = this.requireRoot();
            const files = await window.showOpenDialog({ canSelectMany: false, filters: { 'Enrichment JSON': ['json'] } });
            if (files?.[0]?.scheme === 'file') { await this.importFile(root, files[0].fsPath); }
        });
        register('toggleExplanations', async () => {
            const config = workspace.getConfiguration('gitTreeCompare');
            await config.update('enrichment.showExplanations', !config.get('enrichment.showExplanations', true), true);
        });
        this.reconcile();
    }

    private report(error: unknown): void { this.output.appendLine(`[enrichment] ${error instanceof Error ? error.message : String(error)}`); }
    private requireRoot(): string {
        const root = this.host.enrichmentRepository;
        if (!root || !this.entries.has(root)) { throw new Error('Select a repository and comparison in Git Tree Compare first.'); }
        return root;
    }
    private queueReconcile(): void {
        if (this.disposed || this.reconcileTimer) { return; }
        this.reconcileTimer = setTimeout(() => { this.reconcileTimer = undefined; this.reconcile(); }, 100);
    }
    private reconcile(): void {
        if (this.disposed) { return; }
        let changed = this.activeRoot !== this.host.enrichmentRepository;
        this.activeRoot = this.host.enrichmentRepository;
        const seen = new Set<string>();
        for (const comparison of this.host.getEnrichmentComparisons()) {
            seen.add(comparison.root);
            if (this.clearingRoots.has(comparison.root)) { continue; }
            const signature = JSON.stringify([comparison.head, comparison.branch, comparison.selection]);
            const existing = this.entries.get(comparison.root);
            if (existing?.signature === signature) { continue; }
            changed = true;
            existing?.watcher?.close();
            // A commit moves HEAD without changing which walkthrough applies: keep showing it
            // while it reloads. A different branch or compared base starts empty.
            const keep = existing?.state && existing.comparison.branch === comparison.branch
                && existing.comparison.selection.left === comparison.selection.left && existing.comparison.selection.right === comparison.selection.right;
            const entry: Entry = { comparison, signature, revision: (existing?.revision ?? 0) + 1, failures: 0,
                ...(keep ? { state: existing.state, files: existing.files, fresh: existing.fresh } : { files: new Map(), fresh: new Set() }) };
            this.entries.set(comparison.root, entry);
            this.schedule(comparison.root);
        }
        for (const [root, entry] of this.entries) { if (!seen.has(root)) { entry.watcher?.close(); this.entries.delete(root); changed = true; } }
        if (changed) { this.updateUI(); }
    }
    private schedule(root: string): void {
        if (this.disposed || this.clearingRoots.has(root)) { return; }
        const entry = this.entries.get(root);
        if (entry) { entry.revision++; }
        this.pending.add(root);
        if (!this.timer && !this.running) { this.timer = setTimeout(() => { this.timer = undefined; void this.drain(); }, 300); }
    }
    private async drain(): Promise<void> {
        if (this.running || this.disposed) { return; }
        this.running = true;
        try {
            let changed = false;
            const roots = [...this.pending]; this.pending.clear();
            for (const root of roots) {
                const entry = this.entries.get(root); if (!entry) { continue; }
                const revision = entry.revision;
                try {
                    if (!entry.watcher) {
                        await this.worker.call('saveSelection', root, entry.comparison.selection, entry.comparison.head);
                        if (this.disposed || this.entries.get(root) !== entry) { continue; }
                        // Watch only atomic publication pointers, never the source tree.
                        const directory = path.join(entry.comparison.gitDir, 'git-tree-compare/enrichment/v1/current');
                        entry.watcher = watch(directory, () => this.schedule(root));
                        entry.watcher.on('error', error => { this.report(error); entry.watcher?.close(); entry.watcher = undefined; });
                    }
                    const state = await this.worker.call<EnrichmentState>('load', root, entry.comparison.selection);
                    if (this.disposed || this.entries.get(root) !== entry || entry.revision !== revision) { continue; }
                    const dirty = new Set(workspace.textDocuments.filter(d => d.isDirty && d.uri.scheme === 'file').map(d => path.relative(root, d.uri.fsPath).split(path.sep).join('/')));
                    if (state.fresh.some(file => dirty.has(file))) {
                        state.fresh = state.fresh.filter(file => !dirty.has(file));
                        state.current = false;
                    }
                    entry.failures = 0;
                    const token = (value?: EnrichmentState) => JSON.stringify([value?.publicationId, value?.current, value?.fresh]);
                    if (token(entry.state) === token(state)) { continue; }
                    changed = true;
                    entry.state = state;
                    entry.files = new Map(state.data?.files.map(file => [file.path, file]));
                    entry.fresh = new Set(state.fresh);
                } catch (error) {
                    this.report(error);
                    if (this.entries.get(root) !== entry) { continue; }
                    // Git can be briefly busy, for example holding index.lock during a commit.
                    // Keep the last good walkthrough and retry before withdrawing it.
                    if (entry.state && ++entry.failures < MAX_LOAD_FAILURES) {
                        const timer = setTimeout(() => { this.retryTimers.delete(timer); this.schedule(root); }, 500 * 2 ** entry.failures);
                        this.retryTimers.add(timer);
                    } else {
                        changed ||= Boolean(entry.state); entry.state = undefined; entry.files.clear(); entry.fresh.clear();
                    }
                }
            }
            if (!this.disposed && changed) { this.updateUI(); }
        } finally {
            this.running = false;
            for (const resolve of this.completed.splice(0)) { resolve(); }
            if (this.pending.size && !this.disposed && !this.timer) { this.timer = setTimeout(() => { this.timer = undefined; void this.drain(); }, 300); }
        }
    }
    /** Awaitable refresh used by commands and host integration tests. */
    async refresh(): Promise<void> {
        this.reconcile();
        for (const root of this.entries.keys()) { this.schedule(root); }
        // A command waits for at most the current batch and one fresh pass.
        // Continued agent writes must not make an explicit refresh wait forever.
        if (this.running) { await new Promise<void>(resolve => this.completed.push(resolve)); }
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
        if (!this.disposed) { await this.drain(); }
    }
    async clear(root: string): Promise<void> {
        this.clearingRoots.add(root);
        this.entries.get(root)?.watcher?.close();
        this.entries.delete(root);
        this.pending.delete(root);
        this.requestedNote = undefined;
        if (this.panelRoot === root) { this.panel?.dispose(); }
        this.updateUI();
        try { await this.worker.call('clear', root); }
        finally { this.clearingRoots.delete(root); this.reconcile(); }
    }
    async importFile(root: string, file: string): Promise<void> {
        await this.worker.call('publish', root, file);
        await this.refresh();
    }
    async exportContext(): Promise<Snapshot | undefined> {
        this.reconcile();
        const root = this.requireRoot(), selection: Selection = this.entries.get(root)!.comparison.selection;
        const snapshot = await this.worker.call<Snapshot>('context', root, selection);
        const destination = await window.showSaveDialog({ defaultUri: Uri.file(path.join(root, 'review-context.json')), filters: { JSON: ['json'] } });
        if (destination) { await workspace.fs.writeFile(destination, Buffer.from(JSON.stringify(snapshot, null, 2) + '\n')); }
        return snapshot;
    }
    getState(root: string): EnrichmentState | undefined { return this.entries.get(root)?.state; }
    label(root: string, file: string): EnrichmentLabel | undefined {
        const entry = this.entries.get(root), info = entry?.files.get(file);
        return entry && info ? fileLabel(info, entry.state?.data?.producer ?? 'Agent', entry.fresh.has(file), Boolean(entry.state?.current)) : undefined;
    }
    getChildren(parent?: Step): Step[] {
        const root = parent?.root ?? this.host.enrichmentRepository;
        const entry = root ? this.entries.get(root) : undefined;
        const state = entry?.state, data = state?.data;
        if (!root || !entry || !state || !data) { return []; }
        const publication = state.publicationId;
        if (parent) {
            if (parent.open || parent.file !== undefined || parent.publication !== publication) { return []; }
            return (data.steps[parent.index]?.files ?? []).map(file => {
                const info = entry.files.get(file), slash = file.lastIndexOf('/');
                return { root, index: parent.index, file, title: file.slice(slash + 1), description: file.slice(0, Math.max(slash, 0)),
                    tooltip: `${file}${info ? `\n${info.reason}` : ''}`, stale: !state.current || !entry.fresh.has(file), publication };
            });
        }
        const findings = data.files.reduce((n, file) => n + file.annotations.filter(note => note.severity).length, 0);
        const open: Step = { root, index: -1, open: true, title: 'Open Review Walkthrough', publication, stale: !state.current,
            description: [`${data.steps.length} ${data.steps.length === 1 ? 'step' : 'steps'}`, ...(findings ? [`${findings} ${findings === 1 ? 'finding' : 'findings'}`] : [])].join(' · '),
            tooltip: 'Read the whole walkthrough as one page: purpose, focus, maps and every step with its diff.' };
        return [open, ...data.steps.map((step, index) => ({ root, index, title: guideTitle(step.title), description: `${step.files.length} ${step.files.length === 1 ? 'file' : 'files'}`,
            tooltip: plain(step.body), stale: !state.current, publication }))];
    }
    getTreeItem(step: Step): TreeItem {
        if (step.open) {
            const item = new TreeItem(step.title, TreeItemCollapsibleState.None);
            item.id = `${step.root}:guide:open`;
            item.description = [step.description, step.stale ? 'out of date' : ''].filter(Boolean).join(' · ');
            item.tooltip = step.tooltip;
            item.iconPath = new ThemeIcon('open-preview');
            item.command = { command: prefix + 'openBrief', title: step.title };
            return item;
        }
        const isFile = step.file !== undefined;
        const item = new TreeItem(isFile ? step.title : `${step.index + 1}. ${step.title}`,
            isFile ? TreeItemCollapsibleState.None : TreeItemCollapsibleState.Collapsed);
        item.id = `${step.root}:guide:${step.index}${isFile ? `:file:${step.file}` : ''}`;
        item.description = [step.description, step.stale ? 'out of date' : ''].filter(Boolean).join(' · ');
        item.tooltip = step.tooltip;
        item.iconPath = new ThemeIcon(step.stale ? 'history' : isFile ? 'go-to-file' : 'book',
            step.stale ? new ThemeColor('descriptionForeground') : undefined);
        item.command = { command: prefix + 'openStep', title: isFile ? 'Open review diff' : 'Open the walkthrough at this step', arguments: [step] };
        return item;
    }
    private noteFresh(entry: Entry, file: string, note: LineRange): boolean {
        return entry.fresh.has(file) && (note.scope === 'file' || Boolean(entry.state?.current));
    }
    /** Opens the walkthrough page scrolled to a step. */
    async openStep(root: string, index: number, publication?: string): Promise<void> {
        const state = this.entries.get(root)?.state;
        if (publication !== undefined && publication !== state?.publicationId) { return; }
        if (!state?.data?.steps[index]) { return; }
        await this.openBrief(index + 1, root);
    }
    async openFile(root: string, file: string, annotation?: number, anchor?: LineRange): Promise<void> {
        const entry = this.entries.get(root), info = entry?.files.get(file);
        if (!entry || !(info || entry.state?.snapshot?.files.some(f => f.path === file))) { return; }
        const uris = this.host.enrichmentUris(root, file, entry.comparison.selection);
        if (!uris) { throw new Error('The comparison changed. Refresh enrichment before opening this step.'); }
        const note = annotation === undefined ? undefined : info?.annotations[annotation];
        const target = note ?? anchor;
        const dirty = workspace.textDocuments.some(doc => doc.uri.toString() === uris.after.toString() && doc.isDirty);
        const fresh = target && !dirty && this.noteFresh(entry, file, target);
        this.requestedNote = fresh && note ? { root, file, note } : undefined;
        await this.host.openEnrichmentFile(root, file, fresh ? target.side : undefined,
            fresh ? new Range(target.startLine - 1, 0, target.endLine - 1, 0) : undefined);
        this.renderNotes();
        if (fresh && note) {
            const uri = uris[note.side];
            const thread = this.threads.find(t => t.uri.toString() === uri.toString() && t.range?.start.line === note.startLine - 1);
            if (thread) { thread.collapsibleState = CommentThreadCollapsibleState.Expanded; this.requestedNote = undefined; }
        } else if (target && !fresh) { void window.showInformationMessage('This explanation is out of date. Opened the current diff without its old line anchor.'); }
    }
    private renderNotes(): void {
        const desired = new Set<string>();
        const enabled = !this.disposed && workspace.getConfiguration('gitTreeCompare').get('enrichment.showExplanations', true);
        // Comment inputs are themselves editors. Never use their visibility or dirty
        // state to recreate comments: that produces a create/dispose feedback loop.
        const visible = new Map(window.visibleTextEditors.filter(e => ['file', 'git'].includes(e.document.uri.scheme))
            .map(editor => [editor.document.uri.toString(), editor.document]));
        const dirty = new Set(workspace.textDocuments.filter(d => d.uri.scheme === 'file' && d.isDirty).map(d => d.uri.toString()));
        if (enabled) for (const [root, entry] of this.entries) {
            for (const file of entry.files.values()) {
                if (!file.annotations.length) { continue; }
                const uris = this.host.enrichmentUris(root, file.path, entry.comparison.selection);
                if (!uris || dirty.has(uris.after.toString())) { continue; }
                for (const note of file.annotations) {
                    if (!this.noteFresh(entry, file.path, note)) { continue; }
                    const uri = uris[note.side], doc = visible.get(uri.toString());
                    if (!doc || doc.isDirty || note.endLine > doc.lineCount) { continue; }
                    const producer = entry.state?.data?.producer ?? 'Agent';
                    const key = JSON.stringify([uri.toString(), note, producer, entry.state?.publicationId]);
                    desired.add(key);
                    let thread = this.noteThreads.get(key);
                    if (!thread) {
                        thread = this.controller.createCommentThread(uri, new Range(note.startLine - 1, 0, note.endLine - 1, 0), [{
                            body: this.noteMarkdown(root, entry, note.body), mode: CommentMode.Preview,
                            author: { name: note.severity ? `${producer} · ${severityName(note.severity)} finding` : producer },
                        }]);
                        thread.label = note.severity ? `${severityName(note.severity)}: ${note.title}` : note.title;
                        thread.canReply = false;
                        thread.collapsibleState = CommentThreadCollapsibleState.Collapsed;
                        this.noteThreads.set(key, thread);
                    }
                    const requested = this.requestedNote;
                    if (requested?.root === root && requested.file === file.path && requested.note === note) {
                        thread.collapsibleState = CommentThreadCollapsibleState.Expanded;
                        this.requestedNote = undefined;
                    }
                }
            }
        }
        for (const [key, thread] of this.noteThreads) {
            if (!desired.has(key)) { thread.dispose(); this.noteThreads.delete(key); }
        }
        this.threads = [...this.noteThreads.values()];
    }
    /**
     * Re-serializes agent Markdown through the shared parser, escaping all text. Only
     * links to this publication's files and steps survive, as narrowly trusted commands.
     */
    private noteMarkdown(root: string, entry: Entry, source: string): MarkdownString {
        const state = entry.state!, paths = new Set(state.snapshot?.files.map(f => f.path)), steps = state.data?.steps.length ?? 0;
        const text = (value: string) => value.replace(/[\\`*_{}[\]()#+\-.!<>|~]/g, c => `\\${c}`);
        const ticks = (value: string, min: number) => '`'.repeat(Math.max(min, ...[...value.matchAll(/`+/g)].map(m => m[0].length + 1)));
        const spans = (tokens: Inline[]): string => tokens.map(t => {
            switch (t.type) {
                case 'text': return text(t.value);
                case 'break': return '  \n';
                case 'code': { const fence = ticks(t.value, 1); return `${fence} ${t.value} ${fence}`; }
                case 'strong': return `**${spans(t.children)}**`;
                case 'em': return `*${spans(t.children)}*`;
                case 'link': {
                    const target = resolve(t.target, paths, steps), label = spans(t.children);
                    if (target.kind === 'invalid') { return label; }
                    const args = { root, publication: state.publicationId, ...(target.kind === 'step' ? { step: target.step } : { path: target.path, range: target.range }) };
                    return `[${label}](command:${prefix}openTarget?${encodeURIComponent(JSON.stringify(args))} "${target.kind === 'step' ? `Open step ${target.step}` : 'Open diff'}")`;
                }
            }
        }).join('');
        const serialize = (list: Block[]): string => list.map(block => {
            switch (block.type) {
                case 'paragraph': return spans(inline(block.text));
                case 'heading': return `**${spans(inline(block.text))}**`;
                case 'code': { const fence = ticks(block.text, 3); return `${fence}${/^[\w+-]+$/.test(block.lang) ? block.lang : ''}\n${block.text}\n${fence}`; }
                case 'quote': return serialize(block.children).split('\n').map(line => `> ${line}`).join('\n');
                case 'list': return block.items.map((item, i) => `${block.ordered ? `${block.start + i}.` : '-'} ${spans(inline(item))}`).join('\n');
            }
        }).join('\n\n');
        const markdown = new MarkdownString(serialize(blocks(source)));
        markdown.supportHtml = false;
        markdown.isTrusted = { enabledCommands: [prefix + 'openTarget'] };
        return markdown;
    }
    async openBrief(step?: number, root = this.requireRoot()): Promise<void> {
        this.panelRoot = root;
        if (!this.panel) {
            this.panel = window.createWebviewPanel('gitTreeCompareBrief', 'Review Walkthrough', ViewColumn.Active, { enableScripts: true, enableFindWidget: true, localResourceRoots: [], retainContextWhenHidden: true });
            this.panel.onDidDispose(() => { this.panel = undefined; this.panelRoot = undefined; this.page = undefined; }, null, this.subscriptions);
            this.panel.webview.onDidReceiveMessage(message => this.handlePageMessage(message), null, this.subscriptions);
        }
        this.panel.reveal();
        await this.renderPanel(step);
    }
    private async handlePageMessage(message: any): Promise<void> {
        const root = this.panelRoot, state = root && this.entries.get(root)?.state, page = this.page;
        if (!root || !state || !page || !message || message.publication !== state.publicationId || page.publication !== state.publicationId) { return; }
        const valid = (value: unknown, length: number) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < length;
        try {
            if (message.action === 'target' && valid(message.index, page.targets.length)) {
                const target = page.targets[message.index];
                await this.openFile(root, target.path, undefined, target.range);
            } else if (message.action === 'file' && valid(message.file, page.files.length)) {
                await this.openFile(root, page.files[message.file]);
            } else if (message.action === 'note' && valid(message.file, page.files.length)) {
                const file = page.files[message.file], info = this.entries.get(root)?.files.get(file);
                if (info && valid(message.annotation, info.annotations.length)) { await this.openFile(root, file, message.annotation); }
            } else if (message.action === 'expand' && valid(message.file, page.files.length)) {
                // Rendered by the extension from verified diff rows; the page only inserts it.
                const html = page.expand(message.file, message.full === true);
                if (html !== undefined) { void this.panel?.webview.postMessage({ type: 'fileBody', file: message.file, html }); }
            } else if (message.action === 'line' && valid(message.file, page.files.length) && ['before', 'after'].includes(message.side) && Number.isSafeInteger(message.line) && message.line >= 1) {
                await this.openFile(root, page.files[message.file], undefined, { side: message.side, startLine: message.line, endLine: message.line });
            }
        } catch (error) { this.report(error); }
    }
    /** Verified diff rows for fresh files, cached per publication and freshness. */
    private pageDiffs(root: string, state: EnrichmentState): Promise<FileDiff[]> {
        const data = state.data!, snapshot = state.snapshot!, fresh = new Set(state.fresh);
        const notes = new Map(data.files.map(file => [file.path, file.annotations.map(({ side, startLine, endLine }) => ({ side, startLine, endLine }))]));
        const placed = new Set(data.steps.flatMap(step => step.files));
        const order = [...data.steps.flatMap(step => step.files), ...snapshot.files.map(f => f.path).filter(p => !placed.has(p))];
        const requests = order.filter(path => fresh.has(path)).slice(0, MAX_PAGE_DIFFS).map(path => ({ path, ranges: notes.get(path) ?? [] }));
        const key = JSON.stringify([root, state.publicationId, requests.map(r => r.path)]);
        let pending = this.diffCache.get(key);
        if (!pending) {
            this.diffCache.clear();
            pending = this.worker.call<FileDiff[]>('diffs', root, snapshot.id, requests);
            pending.catch(() => this.diffCache.delete(key));
            this.diffCache.set(key, pending);
        }
        return pending;
    }
    private async renderPanel(step?: number): Promise<void> {
        const panel = this.panel, root = this.panelRoot;
        if (!panel || !root) { return; }
        const render = ++this.pageRender;
        const state = this.entries.get(root)?.state;
        // The same publication only changes freshness: update it in place so the reader keeps
        // their position, open files and expanded diffs. A new publication re-renders.
        const key = JSON.stringify([root, state?.publicationId ?? null]);
        if (this.page?.key === key) {
            if (step !== undefined) { void panel.webview.postMessage({ type: 'reveal', step }); }
            if (state?.data) {
                const fresh = new Set(state.fresh);
                void panel.webview.postMessage({ type: 'freshness', current: state.current, stale: this.page.files.flatMap((file, i) => fresh.has(file) ? [] : [i]) });
            }
            return;
        }
        let diffs: FileDiff[] = [];
        if (state?.data && state.snapshot) {
            try { diffs = await this.pageDiffs(root, state); } catch (error) { this.report(error); }
        }
        if (render !== this.pageRender || this.panel !== panel) { return; }
        const page = walkthroughHtml({ state, diffs: new Map(diffs.map(d => [d.path, d])), reviewed: this.host.enrichmentReviewedFiles(root), step });
        this.page = { ...page, key, publication: state?.publicationId };
        panel.webview.html = page.html;
    }
    private queueProgress(): void {
        if (!this.panel || this.progressTimer) { return; }
        this.progressTimer = setTimeout(() => {
            this.progressTimer = undefined;
            const root = this.panelRoot, page = this.page;
            if (!this.panel || !root || !page) { return; }
            const reviewed = this.host.enrichmentReviewedFiles(root);
            const index = new Map(page.files.map((file, i) => [file, i]));
            void this.panel.webview.postMessage({ type: 'reviewed', files: reviewed?.flatMap(file => index.has(file) ? [index.get(file)!] : []) ?? null });
        }, 200);
    }
    private updateUI(): void {
        this.changed.fire();
        this.host.refreshEnrichmentRows();
        this.renderNotes();
        if (this.panel && this.panelRoot) { void this.renderPanel(); }
    }
    dispose(): void {
        this.disposed = true;
        clearTimeout(this.timer); clearTimeout(this.reconcileTimer); clearTimeout(this.progressTimer);
        for (const timer of this.retryTimers) { clearTimeout(timer); }
        for (const entry of this.entries.values()) { entry.watcher?.close(); }
        for (const thread of this.threads) { thread.dispose(); }
        this.panel?.dispose();
        this.host.enrichmentLabel = undefined;
        Disposable.from(...this.subscriptions).dispose();
    }
}
