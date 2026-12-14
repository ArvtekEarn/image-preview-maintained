// Turns a found image into something the editor UI can show, in local, Remote-SSH/WSL/Codespaces and browser windows.
// Small files become data: URIs (they travel with the decoration, so the UI never has to reach the extension host's
// disk: upstream #174, #179, #189), larger ones stay file URIs. Remote images are downloaded with a timeout and a size
// cap (upstream used node-fetch + a web-streams polyfill whose pump is the suspected cause of #190's endless spin).
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { injectCurrentColor, replaceCurrentColorInDataURI } from './util/currentColorHelper';

export const MAX_BYTES = 20 * 1024 * 1024;
export const INLINE_BYTES = 512 * 1024;
export const FETCH_TIMEOUT_MS = 10000;

export interface Shown {
    /** URI for the gutter icon and the hover: data:, file: (absolute path) */
    src: string;
    /** a local file with the image bytes (for dimensions and size), when there is one */
    file?: string;
}

const MIME: { [ext: string]: string } = {
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.jfif': 'image/jpeg',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.ico': 'image/x-icon',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
};

export function mimeOf(file: string, bytes?: Buffer): string {
    const ext = path.extname(file.split(/[?#]/)[0]).toLowerCase();
    if (MIME[ext]) return MIME[ext];
    if (bytes) {
        if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
        if (bytes[0] == 0xff && bytes[1] == 0xd8) return 'image/jpeg';
        if (bytes.subarray(0, 4).toString('latin1') == 'GIF8') return 'image/gif';
        if (bytes.subarray(0, 4).toString('latin1') == 'RIFF' && bytes.subarray(8, 12).toString('latin1') == 'WEBP')
            return 'image/webp';
        if (/<svg[\s>]/i.test(bytes.subarray(0, 1024).toString('utf8'))) return 'image/svg+xml';
    }
    return 'image/png';
}

export function toDataUri(bytes: Buffer, mime: string, currentColor: string): string {
    if (mime == 'image/svg+xml' && currentColor) {
        bytes = Buffer.from(injectCurrentColor(bytes.toString('utf8'), currentColor), 'utf8');
    }
    return `data:${mime};base64,${bytes.toString('base64')}`;
}

export class ImageStore {
    private cache = new Map<string, Promise<Shown | undefined>>();
    private downloads = new Map<string, Promise<string>>();

    constructor(private readonly storageDir: string, private readonly fetchImpl: typeof fetch = globalThis.fetch) {}

    clear() {
        this.cache.clear();
    }

    show(kind: 'file' | 'http' | 'data', resolved: string, currentColor: string): Promise<Shown | undefined> {
        if (kind == 'data') {
            return Promise.resolve({ src: replaceCurrentColorInDataURI(resolved, currentColor) });
        }
        if (kind == 'http') {
            return this.download(resolved).then(
                (file) => this.showFile(file, currentColor, resolved),
                () => undefined,
            );
        }
        return this.showFile(resolved, currentColor);
    }

    private async showFile(file: string, currentColor: string, nameHint?: string): Promise<Shown | undefined> {
        let st: fs.Stats;
        try {
            st = await fs.promises.stat(file);
        } catch {
            return undefined;
        }
        if (!st.isFile() || st.size > MAX_BYTES) return undefined;
        // keyed by size + mtime: an edited image gets a new preview (upstream watched each file with fs.watch)
        const key = `${file}|${st.size}|${st.mtimeMs}|${currentColor}`;
        let shown = this.cache.get(key);
        if (!shown) {
            shown = (async () => {
                const mime = mimeOf(nameHint || file);
                if (st.size <= INLINE_BYTES || (mime == 'image/svg+xml' && currentColor)) {
                    const bytes = await fs.promises.readFile(file);
                    return { src: toDataUri(bytes, mimeOf(nameHint || file, bytes), currentColor), file };
                }
                return { src: file, file };
            })().catch(() => undefined);
            this.cache.set(key, shown);
        }
        return shown;
    }

    /** Downloads an http(s) image once per session into the storage folder; rejects after 10 s or past 20 MB. */
    download(url: string): Promise<string> {
        let pending = this.downloads.get(url);
        if (!pending) {
            pending = this.doDownload(url);
            // a failed download is retried after 30 s, not on every scroll
            pending.catch(() => setTimeout(() => this.downloads.delete(url), 30000).unref?.());
            this.downloads.set(url, pending);
        }
        return pending;
    }

    private async doDownload(url: string): Promise<string> {
        if (!this.fetchImpl) throw new Error('fetch is not available');
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
        try {
            const resp = await this.fetchImpl(url, { signal: controller.signal, redirect: 'follow' });
            if (!resp.ok || !resp.body) throw new Error(`HTTP ${resp.status}`);
            const declared = Number(resp.headers.get('content-length') || 0);
            if (declared > MAX_BYTES) throw new Error('image larger than 20 MB');
            const chunks: Buffer[] = [];
            let total = 0;
            const reader = (resp.body as any).getReader();
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                total += value.byteLength;
                if (total > MAX_BYTES) {
                    controller.abort();
                    throw new Error('image larger than 20 MB');
                }
                chunks.push(Buffer.from(value));
            }
            const bytes = Buffer.concat(chunks);
            const ext = path.extname(new URL(url).pathname).toLowerCase() || extOfMime(mimeOf('', bytes));
            const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 16);
            await fs.promises.mkdir(this.storageDir, { recursive: true });
            const file = path.join(this.storageDir, `remote-${hash}${ext.replace(/[^.a-z0-9]/g, '')}`);
            await fs.promises.writeFile(file, bytes);
            return file;
        } finally {
            clearTimeout(timer);
        }
    }

    /** Removes downloaded images older than a week (upstream left one temp file per image per session). */
    async prune(maxAgeMs = 7 * 24 * 3600 * 1000) {
        try {
            for (const name of await fs.promises.readdir(this.storageDir)) {
                if (!name.startsWith('remote-')) continue;
                const file = path.join(this.storageDir, name);
                const st = await fs.promises.stat(file);
                if (Date.now() - st.mtimeMs > maxAgeMs) await fs.promises.unlink(file);
            }
        } catch {}
    }
}

function extOfMime(mime: string) {
    return Object.keys(MIME).find((k) => MIME[k] == mime) || '.png';
}
