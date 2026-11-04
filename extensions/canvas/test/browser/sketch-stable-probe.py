"""Sketch panel must not rebuild an unchanged sheet on live updates (SVG animations would restart).
usage: python -I sketch-stable-probe.py <hub-url-with-token> <canvas-token> <debug-port>
"""
import json, subprocess, sys, tempfile, time, urllib.request, websocket

def kill_chrome_tree(profile_dir):
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{profile_dir}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

url, token, port = sys.argv[1], sys.argv[2], int(sys.argv[3])
base = url.split("/?")[0]
prof = tempfile.mkdtemp(prefix="sketch-stable-probe-")
p = subprocess.Popen([r"C:\Program Files\Google\Chrome\Application\chrome.exe", "--headless=new",
                      "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                      "--user-data-dir=" + prof, "--no-first-run", "--window-size=1200,800", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
ok_all = True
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
        return rpc("Runtime.evaluate", expression=expr, returnByValue=True).get("result", {}).get("value")
    rpc("Page.enable"); rpc("Runtime.enable")
    rpc("Page.navigate", url=url.replace("/?", "/?pane=sketch&")); time.sleep(3)
    has_sheet = ev("!!document.querySelector('#sketch-content *')")
    if not has_sheet:
        print("SKIP no sketch sheet to test against"); sys.exit(0)
    # Tag the current first child; a rebuild would replace it with a fresh node.
    ev("document.querySelector('#sketch-content').firstElementChild.setAttribute('data-probe-mark', '1'); 1")
    # A live update must arrive from outside (e.g. the chief of staff posting a feed line while
    # this runs). Wait for the Activity count to grow, then check the sheet node survived.
    before = ev("document.querySelectorAll('#feed > .feed-item').length")
    deadline = time.time() + 20
    grew = False
    while time.time() < deadline:
        time.sleep(1)
        now = ev("document.querySelectorAll('#feed > .feed-item').length")
        if now != before: grew = True; break
    if not grew:
        print("SKIP no live update arrived within 20s; post a feed line while this runs"); sys.exit(0)
    time.sleep(1.5)
    still = ev("!!document.querySelector('#sketch-content > [data-probe-mark]')")
    ok_all = bool(still)
    print("PASS sketch sheet not rebuilt on an unrelated live update" if still else "FAIL sketch sheet was rebuilt on an unrelated live update")
finally:
    kill_chrome_tree(prof)
    sys.exit(0 if ok_all else 1)
