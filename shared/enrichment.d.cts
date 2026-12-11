export interface Selection { left: string; right: string | null; files?: { path: string; source: string; status?: string }[] }
export interface SnapshotFile { path: string; source: string; status: string; before: Side | null; after: Side | null; fingerprint: string; unsupported?: string }
export interface Side { mode: string; object?: string; hash?: string; lines?: number; unsupported?: string }
export interface Snapshot { version: 1; id: string; repo: string; branch: string; head: string; left: string; right: string | null; files: SnapshotFile[] }
export interface LineRange { side: 'before' | 'after'; startLine: number; endLine: number; scope?: 'file' | 'comparison' }
export type Severity = 'high' | 'medium' | 'low';
export interface Annotation extends LineRange { title: string; body: string; severity?: Severity }
export interface FileInfo { path: string; priority: 'low' | 'normal' | 'important'; labels: string[]; reason: string; annotations: Annotation[] }
export interface ContextCard { title: string; body: string }
export interface MapNode { id: string; label: string; detail?: string; step?: number; path?: string }
export interface MapEdge { from: string; to: string; label?: string }
export interface ReviewMap { kind: 'flow' | 'dependencies' | 'journey'; title: string; nodes: MapNode[]; edges: MapEdge[] }
export interface Step { title: string; body: string; files: string[] }
/** Version 3, the shape every older analysis is normalized to for display. */
export interface Enrichment {
    version: 3; legacy?: 1 | 2; snapshotId: string; producer: string; title: string; summary: string;
    context: ContextCard[]; maps: ReviewMap[]; steps: Step[]; files: FileInfo[]; focus: string[]; evidence: string[]; questions: string[];
}
export interface DiffRow { t: ' ' | '+' | '-'; o?: number; n?: number; s: string }
export interface DiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; header: string; context?: boolean; rows: DiffRow[] }
export type FileDiff = { path: string } & ({ status: 'ok'; hunks: DiffHunk[]; added: number; removed: number; truncated: boolean; beforeLines: number; afterLines: number }
    | { status: 'missing' | 'stale' | 'unsupported' | 'error'; message?: string });
export interface EnrichmentState { publicationId?: string; directory: string; current: boolean; fresh: string[]; data: Enrichment | null; snapshot: Snapshot | null }
export function saveSelection(repo: string, selection: Selection, expectedHead?: string): Promise<void>;
export function context(repo: string, selection?: Selection): Promise<Snapshot>;
export function load(repo: string, selection: Selection): Promise<EnrichmentState>;
export function publish(repo: string, file: string): Promise<{ snapshotId: string; file: string }>;
export function clear(repo: string): Promise<void>;
export function diffs(repo: string, snapshotId: string, requests: { path: string; ranges?: LineRange[] }[]): Promise<FileDiff[]>;
