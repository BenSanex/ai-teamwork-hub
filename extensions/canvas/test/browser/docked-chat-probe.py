"""Docks the chat drawer and checks the page does not scroll at a wide width.
usage: python -I docked-chat-probe.py <hub-url-with-token> <debug-port> <out.png> [width]
"""
import base64, json, subprocess, sys, tempfile, time, urllib.request, websocket

def kill_chrome_tree(profile_dir):
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{profile_dir}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

url, port, out = sys.argv[1], int(sys.argv[2]), sys.argv[3]
width = int(sys.argv[4]) if len(sys.argv) > 4 else 2560
prof = tempfile.mkdtemp(prefix="docked-chat-probe-")
p = subprocess.Popen([r"C:\Program Files\Google\Chrome\Application\chrome.exe", "--headless=new",
                      "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                      "--user-data-dir=" + prof, "--no-first-run", f"--window-size={width},900", "about:blank"],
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
    rpc("Page.navigate", url=url); time.sleep(3)
    ev("document.getElementById('chat-toggle-btn').click(); 1"); time.sleep(0.5)
    ev("document.getElementById('chat-pin-btn').click(); 1"); time.sleep(2.5)
    dims = ev("JSON.stringify({layout: document.getElementById('layout').className, scrollH: document.documentElement.scrollHeight, innerH: innerHeight, chatH: Math.round(document.getElementById('chat-slot').getBoundingClientRect().height), mainH: Math.round(document.querySelector('.main').getBoundingClientRect().height)})")
    d = json.loads(dims)
    print(dims)
    ok = "chat-docked" in d["layout"] and d["scrollH"] <= d["innerH"] + 1 and abs(d["chatH"] - d["mainH"]) <= 2
    ok_all = ok
    print("PASS docked chat does not extend the page" if ok else "FAIL docked chat extends the page")
    open(out, "wb").write(base64.b64decode(rpc("Page.captureScreenshot", format="png")["data"]))
finally:
    kill_chrome_tree(prof)
    sys.exit(0 if ok_all else 1)
