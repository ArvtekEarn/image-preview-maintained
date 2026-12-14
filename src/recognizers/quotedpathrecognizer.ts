import { ImagePathRecognizer, UrlMatch } from './recognizer';
import { acceptedExtensions } from '../util/acceptedExtensions';

// A path inside quotes or backticks that ends with an image extension. Unlike the other recognizers it allows spaces
// and "+" in file names ("./assets/my photo+1.png"), which upstream could not preview (#139, #182, #183).
const ext = acceptedExtensions.map((e) => e.replace('.', '\\.')).join('|');
const pattern = new RegExp(`(["'\`])([^"'\`\\n\\r]*?(?:${ext}))(?:[?#][^"'\`\\s]*)?\\1`, 'gi');

export const quotedPathRecognizer: ImagePathRecognizer = {
    recognize: (lineIndex: number, line: string): UrlMatch[] => {
        const result: UrlMatch[] = [];
        let match: RegExpExecArray | null;
        pattern.lastIndex = 0;
        while ((match = pattern.exec(line))) {
            const url = match[2].trim();
            if (!url || url.startsWith('data:') || !/[\s+%]/.test(url)) continue; // plain paths: the others handle them
            const start = match.index + 1 + match[2].indexOf(url);
            result.push({ url, lineIndex, start, end: start + url.length });
        }
        return result;
    },
};
