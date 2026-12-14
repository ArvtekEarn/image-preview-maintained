import * as vscode from 'vscode';
import { imageSize } from 'image-size';
import { filesize } from 'filesize';
import * as fs from 'fs';
import { promisify } from 'util';

import { FoundImage } from './scan';
import { ImageStore, Shown } from './images';
import { getConfiguredProperty } from './util/configuration';

export type Finder = (
    document: vscode.TextDocument,
    visibleLines: number[],
    token: vscode.CancellationToken,
) => Promise<FoundImage[]>;

interface Placed {
    image: FoundImage;
    shown: Shown;
    range: vscode.Range;
}
interface DocState {
    placed: Placed[];
    /** one decoration type per distinct image (upstream made one per reference per scan: #190 zoom lag) */
    types: Map<string, vscode.TextEditorDecorationType>;
    token: vscode.CancellationTokenSource;
    lastKey?: string;
}

const sizeOf = promisify(imageSize as any) as (file: string) => Promise<{ width?: number; height?: number }>;

export function imageDecorator(
    finder: Finder,
    scanForLinks: (document: vscode.TextDocument) => FoundImage[],
    store: ImageStore,
    context: vscode.ExtensionContext,
) {
    const states = new Map<string, DocState>();
    const timers = new Map<string, NodeJS.Timeout>();

    const stateOf = (document: vscode.TextDocument): DocState => {
        const key = document.uri.toString();
        let s = states.get(key);
        if (!s) {
            s = { placed: [], types: new Map(), token: new vscode.CancellationTokenSource() };
            states.set(key, s);
        }
        return s;
    };

    const editorsOf = (document: vscode.TextDocument) =>
        document.uri.scheme == 'output'
            ? []
            : vscode.window.visibleTextEditors.filter((e) => e.document.uri.toString() === document.uri.toString());

    const throttledScan = (document: vscode.TextDocument, timeout = 300, force = false) => {
        if (!document || !document.uri) return;
        const key = document.uri.toString();
        clearTimeout(timers.get(key));
        timers.set(
            key,
            setTimeout(() => {
                timers.delete(key);
                scan(document, force);
            }, timeout),
        );
    };

    const scan = async (document: vscode.TextDocument, force: boolean) => {
        const editors = editorsOf(document);
        if (!editors.length) return;
        const visible = new Set<number>();
        for (const editor of editors)
            for (const r of editor.visibleRanges)
                for (let l = r.start.line; l <= r.end.line; l++) visible.add(l);
        const visibleLines = Array.from(visible).sort((a, b) => a - b);
        const state = stateOf(document);
        // window zoom and small scrolls fire visible-range events with the same lines: nothing to redo
        const scanKey = `${document.version}|${visibleLines[0]}|${visibleLines[visibleLines.length - 1]}|${editors.length}`;
        if (!force && scanKey == state.lastKey) return;
        state.token.cancel();
        state.token = new vscode.CancellationTokenSource();
        const token = state.token.token;
        let found: FoundImage[];
        try {
            found = await finder(document, visibleLines, token);
        } catch {
            return;
        }
        const currentColor = getConfiguredProperty(document, 'currentColorForSVG', '');
        const shown = await Promise.all(found.map((f) => store.show(f.kind, f.resolved, currentColor)));
        if (token.isCancellationRequested) return;
        state.lastKey = scanKey;
        state.placed = [];
        found.forEach((image, i) => {
            const s = shown[i];
            if (s) {
                state.placed.push({
                    image,
                    shown: s,
                    range: new vscode.Range(image.line, image.start, image.line, image.end),
                });
            }
        });
        render(document, state);
    };

    const render = (document: vscode.TextDocument, state: DocState) => {
        const onGutter = getConfiguredProperty(document, 'showImagePreviewOnGutter', true);
        const underline = getConfiguredProperty(document, 'showUnderline', true);
        const bySrc = new Map<string, Placed[]>();
        for (const p of state.placed) {
            const list = bySrc.get(p.shown.src) || [];
            list.push(p);
            bySrc.set(p.shown.src, list);
        }
        for (const [src, type] of state.types) {
            if (!bySrc.has(src)) {
                type.dispose();
                state.types.delete(src);
            }
        }
        for (const editor of editorsOf(document)) {
            for (const [src, list] of bySrc) {
                let type = state.types.get(src);
                if (!type) {
                    type = vscode.window.createTextEditorDecorationType({
                        ...(onGutter
                            ? {
                                  gutterIconPath: src.startsWith('data:') ? vscode.Uri.parse(src) : vscode.Uri.file(src),
                                  gutterIconSize: 'contain',
                              }
                            : {}),
                        textDecoration: underline ? 'underline' : 'none',
                    });
                    state.types.set(src, type);
                }
                const ranges = list.map((p) => p.range);
                editor.setDecorations(type, ranges);
            }
        }
    };

    const hoverProvider: vscode.HoverProvider = {
        async provideHover(document, position) {
            const state = states.get(document.uri.toString());
            if (!state) return undefined;
            const hit = state.placed.find((p) => p.range.contains(position));
            if (!hit) return undefined;
            const maxHeight = Number(getConfiguredProperty(document, 'imagePreviewMaxHeight', 100));
            const maxWidth = Number(getConfiguredProperty(document, 'imagePreviewMaxWidth', -1));
            const lines: string[] = [];
            if (hit.image.kind == 'file') {
                const args = encodeURIComponent(JSON.stringify([vscode.Uri.file(hit.image.resolved)]));
                lines.push(
                    `[Open Image](command:vscode.open?${args} "Open Image")` +
                        ` · [Reveal in Side Bar](command:revealInExplorer?${args} "Reveal in Side Bar")` +
                        ` · [Open Containing Folder](command:revealFileInOS?${args} "Open Containing Folder")`,
                );
            } else if (hit.image.kind == 'http') {
                lines.push(`[Open in Browser](${hit.image.resolved})`);
            }
            if (hit.shown.file) {
                try {
                    const dim = await sizeOf(hit.shown.file);
                    const st = await fs.promises.stat(hit.shown.file);
                    const parts = [];
                    if (dim && dim.width && dim.height) parts.push(`${dim.width}x${dim.height}`);
                    parts.push(filesize(st.size, { standard: 'jedec' }) as string);
                    lines.push(parts.join(' · '));
                } catch {}
            }
            const src = hit.shown.src.startsWith('data:') ? hit.shown.src : vscode.Uri.file(hit.shown.src).toString();
            const size = maxWidth > 0 ? `|width=${maxWidth}` : maxHeight > 0 ? `|height=${maxHeight}` : '';
            const md = new vscode.MarkdownString(lines.join('  \n') + (lines.length ? '\n\n' : '') + `![image](${src}${size})`);
            md.isTrusted = { enabledCommands: ['vscode.open', 'revealInExplorer', 'revealFileInOS'] };
            md.supportHtml = false;
            return new vscode.Hover(md, hit.range);
        },
    };

    // Ctrl+click on a local image path opens the image (upstream #187: VS Code's own link took it as an absolute path)
    const linkProvider: vscode.DocumentLinkProvider = {
        provideDocumentLinks(document) {
            if (!getConfiguredProperty(document, 'links', true)) return [];
            if (['markdown', 'css', 'scss', 'less', 'html'].includes(document.languageId)) return [];
            return scanForLinks(document)
                .filter((f) => f.kind == 'file')
                .map((f) => {
                    const link = new vscode.DocumentLink(
                        new vscode.Range(f.line, f.start, f.line, f.end),
                        vscode.Uri.file(f.resolved),
                    );
                    link.tooltip = 'Open image';
                    return link;
                });
        },
    };

    const refreshAll = (force = false) =>
        vscode.window.visibleTextEditors.forEach((e) => e.document && throttledScan(e.document, 100, force));

    context.subscriptions.push(
        vscode.languages.registerHoverProvider({ pattern: '**' }, hoverProvider),
        vscode.languages.registerDocumentLinkProvider({ pattern: '**' }, linkProvider),
        vscode.workspace.onDidChangeTextDocument((e) => e && e.contentChanges.length && throttledScan(e.document)),
        // a re-shown editor is a new TextEditor without our decorations: always redraw
        vscode.window.onDidChangeActiveTextEditor((e) => e && throttledScan(e.document, 100, true)),
        vscode.window.onDidChangeVisibleTextEditors(() => refreshAll(true)),
        vscode.workspace.onDidChangeWorkspaceFolders(() => refreshAll(true)),
        vscode.workspace.onDidChangeConfiguration((e) => {
            if (e.affectsConfiguration('gutterpreview')) {
                store.clear();
                for (const s of states.values()) {
                    s.types.forEach((t) => t.dispose());
                    s.types.clear();
                }
                refreshAll(true);
            }
        }),
        vscode.window.onDidChangeTextEditorVisibleRanges((e) => e.textEditor && throttledScan(e.textEditor.document, 150)),
        vscode.workspace.onDidCloseTextDocument((d) => {
            const s = states.get(d.uri.toString());
            if (s) {
                s.token.cancel();
                s.types.forEach((t) => t.dispose());
                states.delete(d.uri.toString());
            }
        }),
        vscode.workspace.onDidSaveTextDocument((d) => throttledScan(d, 100, true)),
        {
            dispose: () => {
                timers.forEach((t) => clearTimeout(t));
                for (const s of states.values()) s.types.forEach((t) => t.dispose());
            },
        },
    );
    refreshAll(true);
}
