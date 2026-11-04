import json, subprocess, sys, tempfile, time, urllib.request, websocket, base64
def kill_chrome_tree(profile_dir):
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | " f"Where-Object {{ $_.CommandLine -like '*{profile_dir}*' }} | " "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
url, port, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
prof = tempfile.mkdtemp(prefix="sketch-probe-")
p = subprocess.Popen([r"C:\Program Files\Google\Chrome\Application\chrome.exe", "--headless=new", "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}", "--user-data-dir=" + prof, "--no-first-run", "--window-size=900,700", "about:blank"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for _ in range(40):
        try: tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=2)); break
        except Exception: time.sleep(0.5)
    tab = [t for t in tabs if t.get("type") == "page"][0]
    ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=6)
    n = [0]; log = []
    def rpc(method, **params):
        n[0] += 1; ws.send(json.dumps({"id": n[0], "method": method, "params": params}))
        while True:
            m = json.loads(ws.recv())
            if m.get("method") in ("Runtime.exceptionThrown",): log.append("EXC " + json.dumps(m["params"])[:300])
            if m.get("method") == "Runtime.consoleAPICalled": log.append("CONSOLE " + json.dumps(m["params"]["args"])[:200])
            if m.get("id") == n[0]: return m.get("result", {})
    rpc("Page.enable"); rpc("Runtime.enable")
    rpc("Page.navigate", url=url); time.sleep(2.5)
    print("tabs:", rpc("Runtime.evaluate", expression="Array.from(document.querySelectorAll('#sketch button')).map(b=>b.className+':'+b.textContent.trim()).join(' | ')", returnByValue=True)["result"].get("value"))
    try:
        r = rpc("Runtime.evaluate", expression="(() => { const t = Array.from(document.querySelectorAll('#sketch button')).find(b => b.textContent.trim() === 'diagram'); if (!t) return 'no tab'; t.click(); return 'clicked'; })()", returnByValue=True)
        print("click:", r["result"].get("value"))
    except Exception as e:
        print("click HUNG:", type(e).__name__)
    time.sleep(1)
    try:
        r = rpc("Runtime.evaluate", expression="JSON.stringify({rects: document.querySelectorAll('#sketch svg rect').length, onclick: document.querySelectorAll('#sketch [onclick]').length, script: document.querySelectorAll('#sketch script').length, html: document.querySelector('#sketch .sketch-content') ? document.querySelector('#sketch .sketch-content').innerHTML.slice(0,200) : 'no content el'})", returnByValue=True)
        print("after:", r["result"].get("value"))
        open(out, "wb").write(base64.b64decode(rpc("Page.captureScreenshot", format="png")["data"])); print("saved", out)
    except Exception as e:
        print("after HUNG:", type(e).__name__)
    for l in log: print(l)
finally:
    kill_chrome_tree(prof)
