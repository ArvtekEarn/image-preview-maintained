# Image Preview (Maintained)

Shows image previews in the gutter and on hover, in any file: CSS, HTML, JS/TS, JSX, Markdown, AsciiDoc, LaTeX, JSON, YAML...

A maintained fork of [Image preview](https://github.com/kisstkondoros/gutter-preview) by Tamás Kiss (4.3M installs,
last release November 2024), with the long-standing problems fixed. Same `gutterpreview.*` settings: your
configuration carries over.

![Hover preview with size and links in VS Code](https://raw.githubusercontent.com/ArvtekEarn/image-preview-maintained/main/images/vscode-web-e2e.png)

## What is fixed

| | Image preview 0.32.2 | Image Preview (Maintained) |
|---|---|---|
| Background process | a separate `server.js` language server, reported spinning at 100 % CPU after the window closes (#178, #188, #190) | none: no extra process at all |
| Remote windows (SSH, WSL, Codespaces) | previews point at temp copies on the remote side; reported failing (#174, #189) | images up to 512 KB travel with the preview (data URIs), no temp copies |
| `"./assets/my photo+1.png"` in code | not previewed (#139, #182, #183) | previewed |
| Remote images | node-fetch, no timeout | built-in fetch, 10 s timeout, 20 MB cap, downloaded once |
| Open the image | Reveal in Side Bar only; Ctrl+click on a relative path fails (#187) | **Open Image** in the hover, Ctrl+click opens it |
| Window zoom / scrolling | rebuilds every gutter icon each time | one icon style per image, no rescan when nothing changed |
| Settings editor | "Value must be a number" on max height/width | fixed |
| Size | 309 kB package | 36 kB |

Tested in a real VS Code (web server build, where the extension host is remote like in SSH) with an end-to-end script:
11/11 checks pass; the original 0.32.2 passes 7 (see `e2e/README.md`).

## Install

- VS Code Marketplace: `arvtekearn.image-preview-maintained`
- Open VSX (VSCodium, Cursor, Windsurf, Gitpod...): `arvtekearn.image-preview-maintained`

If the original is also installed you get two previews per line: disable "Image preview" (kisstkondoros). The
extension tells you once.

## Settings

| Setting | Default | |
|---|---|---|
| `gutterpreview.showImagePreviewOnGutter` | `true` | icon in the gutter |
| `gutterpreview.showUnderline` | `true` | underline recognised paths |
| `gutterpreview.imagePreviewMaxHeight` | `100` | max height of the hover image |
| `gutterpreview.imagePreviewMaxWidth` | `-1` | if > 0, used instead of the max height |
| `gutterpreview.sourceFolder` / `sourceFolders` | `"src"` / `["static", "public"]` | extra folders for relative paths (`/fav.ico` → `public/fav.ico`) |
| `gutterpreview.paths` | `{}` | aliases, e.g. `{ "@": "src" }`; `tsconfig.json`/`jsconfig.json` `paths` are read too |
| `gutterpreview.currentColorForSVG` | `"white"` | colour for `currentColor` in SVGs (empty: leave as is) |
| `gutterpreview.enableReferenceLookup` | `false` | follow `obj.prop` / `$var` to a definition holding an image path |
| `gutterpreview.urlDetectionPatterns` | `[]` | regexes for image URLs without an extension, e.g. `"/^https:\\/\\/imagedelivery\\.net\\//"` |
| `gutterpreview.links` | `true` | Ctrl+click on a local image path opens it (not in Markdown/CSS/HTML, which link paths already) |

Formats: svg, png, jpg/jpeg/jfif, gif, bmp, ico, webp, avif, and `data:image/...` URIs.

## Support

Free and open source (MIT). Bugs and requests: [issues](https://github.com/ArvtekEarn/image-preview-maintained/issues).
If it saves you time, you can [chip in what you like](https://arvtek.gumroad.com/l/support) (pay what you want): it pays for the fixes and for testing each new VS Code release.

Not affiliated with the original author. Credit for Image preview goes to Tamás Kiss and its contributors.
