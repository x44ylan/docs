// Tree helpers shared by the sidebar, links and the command menu. Paths match
// the server: a note's sub-notes live in a folder named after it.
import type { TreeNode } from './api.ts';
import { childrenByParent } from '../shared/tree.ts';

export type Tree = { nodes: Map<number, TreeNode>; children: Map<number | null, TreeNode[]> };

export function buildTree(list: TreeNode[]): Tree {
    return { nodes: new Map(list.map(node => [node.id, node])), children: childrenByParent(list) };
}

export const fileName = (node: TreeNode) => (node.kind === 'note' ? `${node.name}.md` : node.kind === 'file' && node.ext ? `${node.name}.${node.ext}` : node.name);
export const isImageFile = (name: string) => /\.(png|jpe?g|gif|webp|avif|svg)$/i.test(name);

export function ancestors(tree: Tree, id: number): TreeNode[] {
    const chain: TreeNode[] = [];
    for (let node = tree.nodes.get(id); node; node = node.parent_id ? tree.nodes.get(node.parent_id) : undefined) chain.unshift(node);
    return chain;
}

export function pathOf(tree: Tree, id: number): string {
    const chain = ancestors(tree, id);
    return '/' + chain.map((node, i) => (i < chain.length - 1 ? node.name : fileName(node))).join('/');
}

// Resolve a link in note `fromId` to a node (absolute `/A/B.md` or relative).
export function resolve(tree: Tree, fromId: number, href: string): TreeNode | undefined {
    if (/^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(href)) return;
    let target = href.split('#')[0];
    try { target = decodeURIComponent(target); } catch { /* raw */ }
    // Relative links resolve against the note's folder, as on the server.
    const base = pathOf(tree, fromId).split('/').slice(0, -1).filter(Boolean);
    const parts = target.startsWith('/') ? [] : [...base];
    for (const part of target.split('/')) {
        if (part === '..') parts.pop();
        else if (part && part !== '.') parts.push(part);
    }
    let parent: number | null = null;
    let found: TreeNode | undefined;
    for (const [i, part] of parts.entries()) {
        const last = i === parts.length - 1;
        const siblings: TreeNode[] = tree.children.get(parent) ?? [];
        found = last
            ? siblings.find(node => fileName(node).toLowerCase() === part.toLowerCase())
            : siblings.find(node => node.kind === 'folder' && node.name.toLowerCase() === part.toLowerCase()) ??
              siblings.find(node => node.kind === 'note' && node.name.toLowerCase() === part.toLowerCase());
        if (!found) return;
        parent = found.id;
    }
    return found;
}

export const isInside = (tree: Tree, id: number, ancestorId: number) => ancestors(tree, id).some(node => node.id === ancestorId);
