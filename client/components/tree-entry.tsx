import { IconChevronRight } from '@tabler/icons-react';
import type { TreeNode } from '../api.ts';
import { fileName } from '../tree.ts';
import { cn } from '../ui.tsx';

export function TreeEntry({ node, expanded, toggle, open, warm }: {
    node: TreeNode; expanded?: boolean; toggle: () => void; open: () => void; warm?: () => void;
}) {
    const folder = node.kind === 'folder';
    const name = node.kind === 'file' ? fileName(node) : node.name;
    return <>
        {expanded !== undefined ? (
            <button type="button" aria-label={`${expanded ? 'Collapse' : 'Expand'} ${node.name}`} aria-expanded={expanded} onClick={toggle} className="flex w-8 shrink-0 items-center justify-center sm:w-6">
                <IconChevronRight className={cn('size-3.5', expanded && 'rotate-90')} />
            </button>
        ) : <span className="w-8 shrink-0 sm:w-6" />}
        <button type="button" title={name} aria-label={node.name} disabled={folder && expanded === undefined}
            aria-expanded={folder ? expanded : undefined} onPointerEnter={warm} onPointerDown={warm}
            onClick={folder ? toggle : open} className="flex min-w-0 flex-1 items-center text-left">
            <span className="truncate">{name}</span>{folder && <span className="text-[var(--link)]">/</span>}
        </button>
    </>;
}
