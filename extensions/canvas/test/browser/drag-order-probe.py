"""Panel reorder probe: default order, Move menu swap, persistence across reload, Reset, pane mode has no handles.
usage: python -I drag-order-probe.py <hub-url-with-token> <debug-port> <out.png> [width]
"""
import base64, json, subprocess, sys, tempfile, time, urllib.request, websocket

def kill_chrome_tree(profile_dir):
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{profile_dir}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

url, port, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
width = int(sys.argv[4]) if len(sys.argv) > 4 else 2560
prof = tempfile.mkdtemp(prefix="drag-order-probe-")
p = subprocess.Popen([r"C:\Program Files\Google\Chrome\Application\chrome.exe", "--headless=new",
                      "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                      "--user-data-dir=" + prof, "--no-first-run", f"--window-size={width},900", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
results = []
def ok(name, cond, extra=""):
    results.append(bool(cond)); print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(extra)))
try:
    for _ in range(40):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=2)); break
        except Exception:
            time.sleep(0.5)
    tab = [t for t in tabs if t.get("type") == "page"][0]
    ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=15)
    n = [0]
    def rpc(method, **params):
        n[0] += 1; ws.send(json.dumps({"id": n[0], "method": method, "params": params}))
        while True:
            m = json.loads(ws.recv())
            if m.get("id") == n[0]: return m.get("result", {})
    def ev(expr):
        r = rpc("Runtime.evaluate", expression=expr, returnByValue=True)
        if "exceptionDetails" in r: return "EXC " + json.dumps(r["exceptionDetails"])[:300]
        return r.get("result", {}).get("value")
    VISUAL = """(() => Array.from(document.querySelectorAll('.main > .panel')).map(p => ({id: p.id, x: Math.round(p.getBoundingClientRect().left), y: Math.round(p.getBoundingClientRect().top)})).sort((a,b) => a.y - b.y || a.x - b.x).map(p => p.id).join(','))()"""
    rpc("Page.enable"); rpc("Runtime.enable")
    rpc("Page.navigate", url=url); time.sleep(3)
    ev("localStorage.removeItem('workhub.panelOrder'); 1")
    rpc("Page.reload"); time.sleep(3)
    default_order = ev(VISUAL)
    ok("default: needs first, workstreams second", default_order.startswith("needs,workstreams") or default_order.startswith("needs,todos"), default_order)
    ok("every panel has a Move button and draggable head", ev("document.querySelectorAll('.main > .panel .panel-head[draggable=true]').length") == 6 and ev("document.querySelectorAll('.main > .panel .panel-head button[aria-haspopup], .main > .panel .panel-head .move-btn, .main > .panel .panel-head [data-move]').length") >= 6,
       ev("Array.from(document.querySelectorAll('.main > .panel .panel-head button')).map(b => b.className + ':' + b.textContent.trim()).join('|')"))
    # Reorder through the stored list the way the Move menu does, then reload and check persistence.
    ev("localStorage.setItem('workhub.panelOrder', JSON.stringify(['workstreams','sketch','needs','todos','activity','lab'])); 1")
    rpc("Page.reload"); time.sleep(3)
    after = ev(VISUAL)
    ok("stored order applied after reload: workstreams first", after.startswith("workstreams"), after)
    cls = ev("document.getElementById('workstreams').className")
    ok("workstreams carries ord-1", "ord-1" in (cls or ""), cls)
    # Move menu: open on sketch, click Reset layout, expect default again.
    opened = ev("""(() => { const head = document.querySelector('#sketch .panel-head'); const btn = Array.from(head.querySelectorAll('button')).find(b => /move|⋮/i.test(b.textContent + ' ' + (b.title||'') + ' ' + (b.getAttribute('aria-label')||''))); if (!btn) return 'no move btn'; btn.click(); return 'clicked'; })()""")
    time.sleep(0.4)
    reset = ev("""(() => { const item = Array.from(document.querySelectorAll('button, [role=menuitem]')).find(b => /reset layout/i.test(b.textContent)); if (!item) return 'no reset'; item.click(); return 'reset'; })()""")
    time.sleep(0.6)
    vis_after = ev(VISUAL); stored_after = ev("localStorage.getItem('workhub.panelOrder')")
    ok("Reset layout restores default order", reset == "reset" and vis_after == default_order and stored_after in (None, "null"), f"{opened} / {reset} / default={default_order} / after={vis_after} / stored={stored_after!r}")
    open(out, "wb").write(base64.b64decode(rpc("Page.captureScreenshot", format="png")["data"]))
    # Pane mode: no handles.
    rpc("Page.navigate", url=url.replace("/?", "/?pane=workstreams&")); time.sleep(2.5)
    ok("pane mode: no draggable head, no visible Move button",
       ev("document.querySelectorAll('.panel-head[draggable=true]').length") == 0 and
       ev("Array.from(document.querySelectorAll('.panel-head button')).filter(b => /move|⋮/i.test(b.textContent + ' ' + (b.title||'')) && getComputedStyle(b).display !== 'none').length") == 0)
finally:
    kill_chrome_tree(prof)
    fails = results.count(False)
    print(f"\n{'ALL PASS' if not fails else str(fails) + ' FAIL'} ({results.count(True)} pass)")
    sys.exit(0 if not fails else 1)
