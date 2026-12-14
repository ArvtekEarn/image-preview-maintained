"""End-to-end in a real VS Code (web server build + Chromium via Playwright). The web build runs the extension host
on the server and the UI in the browser, the same split as Remote-SSH / WSL / Codespaces (upstream #174, #179, #189).

Usage: python3 e2e/web.py --vsix image-preview-maintained.vsix [--server /tmp/vsserver/vscode-server-linux-x64-web]
         [--port 8148] [--original] [--shot out.png]
--original runs the same checks against the original kisstkondoros.vscode-gutter-preview .vsix and reports what
fails, exit 0. Without it, any FAIL exits 1.

Workspace "my proj/" (space in the path) with real PNG/SVG files. Checks:
 1 gutter icon for `url(./img/logo.png)` in a .css file, and the browser can load it
 2 hover preview on that path shows the image (the <img> actually loaded) with its size
 3 a file name with a space and a `+` (`my photo+1.png`, upstream #139 #182 #183) in Markdown and in a quoted string
 4 a remote http(s) image (served locally) gets a gutter icon
 5 no separate language-server process is left (upstream #178 #188 #190: orphaned server.js at 100 % CPU)
 6 hover "Open Image" link opens the image in an editor tab (upstream #187)
 7 Ctrl+click on a relative image path in a .ts file opens the image (upstream #187)
 8 after switching tabs away and back the gutter icon is still drawn"""
import argparse
import http.server
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import zlib

from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument("--vsix", required=True)
ap.add_argument("--server", default="/tmp/vsserver/vscode-server-linux-x64-web")
ap.add_argument("--port", type=int, default=8148)
ap.add_argument("--original", action="store_true")
ap.add_argument("--shot", default="")
a = ap.parse_args()

with socket.socket() as s:
    if s.connect_ex(("127.0.0.1", a.port)) == 0:
        sys.exit(f"port {a.port} is already in use: pick another with --port")


def png(w, h, rgb):
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + \
        chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")


root = tempfile.mkdtemp(prefix="ip-e2e-")
ws = os.path.join(root, "my proj")
os.makedirs(os.path.join(ws, ".vscode"))
os.makedirs(os.path.join(ws, "img"))
os.makedirs(os.path.join(root, "web"))
open(os.path.join(ws, "img", "logo.png"), "wb").write(png(40, 30, (200, 30, 30)))
open(os.path.join(ws, "img", "my photo+1.png"), "wb").write(png(24, 24, (30, 160, 30)))
open(os.path.join(root, "web", "remote.png"), "wb").write(png(16, 16, (30, 30, 200)))

# a tiny local http server for the "remote image" check (no internet needed)
web_port = a.port + 1000
handler = lambda *x, **k: http.server.SimpleHTTPRequestHandler(*x, directory=os.path.join(root, "web"), **k)
httpd = http.server.ThreadingHTTPServer(("127.0.0.1", web_port), handler)
httpd.RequestHandlerClass.log_message = lambda *x: None
threading.Thread(target=httpd.serve_forever, daemon=True).start()

W = lambda name, text: open(os.path.join(ws, name), "w").write(text)
W("a.css", ".x {\n  color: red;\n  background: url(./img/logo.png);\n}\n")
W("notes.md", "# Notes\n\nSome text\n\n![photo](img/my photo+1.png)\n")
W("cfg.ts", "const a = 1;\nconst icon = \"./img/my photo+1.png\";\nconst logo = './img/logo.png';\n")
W("remote.css", f".y {{\n  color: blue;\n  background: url(http://127.0.0.1:{web_port}/remote.png);\n}}\n")
json.dump({"workbench.startupEditor": "none", "files.autoSave": "off", "editor.glyphMargin": True,
           "editor.hover.delay": 100},
          open(os.path.join(ws, ".vscode", "settings.json"), "w"))

