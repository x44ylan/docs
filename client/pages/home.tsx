// Home: vaults first, followed by pinned and recently updated notes.
import { IconDots, IconDownload, IconFileText, IconFolder, IconLink, IconLock, IconPencil, IconPin, IconPlus, IconSearch, IconTrash, IconUpload, IconUsers, IconWorld } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, cache, cached, type Home as HomeData } from '../api.ts';
import { Header, UserMenu } from '../components/header.tsx';
import { Palette } from '../components/palette.tsx';
import { title } from '../theme.ts';
import { Button, Dialog, IconButton, Input, Menu, MenuContent, MenuItem, MenuTrigger, useContextMenu } from '../ui.tsx';

export function Home() {
    const navigate = useNavigate();
    const [data, setData] = useState<HomeData | undefined>(() => cached('home'));
    const [searching, setSearching] = useState(false);
    const [dialog, setDialog] = useState<{ kind: 'new' | 'rename'; id?: number; name: string } | null>(null);
    const upload = useRef<HTMLInputElement>(null);
    const context = useContextMenu<HomeData['vaults'][number]>();

    const load = () => api<HomeData>('/home').then(next => { setData(next); cache('home', next); });
    useEffect(() => { title(); void load(); }, []);

    useEffect(() => {
        const key = (event: KeyboardEvent) => {
            if (dialog || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return;
            event.preventDefault();
            setSearching(true);
        };
        addEventListener('keydown', key);
        return () => removeEventListener('keydown', key);
    }, [dialog]);

    const create = () => setDialog({ kind: 'new', name: '' });
    const pins = new Set(data?.pins.map(note => note.id));
    const recent = data?.recent.filter(note => !pins.has(note.id)) ?? [];

    async function importZip(file: File) {
        const form = new FormData();
        form.set('file', file);
        const vault = await api<{ id: number }>('/import', { form });
        navigate(`/vaults/${vault.id}`);
    }

    const vaultItems = (vault: HomeData['vaults'][number]) => {
        const owner = vault.owner_id === data?.user.id;
        return <>
            <MenuItem onSelect={() => setDialog({ kind: 'rename', id: vault.id, name: vault.name })}><IconPencil />Rename</MenuItem>
            <MenuItem onSelect={() => { location.href = `/api/vaults/${vault.id}/export`; }}><IconDownload />Export</MenuItem>
            <MenuItem destructive onSelect={async () => {
                if (!confirm(owner ? `Delete ${vault.name} and all its notes?` : `Leave ${vault.name}?`)) return;
                await api(`/vaults/${vault.id}`, { method: 'DELETE' });
                void load();
            }}><IconTrash />{owner ? 'Delete' : 'Leave'}</MenuItem>
        </>;
    };
    return (
        <div className="flex h-dvh flex-col">
            {context.render(vaultItems)}
            <Header
                crumbs={[{ label: 'Docs' }]}
                actions={
                    <Menu>
                        <MenuTrigger asChild><IconButton label="More"><IconDots /></IconButton></MenuTrigger>
                        <MenuContent className="w-52">
                            <MenuItem onSelect={() => setSearching(true)}><IconSearch />Search</MenuItem>
                            <MenuItem onSelect={create}><IconPlus />New vault</MenuItem>
                            <MenuItem onSelect={() => upload.current?.click()}><IconUpload />Import</MenuItem>
                        </MenuContent>
                    </Menu>
                }
                account={<UserMenu user={data?.user} onRenamed={name => data && setData({ ...data, user: { ...data.user, name } })} />}
            />
            <Palette open={searching} onOpenChange={setSearching} />
            <input ref={upload} type="file" accept=".zip" hidden onChange={event => event.target.files?.[0] && void importZip(event.target.files[0])} />
            <main className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto max-w-4xl space-y-8 px-4 py-6 sm:px-8 sm:py-10">
                    <section aria-label="Vaults">
                        <div className="mb-4 flex items-center gap-2">
                            <h1 className="mr-auto text-xl font-semibold tracking-tight sm:text-2xl">Vaults</h1>
                            <Button variant="outline" className="gap-2 bg-popover px-2.5 text-muted-foreground sm:w-64" aria-label="Search notes and vaults" onClick={() => setSearching(true)}>
                                <IconSearch />
                                <span className="mr-auto hidden font-normal sm:inline">Search notes and vaults</span>
                                <kbd className="hidden rounded border bg-background px-1 font-sans text-xs sm:inline">{/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>
                            </Button>
                            <Button variant="outline" className="max-sm:hidden" onClick={() => upload.current?.click()}><IconUpload />Import</Button>
                            <Button onClick={create}><IconPlus />New vault</Button>
                        </div>
                        {!data ? <p role="status" className="text-sm text-muted-foreground">Loading vaults…</p> : !data.vaults.length ? (
                            <div className="flex flex-col items-center border-y py-12 text-sm text-muted-foreground">
                                <IconFolder className="mb-3 size-7" />
                                <p>Create a vault to start writing.</p>
                                <Button variant="ghost" className="mt-2" onClick={() => upload.current?.click()}><IconUpload />Import a ZIP</Button>
                            </div>
                        ) : (
                            <ul className={listStyle}>
                                {data.vaults.map(vault => {
                                    const shared = vault.shared || vault.owner_id !== data.user.id;
                                    const [access, AccessIcon] = vault.public ? ['Everyone', IconWorld] as const
                                        : vault.link_shared ? ['Link shared', IconLink] as const
                                        : shared ? ['Shared', IconUsers] as const : ['Private', IconLock] as const;
                                    return (
                                        <li key={vault.id} onContextMenu={event => context.open(event, vault)} className="flex items-center gap-1 hover:bg-accent/50 sm:gap-3">
                                            <Link to={`/vaults/${vault.id}`} className={rowStyle}>
                                                <IconFolder className="size-[18px] shrink-0 text-muted-foreground" />
                                                <span className="min-w-0 flex-1 truncate font-medium">{vault.name}</span>
                                                <span title={access} className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground sm:w-40">
                                                    <AccessIcon aria-hidden className="size-3.5" /><span className="max-sm:sr-only">{access}</span>
                                                </span>
                                                <span className="w-16 shrink-0 text-right text-xs text-muted-foreground tabular-nums sm:w-24">{vault.notes} {vault.notes === 1 ? 'note' : 'notes'}</span>
                                            </Link>
                                            <Menu>
                                                <MenuTrigger asChild><IconButton label={`Actions for ${vault.name}`}><IconDots /></IconButton></MenuTrigger>
                                                <MenuContent>{vaultItems(vault)}</MenuContent>
                                            </Menu>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}
                    </section>
                    {!!data?.pins.length && <NoteList label="Pinned" notes={data.pins} />}
                    {!!recent.length && <NoteList label="Recently updated" notes={recent} />}
                </div>
            </main>
            <Dialog open={!!dialog} onOpenChange={open => !open && setDialog(null)} title={dialog?.kind === 'new' ? 'New vault' : 'Rename'}>
                <form
                    className="flex gap-2"
                    onSubmit={async event => {
                        event.preventDefault();
                        if (!dialog) return;
                        if (dialog.kind === 'new') {
                            const vault = await api<{ id: number }>('/vaults', { body: { name: dialog.name } });
                            navigate(`/vaults/${vault.id}`);
                        } else {
                            await api(`/vaults/${dialog.id}`, { method: 'PATCH', body: { name: dialog.name } });
                            setDialog(null);
                            void load();
                        }
                    }}
                >
                    <Input autoFocus aria-label="Name" maxLength={255} value={dialog?.name ?? ''} onChange={event => dialog && setDialog({ ...dialog, name: event.target.value })} />
                    <Button type="submit">{dialog?.kind === 'new' ? 'Create' : 'Save'}</Button>
                </form>
            </Dialog>
        </div>
    );
}

const listStyle = 'divide-y divide-border/60 border-y border-border/80';
const rowStyle = 'flex min-h-12 min-w-0 flex-1 items-center gap-2 pl-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:gap-3 sm:pl-2';
type HomeNote = HomeData['pins'][number] & { updated_at?: string };

function NoteList({ label, notes }: { label: string; notes: HomeNote[] }) {
    return (
        <section aria-label={label}>
            <h2 className="mb-3 text-base font-semibold tracking-tight">{label}</h2>
            <ul className={listStyle}>
                {notes.map(note => (
                    <li key={note.id}>
                        <Link to={`/vaults/${note.vault_id}?file=${note.id}`} className={`${rowStyle} py-2 pr-1 hover:bg-accent/50 sm:pr-12`}>
                            {note.updated_at ? <IconFileText className="size-[18px] shrink-0 text-muted-foreground" /> : <IconPin className="size-[18px] shrink-0 text-muted-foreground" />}
                            <span className="flex min-w-0 flex-1 flex-col sm:flex-row sm:items-center sm:gap-3">
                                <span className="min-w-0 flex-1 truncate font-medium">{note.name}</span>
                                <span className="truncate text-xs text-muted-foreground sm:w-40">{note.vault}</span>
                            </span>
                            <span className="shrink-0 text-right text-xs text-muted-foreground tabular-nums sm:w-24">
                                {note.updated_at && <Updated value={note.updated_at} />}
                            </span>
                        </Link>
                    </li>
                ))}
            </ul>
        </section>
    );
}

function Updated({ value }: { value: string }) {
    const date = new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
    if (Number.isNaN(date.getTime())) return null;
    const now = new Date();
    const label = date.toDateString() === now.toDateString()
        ? date.toLocaleTimeString(undefined, { timeStyle: 'short' })
        : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: date.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
    return <time dateTime={date.toISOString()} title={date.toLocaleString()}>{label}</time>;
}
