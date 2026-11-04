"""Pop-out protocol + sketch sanitizer probe for Workhub, headless Chrome via CDP (127.0.0.1 only).
usage: python -I workhub-popout-probe.py <main-url-with-token> <debug-port>
"""
import json, subprocess, sys, tempfile, time, urllib.request, websocket

def kill_chrome_tree(profile_dir):
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{profile_dir}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

url, port = sys.argv[1], int(sys.argv[2])
chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
prof = tempfile.mkdtemp(prefix="workhub-probe-")
p = subprocess.Popen([chrome, "--headless=new", "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                      "--user-data-dir=" + prof, "--no-first-run", "--window-size=1600,1000", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
results = []
def ok(name, cond, extra=""):
    results.append((name, bool(cond), extra)); print(("PASS " if cond else "FAIL ") + name + ("" if cond else "  " + str(extra)))
try:
    tabs = None
    for _ in range(40):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=2)); break
        except Exception: time.sleep(0.5)
    tab = [t for t in tabs if t.get("type") == "page"][0]
    ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=15)
    n = [0]
    def rpc(method, **params):
        n[0] += 1; ws.send(json.dumps({"id": n[0], "method": method, "params": params}))
        while True:
            m = json.loads(ws.recv())
            if m.get("id") == n[0]: return m.get("result", {})
    def ev(expr, await_promise=False):
        r = rpc("Runtime.evaluate", expression=expr, returnByValue=True, awaitPromise=await_promise)
        if "exceptionDetails" in r: return "EXC: " + json.dumps(r["exceptionDetails"])[:300]
        return r.get("result", {}).get("value")
    rpc("Page.enable"); rpc("Runtime.enable")
    rpc("Page.navigate", url=url); time.sleep(3)

    ok("title is Workhub", "workhub" in (ev("document.title") or "").lower(), ev("document.title"))
    ok("pop out buttons on 6 panels", ev("document.querySelectorAll('.panel .pop-btn').length") >= 6,
       ev("Array.from(document.querySelectorAll('.panel button')).map(b=>b.id||b.textContent.trim()).join('|')"))
    ok("chat drawer has Pop out button", ev("!!document.getElementById('chat-popout-head-btn')"))

    # Simulate a popped-out Workstreams window announcing itself over the channel.
    ev("""(() => { window.__bc = new BroadcastChannel('workhub-popout'); window.__hb = setInterval(() => window.__bc.postMessage({type:'heartbeat', pane:'workstreams', t: Date.now()}), 1000); window.__bc.postMessage({type:'open', pane:'workstreams', t: Date.now()}); return 1; })()""")
    time.sleep(1.5)
    banner_shown = ev("(() => { const b = document.getElementById('workstreams-popout-banner'); return b && !b.hidden && getComputedStyle(b).display !== 'none'; })()")
    body_hidden = ev("(() => { const el = document.querySelector('#workstreams-body'); return el ? (el.hidden || getComputedStyle(el).display === 'none') : 'no body el'; })()")
    ok("banner shown after open", banner_shown, banner_shown)
    ok("panel body hidden while popped", body_hidden is True, body_hidden)
    # Kill heartbeat (force-closed window) and wait for the watchdog.
    ev("clearInterval(window.__hb); 1")
    time.sleep(9)
    banner_after = ev("(() => { const b = document.getElementById('workstreams-popout-banner'); return b && !b.hidden && getComputedStyle(b).display !== 'none'; })()")
    ok("banner clears within ~9s after heartbeats stop", banner_after is False, banner_after)

    # Bring back button path: open again, then click Bring back.
    ev("window.__bc.postMessage({type:'open', pane:'workstreams', t: Date.now()}); 1"); time.sleep(1.2)
    ev("(() => { const b = document.getElementById('workstreams-popout-banner'); const btn = b && b.querySelector('button'); if (btn) btn.click(); return !!btn; })()"); time.sleep(0.5)
    ok("Bring back hides banner", ev("(() => { const b = document.getElementById('workstreams-popout-banner'); return !!(b && (b.hidden || getComputedStyle(b).display === 'none')); })()"))

    # Sketch: switch to diagram tab, check sanitizer in the live DOM.
    ev("(() => { const t = Array.from(document.querySelectorAll('#sketch button, #sketch [role=tab]')).find(b => b.textContent.trim() === 'diagram'); if (t) t.click(); return !!t; })()"); time.sleep(0.8)
    ok("svg rect rendered", ev("document.querySelectorAll('#sketch svg rect').length") == 2, ev("document.querySelectorAll('#sketch svg rect').length"))
    ok("no onclick in sketch DOM", ev("document.querySelectorAll('#sketch [onclick]').length") == 0)
    ok("no script in sketch DOM", ev("document.querySelectorAll('#sketch script').length") == 0)
    rpc("Page.captureScreenshot")  # warm
    shot = rpc("Page.captureScreenshot", format="png")["data"]
    import base64; open(sys.argv[3] if len(sys.argv) > 3 else "workhub-probe.png", "wb").write(base64.b64decode(shot))

    # Pane mode: does the panel fill the window?
    rpc("Page.navigate", url=url.replace("/?", "/?pane=sketch&")); time.sleep(2.5)
    dims = ev("(() => { const p = document.getElementById('sketch'); const r = p.getBoundingClientRect(); return {w: Math.round(r.width), h: Math.round(r.height), x: Math.round(r.left), vw: innerWidth, vh: innerHeight}; })()")
    ok("pane mode panel fills most of the window", isinstance(dims, dict) and dims["w"] >= dims["vw"] * 0.85 and dims["x"] <= 40, dims)
    ok("pane mode hides other panels", ev("Array.from(document.querySelectorAll('.panel')).filter(p => p.id !== 'sketch' && getComputedStyle(p).display !== 'none').length") == 0)
except Exception:
    import traceback; traceback.print_exc()
finally:
    kill_chrome_tree(prof)
    fails = [r for r in results if not r[1]]
    print(f"\n{'ALL PASS' if not fails else str(len(fails)) + ' FAIL'} ({len(results) - len(fails)} pass)")
    sys.exit(0 if not fails else 1)