code = os.path.join(a.server, "bin", "code-server")
common = ["--extensions-dir", os.path.join(root, "ext"), "--server-data-dir", os.path.join(root, "data")]
subprocess.run([code, *common, "--install-extension", os.path.abspath(a.vsix)], check=True, capture_output=True)
srv = subprocess.Popen([code, *common, "--host", "127.0.0.1", "--port", str(a.port), "--without-connection-token",
                        "--accept-server-license-terms"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
results = []


def check(name, ok, detail=""):
    results.append(("PASS " if ok else "FAIL ") + name + ("" if ok else f": {str(detail)[:300]}"))


# glyph-margin icons of the active editor: [{line, url, loaded}] — line from the line-number element at the same top
JS_GUTTER = """async () => {
  const ed = [...document.querySelectorAll('.editor-group-container.active .monaco-editor')].pop();
  if (!ed) return [];
  const nums = [...ed.querySelectorAll('.margin-view-overlays .line-numbers')]
    .map(n => ({t: n.getBoundingClientRect().top, n: parseInt(n.textContent)}));
  const out = [];
  for (const el of ed.querySelectorAll('.glyph-margin-widgets div, .margin-view-overlays div')) {
    const bg = getComputedStyle(el).backgroundImage;
    if (!bg || !bg.startsWith('url(')) continue;
    const url = bg.slice(4, -1).replace(/^"|"$/g, '');
    const t = el.getBoundingClientRect().top;
    const ln = nums.find(n => Math.abs(n.t - t) < 4);
    let loaded = false;
    try { const img = new Image(); img.src = url; await img.decode(); loaded = img.naturalWidth > 0; } catch (e) {}
    out.push({line: ln ? ln.n : -1, url: url.slice(0, 120), loaded});
  }
  return out;
}"""

JS_HOVER = """async () => {
  const h = [...document.querySelectorAll('.monaco-hover-content, .monaco-hover .hover-contents')];
  const imgs = [...document.querySelectorAll('.monaco-hover img')];
  const loaded = [];
  for (const i of imgs) { try { await i.decode(); } catch (e) {} loaded.push({src: i.src.slice(0, 120), w: i.naturalWidth}); }
  return {text: h.map(e => e.innerText).join(' | '), imgs: loaded,
          links: [...document.querySelectorAll('.monaco-hover a')].map(x => x.innerText)};
}"""


def server_procs():
    found = []
    for pid in os.listdir("/proc"):
        try:
            cmd = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\0", b" ").decode() if pid.isdigit() else ""
            if root in cmd and "server.js" in cmd and "--node-ipc" in cmd:
                found.append(pid)
        except OSError:
            pass
    return found


try:
    for _ in range(60):
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", a.port)) == 0:
                break
        time.sleep(0.5)
    with sync_playwright() as p:
        b = p.chromium.launch(args=["--no-sandbox", "--disable-dev-shm-usage"])
        pg = b.new_page(viewport={"width": 1500, "height": 950})
        pg.goto(f"http://127.0.0.1:{a.port}/?folder={ws}")
        pg.wait_for_selector(".monaco-workbench", timeout=90000)
        time.sleep(6)
        for _ in range(20):  # trust the folder, as a user who cloned it would
            yes = pg.get_by_role("button", name="Yes, I trust the authors")
            if yes.count():
                yes.first.click(); time.sleep(3)
            if pg.locator(".statusbar-item", has_text="Restricted Mode").count():
                break
            time.sleep(1)
        for _ in range(3):
            if not pg.locator(".statusbar-item", has_text="Restricted Mode").count():
                break
            pg.locator(".statusbar-item", has_text="Restricted Mode").first.click(); time.sleep(3)
            btn = pg.locator(".workspace-trust-editor .monaco-button", has_text="Trust").first
            if btn.count():
                btn.click(); time.sleep(4)
        check("0 workspace trusted", not pg.locator(".statusbar-item", has_text="Restricted Mode").count())
        while pg.locator(".monaco-modal-editor-block").count():
            pg.keyboard.press("Escape"); time.sleep(1)
        pg.keyboard.press("Control+k"); pg.keyboard.press("w"); time.sleep(1)
        time.sleep(4)

        def open_file(rel):
            pg.keyboard.press("Control+p"); time.sleep(1)
            pg.keyboard.type(rel); time.sleep(1.5); pg.keyboard.press("Enter"); time.sleep(1.5)
            pg.click(".editor-group-container.active .monaco-editor .view-lines"); time.sleep(0.3)

        def gutter(want_line, secs=25):
            got = []
            for _ in range(secs):
                got = pg.evaluate(JS_GUTTER)
                if any(g["line"] == want_line for g in got):
                    break
                time.sleep(1)
            return got

        def goto(line, col):
            pg.keyboard.press("Control+g"); time.sleep(0.5)
            pg.keyboard.type(f"{line}:{col}"); pg.keyboard.press("Enter"); time.sleep(0.5)

        def hover():
            pg.keyboard.press("Control+k"); pg.keyboard.press("Control+i")
            for _ in range(10):
                time.sleep(1)
                h = pg.evaluate(JS_HOVER)
                if h["imgs"] and all(i["w"] for i in h["imgs"]):
                    break
            return h

        # 1. gutter icon in a .css file
        open_file("a.css")
        g = gutter(3)
        hit = [x for x in g if x["line"] == 3]
        check("1 gutter icon on line 3 of a.css (url(./img/logo.png))", hit and hit[0]["loaded"], g)
        # 2. hover preview
        goto(3, 24)
        h = hover()
        ok = any(i["w"] == 40 for i in h["imgs"])
        check("2 hover shows logo.png (40x30 loaded in the browser)", ok, h)
        check("2b hover shows dimensions 40x30", "40x30" in h["text"], h["text"])
        # 6. Open Image link in the hover
        opened = False
        link = pg.locator(".monaco-hover a", has_text="Open Image")
        if link.count():
            link.first.click(); time.sleep(2.5)
            opened = pg.locator(".tab.active", has_text="logo.png").count() > 0
        check("6 hover 'Open Image' opens logo.png in a tab (#187)", opened, h["links"])
        pg.keyboard.press("Escape")
        if opened:
            pg.keyboard.press("Control+w"); time.sleep(1)
        # 3. space and + in the file name
        open_file("notes.md")
        g = gutter(5)
        hit = [x for x in g if x["line"] == 5]
        check("3a Markdown ![photo](img/my photo+1.png) gets a gutter icon (#139 #183)", hit and hit[0]["loaded"], g)
        open_file("cfg.ts")
        g = gutter(2)
        hit = [x for x in g if x["line"] == 2]
        check("3b quoted \"./img/my photo+1.png\" in .ts gets a gutter icon (#182 #183)", hit and hit[0]["loaded"], g)
        # 7. Ctrl+click on './img/logo.png' (line 3 of cfg.ts)
        gutter(3)
        goto(3, 20); time.sleep(1)
        pg.keyboard.press("Escape")
        before = pg.locator(".tab", has_text="logo.png").count()
        word = pg.locator(".editor-group-container.active .view-line", has_text="logo.png").locator("span", has_text="logo").first
        if word.count():
            word.click(modifiers=["Control"]); time.sleep(2.5)
        opened = pg.locator(".tab.active", has_text="logo.png").count() > 0
        if a.shot:
            pg.screenshot(path=a.shot.replace(".png", "-7.png"))
        check("7 Ctrl+click on './img/logo.png' in cfg.ts opens the image (#187)", opened, f"tabs before {before}")
        # 4. remote image
        open_file("remote.css")
        g = gutter(3, 30)
        hit = [x for x in g if x["line"] == 3]
        check("4 remote http image gets a gutter icon", hit and hit[0]["loaded"], g)
        # 8. switch back to a.css: the icon is redrawn on the re-shown editor
        open_file("a.css")
        g = gutter(3, 10)
        hit = [x for x in g if x["line"] == 3]
        check("8 icon still there after switching tabs away and back", hit and hit[0]["loaded"], g)
        # 5. no separate server process
        procs = server_procs()
        check("5 no separate server.js language-server process (#178 #188 #190)", not procs, f"pids {procs}")
        if a.shot:
            open_file("a.css"); goto(3, 24); hover(); time.sleep(1)
            pg.screenshot(path=a.shot)
        b.close()
finally:
    httpd.shutdown()
    srv.terminate()
    try:
        srv.wait(10)
    except subprocess.TimeoutExpired:
        srv.kill()
    for pid in os.listdir("/proc"):
        try:
            cmd = open(f"/proc/{pid}/cmdline", "rb").read() if pid.isdigit() else b""
            if root.encode() in cmd:
                os.kill(int(pid), 15)
        except (OSError, ProcessLookupError):
            pass

print(f"vsix {os.path.basename(a.vsix)}{' (original)' if a.original else ''}")
print("\n".join(results))
shutil.rmtree(root, ignore_errors=True)
failed = any(r.startswith("FAIL") for r in results)
sys.exit(1 if failed and not a.original else 0)
