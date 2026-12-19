// Vaults, the note tree, trash, links, search and history. Every write goes
// through here so SQLite, the Markdown mirror and the search index agree.
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import type { JSONContent } from '@tiptap/core';
import { markdown } from '../shared/schema.ts';
import { all, blobsDir, filesDir, get, HttpError, run, tx } from './db.ts';
import type { User } from './auth.ts';

export type Kind = 'note' | 'folder' | 'file';
export type Node = {
    id: number; vault_id: number; parent_id: number | null; name: string; kind: Kind; ext: string | null;
    reading_position: number | null; updated_at: string; deleted_at: string | null;
};
const columns = 'id, vault_id, parent_id, name, kind, ext, updated_at, deleted_at, reading_position';

export const node = (id: number) => get<Node>(`select ${columns} from nodes where id = ?`, id);

export function liveNode(id: number, vaultId?: number): Node {
    const found = node(id);
    if (!found || found.deleted_at || (vaultId !== undefined && found.vault_id !== vaultId)) throw new HttpError(404, 'Note unavailable.');
    return found;
}

export const tree = (vaultId: number) =>
    all<Node>(`select ${columns} from nodes where vault_id = ? and deleted_at is null order by name collate nocase`, vaultId);

// Names stay valid file names on every platform and in Markdown links.
export function cleanName(raw: unknown): string {
    const name = typeof raw === 'string' ? raw.normalize('NFC').trim() : '';
    if (!name || name.length > 255 || /[\\/:*?"<>|\u0000-\u001f]/.test(name) || /^\.+$/.test(name)) {
        throw new HttpError(400, 'Use a name without / \\ : * ? " < > |.');
    }
    return name;
}

// Siblings share a namespace per kind; duplicates get `-2`, `-3`, ...
export function freeName(vaultId: number, parentId: number | null, kind: Kind, name: string, ignore = 0): string {
    const taken = new Set(all<{ name: string }>(
        'select name from nodes where vault_id = ? and parent_id is ? and kind = ? and id != ? and deleted_at is null',
        vaultId, parentId, kind, ignore,
    ).map(row => row.name.toLowerCase()));
    if (!taken.has(name.toLowerCase())) return name;
    let n = 2;
    while (taken.has(`${name}-${n}`.toLowerCase())) n++;
    return `${name}-${n}`;
}

export function path(id: number): string {
    const parts: string[] = [];
    for (let current = node(id); current; current = current.parent_id ? node(current.parent_id) : undefined) {
        parts.unshift(current.kind === 'folder' ? current.name : `${current.name}${current.kind === 'note' ? '.md' : current.ext ? `.${current.ext}` : ''}`);
    }
    // A note's sub-notes live in a folder next to it: `A.md` and `A/B.md`.
    return '/' + parts.map((part, i) => (i < parts.length - 1 ? part.replace(/\.md$/, '') : part)).join('/');
}

function assertParent(vaultId: number, parentId: number | null, moving?: number) {
    if (parentId === null) return;
    const parent = liveNode(parentId, vaultId);
    if (parent.kind === 'file') throw new HttpError(400, 'Files cannot contain notes.');
    for (let current: Node | undefined = parent; current; current = current.parent_id ? node(current.parent_id) : undefined) {
        if (current.id === moving) throw new HttpError(400, 'A note cannot move inside itself.');
    }
}

// --- Markdown mirror -------------------------------------------------------

const mirrorPath = (vaultId: number, id: number) => join(filesDir, String(vaultId), path(id));

// The mirror is a convenience copy: a failed write (disk full, permissions)
// never loses an edit, because SQLite already committed it. Vaults with a
// failed write are rebuilt on the next start.
const stale = new Set<number>();
function writeMirror(vaultId: number, id: number, markdown: string) {
    try {
        const target = mirrorPath(vaultId, id);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(`${target}.tmp`, markdown);
        renameSync(`${target}.tmp`, target);
    } catch (error) {
        stale.add(vaultId);
        console.error(`mirror write failed for note ${id}:`, (error as Error).message);
    }
}

export function repairMirrors() {
    for (const { id } of all<{ id: number }>('select id from vaults')) mirrorVault(id);
}
export const mirrorsStale = () => stale.size > 0;

// Rebuild one vault's mirror from SQLite after renames, moves and deletes.
export function mirrorVault(vaultId: number) {
    try {
        rebuildMirror(vaultId);
        stale.delete(vaultId);
    } catch (error) {
        stale.add(vaultId);
        console.error(`mirror rebuild failed for vault ${vaultId}:`, (error as Error).message);
    }
}
function rebuildMirror(vaultId: number) {
    const root = join(filesDir, String(vaultId));
    const staging = `${root}.next`;
    rmSync(staging, { recursive: true, force: true });
    for (const note of all<{ id: number; markdown: string }>(
        `select n.id, d.markdown from nodes n join docs d on d.node_id = n.id where n.vault_id = ? and n.kind = 'note' and n.deleted_at is null`,
        vaultId,
    )) {
        const target = join(staging, path(note.id));
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, note.markdown);
    }
    mkdirSync(staging, { recursive: true });
    rmSync(root, { recursive: true, force: true });
    renameSync(staging, root);
}

