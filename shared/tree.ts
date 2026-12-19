type Entry = { id: number; parent_id: number | null; name: string; kind: 'folder' | 'note' | 'file' };
const rank = { folder: 0, note: 1, file: 2 };
const names = new Intl.Collator('en', { sensitivity: 'base', numeric: true });

// Use the same natural order for the sidebar and the server's opening note.
export function childrenByParent<T extends Entry>(nodes: T[]) {
    const children = new Map<number | null, T[]>();
    for (const node of nodes) {
        const siblings = children.get(node.parent_id) ?? [];
        siblings.push(node);
        children.set(node.parent_id, siblings);
    }
    for (const siblings of children.values()) {
        siblings.sort((a, b) => rank[a.kind] - rank[b.kind] || names.compare(a.name, b.name) || a.id - b.id);
    }
    return children;
}

export function firstNote(nodes: Entry[]) {
    const children = childrenByParent(nodes);
    const roots = children.get(null) ?? [];
    const first = roots.find(node => node.kind === 'note');
    if (first) return first.id;
    // If every note is in a folder, follow the tree in sidebar order.
    const stack = roots.slice().reverse();
    while (stack.length) {
        const node = stack.pop()!;
        if (node.kind === 'note') return node.id;
        const items = children.get(node.id) ?? [];
        for (let i = items.length - 1; i >= 0; i--) stack.push(items[i]);
    }
    return null;
}
