// Finds image references in the visible lines of a document and resolves them to a file path, an http(s) URL or a
// data: URI. Runs in the extension host: upstream ran the same logic in a separate language-server process
// (dist/server.js) that could be left orphaned at 100 % CPU (#178, #188, #190); there is no such process here.
import * as path from 'path';
import { absoluteUrlMappers } from './mappers';
import { recognizers } from './recognizers';
import { UrlMatch } from './recognizers/recognizer';
import { acceptedExtensions } from './util/acceptedExtensions';

export interface ScanRequest {
    fileName: string;
    languageId: string;
    lines: string[];
    visibleLines: number[];
    workspaceFolder?: string;
    additionalSourcefolders: string[];
    paths: { [alias: string]: string | string[] };
    urlDetectionPatterns: RegExp[];
}

export interface FoundImage {
    /** what the line says */
    url: string;
    /** absolute file path, http(s) URL or data: URI */
    resolved: string;
    kind: 'file' | 'http' | 'data';
    line: number;
    start: number;
    end: number;
}

export const MAX_LINE_LENGTH = 20000;

const hasImageExtension = (p: string) => {
    const clean = p.split(/[?#]/)[0].replace(/\|(width=\d*)?(height=\d*)?$/, '');
    const ext = path.extname(clean).toLowerCase();
    return !!ext && acceptedExtensions.some((e) => ext.startsWith(e));
};

/** Variants of a matched URL worth trying: as written, without <...>, percent-decoded (Markdown "my%20photo.png"). */
export function candidates(url: string): string[] {
    const out = [url];
    if (url.startsWith('<') && url.endsWith('>')) out.push(url.slice(1, -1));
    for (const u of [...out]) {
        if (/%[0-9a-f]{2}/i.test(u) && !u.startsWith('data:') && !/^https?:/i.test(u)) {
            try {
                out.push(decodeURIComponent(u));
            } catch {}
        }
    }
    return Array.from(new Set(out));
}

export function classify(resolved: string): FoundImage['kind'] {
    if (resolved.startsWith('data:image')) return 'data';
    if (/^https?:\/\//i.test(resolved)) return 'http';
    return 'file';
}

export function findImages(req: ScanRequest): FoundImage[] {
    absoluteUrlMappers.forEach((m) => m.refreshConfig(req.workspaceFolder, req.additionalSourcefolders, req.paths || {}));
    const found: FoundImage[] = [];
    const seen = new Set<string>();
    let relativeImageDir = '';
    // :imagesdir: (AsciiDoc) applies to the lines after it, also when it is above the visible area
    const firstVisible = Math.min(...req.visibleLines, req.lines.length);
    for (let i = 0; i < firstVisible && i < req.lines.length; i++) {
        if (req.lines[i].startsWith(':imagesdir:')) relativeImageDir = req.lines[i].substring(11).trim();
    }
    for (const lineIndex of Array.from(new Set(req.visibleLines)).sort((a, b) => a - b)) {
        const line = req.lines[lineIndex];
        if (!line || line.length > MAX_LINE_LENGTH) continue;
        if (line.startsWith(':imagesdir:')) relativeImageDir = line.substring(11).trim();
        for (const recognizer of recognizers) {
            let matches: UrlMatch[] = [];
            try {
                matches = recognizer.recognize(lineIndex, line) || [];
            } catch {
                continue;
            }
            for (const match of matches) {
                if (req.languageId == 'latex' && match.url.startsWith('{') && match.url.endsWith('}')) {
                    match.url = match.url.substring(1, match.url.length - 1);
                    match.start += 1;
                    match.end -= 1;
                }
                const resolved = resolve(req, match.url, relativeImageDir);
                if (!resolved) continue;
                const key = `${lineIndex}:${resolved}`;
                if (seen.has(key)) continue;
                seen.add(key);
                found.push({
                    url: match.url,
                    resolved,
                    kind: classify(resolved),
                    line: lineIndex,
                    start: match.start,
                    end: match.end,
                });
            }
        }
    }
    return found;
}

function resolve(req: ScanRequest, url: string, relativeImageDir: string): string | undefined {
    for (const candidate of candidates(url)) {
        for (const mapper of absoluteUrlMappers) {
            let absolute: string | undefined;
            try {
                absolute = mapper.map(req.fileName, candidate, { relativeImageDir });
            } catch {
                continue;
            }
            if (!absolute || !absolute.trim() || absolute == 'http' || absolute == 'https') continue;
            absolute = absolute.replace(/\|(width=\d*)?(height=\d*)?/gm, '');
            if (absolute.startsWith('data:image')) return absolute;
            if (hasImageExtension(absolute)) return absolute;
            if (/^https?:/i.test(absolute) && req.urlDetectionPatterns.some((r) => r.test(absolute))) return absolute;
        }
    }
    return undefined;
}
