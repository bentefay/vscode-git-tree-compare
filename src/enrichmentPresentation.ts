import type { Annotation, FileInfo, Severity } from '../shared/enrichment.cjs';

/** Numbering belongs to the UI, including for previously published agent titles. */
export function guideTitle(title: string): string {
    return title.replace(/^(?:\s*\d+[.)]\s+)+/, '').trim() || title;
}
export const SEVERITY_ORDER: Severity[] = ['high', 'medium', 'low'];
export const severityName = (severity: Severity) => severity[0].toUpperCase() + severity.slice(1);
export function findings(file: FileInfo): Annotation[] { return file.annotations.filter(note => note.severity); }
export function fileTags(file: FileInfo): string[] {
    const count = findings(file).length;
    return [...(file.priority === 'important' ? ['important'] : file.priority === 'low' ? ['low attention'] : []),
        ...(count ? [count === 1 ? '1 finding' : `${count} findings`] : []), ...file.labels];
}
export interface EnrichmentLabel { description: string; tooltip: string }
export function fileLabel(file: FileInfo, producer: string, fresh: boolean, current: boolean): EnrichmentLabel {
    const tags = fileTags(file);
    // Compact in the tree; the complete classification remains in the tooltip/walkthrough.
    const shown = tags.slice(0, 2);
    const found = findings(file).map(note => `${severityName(note.severity!)} finding: ${note.title}`);
    // An en space adds a small gap within VS Code's native description layout.
    return { description: `\u2002${[...shown, ...(!fresh ? ['stale'] : [])].join(' · ')}`,
        tooltip: `${file.reason}\nLabels: ${tags.join(', ')}${found.length ? `\n${found.join('\n')}` : ''}\n${producer} explanation${fresh ? '' : ' — out of date'}${current ? '' : ' · comparison changed'}. Not a review approval.` };
}
