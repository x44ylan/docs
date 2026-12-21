import { IconMoon, IconPlus, IconSun } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api, cache, cached, type Home as HomeData, type HomeNote } from '../api.ts';
import { Directory, NoteList } from '../components/directory.tsx';
import { isSearchShortcut, Navbar } from '../components/header.tsx';
import { useSearch } from '../components/use-search.ts';
import { title, useTheme } from '../theme.ts';
import { Dialog, Menu, MenuContent, MenuItem, MenuTrigger, useContextMenu } from '../ui.tsx';

type Vault = HomeData['vaults'][number];

export function Home() {
    const navigate = useNavigate();
    const [params] = useSearchParams();
    const id = Number(params.get('browse'));
    const { dark, toggle } = useTheme();
    const mode = dark ? 'Light mode' : 'Dark mode';
    const [data, setData] = useState<HomeData | undefined>(() => cached('home:paths'));
    const [failed, setFailed] = useState(false);
    const [query, setQuery] = useState('');
    const [dialog, setDialog] = useState<{ id?: number; name: string } | null>(null);
    const input = useRef<HTMLInputElement>(null);
    const upload = useRef<HTMLInputElement>(null);
    const main = useRef<HTMLElement>(null);
    const context = useContextMenu<Vault>();

    async function load() {
        setFailed(false);
        try {
            const next = await api<HomeData>('/home?paths=1');
            setData(next);
            cache('home:paths', next);
        } catch { setFailed(true); }
    }
    useEffect(() => { title(); void load(); }, []);
    useEffect(() => { setQuery(''); }, [id]);
    const current = data?.vaults.find(v => v.id === id);
    const term = query.trim().toLowerCase();
    const vaults = data?.vaults.filter(v => `${v.name}/`.toLowerCase().includes(term)) ?? [];
    const search = useSearch<HomeNote>(term && !current ? `/search?paths=1&q=${encodeURIComponent(term.replace(/\.md$/, ''))}` : null);

    useEffect(() => {
        const key = (event: KeyboardEvent) => {
            if (dialog || event.defaultPrevented || event.isComposing || document.querySelector('[role="menu"]')) return;
            if (isSearchShortcut(event) || (event.key === '/' && event.target !== input.current)) {
                event.preventDefault();
                if (id) navigate('/');
                setQuery('');
                input.current?.focus();
            } else if (event.key === 'Escape') {
                if (query) { setQuery(''); input.current?.focus(); }
                else if (id) navigate('/');
                else input.current?.blur();
            } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || (event.key === 'Enter' && event.target === input.current)) {
                const rows = [...main.current!.querySelectorAll<HTMLAnchorElement>('section a')];
                if (!rows.length) return;
                event.preventDefault();
                const i = rows.indexOf(document.activeElement as HTMLAnchorElement);
                if (event.key === 'Enter') rows[0].click();
                else if (event.key === 'ArrowDown') (rows[i + 1] ?? input.current)?.focus();
                else (i < 0 ? rows.at(-1) : rows[i - 1] ?? input.current)?.focus();
            }
        };
        addEventListener('keydown', key);
        return () => removeEventListener('keydown', key);
    }, [dialog, id, query, navigate]);

    async function importZip(file: File) {
        const form = new FormData();
        form.set('file', file);
        const vault = await api<{ id: number }>('/import', { form });
        navigate(`/vaults/${vault.id}`);
    }

    const vaultItems = (vault: Vault) => {
        const owner = vault.owner_id === data?.user.id;
        return <>
            <MenuItem onSelect={() => navigate(`/?browse=${vault.id}`)}>Browse files</MenuItem>
            <MenuItem onSelect={() => setDialog({ id: vault.id, name: vault.name })}>Rename</MenuItem>
            <MenuItem onSelect={() => { location.href = `/api/vaults/${vault.id}/export`; }}>Export</MenuItem>
            <MenuItem destructive onSelect={async () => {
                if (!confirm(owner ? `Delete ${vault.name} and all its notes?` : `Leave ${vault.name}?`)) return;
                await api(`/vaults/${vault.id}`, { method: 'DELETE' });
                void load();
            }}>{owner ? 'Delete' : 'Leave'}</MenuItem>
        </>;
    };
    const create = () => setDialog({ name: '' });
    return (
        <main ref={main} className="home">
            {context.render(vaultItems)}
            <Navbar className="mb-4">
                <div className="mr-2.5 flex min-w-0 flex-1 items-center gap-3.5">
                    {!!id && <button onClick={() => navigate('/')}>Back</button>}
                    <input ref={input} placeholder={current ? `${current.name}/` : 'Search'} aria-label={current ? `Search in ${current.name}` : 'Search notes and vaults'}
                        aria-keyshortcuts="Control+L Meta+L Control+K Meta+K /" enterKeyHint="search" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={query} onChange={e => setQuery(e.target.value)} />
                    {query && <button onPointerDown={e => e.preventDefault()} onClick={() => { setQuery(''); input.current?.focus(); }}>Clear</button>}
                </div>
                <button className="size-11" aria-label="New vault" title="New vault" onClick={create}><IconPlus size={18} stroke={1.7} /></button>
                <button className="-mr-[13px] size-11" aria-label={mode} title={mode} onClick={toggle}>{dark ? <IconSun size={18} stroke={1.7} /> : <IconMoon size={18} stroke={1.7} />}</button>
            </Navbar>
            {failed ? <button onClick={load}>Retry</button> : !data ? <p role="status">Loading…</p> : current ? (
                <Directory key={current.id} vault={current} term={term} />
            ) : <>
                {vaults.length > 0 && <section aria-label="Vaults">
                    {vaults.map(vault => {
                        const access = vault.public ? 'Everyone' : vault.link_shared ? 'Link shared' : vault.shared || vault.owner_id !== data.user.id ? 'Shared' : 'Private';
                        const count = `${vault.notes} ${vault.notes === 1 ? 'note' : 'notes'}`;
                        return <div className="home-row" key={vault.id} onContextMenu={event => context.open(event, vault)}>
                            <Link to={`/vaults/${vault.id}`} title={`${vault.name} · ${access}`} aria-label={`${vault.name}/, ${count}, ${access}`}>
                                <span>{vault.name}<span className="text-[var(--link)]">/</span></span>
                            </Link>
                            <Menu>
                                <MenuTrigger asChild><button aria-label={`Actions for ${vault.name}`} title={`${count} · ${access} · Actions`}>{vault.notes}</button></MenuTrigger>
                                <MenuContent>{vaultItems(vault)}</MenuContent>
                            </Menu>
                        </div>;
                    })}
                </section>}
                {term ? <NoteList label="Search results" notes={search.items} /> : <NoteList label="Pinned" notes={data.pins} />}
                {search.failed ? <p role="status">Search failed</p> : search.pending ? <p role="status">Searching…</p>
                    : !vaults.length && !search.items.length && (term ? <p role="status">No matches</p> : <button onClick={create}>Create your first vault</button>)}
            </>}
            <Dialog open={!!dialog} onOpenChange={open => !open && setDialog(null)} title={dialog?.id ? 'Rename' : 'New vault'}>
                <form className="flex gap-3" onSubmit={async event => {
                    event.preventDefault();
                    if (!dialog) return;
                    if (dialog.id) {
                        await api(`/vaults/${dialog.id}`, { method: 'PATCH', body: { name: dialog.name } });
                        setDialog(null);
                        void load();
                    } else {
                        const vault = await api<{ id: number }>('/vaults', { body: { name: dialog.name } });
                        navigate(`/vaults/${vault.id}`);
                    }
                }}>
                    <input autoFocus required className="h-11 min-w-0 flex-1 border-b" aria-label="Name" maxLength={255} value={dialog?.name ?? ''} onChange={event => dialog && setDialog({ ...dialog, name: event.target.value })} />
                    {!dialog?.id && <button type="button" onClick={() => upload.current?.click()}>Import</button>}
                    <button type="submit">{dialog?.id ? 'Save' : 'Create'}</button>
                    <input ref={upload} type="file" accept=".zip" hidden onChange={event => event.target.files?.[0] && void importZip(event.target.files[0])} />
                </form>
            </Dialog>
        </main>
    );
}
