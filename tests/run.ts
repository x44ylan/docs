// End-to-end suite. Starts the built app on a throwaway data folder with test
// Access keys, drives it through HTTP, MCP, WebSockets and a real browser, and
// writes artifacts/e2e/report.json plus screenshots.
//   npm run build && node tests/run.ts [check name prefix]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { Browser, Page } from 'playwright';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { env, token } from './access.ts';

const artifacts = 'artifacts/e2e';
mkdirSync(artifacts, { recursive: true });
let data: string | undefined;
const port = 3990 + Math.floor(Math.random() * 9);
const base = `http://127.0.0.1:${port}`;
const serverLog: string[] = [];
// The server can be restarted mid-run (persistence and reconnect checks).
let server: ReturnType<typeof spawn> | undefined;
async function start() {
    server = spawn(process.execPath, ['server/main.ts'], { env: { ...process.env, ...env, DOCS_DATA: data, PORT: String(port), APP_URL: base }, stdio: ['ignore', 'ignore', 'pipe'] });
    server.stderr!.on('data', chunk => serverLog.push(String(chunk)));
    await once(server, 'spawn');
    for (let i = 0; i < 100; i++) {
        if (server.exitCode !== null || server.signalCode !== null) throw new Error(`Server exited during startup (${server.signalCode ?? server.exitCode}). See ${artifacts}/report.json`);
        try { if ((await fetch(`${base}/up`)).ok) return; } catch { /* starting */ }
        await wait(100);
    }
    throw new Error('server did not start');
}
async function stop(signal: NodeJS.Signals = 'SIGTERM') {
    if (!server?.pid || server.exitCode !== null || server.signalCode !== null) return;
    const exited = once(server, 'exit');
    server.kill(signal);
    await exited;
}
let alex: string;
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
// Give slow runners room for autosave, but return on the first observed update.
// Only retry a false condition; request failures and assertions propagate.
async function until(label: string, ready: () => boolean | Promise<boolean>, timeout = 5000) {
    const deadline = performance.now() + timeout;
    let delay = 20;
    while (!await ready()) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw new Error(`Timed out waiting for ${label}`);
        await wait(Math.min(remaining, delay));
        delay = Math.min(250, delay * 2);
    }
}
async function call<T = any>(method: string, path: string, body?: unknown, who = alex): Promise<{ status: number; data: T }> {
    const r = await fetch(`${base}/api${path}`, { method, headers: { 'cf-access-jwt-assertion': who, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, data: text ? JSON.parse(text) : null };
}
async function mcp(name: string, args: unknown, who = alex) {
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'cf-access-jwt-assertion': who, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await r.json();
    if (result.isError) return { error: result.content[0].text as string };
    return JSON.parse(result.content[0].text);
}
function live(name: string, who = alex) {
    const doc = new Y.Doc();
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${port}/sync`, WebSocketPolyfill: class extends WebSocket { constructor(url: string) { super(url, { headers: { 'cf-access-jwt-assertion': who } }); } } });
    const provider = new HocuspocusProvider({ websocketProvider: socket, name, document: doc, token: 'access' });
    provider.attach();
    const synced = new Promise<void>((resolve, reject) => { provider.on('synced', () => resolve()); provider.on('authenticationFailed', () => reject(new Error('denied'))); setTimeout(() => reject(new Error('timeout')), 5000); });
    return { doc, provider, socket, synced, close: () => { provider.destroy(); socket.destroy(); } };
}

const checks: { name: string; ok: boolean; error?: string }[] = [];
const only = process.argv[2];
function fail(name: string, error: unknown) {
    checks.push({ name, ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) });
    console.error(`FAIL ${name}\n     ${error instanceof Error ? error.message : String(error)}`);
}
async function check(name: string, fn: () => Promise<void>) {
    if (only && !name.startsWith(only)) return;
    try { await fn(); checks.push({ name, ok: true }); console.log(`ok   ${name}`); }
    catch (error) { fail(name, error); }
    finally {
        // A failed check can leave a large document or a crashed renderer behind.
        if (browser) await Promise.allSettled(browser.contexts().map(context => context.close()));
    }
}

let browser: Browser | undefined;
try {
    if (!statSync('dist/index.html', { throwIfNoEntry: false })?.isFile() || !statSync('dist/assets', { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error('Missing client build (dist/index.html or dist/assets). Run npm run build before npm test.');
    }
    alex = await token('alex@example.test', { name: 'Alex' });
    const sam = await token('sam@example.test', { name: 'Sam' });
    data = mkdtempSync(join(tmpdir(), 'docs-e2e-'));
    await start();

    // --- Auth ------------------------------------------------------------
    await check('auth: missing, forged, wrong-audience, expired and service tokens are rejected', async () => {
        assert.equal((await fetch(`${base}/api/home`)).status, 401);
        const forged = alex.slice(0, -4) + 'AAAA';
        assert.equal((await call('GET', '/home', undefined, forged)).status, 403);
        const { SignJWT, generateKeyPair } = await import('jose');
        const other = await generateKeyPair('RS256');
        const wrongKey = await new SignJWT({ email: 'x@example.test' }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(`https://${env.CF_ACCESS_TEAM_DOMAIN}`).setAudience(env.CF_ACCESS_AUD).setSubject('x').setExpirationTime('1h').sign(other.privateKey);
        assert.equal((await call('GET', '/home', undefined, wrongKey)).status, 403);
        assert.equal((await call('GET', '/home', undefined, await token('x@example.test', { aud: 'other' }))).status, 403);
        assert.equal((await call('GET', '/home', undefined, await token('x@example.test', { exp: Math.floor(Date.now() / 1000) - 60 }))).status, 403);
        assert.equal((await call('GET', '/home', undefined, await token('svc@example.test', { common_name: 'svc' }))).status, 403);
        assert.equal((await call('GET', '/home', undefined, await token('agent@docs.x44ylan.com'))).status, 403);
        const cookie = await fetch(`${base}/api/home`, { headers: { cookie: `CF_Authorization=${alex}` } });
        assert.equal(cookie.status, 200);
    });

    const vault = (await call('POST', '/vaults', { name: 'Labs' })).data;
    const main = (await call('GET', `/vaults/${vault.id}`)).data.main as number;
    const child = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'Child', parent_id: main })).data;
    // The server atomically replaces the mirror after committing to SQLite.
    // Wait locally, then assert the result through the API as a client would.
    const waitForSave = (path: string, ...edits: string[]) => until(`edits in ${path}`, () => {
        const content = readFileSync(`${data}/files/${vault.id}/${path}`, 'utf8');
        return edits.every(edit => content.includes(edit));
    });
    // Filtered runs skip the earlier sign-in and sharing scenarios.
    const inviteSam = async () => {
        const me = (await call('GET', '/home', undefined, sam)).data.user;
        assert.equal((await call('POST', `/vaults/${vault.id}/members`, { email: 'sam@example.test' })).status, 204);
        return me;
    };

    await check('vaults: new vault has a main note; strangers cannot see it', async () => {
        assert.ok(main);
        assert.equal((await call('GET', `/vaults/${vault.id}`, undefined, sam)).status, 404);
        assert.equal((await call('GET', `/vaults/${vault.id}/nodes/${main}`, undefined, sam)).status, 404);
        assert.equal((await call('GET', `/vaults/${vault.id}/files?path=x.png`, undefined, sam)).status, 404);
        assert.equal((await mcp('read', { noteId: main }, sam)).error, 'Document unavailable, request invalid, or access denied.');
        await assert.rejects(live(`note:${main}`, sam).synced);
    });

    await check('tree: names are cleaned, duplicates get -2, a note cannot move into itself', async () => {
        assert.equal((await call('POST', `/vaults/${vault.id}/nodes`, { name: 'a/b' })).status, 400);
        const dup = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'child', parent_id: main })).data;
        assert.equal(dup.name, 'child-2');
        assert.equal((await call('PATCH', `/vaults/${vault.id}/nodes/${main}`, { parent_id: child.id })).status, 400);
        assert.equal((await call('PATCH', `/vaults/${vault.id}/nodes/${main}`, { parent_id: main })).status, 400);
        await call('DELETE', `/vaults/${vault.id}/nodes/${dup.id}`);
    });

    // --- Co-editing ------------------------------------------------------
    await check('co-editing: two editors merge concurrent typing; the Markdown file matches', async () => {
        const a = live(`note:${child.id}`);
        const b = live(`note:${child.id}`);
        await Promise.all([a.synced, b.synced]);
        const para = (doc: Y.Doc) => {
            const fragment = doc.getXmlFragment('default');
            if (!fragment.length) { const p = new Y.XmlElement('paragraph'); p.insert(0, [new Y.XmlText('')]); fragment.insert(0, [p]); }
            return (fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText;
        };
        para(a.doc);
        await until('second editor to receive the paragraph', () => b.doc.getXmlFragment('default').length > 0);
        para(a.doc).insert(0, 'alpha ');
        para(b.doc).insert(0, 'beta ');
        await waitForSave('Labs/Child.md', 'alpha', 'beta');
        const text = para(a.doc).toString();
        assert.ok(text.includes('alpha') && text.includes('beta'), text);
        assert.equal(para(b.doc).toString(), text);
        const saved = (await call('GET', `/vaults/${vault.id}/nodes/${child.id}`)).data.markdown;
        assert.ok(saved.includes('alpha') && saved.includes('beta'), saved);
        assert.equal(readFileSync(`${data}/files/${vault.id}/Labs/Child.md`, 'utf8'), saved);
        a.close(); b.close();
    });

    await check('co-editing: an agent replace reaches an open editor live and is versioned first', async () => {
        const a = live(`note:${main}`);
        await a.synced;
        await mcp('update', { noteId: main, operation: 'replace', content: '# Labs\n\nSee [Child](/Labs/Child.md).\n' });
        await until('live replacement', () => a.doc.getXmlFragment('default').toString().includes('/Labs/Child.md'));
        assert.match(a.doc.getXmlFragment('default').toString(), /href="\/Labs\/Child.md"/);
        const versions = (await call('GET', `/vaults/${vault.id}/nodes/${main}/versions`)).data;
        assert.ok(versions.some((v: { source: string }) => v.source === 'mcp'));
        a.close();
    });

    await check('co-editing: removing a member closes their live connection', async () => {
        const me = await inviteSam();
        const s = live(`note:${main}`, sam);
        await s.synced;
        const closed = new Promise<void>(resolve => s.provider.on('close', () => resolve()));
        await call('DELETE', `/vaults/${vault.id}/members/${me.id}`);
        await Promise.race([closed, wait(3000).then(() => { throw new Error('still connected'); })]);
        s.close();
    });

    // --- Links -----------------------------------------------------------
    await check('links: backlinks; rename and move rewrite links, including in open editors', async () => {
        assert.deepEqual((await mcp('backlinks', { noteId: child.id })).map((l: { id: number }) => l.id), [main]);
        const a = live(`note:${main}`);
        await a.synced;
        await call('PATCH', `/vaults/${vault.id}/nodes/${child.id}`, { name: 'Kid' });
        await until('renamed link', () => a.doc.getXmlFragment('default').toString().includes('/Labs/Kid.md'));
        assert.match(a.doc.getXmlFragment('default').toString(), /href="\/Labs\/Kid.md"/);
        await call('PATCH', `/vaults/${vault.id}/nodes/${child.id}`, { parent_id: null });
        await until('moved link', () => a.doc.getXmlFragment('default').toString().includes('href="/Kid.md"'));
        assert.match((await mcp('read', { noteId: main })).content, /\]\(\/Kid\.md\)/);
        await call('PATCH', `/vaults/${vault.id}/nodes/${child.id}`, { parent_id: main, name: 'Child' });
        await until('restored link', () => a.doc.getXmlFragment('default').toString().includes('/Labs/Child.md'));
        assert.match((await mcp('read', { noteId: main })).content, /\]\(\/Labs\/Child\.md\)/);
        a.close();
    });

    // --- Trash and history -------------------------------------------------
    await check('trash: delete hides note and sub-notes; restore brings them back; links survive', async () => {
        const grand = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'Grand', parent_id: child.id })).data;
        await call('DELETE', `/vaults/${vault.id}/nodes/${child.id}`);
        assert.equal((await call('GET', `/vaults/${vault.id}/nodes/${grand.id}`)).status, 404);
        assert.equal((await mcp('search', { query: 'alpha' })).data.length, 0);
        const trash = (await call('GET', `/vaults/${vault.id}/trash`)).data;
        assert.deepEqual(trash.filter((t: { id: number }) => t.id === child.id).map((t: { name: string; count: number }) => [t.name, t.count]), [['Child', 2]]);
        await call('POST', `/vaults/${vault.id}/trash/${child.id}`);
        assert.equal((await call('GET', `/vaults/${vault.id}/nodes/${grand.id}`)).status, 200);
        assert.deepEqual((await mcp('backlinks', { noteId: child.id })).map((l: { id: number }) => l.id), [main]);
        assert.equal((await mcp('search', { query: 'alpha' })).data.length, 1);
    });

    await check('trash: restoring when the parent is gone puts the note at the root', async () => {
        const parent = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'Box', kind: 'folder' })).data;
        const inner = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'Inner', parent_id: parent.id })).data;
        await call('DELETE', `/vaults/${vault.id}/nodes/${inner.id}`);
        await call('DELETE', `/vaults/${vault.id}/nodes/${parent.id}`);
        await call('DELETE', `/vaults/${vault.id}/trash/${parent.id}`);
        const restored = (await call('POST', `/vaults/${vault.id}/trash/${inner.id}`)).data;
        assert.equal(restored.parent_id, null);
    });

    await check('history: restore applies as an edit and is itself recoverable', async () => {
        const versions = (await call('GET', `/vaults/${vault.id}/nodes/${main}/versions`)).data;
        const first = versions.at(-1);
        const before = (await mcp('read', { noteId: main })).content;
        await call('POST', `/vaults/${vault.id}/nodes/${main}/versions/${first.id}/restore`);
        const after = (await mcp('read', { noteId: main })).content;
        assert.equal(after, (await call('GET', `/vaults/${vault.id}/nodes/${main}/versions/${first.id}`)).data.markdown);
        const latest = (await call('GET', `/vaults/${vault.id}/nodes/${main}/versions`)).data;
        const kept = await Promise.all(latest.map(async (v: { id: number }) => (await call('GET', `/vaults/${vault.id}/nodes/${main}/versions/${v.id}`)).data.markdown));
        assert.ok(kept.includes(before));
        await mcp('update', { noteId: main, operation: 'replace', content: before });
    });

    // --- MCP ------------------------------------------------------------
    await check('mcp: tools, arguments and errors match the previous server', async () => {
        const list = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
        const names = (await list.json()).result.tools.map((t: { name: string }) => t.name).sort();
        for (const name of ['backlinks', 'create', 'delete', 'list', 'me', 'move', 'read', 'search', 'update', 'vaults', 'create_vault']) assert.ok(names.includes(name), name);
        assert.equal((await mcp('me', {})).email, 'alex@example.test');
        const created = await mcp('create', { vaultId: vault.id, parentId: main, name: 'From agent', content: 'Hello' });
        assert.equal(created.parent_id, main);
        assert.equal((await mcp('update', { noteId: created.id, content: ' world' })).content, 'Hello world\n');
        assert.equal((await mcp('move', { noteId: created.id, parentId: null })).parent_id, null);
        assert.ok((await mcp('list', { vaultId: vault.id })).data.some((n: { id: number }) => n.id === created.id));
        assert.equal((await mcp('delete', { noteId: created.id })).trashed, true);
        assert.ok((await mcp('read', { noteId: created.id })).error);
        assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex, origin: 'https://evil.test', 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' })).status, 403);
        assert.equal((await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: '{}' })).status, 401);
    });

    // --- Sharing and public links ----------------------------------------
    await check('sharing: lookup, add, public, read-only link exposes only this vault', async () => {
        await call('GET', '/home', undefined, sam);
        const people = (await call('GET', `/vaults/${vault.id}/people?q=sam`)).data;
        assert.equal(people[0].email, 'sam@example.test');
        assert.equal((await call('POST', `/vaults/${vault.id}/members`, { email: 'nobody@example.test' })).status, 404);
        const other = (await call('POST', '/vaults', { name: 'Private' })).data;
        const shared = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data;
        assert.match(shared.share_token, /^[A-Za-z0-9_-]{22}$/);
        const page = await fetch(`${base}/share/${shared.share_token}`, { headers: { accept: 'application/json' } });
        const body = await page.json();
        assert.equal(body.name, 'Labs');
        assert.ok(!JSON.stringify(body).includes('Private'));
        const otherMain = (await call('GET', `/vaults/${other.id}`)).data.main;
        const leak = await (await fetch(`${base}/share/${shared.share_token}?file=${otherMain}`, { headers: { accept: 'application/json' } })).json();
        assert.equal(leak.note, null);
        assert.match(await (await fetch(`${base}/share/${shared.share_token}`)).text(), /\.\/build\/assets\//);
        await call('PATCH', `/vaults/${vault.id}/share`, { link: false });
        assert.equal((await fetch(`${base}/share/${shared.share_token}`, { headers: { accept: 'application/json' } })).status, 404);
        await call('PATCH', `/vaults/${other.id}/share`, { public: true });
        assert.ok((await call('GET', '/home', undefined, sam)).data.vaults.some((v: { id: number }) => v.id === other.id));
    });

    // --- Files, import, export ------------------------------------------
    await check('files: upload, relative image path, bad type rejected; export/import round trip', async () => {
        const form = new FormData();
        form.set('file', new File([readFileSync('public/icon.png')], 'shot.png', { type: 'image/png' }));
        const up = await fetch(`${base}/api/vaults/${vault.id}/nodes/${child.id}/files`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex }, body: form });
        const file = await up.json();
        assert.equal(file.src, 'shot.png', JSON.stringify(file));
        const img = await fetch(`${base}/api/vaults/${vault.id}/files?from=${child.id}&path=shot.png`, { headers: { 'cf-access-jwt-assertion': alex } });
        assert.equal(img.headers.get('content-type'), 'image/png');
        const bad = new FormData();
        bad.set('file', new File(['<script>'], 'x.html'));
        assert.equal((await fetch(`${base}/api/vaults/${vault.id}/nodes/${child.id}/files`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex }, body: bad })).status, 400);
        const zip = await (await fetch(`${base}/api/vaults/${vault.id}/export`, { headers: { 'cf-access-jwt-assertion': alex } })).arrayBuffer();
        const back = new FormData();
        back.set('file', new File([zip], 'Copy.zip'));
        const imported = await (await fetch(`${base}/api/import`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex }, body: back })).json();
        const copy = (await call('GET', `/vaults/${imported.id}`)).data;
        const names = copy.nodes.map((n: { name: string }) => n.name).sort();
        assert.ok(names.includes('Labs') && names.includes('Child') && names.includes('shot'), names.join());
        const labs = copy.nodes.find((n: { name: string; parent_id: number | null }) => n.name === 'Labs' && !n.parent_id);
        assert.ok(copy.nodes.some((n: { name: string; parent_id: number }) => n.name === 'Child' && n.parent_id === labs.id));
    });

    // --- Failure cases ----------------------------------------------------
    await check('markdown: front matter, HTML, escapes, hashtags and angle links survive a round trip', async () => {
        const text = [
            '---', 'title: Plan', 'tags: [a, b]', '---', '',
            '# Heading', '', '<div>raw html</div> & ATT&CK snake_case \\*not em\\* #tag <https://example.test>', '',
            '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '- [ ] todo', '- [x] done', '',
            '```mermaid', 'graph TD', '  A --> B', '```', '',
        ].join('\n');
        const note = await mcp('create', { vaultId: vault.id, name: 'Fidelity', content: text });
        const once = (await mcp('read', { noteId: note.id })).content;
        assert.match(once, /^---\ntitle: Plan\ntags: \[a, b\]\n---\n/);
        // Open it live, then make an unrelated edit: everything else is kept.
        const a = live(`note:${note.id}`);
        await a.synced;
        await mcp('update', { noteId: note.id, content: '\n\ntail\n' });
        await until('live Markdown update', () => a.doc.getXmlFragment('default').toString().includes('tail'));
        const saved = (await mcp('read', { noteId: note.id })).content;
        assert.equal(saved, `${once.replace(/\n$/, '')}\n\ntail\n`);
        for (const piece of ['<div>raw html</div>', 'ATT&CK', 'snake_case', '\\*not em\\*', '#tag', 'https://example.test', '| 1 | 2 |', '- [x] done', '```mermaid']) {
            assert.ok(saved.includes(piece), `lost ${piece}\n${saved}`);
        }
        a.close();
        await mcp('delete', { noteId: note.id });
    });

    await check('co-editing: an editor that disconnects mid-edit merges its offline changes on reconnect', async () => {
        const note = await mcp('create', { vaultId: vault.id, name: 'Offline', content: 'shared\n' });
        const a = live(`note:${note.id}`);
        const b = live(`note:${note.id}`);
        await Promise.all([a.synced, b.synced]);
        a.socket.disconnect();
        const text = (doc: Y.Doc) => ((doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText);
        text(a.doc).insert(0, 'offline-a ');
        text(b.doc).insert(0, 'online-b ');
        await wait(500);
        assert.doesNotMatch(text(b.doc).toString(), /offline-a/);
        assert.doesNotMatch(text(a.doc).toString(), /online-b/);
        await a.socket.connect();
        await waitForSave('Offline.md', 'offline-a', 'online-b');
        const saved = (await mcp('read', { noteId: note.id })).content;
        assert.ok(saved.includes('offline-a') && saved.includes('online-b') && saved.includes('shared'), saved);
        a.close(); b.close();
    });

    await check('co-editing: edits survive a server restart; open editors reconnect and keep syncing', async () => {
        const note = await mcp('create', { vaultId: vault.id, name: 'Restart', content: 'before\n' });
        const a = live(`note:${note.id}`);
        await a.synced;
        const p = (a.doc.getXmlFragment('default').get(0) as Y.XmlElement).get(0) as Y.XmlText;
        p.insert(0, 'typed ');
        await until('edit acknowledgement', () => !a.provider.hasUnsyncedChanges);
        await stop('SIGTERM');
        await start();
        assert.match((await mcp('read', { noteId: note.id })).content, /typed before/);
        // The open editor reconnects on its own and its next edit is saved.
        await new Promise<void>((resolve, reject) => { a.provider.on('synced', () => resolve()); setTimeout(() => reject(new Error('no reconnect')), 15000); });
        p.insert(0, 'again ');
        await waitForSave('Restart.md', 'again typed before');
        assert.match((await mcp('read', { noteId: note.id })).content, /again typed before/);
        a.close();
    });

    await check('storage: a crash loses no committed edit and the Markdown mirror is rebuilt on start', async () => {
        const note = await mcp('create', { vaultId: vault.id, name: 'Crash', content: 'kept\n' });
        const file = `${data}/files/${vault.id}/Crash.md`;
        writeFileSync(file, 'tampered');
        rmSync(`${data}/files/${vault.id}/Labs.md`);
        await stop('SIGKILL');
        await start();
        assert.equal(readFileSync(file, 'utf8'), 'kept\n');
        assert.equal(readFileSync(`${data}/files/${vault.id}/Labs.md`, 'utf8'), (await mcp('read', { noteId: main })).content);
        await mcp('delete', { noteId: note.id });
    });

    await check('storage: a failed mirror write never fails the edit', async () => {
        const note = await mcp('create', { vaultId: vault.id, name: 'Readonly', content: 'one\n' });
        const dir = `${data}/files/${vault.id}`;
        chmodSync(dir, 0o500);
        try {
            const after = await mcp('update', { noteId: note.id, content: '\n\ntwo\n' });
            assert.equal(after.content, 'one\n\ntwo\n');
        } finally {
            chmodSync(dir, 0o700);
        }
        await mcp('delete', { noteId: note.id });
    });

    await check('links: a note in another vault, in trash, or open elsewhere is handled on rename', async () => {
        const other = (await call('POST', '/vaults', { name: 'Elsewhere' })).data;
        const otherMain = (await call('GET', `/vaults/${other.id}`)).data.main;
        await mcp('update', { noteId: otherMain, operation: 'replace', content: 'Cross [x](/Labs/Child.md)\n' });
        const target = await mcp('create', { vaultId: vault.id, name: 'Target', content: '' });
        const trashed = await mcp('create', { vaultId: vault.id, name: 'Gone', content: 'see [t](/Target.md)\n' });
        await mcp('delete', { noteId: trashed.id });
        await call('PATCH', `/vaults/${vault.id}/nodes/${target.id}`, { name: 'Target2' });
        // Other vaults never resolve into this one, so they are untouched.
        assert.equal((await mcp('read', { noteId: otherMain })).content, 'Cross [x](/Labs/Child.md)\n');
        // A note in trash keeps its text; after restore the link shows as broken.
        await call('POST', `/vaults/${vault.id}/trash/${trashed.id}`);
        assert.equal((await mcp('read', { noteId: trashed.id })).content, 'see [t](/Target.md)\n');
        assert.deepEqual(await mcp('backlinks', { noteId: target.id }), []);
        await mcp('delete', { noteId: trashed.id });
        await mcp('delete', { noteId: target.id });
    });

    await check('history: retention keeps every pre-agent version; trash empties after 30 days', async () => {
        const note = await mcp('create', { vaultId: vault.id, name: 'Old', content: 'v1\n' });
        await mcp('update', { noteId: note.id, operation: 'replace', content: 'v2\n' });
        await mcp('update', { noteId: note.id, operation: 'replace', content: 'v3\n' });
        const doomed = await mcp('create', { vaultId: vault.id, name: 'Doomed', content: 'x\n' });
        await mcp('delete', { noteId: doomed.id });
        await stop();
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(`${data}/db.sqlite`);
        db.prepare(`update versions set created_at = datetime('now', '-200 days') where node_id = ?`).run(note.id);
        db.prepare(`update nodes set deleted_at = datetime('now', '-31 days') where id = ?`).run(doomed.id);
        db.close();
        await start();
        const versions = (await call('GET', `/vaults/${vault.id}/nodes/${note.id}/versions`)).data;
        const bodies = await Promise.all(versions.map(async (v: { id: number }) => (await call('GET', `/vaults/${vault.id}/nodes/${note.id}/versions/${v.id}`)).data.markdown));
        assert.ok(bodies.includes('v1\n') && bodies.includes('v2\n'), JSON.stringify(bodies));
        assert.ok(!(await call('GET', `/vaults/${vault.id}/trash`)).data.some((t: { id: number }) => t.id === doomed.id));
        await mcp('delete', { noteId: note.id });
    });

    await check('auth: a changed email is a new account with no access; a member keeps access after rename', async () => {
        const renamed = await token('alex.new@example.test', { sub: 'alex@example.test' });
        assert.equal((await call('GET', `/vaults/${vault.id}`, undefined, renamed)).status, 404);
        assert.equal((await call('PATCH', '/me', { name: 'Alexandra' })).status, 200);
        assert.equal((await call('GET', `/vaults/${vault.id}`)).status, 200);
        await call('PATCH', '/me', { name: 'Alex' });
    });

    await check('sharing: public links never expose trash, history, files of other vaults or MCP', async () => {
        const shared = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        const hidden = await mcp('create', { vaultId: vault.id, name: 'Hidden', content: 'secret\n' });
        await mcp('delete', { noteId: hidden.id });
        const body = await (await fetch(`${base}/share/${shared}`, { headers: { accept: 'application/json' } })).json();
        assert.ok(!body.nodes.some((n: { id: number }) => n.id === hidden.id));
        assert.equal((await (await fetch(`${base}/share/${shared}?file=${hidden.id}`, { headers: { accept: 'application/json' } })).json()).note, null);
        for (const path of [`/api/vaults/${vault.id}/trash`, `/api/vaults/${vault.id}/nodes/${main}/versions`, '/mcp']) {
            assert.notEqual((await fetch(`${base}${path}`)).status, 200, path);
        }
        assert.equal((await fetch(`${base}/share/${shared}/files?path=../../db.sqlite`)).status, 404);
        await call('PATCH', `/vaults/${vault.id}/share`, { link: false });
    });

    await check('tree: moving across vaults is refused; a member can rename and move', async () => {
        const other = (await call('POST', '/vaults', { name: 'Across' })).data;
        const otherMain = (await call('GET', `/vaults/${other.id}`)).data.main;
        assert.equal((await call('PATCH', `/vaults/${vault.id}/nodes/${child.id}`, { parent_id: otherMain })).status, 404);
        await call('POST', `/vaults/${vault.id}/members`, { email: 'sam@example.test' });
        const note = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'By Sam' }, sam)).data;
        assert.equal((await call('PATCH', `/vaults/${vault.id}/nodes/${note.id}`, { name: 'By Sam 2', parent_id: main }, sam)).status, 200);
        await call('DELETE', `/vaults/${vault.id}/nodes/${note.id}`, undefined, sam);
    });

    await check('backups: a backup restores into a working app with the same notes, links and attachments', async () => {
        const dir = mkdtempSync('/tmp/docs-backups-');
        const file = execFileSync('node', ['server/backup.ts', dir], { env: { ...process.env, DOCS_DATA: data }, encoding: 'utf8' }).trim();
        const check = JSON.parse(execFileSync('node', ['server/backup.ts', '--check', file], { encoding: 'utf8' }));
        assert.equal(check.integrity, 'ok');
        // Restore into an empty data folder and start a second app on it.
        const restored = mkdtempSync('/tmp/docs-restored-');
        execFileSync('tar', ['-xzf', file, '-C', restored]);
        const port2 = port + 20;
        const second = spawn('node', ['server/main.ts'], { env: { ...process.env, ...env, DOCS_DATA: restored, PORT: String(port2) }, stdio: 'ignore' });
        try {
            const base2 = `http://127.0.0.1:${port2}`;
            for (let i = 0; i < 100; i++) { try { if ((await fetch(`${base2}/up`)).ok) break; } catch { /* starting */ } await wait(100); }
            const get = async (path: string, b = base) => (await fetch(`${b}/api${path}`, { headers: { 'cf-access-jwt-assertion': alex } })).json();
            const [before, after] = [await get(`/vaults/${vault.id}`), await get(`/vaults/${vault.id}`, base2)];
            assert.deepEqual(after.nodes.map((n: { id: number; name: string }) => [n.id, n.name]), before.nodes.map((n: { id: number; name: string }) => [n.id, n.name]));
            for (const n of before.nodes.filter((n: { kind: string }) => n.kind === 'note')) {
                const [a, b] = [await get(`/vaults/${vault.id}/nodes/${n.id}`), await get(`/vaults/${vault.id}/nodes/${n.id}`, base2)];
                assert.equal(b.markdown, a.markdown, `note ${n.name}`);
                assert.deepEqual(b.backlinks, a.backlinks);
            }
            const shot = before.nodes.find((n: { kind: string }) => n.kind === 'file');
            if (shot) assert.equal((await fetch(`${base2}/api/vaults/${vault.id}/files?path=/${encodeURIComponent(`Labs/${shot.name}.${shot.ext}`)}`, { headers: { 'cf-access-jwt-assertion': alex } })).status, 200);
            assert.equal(readFileSync(`${restored}/files/${vault.id}/Labs.md`, 'utf8'), (await get(`/vaults/${vault.id}/nodes/${main}`)).markdown);
        } finally {
            second.kill('SIGKILL');
            rmSync(restored, { recursive: true, force: true });
            rmSync(dir, { recursive: true, force: true });
        }
    });

    await check('memory: idle documents are unloaded once their editors leave', async () => {
        const notes = await Promise.all([1, 2, 3].map(i => mcp('create', { vaultId: vault.id, name: `Idle ${i}`, content: `${i}\n` })));
        const sessions = notes.map(n => live(`note:${n.id}`));
        await Promise.all(sessions.map(s => s.synced));
        const loaded = async () => (await (await fetch(`${base}/up?documents`)).text()).split(' ').slice(1);
        const before = await loaded();
        assert.ok(notes.every(n => before.includes(`note:${n.id}`)), before.join());
        sessions.forEach(s => s.close());
        await until('idle documents to unload', async () => {
            const current = await loaded();
            return notes.every(n => !current.includes(`note:${n.id}`));
        });
        const after = await loaded();
        assert.ok(notes.every(n => !after.includes(`note:${n.id}`)), after.join());
        for (const n of notes) await mcp('delete', { noteId: n.id });
    });

    // Mutations must leave the old tree intact on failure. Successful moves
    // must keep the same attachment even if its old filename exists at the destination.
    await check('regression: invalid rename rolls back the accompanying move', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Atomic', content: 'Keep this' });
        const path = `/vaults/${vault.id}/nodes/${item.id}`;
        assert.equal((await call('PATCH', path, { parent_id: main, name: 'bad/name' })).status, 400);
        assert.equal((await call('GET', path)).data.parent_id, null);
    });

    await check('regression: moving a note and renaming its image keep the original download and size', async () => {
        const box = (await call('POST', '/vaults', { name: 'Pictures' })).data;
        const root = (await call('GET', `/vaults/${box.id}`)).data.main;
        const item = await mcp('create', { vaultId: box.id, parentId: root, name: 'Slide', content: '' });
        const upload = async (id: number, bytes: Uint8Array) => {
            const form = new FormData();
            form.set('file', new File([new Uint8Array(bytes)], 'My photo.png', { type: 'image/png' }));
            const response = await fetch(`${base}/api/vaults/${box.id}/nodes/${id}/files`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex }, body: form });
            assert.equal(response.status, 201);
            return response.json();
        };
        const original = readFileSync('public/icon.png');
        const image = await upload(item.id, original);
        await upload(root, new Uint8Array([0]));
        await mcp('update', { noteId: item.id, operation: 'replace', content: `![Photo](${image.src} "{width=180}")\n` });
        const verify = async () => {
            const { content } = await mcp('read', { noteId: item.id });
            const path = /!\[Photo\]\((\S+) "\{width=180\}"\)/.exec(content)?.[1];
            assert.ok(path, content);
            const res = await fetch(`${base}/api/vaults/${box.id}/files?from=${item.id}&path=${encodeURIComponent(path)}`, { headers: { 'cf-access-jwt-assertion': alex } });
            assert.equal(res.status, 200);
            assert.ok(Buffer.from(await res.arrayBuffer()).equals(original), 'move substituted another image');
        };
        await mcp('move', { noteId: item.id, parentId: null });
        await verify();
        await mcp('rename_item', { vaultId: box.id, nodeId: image.id, name: 'New photo' });
        await verify();
    });

    await check('regression: restoring a subtree rebuilds backlinks after all children return', async () => {
        const parent = await mcp('create', { vaultId: vault.id, name: 'RestoreTree', content: '' });
        const target = await mcp('create', { vaultId: vault.id, parentId: parent.id, name: 'Target', content: '' });
        await mcp('update', { noteId: parent.id, content: '[child](/RestoreTree/Target.md)' });
        await mcp('delete', { noteId: parent.id });
        await call('POST', `/vaults/${vault.id}/trash/${parent.id}`);
        assert.deepEqual((await mcp('backlinks', { noteId: target.id })).map((link: { id: number }) => link.id), [parent.id]);
    });

    await check('regression: a move before autosave uses the live image path and skips code samples', async () => {
        const item = await mcp('create', { vaultId: vault.id, parentId: main, name: 'Unsaved image', content: 'Text\n\n```md\n![Demo](fresh.png)\n```\n' });
        const form = new FormData();
        form.set('file', new File([readFileSync('public/icon.png')], 'fresh.png', { type: 'image/png' }));
        const upload = await fetch(`${base}/api/vaults/${vault.id}/nodes/${item.id}/files`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex }, body: form });
        assert.equal(upload.status, 201);
        const a = live(`note:${item.id}`);
        const b = live(`note:${item.id}`);
        try {
            await Promise.all([a.synced, b.synced]);
            const image = new Y.XmlElement('image');
            image.setAttribute('src', 'fresh.png');
            image.setAttribute('alt', 'Live');
            (a.doc.getXmlFragment('default').get(0) as Y.XmlElement).insert(1, [image]);
            for (let i = 0; i < 40 && !b.doc.getXmlFragment('default').toString().includes('Live'); i++) await wait(25);
            assert.match(b.doc.getXmlFragment('default').toString(), /Live/);
            await mcp('move', { noteId: item.id, parentId: null });
            await until('moved image path', () => b.doc.getXmlFragment('default').toString().includes('src="/Labs/fresh.png"'));
            const text = b.doc.getXmlFragment('default').toString();
            assert.match(text, /src="\/Labs\/fresh.png"/);
            assert.ok(text.includes('![Demo](fresh.png)'), 'rewrote literal code');
        } finally { a.close(); b.close(); }
    });

    // --- Browser ----------------------------------------------------------
    // Filtered HTTP, MCP and sync checks don't need a Chromium installation.
    const newContext = async (options: Parameters<Browser['newContext']>[0]) => {
        browser ??= await (await import('playwright')).chromium.launch();
        return browser.newContext(options);
    };
    const open = async (viewport: { width: number; height: number }, who = alex, theme: 'light' | 'dark' = 'light', touch = false) => {
        // Like Cloudflare: the CF_Authorization cookie rides on every request,
        // including the WebSocket upgrade.
        const context = await newContext({ viewport, colorScheme: theme, hasTouch: touch, isMobile: touch });
        await context.addCookies([{ name: 'CF_Authorization', value: who, url: base }]);
        // Top-level page only: sandboxed preview frames have no storage.
        await context.addInitScript(() => { if (window === window.top && !localStorage.getItem('mode')) localStorage.setItem('mode', 'edit'); });
        await context.grantPermissions(['clipboard-read', 'clipboard-write']);
        const page = await context.newPage();
        const errors: string[] = [];
        page.on('pageerror', e => errors.push(e.message));
        return { page, errors };
    };
    const editorReady = (page: Page, timeout = 10_000) => page.locator('.note .ProseMirror[contenteditable="true"]').waitFor({ timeout });
    // Keep one line below the navbar and the formatting toolbar unframed.
    const checkNavbar = async (page: Page) => {
        const bar = page.locator('header');
        const style = await bar.evaluate(el => {
            const label = el.querySelector('[aria-current="page"], [aria-label$=", show notes"], input') ?? el;
            const type = getComputedStyle(label);
            return { border: getComputedStyle(el).borderBottomWidth, size: type.fontSize, family: type.fontFamily };
        });
        assert.equal(style.border, '1px');
        assert.equal(style.size, '13px');
        assert.match(style.family, /mono/i);
        assert.ok(await bar.locator('[role="toolbar"]').evaluateAll(bars => bars.every(el => getComputedStyle(el).borderTopWidth === '0px')));
    };

    await check('regression: a slow note switch cannot leave the previous note editable', async () => {
        const first = await mcp('create', { vaultId: vault.id, name: 'Slow first', content: 'First body' });
        const second = await mcp('create', { vaultId: vault.id, name: 'Slow second', content: 'Second body' });
        const { page, errors } = await open({ width: 1440, height: 900 });
        await page.goto(`${base}/vaults/${vault.id}?file=${first.id}`);
        await editorReady(page);
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        await page.route(`**/nodes/${second.id}`, async route => { await pending; await route.continue(); });
        try {
            await page.getByRole('tree').getByRole('button', { name: 'Slow second', exact: true }).click();
            await page.waitForURL(`**file=${second.id}`);
            await page.locator('.ProseMirror[contenteditable=true]', { hasText: 'First body' }).waitFor({ state: 'hidden', timeout: 1200 });
        } finally { release(); }
        await page.locator('.ProseMirror[contenteditable=true]', { hasText: 'Second body' }).waitFor({ timeout: 5000 });
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('regression: a slow search cannot replace a newer result', async () => {
        const { page, errors } = await open({ width: 390, height: 844 });
        await page.goto(`${base}/vaults/${vault.id}?file=${main}`);
        await editorReady(page);
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        await page.route('**/api/search?*', async route => {
            const name = new URL(route.request().url()).searchParams.get('q');
            if (name === 'Earlier') await pending;
            await route.fulfill({ json: [{ id: name === 'Earlier' ? main : child.id, name, path: `/${name}.md`, vault_id: vault.id, vault: 'Labs', snippet: '' }] });
        });
        await page.keyboard.press('ControlOrMeta+k');
        const input = page.getByPlaceholder('Search notes');
        const sent = page.waitForRequest('**/api/search?paths=1&q=Earlier');
        await input.fill('Earlier');
        await sent;
        await input.fill('Latest');
        const latest = page.getByRole('option', { name: /Latest/ });
        await latest.waitFor({ timeout: 4000 });
        release();
        await page.unrouteAll({ behavior: 'wait' });
        await page.waitForLoadState('networkidle');
        assert.equal(await latest.count(), 1);
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: two people see each other typing, with named cursors', async () => {
        await inviteSam();
        const a = await open({ width: 1280, height: 800 });
        const b = await open({ width: 1280, height: 800 }, sam);
        await a.page.goto(`${base}/vaults/${vault.id}?file=${child.id}`);
        await b.page.goto(`${base}/vaults/${vault.id}?file=${child.id}`);
        await Promise.all([editorReady(a.page), editorReady(b.page)]);
        await a.page.locator('.note .ProseMirror').click();
        await a.page.keyboard.press('ControlOrMeta+End');
        await a.page.keyboard.type(' from-alex');
        await b.page.locator('.note .ProseMirror').click();
        await b.page.keyboard.press('ControlOrMeta+End');
        await b.page.keyboard.type(' from-sam');
        await wait(800);
        for (const p of [a.page, b.page]) {
            const text = await p.locator('.note .ProseMirror').innerText();
            assert.ok(text.includes('from-alex') && text.includes('from-sam'), text);
        }
        assert.equal(await a.page.locator('.collaboration-carets__label', { hasText: 'Sam' }).count(), 1);
        assert.ok(await a.page.getByLabel(/Also here: Sam/).isVisible());
        await a.page.screenshot({ path: `${artifacts}/coediting.png` });
        assert.deepEqual([...a.errors, ...b.errors], []);
        await a.page.context().close(); await b.page.context().close();
    });

    // The offline dot must follow the title even when it truncates, stay clear of
    // the action buttons, and disappear when connectivity returns.
    await check('browser: connection dot follows the title on desktop and phone', async () => {
        const { page, errors } = await open({ width: 1440, height: 844 });
        const item = await mcp('create', { vaultId: vault.id, name: 'Connection status on a long note title', content: 'Offline check' });
        await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
        await editorReady(page);
        const dot = page.getByRole('status', { name: 'Offline' });
        await page.context().setOffline(true);
        await dot.waitFor({ timeout: 3000 });
        for (const width of [1440, 390, 320]) {
            await page.setViewportSize({ width, height: 844 });
            const title = page.getByRole('navigation', { name: 'Breadcrumb' }).locator(width === 1440 ? '[aria-current=page]' : 'button[aria-label$=", show notes"]');
            const label = (await title.boundingBox())!;
            const mark = (await dot.locator('span').boundingBox())!;
            const tools = (await page.getByRole('button', { name: 'Formatting' }).boundingBox())!;
            const gap = mark.x - label.x - label.width;
            assert.ok(gap >= 0 && gap <= 12, `dot is ${gap}px from title at ${width}px`);
            assert.ok(mark.x + mark.width <= tools.x);
            await page.screenshot({ path: `${artifacts}/offline-${width}.png` });
        }
        await page.context().setOffline(false);
        await dot.waitFor({ state: 'detached', timeout: 15000 });
        await call('DELETE', `/vaults/${vault.id}/nodes/${item.id}`);
        assert.deepEqual(errors, []);
    });

    await check('browser: tree changes by others and agents appear live; offline edits sync on reconnect', async () => {
        await inviteSam();
        const { page, errors } = await open({ width: 1440, height: 900 });
        await page.goto(`${base}/vaults/${vault.id}?file=${main}`);
        await editorReady(page);
        const tree = page.getByRole('navigation', { name: 'Notes' });
        // Another person adds a note; an agent renames it.
        const added = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'Live added' }, sam)).data;
        await tree.locator('[data-node] button', { hasText: 'Live added' }).first().waitFor({ timeout: 5000 });
        await mcp('move', { noteId: added.id, parentId: null });
        await call('PATCH', `/vaults/${vault.id}/nodes/${added.id}`, { name: 'Live renamed' });
        await tree.locator('[data-node] button', { hasText: 'Live renamed' }).first().waitFor({ timeout: 5000 });
        // Go offline, type, come back: the edit is saved and the dot clears.
        await page.locator('.note .ProseMirror').click();
        await page.keyboard.press('ControlOrMeta+End');
        await page.context().setOffline(true);
        await page.evaluate(() => dispatchEvent(new Event('offline')));
        await page.keyboard.type(' typed-offline');
        await page.getByRole('status', { name: 'Offline' }).waitFor({ timeout: 15000 });
        await page.context().setOffline(false);
        await page.evaluate(() => dispatchEvent(new Event('online')));
        await page.getByRole('status', { name: 'Offline' }).waitFor({ state: 'detached', timeout: 20000 });
        await waitForSave('Labs.md', 'typed-offline');
        assert.match((await mcp('read', { noteId: main })).content, /typed-offline/);
        await call('DELETE', `/vaults/${vault.id}/nodes/${added.id}`);
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    // Drag in both directions, preserve widths across reloads, reset and ensure
    // neither the editor nor shared pages inherit desktop handles on phones.
    await check('browser: resize both sidebars on notes and shared pages', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Resizable', content: '# Start\n\n## Finish\n' });
        const token = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        for (const path of [`/vaults/${vault.id}`, `/share/${token}`]) {
            const { page, errors } = await open({ width: 1440, height: 900 });
            await page.goto(`${base}${path}?file=${item.id}`);
            const left = page.getByRole('separator', { name: 'Resize notes sidebar' });
            const right = page.getByRole('separator', { name: 'Resize outline' });
            const widths = async () => {
                await right.waitFor({ timeout: 5000 });
                return Promise.all([page.locator('aside').first(), page.getByRole('navigation', { name: 'On this page' })]
                    .map(panel => panel.evaluate(el => el.getBoundingClientRect().width)));
            };
            const [a, b] = await widths();
            for (const [handle, delta] of [[left, 60], [right, -48]] as const) {
                await handle.hover();
                const box = (await handle.boundingBox())!;
                await page.mouse.down();
                await page.mouse.move(box.x + box.width / 2 + delta, box.y + box.height / 2, { steps: 6 });
                await page.mouse.up();
            }
            assert.deepEqual(await widths(), [a + 60, b + 48]);
            await page.reload();
            assert.deepEqual(await widths(), [a + 60, b + 48]);
            await right.press('ArrowRight');
            assert.deepEqual(await widths(), [a + 60, b + 32]);
            await left.dblclick();
            await right.dblclick();
            assert.deepEqual(await widths(), [a, b]);
            await page.setViewportSize({ width: 390, height: 844 });
            assert.equal(await page.getByRole('separator', { name: /Resize/ }).count(), 0);
            assert.deepEqual(errors, []);
            await page.context().close();
        }
    });

    // Exercise actual input: scroll locks, overlays, and nested scroll containers
    // can block gestures even when setting main.scrollTop directly works.
    await check('browser: scrolling long notes by wheel and touch', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Scroll probe', content:
            '# Start\n\n' + 'First paragraph.\n\n'.repeat(60) + '## Middle\n\n' + 'Second paragraph.\n\n'.repeat(60) + '## End\n' });
        const token = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        const failures: string[] = [];
        try {
            for (const width of [1440, 390]) {
                const { page, errors } = await open({ width, height: 844 });
                const cdp = await page.context().newCDPSession(page);
                if (width === 390) await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
                const main = page.locator('main');
                for (const mode of ['edit', 'read', 'shared']) {
                    if (mode === 'shared') await page.goto(`${base}/share/${token}?file=${item.id}`);
                    else await page.goto(`${base}/vaults/${vault.id}?file=${item.id}&mode=${mode}`);
                    await page.locator(mode === 'shared' ? 'article h1' : `.note .ProseMirror[contenteditable=${mode === 'edit'}] h1`).waitFor();
                    const rail = page.getByRole('navigation', { name: 'On this page' });
                    if (width === 1440) await rail.waitFor();
                    const checkScroll = async (target: string, x: number, y: number) => {
                        const before = await main.evaluate(el => el.scrollTop);
                        if (width === 390) {
                            await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
                            for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - 35 * i }] });
                            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                        } else {
                            await page.mouse.move(x, y);
                            await page.mouse.wheel(0, 360);
                        }
                        try {
                            await page.waitForFunction(top => document.querySelector('main')!.scrollTop > top + 80, before, { timeout: 1500 });
                        } catch {
                            failures.push(`${mode} ${width} ${target}: ${before} → ${await main.evaluate(el => el.scrollTop)}`);
                        }
                        assert.equal(await page.evaluate(() => scrollY), 0);
                    };
                    await checkScroll('document', width / 2, 550);
                    if (width === 1440) {
                        const box = (await rail.boundingBox())!;
                        await checkScroll('outline', box.x + 60, box.y + box.height - 50);
                        await checkScroll('margin', 280, 460);
                    }
                }
                assert.deepEqual(errors, []);
                await page.context().close();
            }
            assert.deepEqual(failures, []);
        } finally { await call('DELETE', `/vaults/${vault.id}/nodes/${item.id}`); }
    });

    // Outline failures: cramped layouts, stale active sections, broken jumps,
    // mobile access, live heading edits, and an empty rail after switching notes.
    await check('browser: right contents follows scrolling, edits and viewport changes', async () => {
        const content = '# Overview\n\n' + 'Introduction paragraph.\n\n'.repeat(24) + '## Details\n\n' + 'Details paragraph.\n\n'.repeat(24) + '### Next steps\n\nFinish here.\n';
        const note = await mcp('create', { vaultId: vault.id, name: 'Outline', content });
        const { page, errors } = await open({ width: 1440, height: 900 });
        await page.goto(`${base}/vaults/${vault.id}?file=${note.id}`);
        await editorReady(page);
        const rail = page.getByRole('navigation', { name: 'On this page' });
        await rail.waitFor();
        const mainBox = await page.locator('main').boundingBox();
        const railBox = await rail.boundingBox();
        const noteBox = await page.locator('.note').boundingBox();
        assert.ok(railBox!.x >= noteBox!.x + noteBox!.width);
        assert.ok(railBox!.x + railBox!.width <= mainBox!.x + mainBox!.width);
        assert.equal(await rail.evaluate(el => el.closest('main') !== null), true);
        const guideBox = await rail.getByRole('list', { name: 'Contents' }).boundingBox();
        const leftGap = noteBox!.x - mainBox!.x;
        const rightGap = guideBox!.x - (noteBox!.x + noteBox!.width);
        assert.ok(Math.abs(leftGap - rightGap) <= 2, `uneven note spacing: ${leftGap}px left, ${rightGap}px right`);
        await rail.getByRole('button', { name: 'Details', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('[aria-current="location"]')?.textContent === 'Details');
        await page.locator('main').evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.waitForFunction(() => document.querySelector('[aria-current="location"]')?.textContent === 'Next steps');
        assert.ok(Math.abs((await rail.boundingBox())!.y - railBox!.y) < 2, 'outline stays sticky');
        await page.screenshot({ path: `${artifacts}/contents-desktop.png` });
        await page.getByRole('button', { name: 'Read', exact: true }).click();
        await rail.waitFor();
        await page.locator('main').evaluate(el => { el.scrollTop = 0; });
        await page.waitForFunction(() => document.querySelector('[aria-current="location"]')?.textContent === 'Overview');
        await page.screenshot({ path: `${artifacts}/contents-read.png` });
        for (const width of [1100, 390]) {
            await page.setViewportSize({ width, height: 844 });
            await rail.waitFor({ state: 'detached' });
            await page.getByRole('button', { name: 'More', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Contents', exact: true }).click();
            const details = page.getByRole('list', { name: 'Contents' }).getByRole('button', { name: 'Details', exact: true });
            await details.waitFor();
            const bounds = (await details.boundingBox())!;
            assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width, `contents clipped at ${width}px`);
            assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
            await page.screenshot({ path: `${artifacts}/contents-${width}.png` });
            await details.click();
            await details.waitFor({ state: 'hidden', timeout: 2000 });
            await page.waitForFunction(() => Math.abs(document.getElementById('details')!.getBoundingClientRect().top - document.querySelector('main')!.getBoundingClientRect().top) <= 32);
            await page.locator('main').evaluate(el => { el.scrollTop = 0; });
            if (width === 1100) await page.getByRole('button', { name: 'Toggle notes', exact: true }).click();
        }
        await page.setViewportSize({ width: 1440, height: 900 });
        await rail.waitFor();
        await mcp('update', { noteId: note.id, operation: 'replace', content: '# Renamed\n\n## Updated\n\nNew text.\n' });
        await rail.getByRole('button', { name: 'Updated', exact: true }).waitFor();
        assert.equal(await rail.getByRole('button', { name: 'Details', exact: true }).count(), 0);
        await mcp('update', { noteId: note.id, operation: 'replace', content: Array.from({ length: 60 }, (_, i) => `## Section ${i + 1}\n\nText.\n`).join('\n') });
        await rail.getByRole('button', { name: 'Section 60', exact: true }).waitFor({ state: 'attached' });
        // A long outline consumes the wheel until it reaches the edge, then the note takes over.
        const top = await page.locator('main').evaluate(el => el.scrollTop);
        await rail.hover();
        await page.mouse.wheel(0, 320);
        await page.waitForFunction(() => document.querySelector('.page-outline')!.scrollTop > 100, undefined, { timeout: 2000 });
        assert.equal(await page.locator('main').evaluate(el => el.scrollTop), top);
        await rail.evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.mouse.wheel(0, 320);
        await page.waitForFunction(start => document.querySelector('main')!.scrollTop > start + 100, top, { timeout: 2000 });
        await rail.getByRole('button', { name: 'Section 60', exact: true }).click();
        await page.waitForFunction(() => document.querySelector('[aria-current="location"]')?.textContent === 'Section 60');
        assert.ok((await rail.boundingBox())!.y >= 55, 'long outline remains within the page');
        await mcp('update', { noteId: note.id, operation: 'replace', content: 'No headings.\n' });
        await rail.waitFor({ state: 'detached' });
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: shortcuts: right-click targets the clicked note, page and vault', async () => {
        const { page, errors } = await open({ width: 1280, height: 800 });
        await page.goto(`${base}/vaults/${vault.id}?file=${main}`);
        await editorReady(page);
        const menu = page.getByRole('menu');
        const action = (name: string) => menu.getByRole('menuitem', { name, exact: true });
        await page.locator(`[data-node="${child.id}"]`).click({ button: 'right' });
        await action('Rename').click({ timeout: 2000 });
        assert.equal(await page.getByRole('dialog').getByRole('textbox').inputValue(), 'Child');
        assert.equal(new URL(page.url()).searchParams.get('file'), String(main));
        await page.keyboard.press('Escape');
        const editor = page.locator('.ProseMirror[contenteditable=true]');
        await editor.focus();
        await editor.click({ button: 'right' });
        await action('History').waitFor({ timeout: 2000 });
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'hidden' });
        await page.waitForFunction(() => document.activeElement?.classList.contains('ProseMirror'), undefined, { timeout: 1500 });
        await page.getByRole('navigation', { name: 'Notes', exact: true }).click({ button: 'right', position: { x: 3, y: 700 } });
        await action('New folder').waitFor({ timeout: 2000 });
        const box = (await menu.boundingBox())!;
        assert.ok(box.x < 20 && box.y + box.height <= 800, 'menu should open by the pointer and fit on-screen');
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: 'More', exact: true }).click();
        await action('History').waitFor({ timeout: 2000 });
        await page.goto(base);
        await page.locator(`a[href="/vaults/${vault.id}"]`).click({ button: 'right' });
        await action('Export').waitFor({ timeout: 2000 });
        await action('Rename').click();
        assert.equal(await page.getByRole('dialog').getByRole('textbox').inputValue(), 'Labs');
        assert.deepEqual(errors, []);
    });

    await check('browser: shortcuts: three backticks and Enter create an editable code block', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Fences', content: 'Intro\n' });
        const { page, errors } = await open({ width: 1280, height: 800 });
        await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
        await editorReady(page);
        const editor = page.locator('.ProseMirror[contenteditable=true]');
        await editor.locator('p').click();
        await page.keyboard.press('End');
        await page.keyboard.type(' ```');
        await page.keyboard.press('Enter');
        assert.equal(await editor.locator('pre').count(), 0);
        for (const language of ['', 'js', 'c++', 'mermaid']) {
            await page.keyboard.type('```' + language);
            await page.keyboard.press('Enter');
            const code = editor.locator('pre code').last();
            await code.waitFor({ timeout: 2000 });
            assert.equal(await code.getAttribute('class'), `language-${language || 'text'}`);
            const text = language === 'mermaid' ? 'graph TD' : 'first';
            await page.keyboard.type(text);
            await page.keyboard.press('Enter');
            await page.keyboard.type('  A --> B');
            assert.equal(await code.textContent(), text + '\n  A --> B');
            await page.keyboard.press('Control+Enter');
        }
        assert.equal(await editor.locator('pre').count(), 4);
        await page.getByRole('button', { name: 'Preview mermaid' }).click({ timeout: 2000 });
        await page.frameLocator('iframe[title="Mermaid preview"]').locator('svg').waitFor({ timeout: 15000 });
        assert.deepEqual(errors, []);
    });

    // Selecting twice or replacing an empty block must never overwrite adjacent content.
    await check('browser: code blocks: select all stays inside the active block', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Select code', content: 'Before\n\n```js\nconst x = 1;\n  run(x);\n```\n\n```\nother\n```\n\nAfter\n' });
        const { page, errors } = await open({ width: 1280, height: 800 });
        await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
        await editorReady(page);
        const editor = page.locator('.ProseMirror[contenteditable=true]');
        const code = editor.locator('pre code');
        await code.first().click();
        // ProseMirror applies the browser selection on a selectionchange event.
        await page.waitForFunction(() => {
            const view = document.querySelector<HTMLElement & { editor: import('@tiptap/core').Editor }>('.ProseMirror');
            return view?.editor.state.selection.$from.parent.type.name === 'codeBlock';
        }, undefined, { timeout: 2000 });
        for (let i = 0; i < 2; i++) {
            await page.keyboard.press('ControlOrMeta+a');
            assert.equal(await page.evaluate(() => getSelection()?.toString()), 'const x = 1;\n  run(x);');
        }
        await page.keyboard.press('Backspace');
        await page.keyboard.press('ControlOrMeta+a');
        await page.keyboard.type('replacement');
        assert.deepEqual(await code.allTextContents(), ['replacement', 'other']);
        assert.deepEqual(await editor.locator('p').allTextContents(), ['Before', 'After']);
        await editor.locator('p').last().click();
        await page.waitForFunction(() => {
            const view = document.querySelector<HTMLElement & { editor: import('@tiptap/core').Editor }>('.ProseMirror');
            return view?.editor.state.selection.$from.parent.textContent === 'After';
        }, undefined, { timeout: 2000 });
        await page.keyboard.press('ControlOrMeta+a');
        assert.match(await page.evaluate(() => getSelection()?.toString() ?? ''), /Before[\s\S]*After/);
        assert.deepEqual(errors, []);
    });

    // The picker must use the header's block, not an old caret position or a sibling.
    await check('browser: code blocks: language selection persists and respects read mode', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Language picker', content: 'Before\n\n```js\nkeep()\n```\n\n```\nprint(42)\n```\n\nAfter\n' });
        const { page, errors } = await open({ width: 390, height: 844 });
        await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
        await editorReady(page);
        const picker = page.getByRole('combobox', { name: 'Code language' });
        assert.equal(await picker.count(), 2);
        await page.locator('.ProseMirror pre code').first().click();
        await picker.last().selectOption({ label: 'Python' });
        await page.locator('.ProseMirror pre code.language-python').waitFor({ timeout: 2500 });
        assert.deepEqual(await page.locator('.ProseMirror pre code').allTextContents(), ['keep()', 'print(42)']);
        const expected = '```js\nkeep()\n```\n\n```python\nprint(42)\n```';
        for (let i = 0; i < 50 && !(await mcp('read', { noteId: item.id })).content.includes(expected); i++) await wait(100);
        assert.ok((await mcp('read', { noteId: item.id })).content.includes(expected));
        await page.reload();
        await editorReady(page);
        assert.equal(await picker.last().inputValue(), 'python');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.getByRole('button', { name: 'Read', exact: true }).click();
        await picker.first().waitFor({ state: 'hidden', timeout: 2000 });
        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        await picker.last().selectOption({ label: 'Mermaid' });
        await page.getByRole('button', { name: 'Preview mermaid' }).waitFor({ timeout: 2000 });
        assert.deepEqual(errors, []);
    });

    await check('browser: find and replace edits the selected match, then all in one undo', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Replace text', content: 'İ red. redx **Red.**\n\n[red.](https://example.org/)\n' });
        const { page, errors } = await open({ width: 1280, height: 800 });
        await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
        await editorReady(page);
        const editor = page.locator('.ProseMirror[contenteditable=true]');
        const find = page.getByRole('searchbox', { name: 'Find in note' });
        const replacement = page.getByRole('textbox', { name: 'Replace with' });
        const button = (name: string) => page.getByRole('button', { name, exact: true });
        await page.keyboard.press('ControlOrMeta+f');
        await find.fill('red.');
        await find.press('Enter');
        await button('Show replace').click({ timeout: 2000 });
        await replacement.fill('red.one');
        await replacement.press('Enter');
        assert.equal(await editor.locator('strong').textContent(), 'red.one');
        assert.equal(await editor.locator('a .find-current').textContent(), 'red.');
        await page.setViewportSize({ width: 360, height: 800 });
        await replacement.fill('$1');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.screenshot({ path: `${artifacts}/replace-phone.png` });
        await button('Replace all').click();
        assert.deepEqual(await editor.locator('p').allTextContents(), ['İ $1 redx $1one', '$1']);
        assert.equal(await editor.locator('a').getAttribute('href'), 'https://example.org/');
        assert.ok(await button('Replace all').isDisabled());
        await replacement.press('Escape');
        await editor.locator('p').first().click();
        await page.keyboard.press('ControlOrMeta+z');
        assert.deepEqual(await editor.locator('p').allTextContents(), ['İ red. redx red.one', 'red.']);
        await page.keyboard.press('ControlOrMeta+f');
        await find.fill('redx');
        await button('Show replace').click();
        await button('Replace').click();
        assert.equal(await editor.locator('p').first().textContent(), 'İ red.  red.one');
        await button('Close find in note').click();
        await button('Read').click();
        await page.keyboard.press('ControlOrMeta+f');
        await find.fill('red.');
        assert.equal(await editor.count(), 0);
        assert.equal(await page.locator('.find-match').count(), 3);
        assert.equal(await button('Show replace').count(), 0);
        assert.deepEqual(errors, []);
    });

    await check('browser: / commands, [[ note links, find, contents, pin, copy as Markdown', async () => {
        const { page, errors } = await open({ width: 1440, height: 900 });
        await page.goto(`${base}/vaults/${vault.id}?file=${main}`);
        await editorReady(page).catch(async error => {
            writeFileSync(`${artifacts}/debug.html`, await page.content());
            throw error;
        });
        const doc = page.locator('.note .ProseMirror');
        await doc.click();
        await page.keyboard.press('ControlOrMeta+End');
        const trace: string[] = [];
        const snap = async (label: string) => trace.push(`${label}: ${await doc.innerHTML()}`);
        page.on('pageerror', e => trace.push(`pageerror ${e.message}`));
        await page.keyboard.press('Enter');
        await snap('enter');
        await page.keyboard.type('/h2');
        await page.getByRole('option', { name: 'Heading 2', exact: true }).waitFor();
        assert.equal(await page.getByRole('option').count(), 1);
        await page.keyboard.press('Enter');
        await snap('h2');
        await page.keyboard.type('Section two');
        await page.keyboard.press('Enter');
        await snap('section');
        await page.keyboard.type('Go to [[gra');
        await snap('goto');
        await page.getByRole('option', { name: /Grand/ }).waitFor().finally(() => writeFileSync(`${artifacts}/debug-slash.txt`, trace.join('\n')));
        await page.keyboard.press('Enter');
        await snap('picked');
        writeFileSync(`${artifacts}/debug-slash.txt`, trace.join('\n'));
        await waitForSave('Labs.md', '[Grand](/Labs/Child/Grand.md)');
        const saved = (await mcp('read', { noteId: main })).content as string;
        assert.match(saved, /^## Section two$/m);
        assert.match(saved, /\[Grand\]\(\/Labs\/Child\/Grand\.md\)/);
        await page.getByRole('navigation', { name: 'On this page' }).getByRole('button', { name: 'Section two' }).waitFor();
        await page.keyboard.press('ControlOrMeta+f');
        await page.getByRole('searchbox', { name: 'Find in note' }).fill('section');
        assert.equal(await page.locator('.find-match').count(), 1);
        await page.getByRole('button', { name: 'Close find' }).click();
        await page.getByRole('button', { name: 'More' }).click();
        await page.getByRole('menuitem', { name: 'Copy as Markdown' }).click();
        assert.equal((await page.evaluate(() => navigator.clipboard.readText())).trim(), saved.trim());
        await page.getByRole('button', { name: 'More' }).click();
        await page.getByRole('menuitem', { name: 'Pin' }).click();
        await page.getByRole('list', { name: 'Pinned' }).getByText('Labs', { exact: true }).waitFor();
        await page.locator('.note a', { hasText: 'Grand' }).click();
        await page.waitForFunction(() => document.title === 'Grand', undefined, { timeout: 5000 }).catch(async error => {
            await page.screenshot({ path: `${artifacts}/debug-link.png` });
            writeFileSync(`${artifacts}/debug-link.txt`, `${page.url()}\n${await page.locator('.note a').evaluateAll(as => as.map(a => a.outerHTML).join('\n'))}`);
            throw error;
        });
        await page.goto(base);
        await page.getByRole('region', { name: 'Pinned' }).getByRole('link', { name: /^Labs/ }).waitFor();
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: Cmd+K search, history restore and trash undo', async () => {
        const { page, errors } = await open({ width: 1440, height: 900 });
        await page.goto(`${base}/vaults/${vault.id}?file=${main}`);
        await editorReady(page);
        await page.keyboard.press('ControlOrMeta+k');
        await page.getByPlaceholder('Search notes').fill('alpha');
        await page.getByRole('option', { name: /Child/ }).first().click();
        await page.waitForURL(new RegExp(`file=${child.id}`));
        await page.waitForFunction(() => document.title === 'Child');
        await page.getByRole('button', { name: 'More' }).click();
        await page.getByRole('menuitem', { name: 'History' }).click();
        await page.getByRole('dialog', { name: 'History' }).waitFor();
        await page.getByRole('dialog').locator('ul button').first().click();
        await page.getByRole('button', { name: 'Restore' }).waitFor();
        await page.keyboard.press('Escape');
        const tree = page.getByRole('navigation', { name: 'Notes' });
        const expand = tree.getByRole('button', { name: 'Expand Child' });
        if (await expand.count()) await expand.click();
        await tree.locator('[data-node] button', { hasText: 'Grand' }).first().waitFor({ timeout: 5000 }).catch(async error => {
            await page.screenshot({ path: `${artifacts}/debug-tree.png` });
            throw error;
        });
        await page.getByRole('button', { name: 'Actions for Grand' }).click();
        await page.getByRole('menuitem', { name: 'Delete' }).click();
        await page.locator('[data-sonner-toast] button', { hasText: 'Undo' }).click();
        await page.locator('[data-node] button', { hasText: 'Grand' }).first().waitFor();
        assert.match(page.url(), new RegExp(`file=${child.id}`), 'deleting a sub-note keeps the open note');
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: read mode hides tools; previews render; reload keeps edits', async () => {
        await mcp('update', { noteId: child.id, operation: 'replace', content: '# Child\n\n```mermaid\ngraph TD\n  A --> B\n```\n\n```archify\n{"diagram_type":"architecture","components":[{"id":"a","label":"App","pos":[40,40]}]}\n```\n\n```html\n<b>hi</b>\n```\n' });
        const { page, errors } = await open({ width: 1440, height: 900 });
        await page.goto(`${base}/vaults/${vault.id}?file=${child.id}`);
        await editorReady(page);
        await page.frameLocator('iframe[title="Mermaid preview"]').locator('svg').waitFor({ timeout: 20_000 });
        await page.getByRole('img', { name: 'Diagram' }).waitFor();
        await page.getByRole('button', { name: 'Preview html' }).click();
        await page.frameLocator('iframe[title="HTML preview"]').locator('b', { hasText: 'hi' }).waitFor();
        await page.getByRole('button', { name: 'Read', exact: true }).click();
        assert.equal(await page.getByRole('toolbar', { name: 'Formatting' }).count(), 0);
        assert.equal(await page.locator('.note .ProseMirror').getAttribute('contenteditable'), 'false');
        await page.screenshot({ path: `${artifacts}/previews-1440.png` });
        await page.reload();
        await page.getByRole('button', { name: 'Edit', exact: true }).waitFor();
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    // Phone search: small tap targets, keyboard covering results, stale queries,
    // and the drawer still covering the selected note after a same-vault jump.
    await check('browser: phone search opens the result and dismisses the drawer', async () => {
        for (const width of [430, 390, 320]) {
            const { page, errors } = await open({ width, height: 740 }, alex, width === 390 ? 'dark' : 'light', true);
            await page.goto(base);
            const home = page.getByPlaceholder('Search', { exact: true });
            await home.tap();
            await page.keyboard.insertText('Labs');
            await page.getByRole('button', { name: 'Clear' }).tap();
            assert.equal(await home.inputValue(), '');
            assert.ok(await home.evaluate(el => el === document.activeElement));
            await page.keyboard.insertText('Child');
            await page.locator(`a[href="/vaults/${vault.id}?file=${child.id}"]`).tap();
            await editorReady(page);
            const drawer = page.getByRole('navigation', { name: 'Notes', exact: true });
            const search = drawer.getByRole('button', { name: 'Search notes' });
            const field = page.getByPlaceholder('Search notes');
            await page.getByRole('button', { name: 'Child, show notes' }).tap();
            await search.tap();
            await field.waitFor();
            assert.ok(await field.evaluate(el => el === document.activeElement));
            const dialog = page.getByRole('dialog', { name: 'Search', exact: true });
            assert.equal(await dialog.getByRole('option').count(), 0, 'empty phone search must not select a command');
            assert.equal(await field.evaluate(el => getComputedStyle(el).outlineStyle), 'none');
            await page.screenshot({ path: `${artifacts}/search-empty-${width}.png` });
            await page.keyboard.press('Enter');
            assert.ok(await dialog.isVisible());
            await page.keyboard.insertText('Labs');
            const result = dialog.getByRole('option').filter({ hasText: 'Labs/Labs.md' }).first();
            await result.waitFor();
            assert.equal(await dialog.getByText('Vaults', { exact: true }).count(), 0);
            await result.tap();
            await page.waitForURL(`**file=${main}`, { timeout: 4000 });
            await editorReady(page);
            await drawer.waitFor({ state: 'hidden', timeout: 1500 });
            await page.getByRole('button', { name: 'Labs, show notes' }).tap();
            await search.tap();
            assert.equal(await field.inputValue(), '');
            await page.setViewportSize({ width, height: 300 });
            await page.keyboard.insertText('Child');
            await dialog.getByRole('option').filter({ hasText: 'Child.md' }).first().waitFor();
            const bounds = (await dialog.boundingBox())!;
            assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= 300 && bounds.width <= width);
            assert.ok(await field.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
            await page.screenshot({ path: `${artifacts}/search-phone-${width}.png` });
            await dialog.getByRole('button', { name: 'Cancel' }).tap();
            await dialog.waitFor({ state: 'hidden' });
            await drawer.waitFor();
            assert.deepEqual(errors, []);
            await page.context().close();
        }
    });

    // Home: stale shortcuts, mixed type, wrong theme, duplicate pins, inaccessible
    // vault actions, narrow screens, and keyboard navigation opening the wrong note.
    await check('browser: home lists vaults and notes on desktop and phone', async () => {
        const box = (await call('POST', '/vaults', { name: 'Design library' })).data;
        await call('PATCH', `/vaults/${box.id}/share`, { link: true });
        const pin = await mcp('create', { vaultId: box.id, name: 'Project brief', content: 'Brief' });
        await call('PUT', `/vaults/${box.id}/nodes/${pin.id}/pin`);
        const item = await mcp('create', { vaultId: box.id, name: 'Research notes and findings from the design review', content: 'Review' });
        const reference = await mcp('create', { vaultId: box.id, name: 'Meeting minutes', content: 'Minutes' });
        try {
            for (const [width, theme] of [[1440, 'light'], [390, 'dark'], [320, 'light']] as const) {
                const { page, errors } = await open({ width, height: 850 }, alex, theme);
                await page.goto(base);
                const pinned = page.getByRole('region', { name: 'Pinned' });
                const search = page.getByPlaceholder('Search', { exact: true });
                await search.waitFor({ timeout: 3000 });
                const target = (id: number) => `a[href="/vaults/${box.id}?file=${id}"]`;
                await pinned.locator(target(pin.id)).waitFor({ timeout: 3000 });
                assert.equal(await pinned.locator(target(pin.id)).textContent(), 'Design library/Project brief.md');
                assert.equal(await page.locator('main h1, main h2, main time, [aria-label="Recently updated"]').count(), 0);
                assert.equal(await page.locator(target(item.id)).count(), 0);
                const vaultLink = page.locator(`a[href="/vaults/${box.id}"]`);
                assert.match(await vaultLink.getAttribute('title') ?? '', /Link shared/);
                assert.equal(await page.locator('header kbd').count(), 0);
                const fonts = await page.locator('main input, main button, main a').evaluateAll(els => els.map(el => getComputedStyle(el).font));
                assert.ok(fonts.length && fonts.every(font => font === fonts[0] && /13px.*mono/i.test(font)), JSON.stringify(fonts));
                assert.ok(await page.evaluate(() => document.querySelector('main')!.scrollWidth <= innerWidth));
                await page.screenshot({ path: `${artifacts}/home-list-${width}-${theme}.png` });
                const mode = theme === 'dark' ? 'Light mode' : 'Dark mode';
                await page.getByRole('button', { name: mode }).click();
                await page.getByRole('button', { name: theme === 'dark' ? 'Dark mode' : 'Light mode' }).click();
                // Quiet controls must stay reachable with a keyboard and on narrow screens.
                const actions = page.getByRole('button', { name: 'Actions for Design library' });
                if (width > 1000) {
                    await vaultLink.focus();
                    await page.keyboard.press('Tab');
                    assert.ok(await actions.evaluate(el => el === document.activeElement && getComputedStyle(el).opacity === '1'));
                    await page.keyboard.press('Enter');
                } else {
                    assert.equal(await actions.evaluate(el => getComputedStyle(el).opacity), '1');
                    await actions.click();
                }
                await page.getByRole('menuitem', { name: 'Rename' }).waitFor();
                await page.keyboard.press('Escape');
                await page.getByRole('button', { name: 'New vault', exact: true }).click();
                await page.getByRole('dialog', { name: 'New vault' }).getByRole('button', { name: 'Import' }).waitFor();
                await page.keyboard.press('Escape');
                for (const key of ['ControlOrMeta+l', 'ControlOrMeta+k', '/']) {
                    await vaultLink.focus();
                    await page.keyboard.press(key);
                    assert.ok(await search.evaluate(el => el === document.activeElement), key);
                }
                await search.fill('Research notes');
                await page.locator(target(item.id)).waitFor();
                await page.keyboard.press('Escape');
                assert.equal(await search.inputValue(), '');
                await search.fill('Meeting minutes');
                await page.locator(target(reference.id)).waitFor();
                await page.keyboard.press('ArrowDown');
                await page.keyboard.press('Enter');
                await page.waitForURL(`**/vaults/${box.id}?file=${reference.id}`);
                await editorReady(page);
                assert.deepEqual(errors, []);
                await page.context().close();
            }
        } finally {
            await call('DELETE', `/vaults/${box.id}`);
        }
    });

    // Directory: lazy loading, retry, nested paths, ambiguous attachment names, scoped
    // search, back navigation and long names on small screens.
    await check('browser: home directory browses and opens nested files', async () => {
        const box = (await call('POST', '/vaults', { name: 'Studio' })).data;
        const path = `/vaults/${box.id}`;
        try {
            const folder = (await call('POST', `${path}/nodes`, { name: 'Sketches', kind: 'folder' })).data;
            const create = async (name: string, parent_id: number) => (await call('POST', `${path}/nodes`, { name, parent_id })).data;
            const two = await create('Draft 2', folder.id);
            const ten = await create('Draft 10', folder.id);
            const nested = await create('Typography and spacing for the new mobile navigation', two.id);
            const form = new FormData();
            const image = readFileSync('public/icon.png');
            form.set('file', new File([image], 'Mock #1.png', { type: 'image/png' }));
            const uploaded = await fetch(`${base}/api${path}/nodes/${two.id}/files`, { method: 'POST', headers: { 'cf-access-jwt-assertion': alex }, body: form });
            assert.equal(uploaded.status, 201);
            const attachment = await uploaded.json();
            assert.equal((await call('GET', `${path}/nodes`, undefined, sam)).status, 404);
            assert.equal((await call('GET', `${path}/nodes/${attachment.id}/content`, undefined, sam)).status, 404);
            assert.equal((await call('GET', `/vaults/${vault.id}/nodes/${attachment.id}/content`)).status, 404);
            assert.equal((await call('GET', `${path}/nodes/${two.id}/content`)).status, 404);
            const listing = (await call('GET', `${path}/nodes`)).data;
            assert.ok(Array.isArray(listing) && listing.every(row => !('markdown' in row) && !('share_token' in row)));
            for (const [width, theme] of [[1440, 'light'], [390, 'dark'], [320, 'light']] as const) {
                const { page, errors } = await open({ width, height: 850 }, alex, theme);
                const directory = page.getByRole('main');
                const studio = directory.getByRole('link', { name: /^Studio\// });
                const browse = async () => {
                    await directory.getByRole('button', { name: 'Actions for Studio' }).click();
                    await page.getByRole('menuitem', { name: 'Browse files' }).click();
                };
                const note = (id: number) => directory.locator(`a[href="${path}?file=${id}"]`);
                let requests = 0;
                await page.route(`**/api${path}/nodes`, route => {
                    if (++requests === 1 && width === 1440) return route.fulfill({ status: 503, json: {} });
                    return route.continue();
                });
                await page.goto(base);
                await studio.waitFor({ timeout: 3000 });
                assert.equal(requests, 0);
                await browse();
                if (width === 1440) await directory.getByRole('button', { name: 'Retry' }).click();
                await note(nested.id).waitFor();
                assert.equal(await note(nested.id).textContent(), `Sketches/Draft 2/${nested.name}.md`);
                assert.ok((await note(two.id).boundingBox())!.y < (await note(ten.id).boundingBox())!.y);
                assert.ok(await page.evaluate(() => document.querySelector('main')!.scrollWidth <= innerWidth));
                await page.screenshot({ path: `${artifacts}/home-directory-${width}-${theme}.png` });
                const file = directory.getByRole('link', { name: /Mock #1\.png/ });
                const download = await page.request.get(await file.evaluate(el => (el as HTMLAnchorElement).href));
                assert.deepEqual(await download.body(), image);
                const field = page.getByPlaceholder('Studio/');
                await field.fill('Draft 2/Typo');
                assert.ok(await note(nested.id).isVisible());
                assert.equal(await note(ten.id).count(), 0);
                assert.equal(requests, width === 1440 ? 2 : 1);
                await page.keyboard.press('Escape');
                await note(ten.id).waitFor();
                await page.getByRole('button', { name: 'Back', exact: true }).click();
                await browse();
                await note(nested.id).click();
                await page.waitForURL(`**${path}?file=${nested.id}`);
                await editorReady(page);
                assert.deepEqual(errors, []);
                await page.context().close();
            }
        } finally { await call('DELETE', path); }
    });

    // Review the same note on private and shared pages: look for mismatched fonts,
    // duplicate labels, illegible selection, clipped paths, or missing mobile actions.
    await check('browser: notebook keeps navigation and document styles separate', async () => {
        const folder = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'Engineering', kind: 'folder' })).data;
        const item = await mcp('create', { vaultId: vault.id, parentId: folder.id, name: 'Release notes', content: '# Release notes\n\nKeep a short record of what changed.\n\n## Local development\n\nRun `npm run dev` to start the server.\n\n## Deployment\n\nCheck the service after publishing.' });
        const token = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        try {
            for (const shared of [false, true]) for (const [width, theme] of [[1440, 'light'], [390, 'dark']] as const) {
                const { page, errors } = await open({ width, height: 844 }, alex, theme);
                const path = shared ? `/share/${token}` : `/vaults/${vault.id}`;
                await page.goto(`${base}${path}?file=${item.id}`);
                await page.locator('.note h1').first().waitFor({ timeout: 8000 });
                const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
                const tree = page.getByRole('navigation', { name: 'Notes', exact: true });
                const shot = `${artifacts}/notebook-${shared ? 'share' : 'edit'}-${width}`;
                assert.equal(await crumbs.textContent(), 'Docs/Labs/Engineering/Release notes');
                assert.equal(await crumbs.getAttribute('title'), 'Docs/Labs/Engineering/Release notes');
                assert.equal(await crumbs.getByRole('link', { name: 'Docs home' }).count(), shared ? 0 : 1);
                assert.ok(await crumbs.getByText('Docs', { exact: true }).isVisible());
                assert.ok(await crumbs.getByText('Labs', { exact: true }).isVisible());
                assert.equal(await crumbs.getByText('Engineering', { exact: true }).isVisible(), width === 1440);
                assert.equal(await page.getByRole('toolbar', { name: 'Formatting' }).count(), 0);
                await page.screenshot({ path: `${shot}.png` });
                if (width === 390) await crumbs.getByRole('button', { name: 'Release notes, show notes' }).click();
                const selected = tree.getByRole('button', { name: 'Release notes', exact: true });
                await selected.waitFor({ timeout: 3000 });
                assert.equal(await selected.textContent(), 'Release notes');
                assert.equal(await selected.getAttribute('title'), 'Release notes');
                assert.equal(await tree.getByRole('heading').count(), 0);
                assert.equal(await tree.locator('kbd').count(), 0);
                assert.equal(await selected.evaluate(el => getComputedStyle(el).font), await crumbs.evaluate(el => getComputedStyle(el).font));
                assert.ok(await selected.evaluate(el => {
                    const row = getComputedStyle(el.parentElement!);
                    return row.backgroundColor !== 'rgba(0, 0, 0, 0)' && row.color === getComputedStyle(document.body).color;
                }));
                assert.ok(await page.locator('.note').first().evaluate(el => getComputedStyle(el).fontSize === '15px' && !/mono/i.test(getComputedStyle(el).fontFamily)));
                if (width === 390) {
                    const box = (await tree.boundingBox())!;
                    assert.ok(box.x >= 0 && box.x + box.width <= width);
                    await page.screenshot({ path: `${shot}-tree.png` });
                }
                if (!shared) {
                    await tree.getByRole('button', { name: 'Search notes', exact: true }).click();
                    await page.getByPlaceholder('Search notes').fill('Release notes');
                    await page.getByRole('option').filter({ hasText: 'Labs/Engineering/Release notes.md' }).first().waitFor({ timeout: 4000 });
                    await page.keyboard.press('Escape');
                    await page.keyboard.press('ControlOrMeta+l');
                    await page.getByPlaceholder('Search notes').waitFor({ timeout: 2000 });
                    if (width === 1440) await page.getByRole('option', { name: 'New note', exact: true }).waitFor({ timeout: 2000 });
                    await page.keyboard.press('Escape');
                    await tree.getByRole('button', { name: 'New note', exact: true }).click();
                    await page.getByRole('dialog').getByRole('textbox').waitFor();
                    await page.keyboard.press('Escape');
                    await tree.getByRole('button', { name: 'Vault menu' }).click();
                    await page.getByRole('menuitem', { name: 'New folder' }).waitFor();
                }
                assert.deepEqual(errors, []);
                await page.context().close();
            }
        } finally { await call('DELETE', `/vaults/${vault.id}/nodes/${folder.id}`); }
    });

    // Catch navigation, refetching, remounts, scroll jumps and tab-icon churn.
    await check('browser: theme switches in place in a scrolled note', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Theme check', content: '# Theme\n\n' + 'Body text.\n\n'.repeat(90) });
        const traces = [];
        try {
            for (const width of [1440, 390]) {
                const { page, errors } = await open({ width, height: 844 }, alex, 'light', width === 390);
                await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
                await editorReady(page);
                const editor = page.locator('.note .ProseMirror[contenteditable=true]');
                await editor.locator('p').nth(40).click();
                await page.keyboard.insertText('Keep this');
                const before = await editor.elementHandle();
                const top = await page.locator('main').evaluate(el => el.scrollTop);
                assert.ok(top > 200);
                const requests: string[] = [];
                page.on('request', r => { if (r.isNavigationRequest() || r.url().includes('/api/')) requests.push(new URL(r.url()).pathname); });
                const icons = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel=icon]')].map(el => el.href));
                // Toggle twice in one menu, then dismiss it explicitly.
                const more = page.getByRole('button', { name: 'More', exact: true });
                if (width === 390) await more.tap(); else await more.click();
                for (const dark of [true, false]) {
                    const theme = page.getByRole('menuitem', { name: dark ? 'Dark mode' : 'Light mode' });
                    if (width === 390) await theme.tap(); else await theme.click();
                    await page.waitForFunction(value => document.documentElement.classList.contains('dark') === value, dark, { timeout: 2000 });
                    await page.getByRole('menuitem', { name: dark ? 'Light mode' : 'Dark mode' }).waitFor({ timeout: 2000 });
                    await page.screenshot({ path: `${artifacts}/theme-${width}-${dark ? 'dark' : 'light'}.png` });
                    const after = await page.evaluate(() => [...document.querySelectorAll<HTMLLinkElement>('link[rel=icon]')].map(el => el.href));
                    traces.push({ width, dark, requests: [...requests], sameEditor: await editor.evaluate((el, old) => el === old, before),
                        scrollChange: await page.locator('main').evaluate(el => el.scrollTop) - top, iconsChanged: after.some((href, i) => href !== icons[i]) });
                    assert.ok((await editor.innerText()).includes('Keep this'));
                }
                if (width === 390) await page.touchscreen.tap(20, 700); else await page.keyboard.press('Escape');
                await page.getByRole('menu').waitFor({ state: 'hidden', timeout: 2000 });
                assert.deepEqual(errors, []);
                await page.context().close();
            }
            writeFileSync(`${artifacts}/theme.json`, JSON.stringify(traces, null, 2));
            for (const trace of traces) {
                assert.deepEqual(trace.requests, []);
                assert.ok(trace.sameEditor);
                assert.equal(trace.scrollChange, 0);
                assert.equal(trace.iconsChanged, false);
            }
        } finally { await call('DELETE', `/vaults/${vault.id}/nodes/${item.id}`); }
    });

    // Theme belongs in More, persists across reload, and stays out of Profile.
    // The name field should match the label on phones and still accept edits.
    await check('browser: profile opens from More and saves the display name', async () => {
        for (const width of [1440, 390]) {
            const { page, errors } = await open({ width, height: 844 }, alex, 'light', width === 390);
            try {
                await page.goto(`${base}/vaults/${vault.id}?file=${main}`);
                await editorReady(page);
                const more = page.getByRole('button', { name: 'More', exact: true });
                const theme = (name: string) => page.getByRole('menuitem', { name, exact: true });
                const dialog = page.getByRole('dialog', { name: 'Profile' });
                const name = dialog.getByRole('textbox', { name: 'Display name' });
                const show = async () => {
                    await page.getByRole('menuitem', { name: 'Profile' }).click({ timeout: 2000 });
                    await dialog.getByText('alex@example.test').waitFor();
                    assert.ok(await name.evaluate(el => el instanceof HTMLInputElement && document.activeElement !== el && el.selectionStart === el.selectionEnd), 'opening Profile should leave the name unselected');
                };
                await more.click();
                await show();
                assert.equal(await dialog.getByRole('button', { name: /^(Light|Dark) mode$/ }).count(), 0);
                await page.screenshot({ path: `${artifacts}/profile-${width}.png` });
                await page.keyboard.press('Tab');
                assert.ok(await name.evaluate(el => document.activeElement === el));
                const size = await name.evaluate(el => {
                    const style = getComputedStyle(el);
                    return parseFloat(style.fontSize) * el.getBoundingClientRect().width / parseFloat(style.width);
                });
                assert.ok(Math.abs(size - 13) < 0.1, `display name renders at ${size}px`);
                await name.fill('  ');
                assert.ok(await dialog.getByRole('button', { name: 'Save' }).isDisabled());
                await dialog.getByRole('button', { name: 'Cancel' }).click();
                await more.click();
                await theme('Dark mode').waitFor({ timeout: 2000 });
                await page.screenshot({ path: `${artifacts}/theme-menu-${width}.png` });
                await theme('Dark mode').click();
                assert.ok(await page.evaluate(() => document.documentElement.classList.contains('dark')));
                await show();
                assert.equal(await name.inputValue(), 'Alex');
                await name.fill('Alexandra');
                await dialog.getByRole('button', { name: 'Save' }).click();
                await dialog.waitFor({ state: 'hidden' });
                await page.reload();
                await editorReady(page);
                assert.ok(await page.evaluate(() => document.documentElement.classList.contains('dark')));
                await more.click();
                await theme('Light mode').click({ timeout: 2000 });
                assert.ok(await page.evaluate(() => !document.documentElement.classList.contains('dark')));
                await show();
                assert.equal(await name.inputValue(), 'Alexandra');
                assert.deepEqual(errors, []);
            } finally {
                await page.context().close();
                await call('PATCH', '/me', { name: 'Alex' });
            }
        }
    });

    await check('browser: layout fits 320, 390 and 1440 wide in both themes', async () => {
        for (const width of [320, 390, 1024, 1440]) {
            for (const theme of ['light', 'dark'] as const) {
                const { page, errors } = await open({ width, height: 844 }, alex, theme);
                await page.goto(base);
                await page.getByRole('region', { name: 'Vaults' }).getByRole('link').first().waitFor();
                await checkNavbar(page);
                assert.ok(await page.evaluate(() => document.querySelector('main')!.scrollWidth <= innerWidth));
                await page.screenshot({ path: `${artifacts}/home-${width}-${theme}.png` });
                // Home has compact actions; the editor keeps its full toolbar.
                const actions = await page.locator('main header button[title]').evaluateAll(els => els.map(el => el.getBoundingClientRect()));
                assert.equal(actions.length, 2);
                assert.ok(actions.every(r => r.width >= 44 && r.height >= 44 && r.right <= width));
                const spots = () => Promise.all(['#app-header', '#app-header a[aria-label="Docs home"]', '#app-header button[aria-label="More"]'].map(s => page.locator(s).boundingBox()));
                await page.goto(`${base}/vaults/${vault.id}?file=${main}`);
                await editorReady(page);
                const note = await spots();
                assert.deepEqual(await page.locator('#app-header > div:last-child > button').evaluateAll(els => els.map(el => el.ariaLabel)), ['Formatting', 'Read', 'More']);
                await checkNavbar(page);
                assert.equal(note[0]?.height, 56);
                assert.ok(note.every(r => r && r.x >= 0 && r.x + r.width <= width));
                const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
                assert.equal(overflow, false, `horizontal overflow at ${width}`);
                const buttons = await page.locator('#app-header button, #app-header a').evaluateAll(els => els.filter(e => (e as HTMLElement).offsetWidth).map(e => { const r = e.getBoundingClientRect(); return [r.width, r.right]; }));
                assert.ok(buttons.every(([w, right]) => w >= 32 && right <= width), JSON.stringify(buttons));
                await page.getByRole('button', { name: 'Formatting' }).click();
                await page.getByRole('toolbar', { name: 'Formatting' }).waitFor();
                await checkNavbar(page);
                await page.screenshot({ path: `${artifacts}/tools-${width}-${theme}.png` });
                await page.getByRole('button', { name: 'Close formatting' }).click();
                await page.screenshot({ path: `${artifacts}/note-${width}-${theme}.png` });
                assert.deepEqual(errors, []);
                await page.context().close();
            }
        }
    });

    await check('browser: MCP view links open the requested note and display settings', async () => {
        const link = await mcp('view_link', { vaultId: vault.id, noteId: child.id, theme: 'dark', mode: 'read', sidebar: 'closed' });
        const { page } = await open({ width: 1440, height: 900 });
        await page.goto(link.url);
        await page.getByRole('button', { name: 'Edit', exact: true }).waitFor();
        assert.equal(await page.locator('html').evaluate(el => el.classList.contains('dark')), true);
        assert.equal(await page.getByRole('button', { name: 'Toggle notes' }).getAttribute('aria-expanded'), 'false');
        await page.context().close();
    });

    await check('browser: open vault sharing from More on desktop and phone', async () => {
        for (const width of [1440, 390]) {
            const { page } = await open({ width, height: 844 });
            await page.goto(`${base}/vaults/${vault.id}?file=${child.id}`);
            await editorReady(page);
            await page.getByRole('button', { name: 'More', exact: true }).click();
            assert.equal(await page.getByRole('menuitem', { name: 'Copy link', exact: true }).count(), 0);
            await page.getByRole('menuitem', { name: 'Share', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: 'Share', exact: true });
            await dialog.getByRole('textbox', { name: 'Add people by name or email' }).waitFor();
            await page.context().close();
        }
    });

    // Slow vault response and live sync: no false empty state, duplicate note request,
    // blank frame, or movement when the outline and editing controls appear.
    await check('browser: vault opening keeps the first note in place through sync', async () => {
        const box = (await call('POST', '/vaults', { name: 'Opening' })).data;
        const path = `/vaults/${box.id}`;
        const first = await mcp('create', { vaultId: box.id, name: 'Guide', content: '# Guide\n\nRead this first.\n\n## Details\n\nMore text.\n' });
        const traces = [];
        try {
            for (const width of [1440, 390]) {
                const { page, errors } = await open({ width, height: 844 }, alex, 'light', width === 390);
                let release!: () => void;
                const sync = new Promise<void>(resolve => { release = resolve; });
                await page.routeWebSocket('**/sync', socket => {
                    const server = socket.connectToServer();
                    server.onMessage(message => { void sync.then(() => socket.send(message)); });
                });
                const requests: string[] = [];
                await page.route(`**/api${path}**`, async route => {
                    requests.push(route.request().url().slice(base.length));
                    await wait(150);
                    await route.continue();
                });
                await page.goto(base);
                const link = page.locator(`a[href="${path}"]`);
                await link.waitFor();
                const sample = await page.evaluateHandle(() => {
                    const frames: string[] = [];
                    const record = () => {
                        const text = document.querySelector('.note p')?.getBoundingClientRect();
                        const status = text ? `${Math.round(text.x)},${Math.round(text.y)}` : document.querySelector('main.page-scroll')?.textContent?.trim() || (document.querySelector('.home') ? 'home' : 'blank');
                        if (frames.at(-1) !== status) frames.push(status);
                        requestAnimationFrame(record);
                    };
                    record();
                    return frames;
                });
                if (width === 390) await link.tap(); else await link.click();
                await page.waitForURL(`**${path}?file=${first.id}`, { timeout: 4000 });
                await page.locator('.note [aria-busy=true] p').first().waitFor({ timeout: 4000 });
                await page.screenshot({ path: `${artifacts}/opening-${width}-preview.png` });
                release();
                await editorReady(page);
                if (width === 1440) await page.locator('.page-outline').waitFor();
                await page.screenshot({ path: `${artifacts}/opening-${width}-live.png` });
                traces.push({ width, frames: await sample.jsonValue(), requests, errors });
                await page.context().close();
            }
            writeFileSync(`${artifacts}/opening.json`, JSON.stringify(traces, null, 2));
            for (const { frames, requests, errors } of traces) {
                assert.deepEqual(requests, [`/api${path}?open`]);
                assert.deepEqual(errors, []);
                assert.equal(frames.length, 2, JSON.stringify(frames));
                assert.equal(frames[0], 'home');
                assert.match(frames[1], /^\d+,\d+$/);
            }
        } finally { await call('DELETE', path); }
    });

    // A matching vault name, numeric titles, folders and trash must not override sidebar order.
    await check('browser: vault opens the first listed note and respects explicit links', async () => {
        const box = (await call('POST', '/vaults', { name: 'Zebra' })).data;
        const path = `/vaults/${box.id}`;
        const original = (await call('GET', path)).data.main;
        const folder = (await call('POST', `${path}/nodes`, { name: 'Archive', kind: 'folder' })).data;
        const nested = await mcp('create', { vaultId: box.id, name: 'A', parentId: folder.id, content: 'Nested' });
        const tenth = await mcp('create', { vaultId: box.id, name: 'Page 10', content: 'Tenth' });
        const second = await mcp('create', { vaultId: box.id, name: 'Page 2', content: 'Second' });
        const share = (await call('PATCH', `${path}/share`, { link: true })).data.share_token;
        const opening = async () => (await call('GET', `${path}?open`)).data;
        const shared = async () => (await fetch(`${base}/share/${share}`, { headers: { accept: 'application/json' } })).json();
        assert.equal((await opening()).open?.id, second.id);
        assert.equal((await shared()).note.id, second.id);
        const { page, errors } = await open({ width: 1440, height: 900 });
        // Home should open the first note in one step, including keyboard activation on phones.
        for (const width of [390, 1440]) {
            await page.setViewportSize({ width, height: 900 });
            await page.goto(base);
            const link = page.getByRole('region', { name: 'Vaults' }).getByRole('link', { name: /^Zebra\// });
            if (width === 390) await link.press('Enter');
            else await link.click();
            await page.waitForURL(`**${path}?file=${second.id}`, { timeout: 4000 });
            await editorReady(page);
        }
        await page.goto(`${base}${path}`);
        await editorReady(page);
        assert.equal(new URL(page.url()).searchParams.get('file'), String(second.id));
        await page.goto(`${base}${path}?file=${tenth.id}`);
        await editorReady(page);
        assert.equal(await page.title(), 'Page 10');
        await call('PATCH', path, { name: 'Renamed vault' });
        await call('DELETE', `${path}/nodes/${second.id}`);
        assert.equal((await opening()).main, tenth.id);
        await call('DELETE', `${path}/nodes/${original}`);
        await call('DELETE', `${path}/nodes/${tenth.id}`);
        await page.waitForURL(`**file=${nested.id}`, { timeout: 5000 });
        assert.equal((await shared()).note.id, nested.id);
        await call('DELETE', `${path}/nodes/${folder.id}`);
        assert.equal((await opening()).main, null);
        await page.getByText('Select a note', { exact: true }).waitFor({ timeout: 5000 });
        assert.deepEqual(errors, []);
    });

    await check('browser: switch vault from More on desktop and phone', async () => {
        const first = (await call('GET', `/vaults/${vault.id}`)).data.main;
        const other = (await call('POST', '/vaults', { name: 'Notebook' })).data;
        const otherMain = (await call('GET', `/vaults/${other.id}`)).data.main;
        const hidden = (await call('POST', '/vaults', { name: 'Hidden notebook' }, sam)).data;
        for (const width of [1440, 390]) {
            const { page, errors } = await open({ width, height: 844 });
            await page.goto(`${base}/vaults/${vault.id}?file=${child.id}`);
            await editorReady(page);
            await page.getByRole('button', { name: 'More', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Switch vault', exact: true }).click();
            const dialog = page.getByRole('dialog', { name: 'Switch vault', exact: true });
            await dialog.getByRole('option', { name: 'Notebook', exact: true }).waitFor();
            assert.equal(await dialog.getByRole('option', { name: /Hidden notebook/ }).count(), 0);
            await dialog.getByRole('option', { name: /Labs.*Current/ }).waitFor();
            await page.screenshot({ path: `${artifacts}/switch-vault-${width}.png` });
            await dialog.getByRole('option', { name: /Labs.*Current/ }).click();
            await dialog.waitFor({ state: 'hidden' });
            assert.ok(page.url().endsWith(`file=${child.id}`));
            await page.getByRole('button', { name: 'More', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Switch vault', exact: true }).click();
            await dialog.getByRole('combobox').fill('no match');
            await dialog.getByText('No results', { exact: true }).waitFor();
            await dialog.getByRole('combobox').fill('Notebook');
            await page.keyboard.press('Enter');
            await page.waitForURL(`**/vaults/${other.id}?file=${otherMain}`);
            await editorReady(page);
            await page.waitForFunction(() => document.title === 'Notebook');
            await page.getByRole('button', { name: 'More', exact: true }).click();
            await page.getByRole('menuitem', { name: 'Switch vault', exact: true }).click();
            await dialog.getByRole('option', { name: 'Labs', exact: true }).click();
            await page.waitForURL(`**/vaults/${vault.id}?file=${first}`);
            await editorReady(page);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
            assert.deepEqual(errors, []);
            await page.context().close();
        }
        await call('DELETE', `/vaults/${other.id}/nodes/${otherMain}`);
        const { page } = await open({ width: 390, height: 844 });
        await page.goto(`${base}/vaults/${other.id}`);
        await page.getByText('Select a note', { exact: true }).waitFor();
        await page.getByRole('button', { name: 'More', exact: true }).click();
        await page.getByRole('menuitem', { name: 'Switch vault', exact: true }).click();
        await page.getByRole('dialog', { name: 'Switch vault' }).getByRole('option', { name: 'Labs', exact: true }).click();
        await page.waitForURL(`**/vaults/${vault.id}?file=${first}`);
        await page.context().close();
        await call('DELETE', `/vaults/${other.id}`);
        await call('DELETE', `/vaults/${hidden.id}`, undefined, sam);
    });

    await check('browser: breadcrumb walks back up: note, parent, vault, home', async () => {
        const first = (await call('GET', `/vaults/${vault.id}?open`)).data.open;
        const leaf = (await call('POST', `/vaults/${vault.id}/nodes`, { name: 'Leaf', parent_id: child.id })).data;
        const { page, errors } = await open({ width: 1440, height: 900 }, alex);
        await page.goto(`${base}/vaults/${vault.id}?file=${leaf.id}`);
        await editorReady(page);
        const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
        assert.match(await crumbs.textContent() ?? '', /^Docs\/Labs\/.*Child\/Leaf$/);
        const home = crumbs.getByRole('link', { name: 'Docs home' });
        assert.equal(await home.textContent(), 'Docs');
        assert.equal(await home.locator('svg').count(), 0);
        await page.getByRole('button', { name: 'Formatting' }).click();
        await crumbs.getByRole('button', { name: 'Show path' }).click();
        await page.getByRole('menuitem', { name: 'Child' }).click();
        await page.waitForURL(`**file=${child.id}`);
        await page.waitForFunction(() => document.title === 'Child');
        if (first.id === main) assert.equal(await crumbs.textContent(), 'Docs/Labs/Child');
        await crumbs.getByRole('button', { name: 'Labs', exact: true }).first().click();
        await page.waitForURL(`**file=${first.id}`);
        await page.waitForFunction(name => document.title === name, first.name);
        assert.equal(await crumbs.locator('[aria-current="page"]').textContent(), first.name);
        await page.getByRole('link', { name: 'Docs home' }).click();
        await page.getByRole('region', { name: 'Vaults' }).waitFor();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${base}/vaults/${vault.id}?file=${leaf.id}`);
        await editorReady(page);
        assert.ok(await home.isVisible());
        assert.ok(await crumbs.getByRole('button', { name: 'Labs', exact: true }).first().isVisible());
        await page.getByRole('button', { name: 'Leaf, show notes' }).click();
        await page.getByRole('navigation', { name: 'Notes' }).getByText('Child').waitFor();
        assert.deepEqual(errors, []);
        await page.context().close();
        await call('DELETE', `/vaults/${vault.id}/nodes/${leaf.id}`);
    });

    await check('browser: internal links inside tables stay in the SPA', async () => {
        const linked = (await call('POST', '/vaults', { name: 'Linked' })).data;
        const linkedMain = (await call('GET', `/vaults/${linked.id}`)).data.main as number;
        const target = (await call('POST', `/vaults/${linked.id}/nodes`, { name: 'Target note', parent_id: linkedMain })).data;
        await mcp('update', {
            noteId: linkedMain,
            operation: 'replace',
            content: '# Linked\n\n| Title | Course |\n| --- | --- |\n| [Target note](/Linked/Target%20note.md) | [Example](https://example.com/) |\n',
        });
        const { page, errors } = await open({ width: 390, height: 844 }, alex);
        await page.goto(`${base}/vaults/${linked.id}?file=${linkedMain}`);
        await editorReady(page);
        await page.locator('.note a', { hasText: 'Target note' }).click();
        await page.waitForURL(`**file=${target.id}`);
        await page.goto(`${base}/vaults/${linked.id}?file=${linkedMain}`);
        await editorReady(page);
        await page.getByRole('button', { name: 'Read', exact: true }).click();
        const popups: string[] = [];
        page.on('popup', popup => popups.push(popup.url()));
        await page.locator('.note a', { hasText: 'Target note' }).click();
        await page.waitForURL(`**file=${target.id}`);
        await wait(500);
        assert.deepEqual(popups, []);
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: wide tables scroll inside the note on a phone', async () => {
        const note = await mcp('create', { vaultId: vault.id, name: 'Wide table', content: '# Wide\n\n| Stack | SQL | Command | File | Deserialize |\n| --- | --- | --- | --- | --- |\n| PHP | mysqli_query_with_a_very_long_function_name | system_exec_passthru_shell_exec | include_require_once_everywhere | unserialize_phar_wrapper_chain |\n' });
        const { page, errors } = await open({ width: 390, height: 844 });
        await page.goto(`${base}/vaults/${vault.id}?file=${note.id}`);
        await editorReady(page);
        const sizes = await page.evaluate(() => {
            const main = document.querySelector('main')!;
            const table = document.querySelector<HTMLElement>('.note table')!;
            main.scrollLeft = 200;
            table.scrollLeft = 200;
            return { main: main.scrollLeft, page: document.scrollingElement!.scrollLeft, table: table.scrollLeft };
        });
        assert.equal(sizes.main, 0);
        assert.equal(sizes.page, 0);
        assert.ok(sizes.table > 0, 'the table itself scrolls');
        await page.screenshot({ path: `${artifacts}/wide-table-390.png` });
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: table links work before live sync is ready', async () => {
        const linked = (await call('POST', '/vaults', { name: 'Preview links' })).data;
        const linkedMain = (await call('GET', `/vaults/${linked.id}`)).data.main as number;
        const target = (await call('POST', `/vaults/${linked.id}/nodes`, { name: 'Target', parent_id: linkedMain })).data;
        await mcp('update', { noteId: linkedMain, operation: 'replace', content: '# Preview links\n\n| Note |\n| --- |\n| [Target](/Preview%20links/Target.md) |\n' });
        const { page, errors } = await open({ width: 1440, height: 900 });
        // Keep the initial HTML preview visible, as on a slow or offline socket.
        await page.routeWebSocket('**/sync', () => {});
        await page.goto(`${base}/vaults/${linked.id}?file=${linkedMain}`);
        await page.locator('.note [aria-busy="true"] a').click();
        await page.waitForURL(`**file=${target.id}`, { timeout: 5000 });
        assert.equal(await page.locator('body').innerText() === 'Not found', false);
        await page.screenshot({ path: `${artifacts}/preview-link.png` });
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: progressive rendering on a 2,000-note vault and a 1 MB note', async () => {
        const big = (await call('POST', '/vaults', { name: 'Big' })).data;
        const bigMain = (await call('GET', `/vaults/${big.id}`)).data.main;
        for (let i = 0; i < 2000; i += 1) await call('POST', `/vaults/${big.id}/nodes`, { name: `Note ${i}`, parent_id: i % 2 ? bigMain : null });
        const body = Array.from({ length: 12_000 }, (_, i) => `## Part ${i}\n\nLine ${i} with **bold** text and a [link](https://example.test/${i}).`).join('\n\n');
        const content = body.slice(0, body.lastIndexOf('\n\n', 990_000)) + '\n';
        assert.ok(content.length > 950_000, `fixture is ${content.length} bytes`);
        await mcp('update', { noteId: bigMain, operation: 'replace', content });
        const { page, errors } = await open({ width: 1440, height: 900 });
        // Measure inside the page: locator polling would compete for the main thread.
        await page.context().addInitScript(() => {
            const w = window as unknown as { fp?: number; live?: number };
            new MutationObserver((_, o) => {
                if (!w.fp && document.querySelector('.note .ProseMirror')) w.fp = Math.round(performance.now());
                if (!w.live && document.querySelector('.note .ProseMirror[contenteditable="true"]')) { w.live = Math.round(performance.now()); o.disconnect(); }
            }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['contenteditable'] });
        });
        await page.goto(`${base}/vaults/${big.id}`);
        // First open right after an agent rewrote the note (cold): must be quick.
        await page.waitForFunction(() => (window as unknown as { live?: number }).live, undefined, { polling: 500, timeout: 30_000 });
        const coldLive = await page.evaluate(() => (window as unknown as { live: number }).live);
        assert.ok(coldLive < 6000, `cold open of a 1 MB note took ${coldLive}ms`);
        await page.reload();
        await page.waitForFunction(() => (window as unknown as { fp?: number }).fp, undefined, { polling: 500, timeout: 20_000 });
        const firstPaint = await page.evaluate(() => (window as unknown as { fp: number }).fp);
        // A 1 MB note is ~24,000 blocks: the readable preview shows first,
        // the editable view follows.
        await page.waitForFunction(() => (window as unknown as { live?: number }).live, undefined, { polling: 500, timeout: 20_000 });
        const liveAt = await page.evaluate(() => (window as unknown as { live: number }).live);
        // Opening a note never edits it (no version, no save).
        assert.equal((await call('GET', `/vaults/${big.id}/nodes/${bigMain}/versions`)).data.filter((v: { source: string }) => v.source === 'web').length <= 1, true);
        const rows = await page.locator('[role="treeitem"]').count();
        assert.ok(rows < 200, `tree rendered ${rows} rows`);
        const outline = page.locator('.page-outline');
        await outline.getByRole('button', { name: 'Part 0', exact: true }).waitFor();
        assert.ok(await outline.locator('button').count() < 200, 'outline rendered off-screen headings');
        await outline.evaluate(el => { el.scrollTop = el.scrollHeight; });
        const lastHeading = content.match(/^## Part \d+/gm)!.at(-1)!.slice(3);
        await outline.getByRole('button', { name: lastHeading, exact: true }).waitFor();
        // Off-screen rows are virtualised; open through search like a user would.
        await page.keyboard.press('ControlOrMeta+k');
        await page.getByPlaceholder('Search notes').fill('Note 10');
        await page.getByRole('option', { name: /\/Note 10\.md/ }).first().click();
        const switchStart = Date.now();
        await page.waitForFunction(() => document.title === 'Note 10');
        const switchMs = Date.now() - switchStart;
        // Ordinary notes: switching between visible sub-notes.
        const tree = page.getByRole('navigation', { name: 'Notes' });
        await page.goto(`${base}/vaults/${big.id}?file=${(await call('GET', `/vaults/${big.id}`)).data.nodes.find((n: { name: string }) => n.name === 'Note 1').id}`);
        await editorReady(page);
        const normal: number[] = [];
        for (const name of ['Note 3', 'Note 5', 'Note 3', 'Note 5']) {
            const at = Date.now();
            await tree.getByRole('button', { name, exact: true }).click();
            await page.waitForFunction(n => document.title === n && !!document.querySelector('.note .ProseMirror'), name);
            normal.push(Date.now() - at);
        }
        const typical = normal.sort((a, b) => a - b)[1];
        writeFileSync(`${artifacts}/timing.json`, JSON.stringify({ bigNote: { coldLive, firstPaint, liveAt, switchMs }, typicalSwitchMs: typical, normal, rows }, null, 2));
        // PLAN.md targets: first paint under 1 s, switching notes under 150 ms.
        assert.ok(firstPaint < 1000, `first paint of a 1 MB note ${firstPaint}ms`);
        assert.ok(typical < 150, `switching notes ${typical}ms`);
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: paste images, reload, and download the original from the note and shared page', async () => {
        const item = await mcp('create', { vaultId: vault.id, name: 'Screenshots', content: '# Screenshots\n\nHere\n\nLater\n' });
        const { page, errors } = await open({ width: 1280, height: 800 });
        const bytes = readFileSync('public/icon.png');
        await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
        await editorReady(page);
        const first = page.locator('.ProseMirror p').first();
        await first.click();
        await page.keyboard.press('End');
        await page.evaluate(async data => {
            const png = new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/png' });
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
        }, bytes.toString('base64'));
        await page.keyboard.press('Control+v');
        await first.locator('img').waitFor({ timeout: 5000 });
        await first.locator('img').evaluate(img => (img as HTMLImageElement).decode());
        // Some clipboard providers send a PNG file with no extension. Move the
        // cursor while the upload is in flight; the paste belongs on the first line.
        let release!: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        await page.route('**/nodes/*/files', async route => { await pending; await route.continue(); });
        await first.evaluate((p, data) => {
            const clipboardData = new DataTransfer();
            clipboardData.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'Screenshot', { type: 'image/png' }));
            p.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        }, bytes.toString('base64'));
        await page.locator('.ProseMirror p').last().click();
        release();
        await first.locator('img').nth(1).waitFor({ timeout: 5000 });
        for (let i = 0; i < 50 && !(await mcp('read', { noteId: item.id })).content.includes('Screenshot.png'); i++) await wait(100);
        assert.match((await mcp('read', { noteId: item.id })).content, /!\[Screenshot\]\(Screenshot\.png\)/);
        // Resize only the second image. Check for distortion, lost width after reload,
        // public editing controls, and changes to the downloaded file.
        const resized = first.locator('img').nth(1);
        await resized.hover({ timeout: 3000 });
        const grip = page.getByRole('button', { name: 'Resize image' }).nth(1);
        await grip.hover({ timeout: 3000 });
        const box = (await grip.boundingBox())!;
        await page.mouse.down();
        await page.mouse.move(box.x + box.width / 2 + 160, box.y + box.height / 2 + 160, { steps: 8 });
        await page.mouse.up();
        assert.equal((await resized.boundingBox())!.width, 192);
        assert.equal((await first.locator('img').first().boundingBox())!.width, 32);
        for (let i = 0; i < 50 && !(await mcp('read', { noteId: item.id })).content.includes('192'); i++) await wait(100);
        assert.match((await mcp('read', { noteId: item.id })).content, /Screenshot\.png.*192/);
        const download = async () => {
            const image = page.locator('.note img').nth(1);
            await image.evaluate(img => (img as HTMLImageElement).decode());
            const size = (await image.boundingBox())!;
            assert.deepEqual([size.width, size.height], [192, 192]);
            await image.hover();
            const [file] = await Promise.all([
                page.waitForEvent('download', { timeout: 5000 }),
                page.getByRole('link', { name: 'Download image' }).nth(1).click({ timeout: 3000 }),
            ]);
            assert.equal(file.suggestedFilename(), 'Screenshot.png');
            assert.deepEqual(readFileSync(await file.path()), bytes);
        };
        await page.reload();
        await editorReady(page);
        const sidebar = page.getByRole('tree');
        await sidebar.waitFor();
        assert.equal(await sidebar.getByRole('button', { name: 'Screenshot', exact: true }).count(), 0, 'image attachment appeared as a note');
        await download();
        const token = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(`${base}/share/${token}?file=${item.id}`);
        await download();
        assert.equal(await page.getByRole('button', { name: 'Resize image' }).count(), 0);
        assert.deepEqual(errors, []);
        await page.context().close();
    });

    await check('browser: toolbar links can be added, edited and removed without losing the label', async () => {
        for (const width of [1440, 390]) {
            const item = await mcp('create', { vaultId: vault.id, name: `Links ${width}`, content: '# Links\n\nExample\n' });
            const { page } = await open({ width, height: 800 });
            await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
            await editorReady(page);
            const paragraph = page.locator('.ProseMirror p');
            await paragraph.click();
            await page.keyboard.press('Home');
            await page.keyboard.press('Shift+End');
            await page.waitForFunction(() => getSelection()?.toString() === 'Example');
            await page.getByRole('button', { name: 'Formatting', exact: true }).click();
            const link = page.getByRole('toolbar').getByRole('button', { name: 'Link', exact: true });
            const url = page.getByRole('textbox', { name: 'Link address' });
            await link.click({ timeout: 3000 });
            await url.fill('https://example.com/');
            await url.press('Enter');
            await paragraph.locator('a[href="https://example.com/"]').waitFor({ timeout: 3000 });
            await link.click();
            assert.equal(await url.inputValue(), 'https://example.com/');
            await url.fill('https://example.com/updated');
            await url.press('Enter');
            await paragraph.locator('a[href="https://example.com/updated"]').waitFor({ timeout: 3000 });
            await link.click();
            await page.getByRole('button', { name: 'Remove link' }).click();
            assert.equal(await paragraph.locator('a').count(), 0);
            assert.equal(await paragraph.textContent(), 'Example');
            await paragraph.click();
            await page.keyboard.press('End');
            await page.waitForFunction(() => getSelection()?.isCollapsed && getSelection()?.anchorOffset === 7, undefined, { timeout: 3000 });
            await link.click();
            await url.fill('https://example.org/');
            await url.press('Enter');
            await url.waitFor({ state: 'hidden', timeout: 3000 });
            assert.equal(await paragraph.locator('a').textContent({ timeout: 3000 }), 'https://example.org/');
            assert.equal(await paragraph.textContent(), 'Examplehttps://example.org/');
            await page.context().close();
        }
    });

    await check('browser: list markers can be deleted without merging items or losing text', async () => {
        const content = '- Before\n- Bullet\n- After\n\n1. Numbered\n\n- [x] Checked\n';
        const item = await mcp('create', { vaultId: vault.id, name: 'List editing', content });
        const { page } = await open({ width: 900, height: 700 });
        await page.goto(`${base}/vaults/${vault.id}?file=${item.id}`);
        await editorReady(page);
        const doc = page.locator('.ProseMirror');
        const caretAt = (text: string, offset: number) => page.waitForFunction(({ text, offset }) => {
            const editor = document.querySelector<HTMLElement & { editor: import('@tiptap/core').Editor }>('.ProseMirror')?.editor;
            const cursor = editor?.state.selection.$from;
            return cursor?.parent.textContent === text && cursor.parentOffset === offset;
        }, { text, offset }, { timeout: 3000 });
        for (const [text, key] of [['Bullet', 'Backspace'], ['Numbered', 'Delete'], ['Checked', 'Backspace']]) {
            await doc.locator('li p').filter({ hasText: text }).click();
            await page.keyboard.press('Home');
            await caretAt(text, 0);
            await page.keyboard.press(key);
            assert.ok((await doc.locator(':scope > p').allTextContents()).includes(text), `${key} on ${text}`);
        }
        assert.deepEqual(await doc.locator('li').allTextContents(), ['Before', 'After']);
        await doc.getByText('After', { exact: true }).click();
        await page.keyboard.press('End');
        await caretAt('After', 5);
        await page.keyboard.press('Backspace');
        await caretAt('Afte', 4);
        assert.deepEqual(await doc.locator('li').allTextContents(), ['Before', 'Afte']);
        await page.context().close();
    });

    await check('browser: note margins place the caret and extend the subheader target', async () => {
        for (const width of [1440, 390]) {
            const item = await mcp('create', { vaultId: vault.id, name: `Margins ${width}`, content: '# Title\n\nFirst\n\nBody\n\n## Details\n' });
            const { page } = await open({ width, height: 844 });
            await page.goto(`${base}/vaults/${vault.id}?file=${item.id}&sidebar=closed`);
            await editorReady(page);
            const line = page.locator('.ProseMirror p').filter({ hasText: 'Body' });
            const box = (await line.boundingBox())!;
            const gap = width === 390 ? 8 : 120;
            const y = box.y + box.height / 2;
            await page.mouse.click(box.x - gap, y);
            await page.keyboard.insertText('Left ');
            assert.equal(await line.textContent(), 'Left Body');
            await page.mouse.click(box.x + box.width + gap, y);
            await page.keyboard.insertText(' Right');
            assert.equal(await line.textContent(), 'Left Body Right');
            const slot = (await page.getByRole('button', { name: 'Add subheader' }).boundingBox())!;
            await page.mouse.dblclick(box.x + box.width + gap, slot.y + slot.height / 2);
            await page.keyboard.insertText('Subtitle');
            assert.equal(await page.locator('.note-subheader').textContent({ timeout: 3000 }), 'Subtitle');
            await page.context().close();
        }
    });

    await check('browser: a title subheader persists, shares and clears independently of the body', async () => {
        const original = '# Sample\n\n## Details\n\nBody\n';
        const item = await mcp('create', { vaultId: vault.id, name: 'Sample', content: original });
        const link = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        const { page } = await open({ width: 390, height: 844 });
        const url = `${base}/vaults/${vault.id}?file=${item.id}`;
        const text = 'AbC-123 · Introduction & overview';
        await page.goto(url);
        const slot = page.getByRole('button', { name: 'Add subheader' });
        await slot.click();
        assert.equal(await slot.textContent(), '');
        assert.equal(await page.locator('.ProseMirror .note-subheader').count(), 0);
        await slot.dblclick();
        await page.locator('.ProseMirror .note-subheader').waitFor();
        await page.keyboard.insertText(text);
        await page.keyboard.press('Enter');
        await page.waitForFunction(() => document.querySelector('.note .note-subheader')?.textContent?.includes('AbC-123'));
        for (let i = 0; i < 50 && !(await mcp('read', { noteId: item.id })).content.includes(text); i++) await wait(100);
        await page.reload();
        await page.locator('[data-ready=true] h1 + .note-subheader').waitFor();
        await page.goto(`${base}/share/${link}?file=${item.id}`);
        const line = page.locator('article h1 + .note-subheader');
        await line.waitFor();
        assert.equal(await line.textContent(), text);
        assert.equal(await page.locator('article :is(h1,h2,h3)').count(), 2);
        await page.goto(url);
        await page.locator('[data-ready=true] .note-subheader').click();
        await page.waitForFunction(() => getSelection()?.anchorNode?.parentElement?.classList.contains('note-subheader'));
        await page.keyboard.press('Home');
        await page.keyboard.press('Shift+End');
        await page.waitForFunction(expected => {
            const view = document.querySelector<HTMLElement & { editor: import('@tiptap/core').Editor }>('.ProseMirror');
            const state = view?.editor.state;
            return state && getSelection()?.toString() === expected &&
                state.doc.textBetween(state.selection.from, state.selection.to) === expected;
        }, text, { timeout: 2000 });
        await page.keyboard.press('Backspace');
        await page.waitForFunction(() => document.querySelector('.ProseMirror .note-subheader')?.textContent === '');
        await page.keyboard.press('Enter');
        await slot.waitFor();
        for (let i = 0; i < 50 && (await mcp('read', { noteId: item.id })).content !== original; i++) await wait(100);
        assert.equal((await mcp('read', { noteId: item.id })).content, original);
        await page.context().close();
    });

    await check('browser: note navigation stays outside the editor and inside the shared vault', async () => {
        const parent = await mcp('create', { vaultId: vault.id, parentId: main, name: 'Chapters', content: '# Chapters' });
        const first = await mcp('create', { vaultId: vault.id, parentId: parent.id, name: 'First', content: '# First' });
        const last = await mcp('create', { vaultId: vault.id, parentId: parent.id, name: 'Last', content: '# Last' });
        const share = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        for (const path of [`/vaults/${vault.id}`, `/share/${share}`]) {
            const { page } = await open({ width: 390, height: 844 });
            await page.goto(`${base}${path}?file=${first.id}`);
            const nav = page.getByRole('navigation', { name: 'Note navigation' });
            await nav.waitFor();
            assert.equal(await page.locator('.note nav').count(), 0);
            assert.equal(await nav.getByText(/^Previous:/).count(), 0);
            await nav.getByRole('link', { name: 'Next: Last' }).click();
            await nav.getByRole('link', { name: 'Previous: First' }).waitFor();
            assert.equal(new URL(page.url()).pathname, path);
            assert.equal(new URL(page.url()).searchParams.get('file'), String(last.id));
            await nav.getByRole('link', { name: 'Back to Chapters' }).click();
            await nav.getByRole('link', { name: 'Back to Labs' }).waitFor();
            await page.context().close();
        }
    });

    await check('browser: shared code uses vault colors in light and dark mode', async () => {
        const sample = 'const greeting = "<span>hello</span>";';
        const note = await mcp('create', { vaultId: vault.id, name: 'Code colors', content: ['```javascript', sample, '```'].join('\n') });
        const link = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        const { page: vaultPage } = await open({ width: 1440, height: 900 });
        await vaultPage.goto(`${base}/vaults/${vault.id}?file=${note.id}`);
        await editorReady(vaultPage);
        const color = (page: Page) => page.locator('.note .hljs-keyword').first().evaluate(el => getComputedStyle(el).color);
        const context = await newContext({ viewport: { width: 390, height: 844 }, colorScheme: 'light' });
        const page = await context.newPage();
        await page.goto(`${base}/share/${link}?file=${note.id}`);
        const light = await color(page);
        assert.equal(light, await color(vaultPage));
        assert.equal(await page.locator('article pre code').textContent(), sample);
        await page.getByRole('button', { name: 'Dark mode' }).click();
        await vaultPage.evaluate(() => document.documentElement.classList.add('dark'));
        assert.equal(await color(page), await color(vaultPage));
        assert.notEqual(await color(page), light);
        await page.reload();
        await page.getByRole('button', { name: 'Light mode' }).waitFor();
        await context.close();
        await vaultPage.context().close();
    });

    await check('browser: shared Mermaid blocks render as read-only diagrams', async () => {
        const note = await mcp('create', { vaultId: vault.id, name: 'Shared diagrams', content:
            '# Shared diagrams\n\n```mermaid\nflowchart LR\n  A["Input"] --> B["Output"]\n```\n\nText between charts.\n\n```mermaid\nflowchart TD\n  C["Start"] --> D["Finish"]\n```\n' });
        const link = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        const context = await newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
        await page.goto(`${base}/share/${link}?file=${note.id}`);
        const frames = page.locator('article iframe[title="Mermaid preview"]');
        await frames.first().contentFrame().locator('svg').waitFor({ timeout: 20_000 });
        assert.equal(await page.locator('article pre code.language-mermaid').count(), 0);
        await frames.last().scrollIntoViewIfNeeded();
        await frames.last().contentFrame().locator('svg').waitFor({ timeout: 20_000 });
        assert.equal(await frames.count(), 2);
        assert.equal(await page.locator('article [contenteditable="true"]').count(), 0);
        // A theme change must update both diagrams without reloading their frames or resetting zoom.
        const svg = frames.first().contentFrame().locator('#stage > svg');
        const original = await svg.getAttribute('viewBox');
        await page.getByRole('button', { name: 'Zoom in', exact: true }).first().click();
        await frames.first().contentFrame().locator(`#stage > svg:not([viewBox="${original}"])`).waitFor({ timeout: 2000 });
        const zoomed = await svg.getAttribute('viewBox');
        const navigations: string[] = [];
        page.on('framenavigated', frame => navigations.push(frame.url().slice(0, 60)));
        await page.getByRole('button', { name: 'Dark mode' }).click();
        for (const frame of [frames.first(), frames.last()]) {
            await frame.contentFrame().locator('body[data-theme="dark"] #stage > svg').waitFor({ timeout: 5000 });
        }
        assert.deepEqual(navigations, []);
        assert.equal(await svg.getAttribute('viewBox'), zoomed);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await context.close();
    });

    await check('browser: public contents tracks headings on desktop and phone', async () => {
        const shared = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        const note = await mcp('create', { vaultId: vault.id, name: 'Public outline', content:
            '# Overview\n\n' + 'Introduction.\n\n'.repeat(45) + '## Details\n\n' + 'Evidence.\n\n'.repeat(45) + '## Details\n\n[Child](/Labs/Child.md)' });
        const context = await newContext({ viewport: { width: 1440, height: 900 } });
        const page = await context.newPage();
        await page.goto(`${base}/share/${shared}?file=${note.id}`);
        const rail = page.getByRole('navigation', { name: 'On this page' });
        await rail.waitFor();
        await checkNavbar(page);
        const last = rail.getByRole('button', { name: 'Details' }).last();
        await last.click();
        await page.waitForFunction(() => document.querySelectorAll('nav [aria-current="location"]')[0] === document.querySelector('nav[aria-label="On this page"] li:last-child button'));
        assert.ok((await rail.boundingBox())!.x >= (await page.locator('article').boundingBox())!.x + (await page.locator('article').boundingBox())!.width);
        await page.setViewportSize({ width: 390, height: 844 });
        await rail.waitFor({ state: 'hidden' });
        await checkNavbar(page);
        await page.getByRole('button', { name: 'Contents', exact: true }).click();
        await page.getByRole('list', { name: 'Contents' }).getByRole('button', { name: 'Overview' }).click();
        await page.waitForFunction(() => document.querySelector('main')!.scrollTop < 64);
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await context.close();
    });

    await check('browser: public link renders read-only on a phone without signing in', async () => {
        const token$ = (await call('PATCH', `/vaults/${vault.id}/share`, { link: true })).data.share_token;
        const context = await newContext({ viewport: { width: 390, height: 844 } });
        const page = await context.newPage();
        await page.goto(`${base}/share/${token$}?file=${main}`);
        await page.locator('article a', { hasText: 'Child' }).first().waitFor();
        assert.equal(await page.locator('[contenteditable="true"]').count(), 0);
        await page.screenshot({ path: `${artifacts}/share-390.png` });
        await context.close();
    });
    if (!checks.length) throw new Error(only ? `No checks matched prefix ${JSON.stringify(only)}.` : 'No checks ran.');
} catch (error) {
    fail('test runner', error);
} finally {
    await browser?.close().catch(error => fail('close browser', error));
    await stop().catch(error => fail('stop server', error));
    try { if (data) rmSync(data, { recursive: true, force: true }); }
    catch (error) { fail('remove test data', error); }
}
const failed = checks.filter(c => !c.ok);
writeFileSync(`${artifacts}/report.json`, JSON.stringify({ finished: new Date().toISOString(), passed: checks.length - failed.length, failed: failed.length, checks, server: serverLog.join('').slice(-20000) }, null, 2));
console.log(`\n${checks.length - failed.length}/${checks.length} passed`);
// Live-sync clients keep reconnect timers alive; exit once reported.
process.exit(failed.length ? 1 : 0);
