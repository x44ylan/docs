// Home supplies its search field; editor and shared pages use the breadcrumb layout.
import { IconChevronDown, IconDots, IconSearch, IconX } from '@tabler/icons-react';
import { Fragment, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, type User } from '../api.ts';
import { ancestors, type Tree } from '../tree.ts';
import { Button, cn, Dialog, IconButton, Input, Menu, MenuContent, MenuItem, MenuTrigger } from '../ui.tsx';

export function Navbar({ children, className }: { children: ReactNode; className: string }) {
    return <header id="app-header" className={`docs-ui flex min-h-14 shrink-0 items-center border-b print:hidden ${className}`}>{children}</header>;
}

export const isSearchShortcut = (event: KeyboardEvent) => (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && ['k', 'l'].includes(event.key.toLowerCase());

// A step in the path. The last one is the current page.
type Crumb = { label: string; onClick?: () => void };

export function noteCrumbs(tree: Tree, vault: string, note: { id: number; name: string } | null | undefined, open: (id: number) => void, home?: () => void): Crumb[] {
    if (!note) return [{ label: vault }];
    const parents = ancestors(tree, note.id).slice(0, -1);
    // A new vault starts with a root note of the same name. Collapse only identical destinations.
    if (parents[0]?.name === vault && parents[0].id === tree.children.get(null)?.find(n => n.kind === 'note')?.id) parents.shift();
    return [
        { label: vault, onClick: home },
        ...parents.map(n => ({ label: n.name, onClick: n.kind === 'note' ? () => open(n.id) : undefined })),
        { label: note.name },
    ];
}

export function Header({ shared, lead, crumbs, onTitle, center, actions, status, offline, replace }: {
    shared?: boolean;
    lead?: ReactNode;
    crumbs: Crumb[];
    // On phones tapping the current page opens the notes tree.
    onTitle?: () => void;
    center?: ReactNode;
    actions?: ReactNode;
    status?: ReactNode;
    offline?: boolean;
    // Takes over the whole bar (find in note, search, phone formatting strip).
    replace?: ReactNode;
}) {
    return (
        <Navbar className="gap-1 bg-background px-2 sm:gap-2 sm:px-3">
            {replace ?? (
                <>
                    <div className="flex min-w-0 flex-1 items-center [&>button>svg]:size-[18px]">
                        {lead}
                        {status}
                        <Crumbs items={crumbs} shared={shared} onTitle={onTitle} tight={!!center} offline={offline} />
                    </div>
                    {center && <div className="flex min-w-0 items-center">{center}</div>}
                    <div className={cn('flex shrink-0 items-center justify-end sm:gap-1 [&>button>svg]:size-[18px]', center && 'lg:flex-1')}>
                        {actions}
                    </div>
                </>
            )}
        </Navbar>
    );
}

const step = 'h-11 min-w-0 truncate outline-none focus-visible:underline';

// Phones keep Docs / Vault / Note and skip intermediate folders.
function Crumbs({ items, shared, onTitle, tight, offline }: { items: Crumb[]; shared?: boolean; onTitle?: () => void; tight?: boolean; offline?: boolean }) {
    const current = items.at(-1);
    const parents = items.slice(0, -1);
    const keep = tight ? 1 : 2;
    const folded = parents.length > keep ? parents.slice(1, tight ? undefined : -1) : [];
    const shown: (Crumb | null)[] = !folded.length ? parents : tight ? [parents[0], null] : [parents[0], null, parents.at(-1)!];
    const path = ['Docs', ...items.map(item => item.label)].join('/');
    const root = 'flex h-11 min-w-8 shrink-0 items-center text-muted-foreground';
    return (
        <nav aria-label="Breadcrumb" title={path} className="ml-1 flex min-w-0 flex-1 items-center gap-1 sm:ml-2 sm:gap-1.5">
            {shared ? <span className={root}>Docs</span> : (
                <Link to="/" aria-label="Docs home" title="Back to Docs" className={cn(root, 'hover:text-foreground')}>Docs</Link>
            )}
            {current && <span className="text-[var(--link)]" aria-hidden="true">/</span>}
            {shown.map((crumb, i) => (
                <Fragment key={i}>
                    <span className={cn('flex min-w-0 items-center', i > 0 && 'max-sm:hidden', crumb ? 'max-w-[28%]' : 'shrink-0', i === 0 && 'max-sm:shrink-0')}>
                        {crumb ? (
                            crumb.onClick
                                ? <button type="button" onClick={crumb.onClick} className={cn(step, 'min-w-8 max-w-40 text-muted-foreground hover:text-foreground')}>{crumb.label}</button>
                                : <span className={cn(step, 'flex max-w-40 items-center text-muted-foreground')}>{crumb.label}</span>
                        ) : (
                            <Menu>
                                <MenuTrigger asChild><IconButton label="Show path" className="size-8"><IconDots /></IconButton></MenuTrigger>
                                <MenuContent align="start">
                                    {folded.map((c, j) => <MenuItem key={j} disabled={!c.onClick} onSelect={c.onClick}>{c.label}</MenuItem>)}
                                </MenuContent>
                            </Menu>
                        )}
                    </span>
                    <span className={cn('text-[var(--link)]', i > 0 && 'max-sm:hidden')} aria-hidden="true">/</span>
                </Fragment>
            ))}
            {current && (onTitle
                ? (
                    <button type="button" onClick={onTitle} aria-label={`${current.label}, show notes`} className={cn(step, 'flex items-center gap-1')}>
                        <span className="truncate">{current.label}</span>
                        <IconChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                    </button>
                )
                : <span aria-current="page" className={cn(step, 'flex items-center')}><span className="truncate">{current.label}</span></span>)}
            {offline && (
                <span className="ml-1 flex h-9 shrink-0 items-center sm:ml-0.5" role="status" aria-label="Offline" title="Offline. Changes will sync when you reconnect.">
                    <span className="size-2 rounded-full bg-amber-500" />
                </span>
            )}
        </nav>
    );
}

// "Text initial" formatting icon (Lucide, ISC), drawn like Tabler icons.
export const FormatIcon = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M15 5h6M15 12h6M3 19h18M3 12l3.553-7.724a.5.5 0 0 1 .894 0L11 12M3.92 10h6.16" />
    </svg>
);

