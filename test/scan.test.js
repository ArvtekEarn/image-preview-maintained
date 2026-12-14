// Unit tests for the scanner and the image store (node --test). Built from src/ by `npm run build:test`.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { findImages, candidates } = require('../out-test/scan.js');
const { ImageStore, toDataUri, mimeOf, MAX_BYTES } = require('../out-test/images.js');

const PNG = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
        '1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082',
    'hex',
);

function workspace() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ipm-'));
    const ws = path.join(root, 'my proj');
    fs.mkdirSync(path.join(ws, 'src', 'img'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'public'), { recursive: true });
    for (const f of ['src/img/logo.png', 'src/img/my photo+1.png', 'src/img/a+b.svg', 'public/fav.ico', 'src/img/x y.png'])
        fs.writeFileSync(path.join(ws, f), f.endsWith('.svg') ? '<svg xmlns="http://www.w3.org/2000/svg"></svg>' : PNG);
    return ws;
}

const scan = (ws, file, text, extra = {}) =>
    findImages({
        fileName: path.join(ws, file),
        languageId: extra.languageId || 'plaintext',
        lines: text.split('\n'),
        visibleLines: extra.visibleLines || text.split('\n').map((_, i) => i),
        workspaceFolder: ws,
        additionalSourcefolders: extra.sourceFolders || ['public'],
        paths: extra.paths || {},
        urlDetectionPatterns: extra.patterns || [],
    });

test('css url() relative to the file', () => {
    const ws = workspace();
    const r = scan(ws, 'src/a.css', '.x { background: url(./img/logo.png); }');
    assert.equal(r.length, 1);
    assert.equal(r[0].resolved, path.join(ws, 'src/img/logo.png'));
    assert.equal(r[0].kind, 'file');
    assert.equal('.x { background: url(./img/logo.png); }'.slice(r[0].start, r[0].end), './img/logo.png');
});

test('quoted path with a space and a + (upstream #139 #182 #183)', () => {
    const ws = workspace();
    const line = 'const icon = "./img/my photo+1.png";';
    const r = scan(ws, 'src/cfg.ts', line);
    const hit = r.find((x) => x.resolved == path.join(ws, 'src/img/my photo+1.png'));
    assert.ok(hit, JSON.stringify(r));
    assert.equal(line.slice(hit.start, hit.end), './img/my photo+1.png');
});

test('single-quoted and backtick paths with + in the name', () => {
    const ws = workspace();
    assert.ok(scan(ws, 'src/a.js', "import s from './img/a+b.svg';").some((x) => x.resolved.endsWith('a+b.svg')));
    assert.ok(scan(ws, 'src/a.js', 'const t = `./img/a+b.svg`;').some((x) => x.resolved.endsWith('a+b.svg')));
});

test('Markdown link with %20 and with <angle brackets>', () => {
    const ws = workspace();
    assert.ok(scan(ws, 'src/r.md', '![x](img/x%20y.png)').some((x) => x.resolved.endsWith('x y.png')));
    assert.ok(scan(ws, 'src/r.md', '![x](<img/x y.png>)').some((x) => x.resolved.endsWith('x y.png')));
    assert.ok(scan(ws, 'src/r.md', '![photo](img/my photo+1.png)').some((x) => x.resolved.endsWith('my photo+1.png')));
});

test('workspace-root, source folders and aliases', () => {
    const ws = workspace();
    assert.ok(scan(ws, 'src/deep/a.ts', '"src/img/logo.png"').some((x) => x.resolved == path.join(ws, 'src/img/logo.png')));
    assert.ok(scan(ws, 'src/a.html', '<link href="/fav.ico">').some((x) => x.resolved.endsWith('fav.ico')));
    const r = scan(ws, 'other/a.ts', '"@img/logo.png"', { paths: { '@img': 'src/img' } });
    assert.ok(r.some((x) => x.resolved == path.join(ws, 'src/img/logo.png')), JSON.stringify(r));
});

test('missing files are not reported; http and data URIs are', () => {
    const ws = workspace();
    assert.equal(scan(ws, 'src/a.css', 'url(./img/nope.png)').length, 0);
    const h = scan(ws, 'src/a.css', 'url(https://example.com/a/b.png?x=1)');
    assert.equal(h[0].kind, 'http');
    const d = scan(ws, 'src/a.css', 'background: url("data:image/png;base64,iVBORw0KGgo=");');
    assert.equal(d[0].kind, 'data');
});

