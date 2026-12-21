import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, type Home, type HomeNote, type TreeNode } from '../api.ts';
import { buildTree, pathOf } from '../tree.ts';
import { useSearch } from './use-search.ts';

export function Path({ value }: { value: string }) {
    const split = value.lastIndexOf('/') + 1;
    return <span><span className="text-muted-foreground">{value.slice(0, split)}</span>{value.slice(split)}</span>;
}

export function NoteList({ label, notes }: { label: string; notes: HomeNote[] }) {
    if (!notes.length) return null;
    return <section aria-label={label}>
        {notes.map(note => <Link className="home-row" key={note.id} to={`/vaults/${note.vault_id}?file=${note.id}`}>
            <Path value={note.vault + note.path} />
        </Link>)}
    </section>;
}

type Entry = { id: number; path: string; file: boolean };
const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function Directory({ vault, term }: { vault: Home['vaults'][number]; term: string }) {
    const [entries, setEntries] = useState<Entry[] | null>();
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const controller = new AbortController();
        api<TreeNode[]>(`/vaults/${vault.id}/nodes`, { signal: controller.signal, quiet: true }).then(nodes => {
            const tree = buildTree(nodes);
            const files = nodes.filter(node => node.kind !== 'folder').map(node => ({
                id: node.id, path: pathOf(tree, node.id).slice(1), file: node.kind === 'file',
            }));
            setEntries(files.sort((a, b) => order.compare(a.path, b.path)));
        }).catch(() => { if (!controller.signal.aborted) setEntries(null); });
        return () => controller.abort();
    }, [vault.id, attempt]);

    // Paths match locally, including attachments. Full-text hits come from the same vault only.
    const search = useSearch<{ id: number }>(term && !term.includes('/') ? `/search?vault=${vault.id}&q=${encodeURIComponent(term)}` : null);
    if (entries === null) return <button onClick={() => { setEntries(undefined); setAttempt(attempt + 1); }}>Retry</button>;
    if (!entries) return <p role="status">Loading…</p>;
    const hits = new Set(search.items.map(note => note.id));
    const matches = term ? entries.filter(entry => entry.path.toLowerCase().includes(term) || hits.has(entry.id)) : entries;
    return <section aria-label={vault.name}>
        {matches.map(entry => entry.file ? (
            <a className="home-row" key={entry.id} href={`/api/vaults/${vault.id}/nodes/${entry.id}/content`} target="_blank" rel="noopener"><Path value={entry.path} /></a>
        ) : (
            <Link className="home-row" key={entry.id} to={`/vaults/${vault.id}?file=${entry.id}`}><Path value={entry.path} /></Link>
        ))}
        {!vault.notes && !term && <Link className="home-row" to={`/vaults/${vault.id}`}>Open in editor</Link>}
        {term && !matches.length && <p role="status">{search.pending ? 'Searching…' : search.failed ? 'Search failed' : 'No matches'}</p>}
    </section>;
}