// Search field that takes over the bar: icon, input, then extras and close,
// laid out like the regular bar (same height, padding and button sizes).
export function BarSearch({ label, value, onChange, onClose, onKeyDown, inputRef, children }: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    onClose: () => void;
    onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
    inputRef?: React.Ref<HTMLInputElement>;
    children?: ReactNode;
}) {
    return (
        <div role="search" className="flex min-w-0 flex-1 items-center gap-0.5">
            <span className="flex size-9 shrink-0 items-center justify-center text-muted-foreground"><IconSearch className="size-4" /></span>
            <input
                ref={inputRef}
                autoFocus
                type="search"
                aria-label={label}
                placeholder={label}
                value={value}
                onChange={event => onChange(event.target.value)}
                onKeyDown={event => { onKeyDown?.(event); if (event.key === 'Escape') onClose(); }}
                className="h-9 min-w-0 flex-1 bg-transparent px-1 text-base outline-none placeholder:text-muted-foreground sm:text-sm [&::-webkit-search-cancel-button]:hidden"
            />
            {children}
            <IconButton label={`Close ${label.toLowerCase()}`} onClick={onClose}><IconX /></IconButton>
        </div>
    );
}

export function ProfileDialog({ user, onClose, onRenamed }: { user: User; onClose: () => void; onRenamed: (name: string) => void }) {
    const [name, setName] = useState(user.name);
    const [saving, setSaving] = useState(false);
    return (
        <Dialog open focusDialog onOpenChange={value => { if (!value && !saving) onClose(); }} title="Profile" className="max-w-sm p-5">
            <p className="mb-5 break-all text-muted-foreground">{user.email}</p>
            <form onSubmit={async event => {
                event.preventDefault();
                if (!name.trim() || saving) return;
                setSaving(true);
                try {
                    const result = await api<{ name: string }>('/me', { method: 'PATCH', body: { name } });
                    onRenamed(result.name);
                    onClose();
                } catch { setSaving(false); } // The API reports errors; keep the draft.
            }}>
                <label>Display name
                    <span className="relative mt-2 block h-9 overflow-hidden rounded-md border focus-within:border-ring max-sm:h-11">
                        <Input className="profile-name absolute inset-0 h-full bg-transparent" value={name} onChange={event => setName(event.target.value)} disabled={saving} maxLength={255} />
                    </span>
                </label>
                <div className="mt-5 flex justify-end gap-2">
                    <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
                    <Button type="submit" disabled={saving || !name.trim() || name.trim() === user.name}>Save</Button>
                </div>
            </form>
        </Dialog>
    );
}
