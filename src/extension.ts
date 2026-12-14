import * as path from 'path';
import * as vscode from 'vscode';
import RegexParser from 'regex-parser';
import { loadConfig } from './util/ts-config-loader';
import { imageDecorator } from './decorator';
import { getConfiguredProperty } from './util/configuration';
import { findImages, FoundImage } from './scan';
import { ImageStore } from './images';

const pathCache: { [folder: string]: { [name: string]: string | string[] } } = {};

export const loadPathsFromTSConfig = (
    workspaceFolder: string,
    currentFileFolder: string,
): { [name: string]: string | string[] } => {
    if (pathCache[currentFileFolder]) {
        return pathCache[currentFileFolder];
    }
    const paths: { [name: string]: string | string[] } = {};
    const configResult = loadConfig(currentFileFolder);

    if (configResult.resultType == 'success') {
        const tsConfigPaths = configResult.paths || {};
        const baseUrl: string = path.relative(workspaceFolder, configResult.absoluteBaseUrl);
        Object.keys(tsConfigPaths).forEach((alias) => {
            let mapping: string | string[] = tsConfigPaths[alias];
            const lastIndexOfSlash = alias.lastIndexOf('/');
            let aliasWithoutWildcard = alias;
            if (lastIndexOfSlash > 0) {
                aliasWithoutWildcard = alias.substr(0, lastIndexOfSlash);
            }
            if (aliasWithoutWildcard == '*') {
                aliasWithoutWildcard = '';
            }
            if (!paths[aliasWithoutWildcard]) {
                if (!Array.isArray(mapping)) {
                    mapping = [mapping];
                }
                paths[aliasWithoutWildcard] = mapping.map((element: string) =>
                    path.join(baseUrl, element.endsWith('*') ? element.slice(0, -1) : element).replace(/\\/g, '/'),
                );
            }
        });
    }

    pathCache[currentFileFolder] = paths;
    return paths;
};

const ORIGINAL_ID = 'kisstkondoros.vscode-gutter-preview';

export function activate(context: vscode.ExtensionContext) {
    const storageUri = context.globalStorageUri || context.storageUri;
    const store = new ImageStore(storageUri.fsPath);
    store.prune();

    const scanDocument = (document: vscode.TextDocument, visibleLines: number[]): FoundImage[] => {
        let paths = getConfiguredProperty(document, 'paths', {});
        const folder = vscode.workspace.getWorkspaceFolder(document.uri);
        const workspaceFolder = folder && folder.uri && folder.uri.scheme == 'file' ? folder.uri.fsPath : undefined;
        if (workspaceFolder && document.uri.scheme == 'file') {
            paths = Object.assign(loadPathsFromTSConfig(workspaceFolder, path.dirname(document.uri.fsPath)), paths);
        }
        const patterns = getConfiguredProperty<string[]>(document, 'urlDetectionPatterns', [])
            .map((p) => {
                try {
                    return RegexParser(p);
                } catch {
                    return undefined; // illegal regular expression strings are ignored
                }
            })
            .filter((p): p is RegExp => !!p);
        const sourceFolder = getConfiguredProperty<string | string[]>(document, 'sourceFolder', []);
        return findImages({
            fileName: document.fileName,
            languageId: document.languageId,
            lines: document.getText().split(/\r\n|\r|\n/),
            visibleLines,
            workspaceFolder,
            additionalSourcefolders: [
                ...(Array.isArray(sourceFolder) ? sourceFolder : [sourceFolder]),
                ...getConfiguredProperty<string[]>(document, 'sourceFolders', []),
            ].filter((p) => !!p),
            paths,
            urlDetectionPatterns: patterns,
        });
    };

    const finder = async (
        document: vscode.TextDocument,
        visibleLines: number[],
        token: vscode.CancellationToken,
    ): Promise<FoundImage[]> => {
        const results = scanDocument(document, visibleLines);
        if (getConfiguredProperty(document, 'enableReferenceLookup', false)) {
            const propertyAccessRegex = /(\.[a-zA-Z_$0-9]+)|(\$[a-zA-Z_$0-9]+)/g;
            const pending: Promise<FoundImage[]>[] = [];
            for (const lineIndex of visibleLines) {
                if (lineIndex >= document.lineCount) continue;
                const line = document.lineAt(lineIndex).text;
                if (!line || line.length > 20000) continue;
                let m: RegExpExecArray | null;
                while ((m = propertyAccessRegex.exec(line)) != null) {
                    if (token.isCancellationRequested) return results;
                    const position = new vscode.Position(lineIndex, m.index + 2);
                    const range = document.getWordRangeAtPosition(position);
                    if (!range) continue;
                    pending.push(
                        Promise.resolve(
                            vscode.commands.executeCommand<(vscode.Location | vscode.LocationLink)[]>(
                                'vscode.executeDefinitionProvider',
                                document.uri,
                                position,
                            ),
                        ).then(async (defs) => {
                            const out: FoundImage[] = [];
                            for (const def of defs || []) {
                                const uri = (def as vscode.Location).uri || (def as vscode.LocationLink).targetUri;
                                const r = (def as vscode.Location).range || (def as vscode.LocationLink).targetRange;
                                if (!uri || !r || !r.isSingleLine) continue;
                                const target = await vscode.workspace.openTextDocument(uri);
                                for (const f of scanDocument(target, [r.start.line])) {
                                    out.push({ ...f, line: range.start.line, start: range.start.character, end: range.end.character });
                                }
                            }
                            return out;
                        }, () => []),
                    );
                }
            }
            for (const extra of await Promise.all(pending)) results.push(...extra);
        }
        return results;
    };

    // links: the whole document (first 5,000 lines), computed when VS Code asks, independent of the gutter scan
    const scanForLinks = (document: vscode.TextDocument) =>
        document.uri.scheme == 'file'
            ? scanDocument(
                  document,
                  Array.from({ length: Math.min(document.lineCount, 5000) }, (_, i) => i),
              )
            : [];

    imageDecorator(finder, scanForLinks, store, context);

    // both installed = two icons per line: say so once
    if (vscode.extensions.getExtension(ORIGINAL_ID) && !context.globalState.get('originalNoticeShown')) {
        context.globalState.update('originalNoticeShown', true);
        vscode.window
            .showInformationMessage(
                'Image Preview (Maintained) replaces the original Image Preview (kisstkondoros). Disable the original to avoid two previews per line.',
                'Show Extension',
            )
            .then((choice) => {
                if (choice) vscode.commands.executeCommand('workbench.extensions.search', ORIGINAL_ID);
            });
    }
}

export function deactivate() {}
