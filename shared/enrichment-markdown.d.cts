export type Block = { type: 'paragraph' | 'heading'; text: string } | { type: 'code'; lang: string; text: string }
    | { type: 'quote'; children: Block[] } | { type: 'list'; ordered: boolean; start: number; items: string[] };
export type Inline = { type: 'text' | 'code'; value: string } | { type: 'break' } | { type: 'strong' | 'em'; children: Inline[] }
    | { type: 'link'; target: string; children: Inline[] };
export type Target = { kind: 'step'; step: number } | { kind: 'invalid'; reason: string }
    | { kind: 'file'; path: string; range?: { side: 'before' | 'after'; startLine: number; endLine: number } };
export function blocks(source: string): Block[];
export function inline(source: string, links?: boolean): Inline[];
export function targets(source: string): string[];
export function resolve(target: string, known: ReadonlySet<string>, steps: number): Target;
