import { Link } from 'react-router';
import type { Tree } from '../tree.ts';

export function NoteNavigation({ tree, id }: { tree: Tree; id: number }) {
    const current = tree.nodes.get(id);
    if (!current || current.parent_id === null) return null;
    const parent = tree.nodes.get(current.parent_id);
    const siblings = (tree.children.get(current.parent_id) ?? []).filter(node => node.kind === 'note')
        .sort((a, b) => (a.reading_position ?? Infinity) - (b.reading_position ?? Infinity));
    const i = siblings.findIndex(node => node.id === id);
    const links = [
        { node: parent?.kind === 'note' ? parent : undefined, label: 'Back to' },
        { node: siblings[i - 1], label: 'Previous:' },
        { node: siblings[i + 1], label: 'Next:' },
    ].flatMap(({ node, label }) => node ? [<Link key={node.id} to={{ search: '?file=' + node.id }}
        className="min-w-0 break-words py-1 hover:text-foreground hover:underline focus-visible:underline">{label} {node.name}</Link>] : []);
    return links.length ? <nav aria-label="Note navigation" className="docs-ui mb-6 flex flex-wrap items-baseline gap-x-4 text-muted-foreground print:hidden">{links}</nav> : null;
}
