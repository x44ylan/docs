// One vault, one page: switching notes swaps the editor without reloading.
import { IconCopy, IconDots, IconEye, IconFilePlus, IconFileSearch, IconFolder, IconHistory, IconHome, IconLayoutSidebar, IconLink, IconListDetails, IconMoon, IconPencil, IconPin, IconPinnedOff, IconSearch, IconShare, IconSun, IconTrash, IconUser, IconX } from '@tabler/icons-react';
import type { Editor } from '@tiptap/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLoaderData, useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { markdown } from '../../shared/schema.ts';
import { api, type Note, type TreeNode, type VaultResponse } from '../api.ts';
import { FormatIcon, Header, isSearchShortcut, noteCrumbs, ProfileDialog } from '../components/header.tsx';
import { Palette } from '../components/palette.tsx';
import { NoteNavigation } from '../components/note-navigation.tsx';
import { Contents, PageOutline } from '../components/contents.tsx';
import { FindBar, headingsOf, HistoryDialog, ShareDialog, TrashDialog } from '../components/panels.tsx';
import { Sidebar } from '../components/sidebar.tsx';
import { ResizableSidebar } from '../components/resizable-sidebar.tsx';
import { Toolbar } from '../components/toolbar.tsx';
import { refreshAnchors } from '../editor/extensions.ts';
import { NoteView, previewOf, type Presence } from '../editor/note.tsx';
import { colorFor, watchVault } from '../editor/sync.ts';
import { buildTree, pathOf, resolve } from '../tree.ts';
import { title, useTheme } from '../theme.ts';
import { Button, cn, Dialog, IconButton, Input, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, useContextMenu } from '../ui.tsx';

const useWide = (query = '(min-width: 1024px)') => {
    const [wide, setWide] = useState(() => matchMedia(query).matches);
    useEffect(() => {
        const media = matchMedia(query);
        const update = () => setWide(media.matches);
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
    }, [query]);
    return wide;
};

// Recently opened or warmed notes, so switching paints at once instead of
// waiting a round trip through Cloudflare (about 150-500 ms).
const recent = new Map<number, Note>();
const remember = (note: Note) => {
    recent.delete(note.id);
    recent.set(note.id, note);
    while (recent.size > 48) recent.delete(recent.keys().next().value!);
};
const warming = new Set<number>();
// Fetch a note ahead of the click (hover, touch, or a sub-note of the open note).
const warm = (vaultId: number, id: number) => {
    if (recent.has(id) || warming.has(id)) return;
    warming.add(id);
    void api<Note>(`/vaults/${vaultId}/nodes/${id}`, { quiet: true }).then(remember, () => undefined).finally(() => warming.delete(id));
};

export function VaultPage() {
    const initial = useLoaderData<VaultResponse>();
    return <Vault key={initial.id} initial={initial} />;
}

