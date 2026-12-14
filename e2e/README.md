# Real VS Code e2e (14 Dec 2026, VS Code server 1.150.0 web + Chromium, Linux)

`python3 e2e/web.py --vsix <file.vsix> [--port 8148] [--original]` — see the docstring. The web server build runs the
extension host on the server and the UI in the browser, the same split as Remote-SSH/WSL/Codespaces. Workspace
"my proj/" (space in the path), real PNGs, a local http server for the remote image.

| Check | Image Preview (Maintained) 1.0.0 | original kisstkondoros.vscode-gutter-preview 0.32.2 |
|---|---|---|
| 0 workspace trusted | PASS | PASS |
| 1 gutter icon for `url(./img/logo.png)` in a.css, image loads in the browser | PASS | PASS |
| 2 hover shows the image (40x30, loaded) + dimensions | PASS | PASS |
| 3a Markdown `![photo](img/my photo+1.png)` | PASS | PASS |
| 3b quoted `"./img/my photo+1.png"` in .ts (#182 #183) | PASS | **FAIL** (no icon) |
| 4 remote http image gets a gutter icon | PASS | PASS |
| 5 no separate `server.js` language-server process (#178 #188 #190) | PASS (none) | **FAIL** (server.js running) |
| 6 hover "Open Image" opens the image (#187) | PASS | **FAIL** (no such link) |
| 7 Ctrl+click on `'./img/logo.png'` in .ts opens it (#187) | PASS | **FAIL** (nothing opens) |
| 8 icon still drawn after switching tabs away and back | PASS | PASS |

Fork 11/11, original 7/11. Not reproduced here: the remote-window failures (#174, #189) — the original's previews
loaded in this web setup; the fork's data-URI previews avoid the temp-file path those reports point at.
Run the two copies one after the other: two Chromiums in parallel crashed the renderer on this machine.
Screenshot: `images/vscode-web-e2e.png`.