// --- Links -----------------------------------------------------------------

// Resolve notes and attachments the same way for downloads and link rewrites.
export function resolvePath(vaultId: number, fromId: number | null, href: string): Node | undefined {
    if (/^[a-z][a-z0-9+.-]*:|^\/\/|^#/i.test(href)) return;
    let target = href.split('#')[0];
    try { target = decodeURIComponent(target); } catch { /* keep raw */ }
    const base = fromId && !target.startsWith('/') ? posix.dirname(path(fromId)) : '/';
    const parts = posix.resolve(base, target).split('/').filter(Boolean);
    const leaf = parts.pop();
    if (!leaf) return;
    const ext = posix.extname(leaf).slice(1).toLowerCase();
    if (!ext) return;
    let parent: number | null = null;
    for (const part of parts) {
        const found: { id: number } | undefined = get(
            `select id from nodes where vault_id = ? and parent_id is ? and kind != 'file' and name = ? collate nocase
             and deleted_at is null order by kind = 'folder' desc limit 1`, vaultId, parent, part);
        if (!found) return;
        parent = found.id;
    }
    return get<Node>(`select ${columns} from nodes where vault_id = ? and parent_id is ? and name = ? collate nocase
        and kind = ? and ext is ? and deleted_at is null`, vaultId, parent, leaf.slice(0, -ext.length - 1),
        ext === 'md' ? 'note' : 'file', ext === 'md' ? null : ext);
}

const hrefs = (markdown: string) => [...markdown.matchAll(/\]\(<?([^)>\s]+(?: [^)">]*?)?)>?(?:\s+"[^"]*")?\)/g)].map(m => m[1]);

export function indexNote(id: number, markdown: string) {
    const note = node(id)!;
    run('delete from links where source_id = ?', id);
    for (const href of hrefs(markdown)) {
        if (!/\.md(?:#|$)/i.test(href)) continue;
        const target = resolvePath(note.vault_id, id, href);
        if (target && target.id !== id) run('insert or ignore into links (source_id, target_id) values (?, ?)', id, target.id);
    }
    run('delete from search where node_id = ?', id);
    if (!note.deleted_at) run('insert into search (name, body, node_id) values (?, ?, ?)', note.name, markdown, id);
}

export const backlinks = (id: number) =>
    all<{ id: number; name: string }>(
        `select n.id, n.name from links l join nodes n on n.id = l.source_id where l.target_id = ? and n.deleted_at is null order by n.name`,
        id,
    );

// Renames and moves change paths. Record what every affected link resolves to
// beforehand, then rewrite the hrefs that no longer reach the same note.
export type LinkRecord = { source: number; href: string; target: number };
export function captureLinks(vaultId: number, id: number, live: Map<number, string>): LinkRecord[] {
    // The backlink index only covers notes. Moving a file (or its parent) also
    // needs incoming attachment links, including those in pre-existing vaults.
    const ids = subtree(id);
    const moved = new Set(ids);
    const sources = all<{ id: number; markdown: string }>(
        `with moved(id) as (select value from json_each(?))
         select n.id, d.markdown from nodes n join docs d on n.id = d.node_id
         where n.vault_id = ? and n.deleted_at is null and
            (n.id in moved or n.id in (select source_id from links where target_id in moved)
             or exists (select 1 from nodes where id in moved and kind = 'file'))
            and instr(d.markdown, '](') > 0`, JSON.stringify(ids), vaultId);
    for (const row of sources) if (!live.has(row.id)) live.set(row.id, row.markdown);
    const records: LinkRecord[] = [];
    for (const [source, text] of live) {
        for (const href of new Set(hrefs(text))) {
            const target = resolvePath(vaultId, source, href);
            if (target && (moved.has(source) || moved.has(target.id))) records.push({ source, href, target: target.id });
        }
    }
    return records;
}

export function brokenLinks(vaultId: number, records: LinkRecord[]) {
    const changes = new Map<number, Map<string, string>>();
    for (const { source, href, target } of records) {
        if (resolvePath(vaultId, source, href)?.id === target) continue;
        const next = path(target);
        const hash = href.includes('#') ? href.slice(href.indexOf('#')) : '';
        const map = changes.get(source) ?? new Map<string, string>();
        map.set(href, encodePath(next) + hash);
        changes.set(source, map);
    }
    return changes;
}

export const encodePath = (path: string) => encodeURI(path).replaceAll('#', '%23').replaceAll('(', '%28').replaceAll(')', '%29');

// Change only real links and image nodes, never matching text inside a code sample.
export function replaceHrefs(text: string, map: Map<string, string>) {
    const doc = markdown.parse(text);
    let changed = false;
    function visit(node: JSONContent) {
        const key = node.type === 'image' ? 'src' : node.type === 'link' ? 'href' : null;
        if (key && node.attrs && map.has(node.attrs[key])) {
            node.attrs[key] = map.get(node.attrs[key]);
            changed = true;
        }
        node.marks?.forEach(visit);
        node.content?.forEach(visit);
    }
    visit(doc);
    return changed ? markdown.serialize(doc) : text;
}

// --- Notes -----------------------------------------------------------------

export function markdownOf(id: number) {
    return get<{ markdown: string }>('select markdown from docs where node_id = ?', id)?.markdown ?? '';
}

// Called by sync after edits settle, and by MCP/import for direct writes.
export function saveMarkdown(id: number, markdown: string, user: User | null, state?: Uint8Array) {
    tx(() => {
        const before = get<{ markdown: string }>('select markdown from docs where node_id = ?', id);
        if (before?.markdown === markdown && !state) return;
        run(
            `insert into docs (node_id, markdown, state, editor_id) values (?, ?, ?, ?)
             on conflict (node_id) do update set markdown = excluded.markdown, state = coalesce(excluded.state, docs.state), editor_id = excluded.editor_id`,
            id, markdown, state ?? null, user?.id ?? null,
        );
        if (before?.markdown === markdown) return;
        run(`update nodes set updated_at = datetime('now') where id = ?`, id);
        indexNote(id, markdown);
    });
    const note = node(id)!;
    if (!note.deleted_at) writeMirror(note.vault_id, id, markdown);
}

export function create(vaultId: number, parentId: number | null, kind: Exclude<Kind, 'file'>, rawName: unknown, markdown = '', user: User | null = null) {
    const id = tx(() => {
        assertParent(vaultId, parentId);
        const name = freeName(vaultId, parentId, kind, cleanName(rawName));
        const id = Number(run('insert into nodes (vault_id, parent_id, name, kind) values (?, ?, ?, ?)', vaultId, parentId, name, kind).lastInsertRowid);
        if (kind === 'note') {
            run('insert into docs (node_id, markdown, editor_id) values (?, ?, ?)', id, markdown, user?.id ?? null);
            indexNote(id, markdown);
            if (markdown) snapshot(id, markdown, user, 'import');
        }
        return id;
    });
    if (kind === 'note') writeMirror(vaultId, id, markdown);
    return node(id)!;
}

export function relocate(current: Node, parentId: number | null, rawName: unknown) {
    const { id, vault_id, kind } = current;
    return tx(() => {
        assertParent(vault_id, parentId, id);
        const name = freeName(vault_id, parentId, kind, cleanName(rawName), id);
        run(`update nodes set reading_position = case when parent_id is ? then reading_position end, parent_id = ?, name = ?, updated_at = datetime('now') where id = ?`, parentId, parentId, name, id);
        if (kind === 'note') indexNote(id, markdownOf(id));
    });
}

const subtree = (id: number) =>
    all<{ id: number }>(
        `with recursive t(id) as (select ? union all select n.id from nodes n join t on n.parent_id = t.id) select id from t`,
        id,
    ).map(row => row.id);

// Deleting moves a note and everything under it to trash; links stay.
export function trash(id: number, user: User) {
    const current = liveNode(id);
    tx(() => {
        // Only live descendants join this trash entry; earlier deletions keep their own.
        for (const nodeId of subtree(id).filter(nodeId => !node(nodeId)!.deleted_at)) {
            const markdown = get<{ markdown: string }>('select markdown from docs where node_id = ?', nodeId)?.markdown;
            if (markdown) snapshot(nodeId, markdown, user, 'web');
            run(`update nodes set deleted_at = datetime('now'), deleted_by = ?, trash_root = ? where id = ?`, user.id, id, nodeId);
            run('delete from search where node_id = ?', nodeId);
            run('delete from pins where node_id = ?', nodeId);
        }
    });
    return current;
}

export const trashed = (vaultId: number) =>
    all<{ id: number; name: string; kind: Kind; deleted_at: string; deleted_by: string | null; count: number }>(
        `select n.id, n.name, n.kind, n.deleted_at, u.name deleted_by,
            (select count(*) from nodes c where c.trash_root = n.id) count
         from nodes n left join users u on u.id = n.deleted_by
         where n.vault_id = ? and n.trash_root = n.id order by n.deleted_at desc`,
        vaultId,
    );

export function restore(id: number) {
    const root = node(id);
    if (!root || get<{ r: number }>('select trash_root r from nodes where id = ?', id)?.r !== id) throw new HttpError(404, 'Not in trash.');
    return tx(() => {
        // The original parent may itself be gone; fall back to the vault root.
        const parent = root.parent_id ? node(root.parent_id) : undefined;
        const parentId = parent && !parent.deleted_at ? parent.id : null;
        const name = freeName(root.vault_id, parentId, root.kind, root.name, id);
        const restored = all<{ id: number }>(`select id from nodes where trash_root = ? and kind = 'note'`, id);
        run('update nodes set deleted_at = null, deleted_by = null, trash_root = null where trash_root = ?', id);
        run('update nodes set parent_id = ?, name = ? where id = ?', parentId, name, id);
        for (const note of restored) indexNote(note.id, markdownOf(note.id));
        return node(id)!;
    });
}

export function purge(id: number) {
    if (get<{ r: number }>('select trash_root r from nodes where id = ?', id)?.r !== id) throw new HttpError(404, 'Not in trash.');
    tx(() => {
        // Notes trashed separately earlier stay in trash; detach them first so
        // the cascade does not take them along. They restore to the vault root.
        for (const nodeId of subtree(id)) {
            if (nodeId !== id && get<{ r: number }>('select trash_root r from nodes where id = ?', nodeId)?.r === nodeId) {
                run('update nodes set parent_id = null where id = ?', nodeId);
            }
        }
        run('delete from nodes where id = ?', id);
    });
}

// --- History ---------------------------------------------------------------

// `keep`: the version is the state just before an agent edit or a restore,
// so retention never removes it.
export function snapshot(id: number, markdown: string, user: User | null, source: 'web' | 'mcp' | 'restore' | 'import', keep = false) {
    const last = get<{ id: number; markdown: string }>('select id, markdown from versions where node_id = ? order by id desc limit 1', id);
    if (last?.markdown === markdown) {
        if (keep) run('update versions set pinned = 1 where id = ?', last.id);
        return;
    }
    run('insert into versions (node_id, markdown, author_id, source, pinned) values (?, ?, ?, ?, ?)', id, markdown, user?.id ?? null, source, keep ? 1 : 0);
}

export const versions = (id: number) =>
    all<{ id: number; created_at: string; source: string; author: string | null; size: number }>(
        `select v.id, v.created_at, v.source, u.name author, length(v.markdown) size
         from versions v left join users u on u.id = v.author_id where v.node_id = ? order by v.id desc limit 200`,
        id,
    );

export const version = (noteId: number, id: number) =>
    get<{ markdown: string; created_at: string }>('select markdown, created_at from versions where node_id = ? and id = ?', noteId, id);

// Keep everything for 7 days, one per day to 90 days, then one per week.
// Snapshots taken before an agent edit or a restore are always kept, so an
// agent's change can be undone however old it is. Trash is purged after 30 days.
export function prune() {
    run(`delete from versions where created_at < datetime('now', '-7 days') and pinned = 0 and id not in (
        select max(id) from versions where created_at < datetime('now', '-7 days')
        group by node_id, case when created_at >= datetime('now', '-90 days') then date(created_at) else strftime('%Y-%W', created_at) end)`);
    for (const { id } of all<{ id: number }>(`select id from nodes where trash_root = id and deleted_at < datetime('now', '-30 days')`)) {
        if (node(id)) purge(id);
    }
    sweepBlobs();
}

// Attachment files whose node row is gone (purged, vault deleted).
export function sweepBlobs() {
    const live = new Set(all<{ id: number }>(`select id from nodes where kind = 'file'`).map(row => String(row.id)));
    for (const name of readdirSync(blobsDir)) if (/^\d+$/.test(name) && !live.has(name)) rmSync(join(blobsDir, name), { force: true });
}

// --- Search, recent, pins --------------------------------------------------

export function search(user: User, query: string, vaultId?: number) {
    const terms = query.trim().split(/\s+/).filter(Boolean).slice(0, 8).map(term => `"${term.replace(/"/g, '""')}"*`).join(' ');
    if (!terms) return [];
    return all<{ id: number; vault_id: number; vault: string; name: string; parent_id: number | null; snippet: string }>(
        `select n.id, n.vault_id, v.name vault, n.name, n.parent_id, snippet(search, 1, '', '', '…', 12) snippet
         from search s join nodes n on n.id = s.node_id join vaults v on v.id = n.vault_id
         where search match ? and n.deleted_at is null and (? is null or n.vault_id = ?)
           and (v.owner_id = ? or v.public = 1 or exists (select 1 from members m where m.vault_id = v.id and m.user_id = ?))
         order by rank limit 50`,
        terms, vaultId ?? null, vaultId ?? null, user.id, user.id,
    );
}

export const visibleVaults = (user: User) =>
    all<{ id: number; name: string; owner_id: number; public: number; shared: number; notes: number }>(
        `select v.id, v.name, v.owner_id, v.public,
            (select count(*) from members m where m.vault_id = v.id) shared,
            (select count(*) from nodes n where n.vault_id = v.id and n.kind = 'note' and n.deleted_at is null) notes
         from vaults v where v.owner_id = ? or v.public = 1 or exists (select 1 from members m where m.vault_id = v.id and m.user_id = ?)
         order by v.name collate nocase`,
        user.id, user.id,
    );

export const recent = (user: User) =>
    all<{ id: number; vault_id: number; vault: string; name: string; updated_at: string }>(
        `select n.id, n.vault_id, v.name vault, n.name, n.updated_at from nodes n join vaults v on v.id = n.vault_id
         where n.kind = 'note' and n.deleted_at is null
           and (v.owner_id = ? or v.public = 1 or exists (select 1 from members m where m.vault_id = v.id and m.user_id = ?))
         order by n.updated_at desc limit 6`,
        user.id, user.id,
    );

export const pins = (user: User, vaultId?: number) =>
    all<{ id: number; vault_id: number; vault: string; name: string }>(
        `select n.id, n.vault_id, v.name vault, n.name from pins p join nodes n on n.id = p.node_id join vaults v on v.id = n.vault_id
         where p.user_id = ? and n.deleted_at is null and (? is null or n.vault_id = ?)
           and (v.owner_id = ? or v.public = 1 or exists (select 1 from members m where m.vault_id = v.id and m.user_id = ?))
         order by n.name collate nocase`,
        user.id, vaultId ?? null, vaultId ?? null, user.id, user.id,
    );

// The vault's main note shares its name and sits at the root.
export const mainNote = (vaultId: number) =>
    get<{ id: number }>(
        `select n.id from nodes n join vaults v on v.id = n.vault_id
         where n.vault_id = ? and n.parent_id is null and n.kind = 'note' and n.deleted_at is null and n.name = v.name collate nocase`,
        vaultId,
    )?.id ?? null;
