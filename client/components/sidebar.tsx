// Vault tree: A-Z, folders first, chevrons only where there are children,
// drag and drop to nest, pins at the top. Large vaults are virtualised.
import { IconDots, IconFilePlus, IconFolderPlus, IconPencil, IconPin, IconPinnedOff, IconPlus, IconTrash } from '@tabler/icons-react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useMemo, useRef, useState } from 'react';
import type { TreeNode } from '../api.ts';
import { fileName, isImageFile, isInside, type Tree } from '../tree.ts';
import { cn, IconButton, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, useContextMenu } from '../ui.tsx';
import { TreeEntry } from './tree-entry.tsx';

export type TreeActions = {
    open: (node: TreeNode) => void;
    warm: (node: TreeNode) => void;
    create: (parentId: number | null, kind: 'note' | 'folder') => void;
    rename: (node: TreeNode) => void;
    remove: (node: TreeNode) => void;
    move: (node: TreeNode, parentId: number | null) => void;
    pin: (node: TreeNode, pinned: boolean) => void;
    trash: () => void;
};

// Keep image attachments in the vault tree for link resolution, but out of navigation.
const visible = (node: TreeNode) => node.kind !== 'file' || !isImageFile(fileName(node));

export function Sidebar({ onSearch, tree, pins, selected, main, actions }: { onSearch: () => void; tree: Tree; pins: number[]; selected: number | null; main: number | null; actions: TreeActions }) {
    // The vault's main note starts expanded so its sub-notes are visible.
    const [open, setOpen] = useState<Set<number>>(() => new Set(main ? [main] : []));
    const [drag, setDrag] = useState<{ id: number; over: number | null | 'root' } | null>(null);
    const scroller = useRef<HTMLDivElement>(null);

    // Keep the selected note's ancestors expanded, and show its own sub-notes
    // (until the user collapses it).
    const [closed, setClosed] = useState<Set<number>>(() => new Set());
    const expanded = useMemo(() => {
        const set = new Set(open);
        for (let node = selected ? tree.nodes.get(selected) : undefined; node?.parent_id; node = tree.nodes.get(node.parent_id)) set.add(node.parent_id);
        if (selected && !closed.has(selected)) set.add(selected);
        return set;
    }, [open, closed, selected, tree]);

    const rows = useMemo(() => {
        const out: { node: TreeNode; depth: number }[] = [];
        const walk = (parent: number | null, depth: number) => {
            for (const node of tree.children.get(parent) ?? []) {
                if (!visible(node)) continue;
                out.push({ node, depth });
                if (expanded.has(node.id)) walk(node.id, depth + 1);
            }
        };
        walk(null, 0);
        return out;
    }, [tree, expanded]);

    const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => 36, overscan: 12 });
    const toggle = (id: number) => {
        const opening = !expanded.has(id);
        setOpen(prev => { const next = new Set(prev); if (opening) { next.add(id); } else { next.delete(id); } return next; });
        setClosed(prev => { const next = new Set(prev); if (opening) { next.delete(id); } else { next.add(id); } return next; });
    };
    const pinned = pins.map(id => tree.nodes.get(id)).filter((n): n is TreeNode => !!n && visible(n));
    const canDrop = (target: number | null) => drag && drag.id !== target && (target === null || (!isInside(tree, target, drag.id) && tree.nodes.get(target)?.kind !== 'file'));
    const context = useContextMenu<TreeNode | null>();
    const vaultItems = <>
        <MenuItem onSelect={() => actions.create(null, 'note')}><IconPlus />New note</MenuItem>
        <MenuItem onSelect={() => actions.create(null, 'folder')}><IconFolderPlus />New folder</MenuItem>
        <MenuSeparator />
        <MenuItem onSelect={actions.trash}><IconTrash />Trash</MenuItem>
    </>;
    const nodeItems = (node: TreeNode) => {
        const isPinned = pins.includes(node.id);
        return <>
            {node.kind !== 'file' && <MenuItem onSelect={() => { setOpen(prev => new Set(prev).add(node.id)); actions.create(node.id, 'note'); }}><IconFilePlus />{node.kind === 'note' ? 'New sub-note' : 'New note'}</MenuItem>}
            {node.kind === 'folder' && <MenuItem onSelect={() => actions.create(node.id, 'folder')}><IconFolderPlus />New folder</MenuItem>}
            {node.kind === 'note' && <MenuItem onSelect={() => actions.pin(node, !isPinned)}>{isPinned ? <IconPinnedOff /> : <IconPin />}{isPinned ? 'Unpin' : 'Pin'}</MenuItem>}
            <MenuItem onSelect={() => actions.rename(node)}><IconPencil />Rename</MenuItem>
            <MenuSeparator />
            <MenuItem destructive onSelect={() => actions.remove(node)}><IconTrash />Delete</MenuItem>
        </>;
    };

    return (
        <nav aria-label="Notes" className="docs-ui flex h-full min-h-0 flex-col" onContextMenu={event => context.open(event, null)}>
            {context.render(node => node ? nodeItems(node) : vaultItems)}
            <div className="flex h-16 shrink-0 items-center pr-1 pl-5 text-muted-foreground">
                <button aria-label="Search notes" aria-keyshortcuts="Control+L Meta+L Control+K Meta+K" onClick={onSearch} className="mr-2 h-11 min-w-0 flex-1 text-left hover:text-foreground">
                    Search
                </button>
                <IconButton label="New note" className="size-11 hover:bg-transparent [&_svg]:size-[18px]" onClick={() => actions.create(null, 'note')}><IconPlus /></IconButton>
                <Menu>
                    <MenuTrigger asChild><IconButton label="Vault menu" className="size-11 hover:bg-transparent [&_svg]:size-[18px]"><IconDots /></IconButton></MenuTrigger>
                    <MenuContent>{vaultItems}</MenuContent>
                </Menu>
            </div>
            {!!pinned.length && (
                <ul aria-label="Pinned" className="mx-2 mb-2 max-h-[30%] shrink-0 overflow-y-auto border-b pb-2">
                    {pinned.map(node => (
                        <li key={node.id} onContextMenu={event => context.open(event, node)}>
                            <button type="button" onPointerEnter={() => actions.warm(node)} onPointerDown={() => actions.warm(node)} onClick={() => actions.open(node)} data-current={selected === node.id} className="tree-row w-full gap-1.5 px-1 text-left">
                                <IconPin className="size-3.5 shrink-0" /><span className="truncate">{node.name}</span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            <div
                ref={scroller}
                className={cn('min-h-0 flex-1 overflow-y-auto px-2 pb-6', drag?.over === 'root' && 'ring-2 ring-ring ring-inset')}
                onDragOver={event => { if (canDrop(null) && event.target === event.currentTarget) { event.preventDefault(); setDrag(d => d && { ...d, over: 'root' }); } }}
                onDrop={event => { if (drag && event.target === event.currentTarget) { event.preventDefault(); actions.move(tree.nodes.get(drag.id)!, null); setDrag(null); } }}
            >
                <div role="tree" style={{ height: virtual.getTotalSize(), position: 'relative' }}>
                    {virtual.getVirtualItems().map(item => {
                        const { node, depth } = rows[item.index];
                        const kids = tree.children.get(node.id)?.some(visible);
                        const isOpen = expanded.has(node.id);
                        return (
                            <div
                                key={node.id}
                                role="treeitem"
                                aria-expanded={kids ? isOpen : undefined}
                                aria-selected={selected === node.id}
                                data-node={node.id}
                                onContextMenu={event => context.open(event, node)}
                                draggable
                                onDragStart={event => { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', String(node.id)); setDrag({ id: node.id, over: null }); }}
                                onDragEnd={() => setDrag(null)}
                                onDragOver={event => { if (canDrop(node.id)) { event.preventDefault(); event.stopPropagation(); setDrag(d => d && { ...d, over: node.id }); } }}
                                onDrop={event => { event.preventDefault(); event.stopPropagation(); if (drag && canDrop(node.id)) actions.move(tree.nodes.get(drag.id)!, node.id); setDrag(null); }}
                                style={{ position: 'absolute', top: 0, left: 0, right: 0, transform: `translateY(${item.start}px)`, paddingLeft: depth * 14 }}
                                className={cn(
                                    'tree-row group',
                                    drag?.over === node.id && 'ring-2 ring-ring ring-inset',
                                    drag?.id === node.id && 'opacity-40',
                                )}
                                ref={virtual.measureElement}
                                data-index={item.index}
                            >
                                <TreeEntry node={node} expanded={kids ? isOpen : undefined} toggle={() => toggle(node.id)} open={() => actions.open(node)} warm={() => actions.warm(node)} />
                                <Menu>
                                    <MenuTrigger asChild>
                                        <button type="button" aria-label={`Actions for ${node.name}`} className="flex h-11 w-8 shrink-0 items-center justify-center rounded opacity-0 group-hover:opacity-100 focus-visible:opacity-100 sm:h-8 sm:w-7 [@media(hover:none)]:opacity-100">
                                            <IconDots className="size-3.5" />
                                        </button>
                                    </MenuTrigger>
                                    <MenuContent>{nodeItems(node)}</MenuContent>
                                </Menu>
                            </div>
                        );
                    })}
                </div>
            </div>
        </nav>
    );
}
