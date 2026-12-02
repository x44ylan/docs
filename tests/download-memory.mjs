// Linux E2E benchmark: node tests/download-memory.mjs (requires a built dist).
// Runs a fresh loopback server with throwaway data; never uses a real vault.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

const data = await mkdtemp(join(tmpdir(), 'docs-download-'));
const asset = join(data, 'assets', 'memory-fixture.wasm');
const fixture = Buffer.alloc(16 * 1024 * 1024, 0x5a);
const digest = createHash('sha256').update(fixture).digest('hex');
let server, exited;
try {
    await mkdir(join(data, 'assets'));
    await writeFile(asset, fixture);
    await writeFile(join(data, 'assets', 'empty.wasm'), '');
    server = spawn(process.execPath, ['server/main.ts'], {
        env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DOCS_DATA: data, DOCS_MCP_SOCKET: '' },
        stdio: ['ignore', 'pipe', 'inherit'], cwd: new URL('../', import.meta.url),
    });
    exited = new Promise(resolve => server.once('exit', resolve));
    const timeout = setTimeout(() => server.kill(), 30000);
    timeout.unref();
    const lines = createInterface({ input: server.stdout });
    let base;
    for await (const line of lines) {
        const address = /docs on (127\.0\.0\.1:\d+)/.exec(line);
        if (address) { base = 'http://' + address[1]; break; }
    }
    assert.ok(base, 'server did not start');
    const url = base + '/assets/memory-fixture.wasm';
    async function kib(file, key) {
        return Number((await readFile('/proc/' + server.pid + '/' + file, 'utf8')).match(new RegExp('^' + key + ':\\s+(\\d+)', 'm'))[1]);
    }
    assert.equal(await (await fetch(base + '/up')).text(), 'ok');
    const coldPssKiB = await kib('smaps_rollup', 'Pss');
    // Keep four clients open simultaneously and verify every byte received.
    const responses = await Promise.all(Array.from({ length: 4 }, () => fetch(url)));
    await Promise.all(responses.map(async response => {
        assert.equal(response.status, 200);
        assert.match(response.headers.get('cache-control'), /immutable/);
        assert.equal(response.headers.get('content-type'), 'application/wasm');
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of response.body) { size += chunk.length; hash.update(chunk); }
        assert.equal(size, fixture.length);
        assert.equal(hash.digest('hex'), digest);
    }));
    const peakRssKiB = await kib('status', 'VmHWM');
    const head = await fetch(url, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(fixture.length));
    const empty = await fetch(base + '/assets/empty.wasm');
    assert.equal(empty.status, 200);
    assert.equal(empty.headers.get('content-length'), '0');
    assert.equal((await empty.arrayBuffer()).byteLength, 0);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const aborted = await fetch(url);
    await aborted.body.cancel();
    for (let attempt = 0; ; attempt++) {
        const dir = '/proc/' + server.pid + '/fd';
        const paths = await Promise.all((await readdir(dir)).map(fd => readlink(join(dir, fd)).catch(() => '')));
        if (!paths.includes(asset)) break;
        assert.ok(attempt < 40, 'file descriptor retained after response/cancel');
        await wait(50);
    }
    assert.equal((await fetch(base + '/assets/not-a-fixture.wasm')).status, 404);
    assert.equal(await (await fetch(base + '/up')).text(), 'ok');
    console.log(JSON.stringify({ concurrentDownloads: 4, bytesEach: fixture.length, coldPssKiB, peakRssKiB }));
} finally {
    if (server && server.exitCode === null && server.signalCode === null) server.kill();
    await exited;
    await rm(data, { recursive: true, force: true });
}