function Vault({ initial }: { initial: VaultResponse }) {
    const vaultId = initial.id;
    const [params, setParams] = useSearchParams();
    const navigate = useNavigate();
    const wide = useWide();
    const outlineWide = useWide('(min-width: 1280px)');
    const { dark, toggle: toggleTheme } = useTheme();
    const [vault, setVault] = useState(initial);
    const [user, setUser] = useState(initial.user);
    const [loaded, setNote] = useState(initial.open);
    const [editor, setEditor] = useState<Editor | null>(null);
    const [people, setPeople] = useState<Presence>([]);
    const [online, setOnline] = useState(true);
    // The socket notices a dead network only after a timeout; the browser
    // reports it at once.
    const [network, setNetwork] = useState(() => navigator.onLine);
    useEffect(() => {
        const update = () => setNetwork(navigator.onLine);
        addEventListener('online', update);
        addEventListener('offline', update);
        return () => { removeEventListener('online', update); removeEventListener('offline', update); };
    }, []);
    const [editing, setEditing] = useState(() => (params.get('mode') ?? localStorage.getItem('mode')) !== 'read');
    const [sidebar, setSidebar] = useState(() => params.has('sidebar') ? params.get('sidebar') === 'open' : matchMedia('(min-width: 1024px)').matches);
    const [tools, setTools] = useState(false);
    const [finding, setFinding] = useState(false);
    const [panel, setPanel] = useState<'profile' | 'share' | 'history' | 'trash' | 'palette' | 'vaults' | 'contents' | null>(null);
    const [naming, setNaming] = useState<{ title: string; value: string; submit: (name: string) => Promise<void> } | null>(null);
    const [revision, refreshHeadings] = useState(0);
    const main = useRef<HTMLElement>(null);

    const requested = Number(params.get('file')) || null;
    const fileId = requested ?? vault.main;
    // Never leave another note editable while waiting for an uncached one.
    const note = loaded?.id === fileId ? loaded : undefined;
    const pinned = note && vault.pins.includes(note.id);
    const latest = useRef(0);
    const tree = useMemo(() => buildTree(vault.nodes), [vault]);

    const loadVault = useCallback(async () => {
        const request = ++latest.current;
        const next = await api<VaultResponse>(`/vaults/${vaultId}`);
        if (request !== latest.current) return;
        setUser(next.user);
        setVault(next);
    }, [vaultId]);

    useEffect(() => watchVault(vaultId, () => void loadVault().catch(() => undefined)), [vaultId, loadVault]);

    // Open the selected note. Recently opened notes paint from memory at once;
    // the API response then refreshes metadata (the live editor syncs content).
    useEffect(() => {
        if (!fileId) return setNote(undefined);
        // The route already returned the opening note, including on a direct link.
        if (note) { remember(note); return; }
        let alive = true;
        const cachedNote = recent.get(fileId);
        const hit = cachedNote?.vault_id === vaultId ? cachedNote : undefined;
        setNote(hit);
        if (hit) main.current?.scrollTo(0, 0);
        void api<Note>(`/vaults/${vaultId}/nodes/${fileId}`, { quiet: true })
            .then(next => {
                if (!alive) return;
                if (next.kind !== 'note') { setParams({}, { replace: true }); return; }
                remember(next);
                if (hit) setNote(current => (current?.id === next.id ? { ...next, markdown: current.markdown } : current));
                else { setNote(next); main.current?.scrollTo(0, 0); }
            })
            .catch(() => {
                if (!alive) return;
                toast.error('Could not open this note.');
                setParams({}, { replace: true });
            });
        return () => { alive = false; };
    }, [vaultId, fileId]);
    // Warm the open note's sub-notes (what tables and lists usually link to).
    useEffect(() => {
        if (!note) return;
        const timer = setTimeout(() => {
            for (const child of (tree.children.get(note.id) ?? []).filter(n => n.kind === 'note').slice(0, 24)) warm(vaultId, child.id);
        }, 300);
        return () => clearTimeout(timer);
    }, [note?.id, tree]);
    useEffect(() => {
        const current = note && tree.nodes.get(note.id);
        if (note && current && current.name !== note.name) setNote({ ...note, name: current.name, path: pathOf(tree, note.id) });
        // Opening a vault and losing the selected note both use the latest sidebar order.
        if ((!requested && vault.main) || (note && !current)) {
            const next = new URLSearchParams(params);
            if (vault.main) next.set('file', String(vault.main));
            else next.delete('file');
            setParams(next, { replace: true });
        }
    }, [tree]);
    useEffect(() => { title(note?.name ?? vault.name); }, [note?.name, vault.name]);
    // Re-check vault links when the tree changes (a note was moved or deleted).
    useEffect(() => { if (editor && !editor.isDestroyed) refreshAnchors(editor); }, [tree, editor]);
    useEffect(() => {
        if (!editor) return;
        const update = () => refreshHeadings(n => n + 1);
        editor.on('update', update);
        return () => { editor.off('update', update); };
    }, [editor]);

    const open = (node: TreeNode | number) => {
        if (typeof node !== 'number' && node.kind === 'file') {
            window.open(fileUrl(pathOf(tree, node.id)), '_blank', 'noopener');
            return;
        }
        const id = typeof node === 'number' ? node : node.id;
        setTools(false);
        setFinding(false);
        if (!wide) setSidebar(false);
        setParams({ file: String(id) });
    };

    // Vault links open inside the SPA; `#heading` scrolls.
    const openLink = (href: string) => {
        if (href.startsWith('#')) { document.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView({ behavior: 'smooth' }); return true; }
        if (!note) return false;
        const target = resolve(tree, note.id, href);
        if (!target) return /^[a-z][a-z0-9+.-]*:/i.test(href) ? false : (toast.error('That note no longer exists.'), true);
        if (target.kind === 'file') { window.open(fileUrl(href), '_blank', 'noopener'); return true; }
        open(target);
        const hash = href.split('#')[1];
        if (hash) setTimeout(() => document.getElementById(hash)?.scrollIntoView(), 400);
        return true;
    };
    const fileUrl = (href: string) => `/api/vaults/${vaultId}/files?from=${note?.id ?? ''}&path=${encodeURIComponent(href)}`;
    // Only vault-relative `.md` links can be broken; web links are not checked.
    const linkExists = (href: string) =>
        note && !/^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(href) && /\.md(#|$)/i.test(href) ? !!resolve(tree, note.id, href) : undefined;
    const noteLinks = (query: string) => {
        const q = query.toLowerCase();
        return [...tree.nodes.values()]
            .filter(n => n.kind === 'note' && n.id !== note?.id && n.name.toLowerCase().includes(q))
            .sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) || a.name.localeCompare(b.name))
            .map(n => ({ id: n.id, name: n.name, path: pathOf(tree, n.id), href: pathOf(tree, n.id) }));
    };

    const setMode = (edit: boolean) => {
        setEditing(edit);
        localStorage.setItem('mode', edit ? 'edit' : 'read');
        if (!edit) setTools(false);
    };

    const create = (parentId: number | null, kind: 'note' | 'folder') =>
        setNaming({
            title: kind === 'note' ? 'New note' : 'New folder',
            value: '',
            submit: async name => {
                const created = await api<TreeNode>(`/vaults/${vaultId}/nodes`, { body: { name, parent_id: parentId, kind } });
                await loadVault();
                if (kind === 'note') open(created);
            },
        });
    const rename = (node: TreeNode) =>
        setNaming({ title: 'Rename', value: node.name, submit: async name => { await api(`/vaults/${vaultId}/nodes/${node.id}`, { method: 'PATCH', body: { name } }); await loadVault(); } });
    const remove = async (node: TreeNode) => {
        await api(`/vaults/${vaultId}/nodes/${node.id}`, { method: 'DELETE' });
        await loadVault();
        toast('Moved to trash', { action: { label: 'Undo', onClick: async () => { await api(`/vaults/${vaultId}/trash/${node.id}`, { method: 'POST' }); await loadVault(); } } });
    };
    const move = async (node: TreeNode, parentId: number | null) => {
        if (node.parent_id === parentId) return;
        await api(`/vaults/${vaultId}/nodes/${node.id}`, { method: 'PATCH', body: { parent_id: parentId } });
        await loadVault();
    };
    const pin = async (node: TreeNode, on: boolean) => {
        await api(`/vaults/${vaultId}/nodes/${node.id}/pin`, { method: on ? 'PUT' : 'DELETE' });
        await loadVault();
    };
    const copyMarkdown = async () => {
        if (!editor) return;
        await navigator.clipboard.writeText(markdown.serialize(editor.getJSON()));
        toast.success('Copied as Markdown');
    };

    // Use the same search shortcuts as home, even when the sidebar is closed.
    useEffect(() => { if (finding && !wide) setSidebar(false); }, [finding, wide]);
    useEffect(() => {
        const key = (event: KeyboardEvent) => {
            if (!(event.metaKey || event.ctrlKey)) return;
            if (isSearchShortcut(event)) { event.preventDefault(); setPanel('palette'); }
            if (event.key.toLowerCase() === 'f' && note) { event.preventDefault(); setFinding(true); }
        };
        addEventListener('keydown', key);
        return () => removeEventListener('keydown', key);
    }, [note]);

    const preview = useMemo(() => note ? previewOf(note.markdown) : { html: '', headings: [] }, [note?.id]);
    const headings = useMemo(() => editor ? headingsOf(editor) : preview.headings, [editor, revision, preview]);
    const crumbs = noteCrumbs(tree, vault.name, note, open, vault.main && note?.id !== vault.main ? () => open(vault.main!) : undefined);
    const showTools = tools && editing && !!note;

    // Page actions, most used first. Everything else lives in the More menu.
    const context = useContextMenu<number | null>();
    const pageItems = <>
        <MenuItem onSelect={() => setPanel('vaults')}><IconFolder />Switch vault</MenuItem>
        {note && <>
            <MenuItem onSelect={() => setPanel('palette')}><IconSearch />Search notes</MenuItem>
            <MenuItem onSelect={() => setFinding(true)}><IconFileSearch />Find in note</MenuItem>
            {!outlineWide && headings.length >= 2 && (
                <MenuItem onSelect={() => setPanel('contents')}><IconListDetails />Contents</MenuItem>
            )}
            <MenuSeparator />
            <MenuItem onSelect={() => create(note.id, 'note')}><IconFilePlus />New sub-note</MenuItem>
            <MenuItem onSelect={() => void pin(note, !pinned)}>{pinned ? <IconPinnedOff /> : <IconPin />}{pinned ? 'Unpin' : 'Pin'}</MenuItem>
            <MenuItem onSelect={() => setPanel('history')}><IconHistory />History</MenuItem>
        </>}
        <MenuSeparator />
        <MenuItem onSelect={() => setPanel('share')}><IconShare />Share</MenuItem>
        {note && <>
            <MenuItem onSelect={() => void copyMarkdown()}><IconCopy />Copy as Markdown</MenuItem>
            {!!note.backlinks.length && (
                <>
                    <MenuSeparator />
                    <div className="px-2 pt-1 pb-0.5 text-xs text-muted-foreground">Linked from</div>
                    {note.backlinks.map(link => <MenuItem key={link.id} onSelect={() => open(link.id)}><IconLink />{link.name}</MenuItem>)}
                </>
            )}
            <MenuSeparator />
            <MenuItem destructive onSelect={() => void remove(note)}><IconTrash />Delete</MenuItem>
        </>}
    </>;
    const status = note && !!people.length && (
        <div className="mr-1 hidden -space-x-1.5 sm:flex" aria-label={`Also here: ${people.map(p => p.name).join(', ')}`}>
            {people.slice(0, 3).map(p => (
                <span key={p.id} title={p.name} style={{ background: p.color }} className="flex size-6 items-center justify-center rounded-full text-[11px] font-semibold text-white ring-2 ring-background">{p.name[0]?.toUpperCase()}</span>
            ))}
        </div>
    );
    const actions = (
        <>
            {note && <>
                {editing && <IconButton label={showTools ? 'Close formatting' : 'Formatting'} aria-expanded={showTools} onMouseDown={e => e.preventDefault()} onClick={() => setTools(!tools)}>{showTools ? <IconX /> : <FormatIcon />}</IconButton>}
                <IconButton label={editing ? 'Read' : 'Edit'} onClick={() => setMode(!editing)}>{editing ? <IconEye /> : <IconPencil />}</IconButton>
            </>}
            <Menu>
                <MenuTrigger asChild><IconButton label="More"><IconDots /></IconButton></MenuTrigger>
                <MenuContent className="w-56">
                    {pageItems}
                    <MenuSeparator />
                    <MenuItem onSelect={event => { event.preventDefault(); toggleTheme(); }}>
                        {dark ? <IconSun /> : <IconMoon />}{dark ? 'Light mode' : 'Dark mode'}
                    </MenuItem>
                    <MenuItem onSelect={() => setPanel('profile')}><IconUser />Profile</MenuItem>
                </MenuContent>
            </Menu>
        </>
    );
    // Find and the phone formatting strip take over the whole bar, with a
    // close button in the same place as More.
    const replace = finding && note && editor
        ? <FindBar key={note.id} editor={editor} onClose={() => { setFinding(false); if (editor.isEditable) editor.view.focus(); }} />
        : !wide && showTools
            ? (
                <div className="flex min-w-0 flex-1 items-center gap-1">
                    <div className="min-w-0 flex-1"><Toolbar editor={editor} /></div>
                    <IconButton label="Close formatting" onClick={() => setTools(false)}><IconX /></IconButton>
                </div>
            )
            : undefined;

    return (
        <div className="flex h-dvh flex-col">
            <Header
                // On phones the title opens the notes tree, so the toggle hides.
                lead={<IconButton label="Toggle notes" aria-expanded={sidebar} className="max-sm:hidden" onClick={() => setSidebar(s => !s)}><IconLayoutSidebar /></IconButton>}
                crumbs={crumbs}
                onTitle={wide ? undefined : () => setSidebar(s => !s)}
                center={wide && showTools ? <Toolbar editor={editor} /> : undefined}
                actions={actions}
                status={status}
                offline={!!note && (!online || !network)}
                replace={replace}
            />
            <div className="relative flex min-h-0 flex-1">
                {!wide && sidebar && <div className="fixed inset-0 z-20 bg-background/60" onClick={() => setSidebar(false)} />}
                <ResizableSidebar side="left" initial={240}
                    aria-hidden={!sidebar}
                    inert={!sidebar}
                    className={cn(
                        'z-30 border-r bg-background',
                        wide ? (sidebar ? 'relative' : 'hidden') : cn('absolute inset-y-0 left-0 w-[80%]! max-w-[300px]', sidebar ? 'translate-x-0' : '-translate-x-full'),
                    )}
                >
                    <Sidebar
                        onSearch={() => setPanel('palette')}
                        tree={tree}
                        pins={vault.pins}
                        selected={note?.id ?? null}
                        main={vault.main}
                        actions={{ open, warm: node => node.kind === 'note' && warm(vaultId, node.id), create, rename, remove: node => void remove(node), move: (node, parent) => void move(node, parent), pin: (node, on) => void pin(node, on), trash: () => setPanel('trash') }}
                    />
                </ResizableSidebar>
                {context.render(id => id === fileId ? pageItems : null)}
                <main ref={main} className="page-scroll min-w-0 flex-1 overflow-y-auto" onContextMenu={event => context.open(event, fileId)}>
                    <div className="flex min-h-full w-full">
                        <div className="@container min-w-0 flex-1">
                            <div className="document-column">
                                {note && <NoteNavigation tree={tree} id={note.id} />}
                                {note ? (
                                    <NoteView
                                        key={note.id}
                                        note={note}
                                        html={preview.html}
                                        user={user}
                                        editable={editing}
                                        links={noteLinks}
                                        file={fileUrl}
                                        openLink={openLink}
                                        linkExists={linkExists}
                                        onEditor={setEditor}
                                        onPresence={setPeople}
                                        onStatus={setOnline}
                                    />
                                ) : fileId ? (
                                    <p role="status" className="text-sm text-muted-foreground">Loading note…</p>
                                ) : (
                                    <div className="flex h-[60dvh] flex-col items-center justify-center gap-4">
                                        <p className="text-sm text-muted-foreground">Select a note</p>
                                        <Button variant="outline" onClick={() => create(null, 'note')}><IconFilePlus />New note</Button>
                                    </div>
                                )}
                            </div>
                        </div>
                        {outlineWide && note && headings.length >= 2 && (
                            <PageOutline headings={headings} />
                        )}
                    </div>
                </main>
            </div>
            <Dialog open={!!naming} onOpenChange={value => !value && setNaming(null)} title={naming?.title ?? ''}>
                <form className="flex gap-2" onSubmit={async event => { event.preventDefault(); if (!naming) return; await naming.submit(naming.value); setNaming(null); }}>
                    <Input autoFocus aria-label="Name" maxLength={255} value={naming?.value ?? ''} onChange={event => naming && setNaming({ ...naming, value: event.target.value })} />
                    <Button type="submit">Save</Button>
                </form>
            </Dialog>
            <Dialog title="Contents" open={panel === 'contents'} onOpenChange={value => setPanel(value ? 'contents' : null)} className="max-w-sm">
                <Contents headings={headings} onJump={id => {
                    setPanel(null);
                    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }} />
            </Dialog>
            {panel === 'profile' && <ProfileDialog user={user} onClose={() => setPanel(null)} onRenamed={name => {
                setUser({ ...user, name });
                editor?.commands.updateUser({ id: user.id, name, color: colorFor(user.id) });
            }} />}
            <ShareDialog vaultId={vaultId} open={panel === 'share'} onOpenChange={value => setPanel(value ? 'share' : null)} />
            <TrashDialog vaultId={vaultId} open={panel === 'trash'} onOpenChange={value => setPanel(value ? 'trash' : null)} onRestored={() => void loadVault()} />
            {note && <HistoryDialog vaultId={vaultId} noteId={note.id} current={() => (editor ? markdown.serialize(editor.getJSON()) : note.markdown)} open={panel === 'history'} onOpenChange={value => setPanel(value ? 'history' : null)} />}
            <Palette
                open={panel === 'palette' || panel === 'vaults'}
                vaultsOnly={panel === 'vaults'}
                notesOnly={!wide && panel === 'palette'}
                onOpenChange={value => setPanel(value ? 'palette' : null)}
                onNavigate={(target, file) => {
                    if (target !== vaultId) return navigate(`/vaults/${target}${file ? `?file=${file}` : ''}`);
                    const id = file ?? vault.main;
                    if (id) open(id);
                    else if (!wide) setSidebar(false);
                }}
                vaultId={vaultId}
                actions={[
                    { label: 'New note', icon: <IconFilePlus />, run: () => create(null, 'note') },
                    { label: dark ? 'Light mode' : 'Dark mode', icon: dark ? <IconSun /> : <IconMoon />, run: toggleTheme },
                    ...(note ? [{ label: 'History', icon: <IconHistory />, run: () => setPanel('history') }] : []),
                    { label: 'Trash', icon: <IconTrash />, run: () => setPanel('trash') },
                    { label: 'Share', icon: <IconShare />, run: () => setPanel('share') },
                    { label: 'Home', icon: <IconHome />, run: () => navigate('/') },
                ]}
            />
        </div>
    );
}