test('urlDetectionPatterns for extension-less image URLs', () => {
    const ws = workspace();
    const line = 'src="https://imagedelivery.net/abc/public"';
    assert.equal(scan(ws, 'a.html', line).length, 0);
    const r = scan(ws, 'a.html', line, { patterns: [/^https:\/\/imagedelivery\.net\//] });
    assert.equal(r[0].kind, 'http');
});

test('only visible lines are scanned; :imagesdir: above the viewport still applies', () => {
    const ws = workspace();
    const text = ':imagesdir: img\n\nimage::logo.png[]\n"./img/logo.png"';
    const r = scan(ws, 'src/doc.adoc', text, { visibleLines: [2] });
    assert.equal(r.length, 1);
    assert.equal(r[0].line, 2);
    assert.equal(r[0].resolved, path.join(ws, 'src/img/logo.png'));
});

test('very long lines are skipped (no catastrophic regex time)', () => {
    const ws = workspace();
    const t0 = Date.now();
    scan(ws, 'a.min.js', 'x'.repeat(30000) + ' "./img/logo.png"');
    scan(ws, 'a.min.js', ('a/').repeat(5000) + 'b.png');
    assert.ok(Date.now() - t0 < 2000);
});

test('candidates()', () => {
    assert.deepEqual(candidates('a%20b.png'), ['a%20b.png', 'a b.png']);
    assert.deepEqual(candidates('<a b.png>'), ['<a b.png>', 'a b.png']);
    assert.deepEqual(candidates('https://x/a%20b.png'), ['https://x/a%20b.png']);
});

test('data URIs: mime sniffing and currentColor for SVG', () => {
    assert.equal(mimeOf('a.PNG'), 'image/png');
    assert.equal(mimeOf('noext', PNG), 'image/png');
    assert.equal(mimeOf('noext', Buffer.from('<svg viewBox="0 0 1 1">')), 'image/svg+xml');
    const uri = toDataUri(Buffer.from('<svg fill="currentColor"></svg>'), 'image/svg+xml', 'white');
    assert.match(Buffer.from(uri.split(',')[1], 'base64').toString(), /<svg style="color:white"/);
});

test('ImageStore: small local file -> data URI, edited file -> new preview', async () => {
    const ws = workspace();
    const store = new ImageStore(path.join(ws, '.storage'));
    const f = path.join(ws, 'src/img/logo.png');
    const a = await store.show('file', f, '');
    assert.match(a.src, /^data:image\/png;base64,/);
    assert.equal(a.file, f);
    fs.writeFileSync(f, Buffer.concat([PNG, Buffer.alloc(10)]));
    fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
    const b = await store.show('file', f, '');
    assert.notEqual(a.src, b.src);
    assert.equal(await store.show('file', path.join(ws, 'missing.png'), ''), undefined);
});

function serve(handler) {
    return new Promise((res) => {
        const srv = http.createServer(handler).listen(0, '127.0.0.1', () => res(srv));
    });
}

test('ImageStore: remote image is downloaded once, then shown as data URI', async () => {
    let hits = 0;
    const srv = await serve((req, resp) => {
        hits++;
        resp.writeHead(200, { 'content-type': 'image/png' });
        resp.end(PNG);
    });
    const url = `http://127.0.0.1:${srv.address().port}/pic.png`;
    const store = new ImageStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ipm-st-')));
    const [a, b] = await Promise.all([store.show('http', url, ''), store.show('http', url, '')]);
    srv.close();
    assert.equal(hits, 1);
    assert.match(a.src, /^data:image\/png;base64,/);
    assert.equal(a.src, b.src);
    assert.ok(fs.existsSync(a.file));
});

test('ImageStore: a server that never answers is abandoned (no endless wait, upstream #190)', async () => {
    const srv = await serve(() => {}); // never responds
    const imgs = require('../out-test/images.js');
    const store = new ImageStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ipm-st-')), (u, o) =>
        fetch(u, o),
    );
    const t0 = Date.now();
    const r = await store.show('http', `http://127.0.0.1:${srv.address().port}/slow.png`, '');
    srv.closeAllConnections();
    srv.close();
    assert.equal(r, undefined);
    assert.ok(Date.now() - t0 <= imgs.FETCH_TIMEOUT_MS + 2000, `${Date.now() - t0} ms`);
});

test('ImageStore: oversized and failing downloads are refused', async () => {
    const srv = await serve((req, resp) => {
        if (req.url == '/404.png') {
            resp.writeHead(404);
            return resp.end();
        }
        resp.writeHead(200, { 'content-type': 'image/png' }); // no content-length: streamed past the cap
        const chunk = Buffer.alloc(1024 * 1024);
        let sent = 0;
        const push = () => {
            while (sent <= MAX_BYTES + chunk.length) {
                sent += chunk.length;
                if (!resp.write(chunk)) return resp.once('drain', push);
            }
            resp.end();
        };
        push();
    });
    const base = `http://127.0.0.1:${srv.address().port}`;
    const store = new ImageStore(fs.mkdtempSync(path.join(os.tmpdir(), 'ipm-st-')));
    assert.equal(await store.show('http', `${base}/big.png`, ''), undefined);
    assert.equal(await store.show('http', `${base}/404.png`, ''), undefined);
    srv.closeAllConnections();
    srv.close();
});

test('package.json: numeric settings have numeric defaults (Settings UI showed "Value must be a number")', () => {
    const pkg = require('../package.json');
    for (const [k, v] of Object.entries(pkg.contributes.configuration.properties)) {
        if (v.type == 'number') assert.equal(typeof v.default, 'number', k);
    }
    assert.equal(pkg.publisher, 'arvtekearn');
    assert.ok(!pkg.dependencies || Object.keys(pkg.dependencies).length == 0);
});
