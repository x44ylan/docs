// Keep downloads bounded even when several clients read large files slowly.
import { open } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { Context } from 'hono';

export async function fileResponse(c: Context, path: string, headers: Record<string, string>) {
    const file = await open(path, 'r');
    try {
        const { size } = await file.stat();
        c.header('Content-Length', String(size));
        if (c.req.method === 'HEAD' || size === 0) {
            await file.close();
            return c.body(null, 200, headers);
        }
        // A disconnect can race the async open/stat, before the HTTP adapter
        // has a reader to cancel. Bind the fd lifetime to the request too.
        const source = file.createReadStream({ signal: c.req.raw.signal });
        const body = Readable.toWeb(source, { strategy: { highWaterMark: 1 } });
        return c.body(body as ReadableStream<Uint8Array>, 200, headers);
    } catch (error) {
        await file.close();
        throw error;
    }
}
