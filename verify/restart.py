# Drive the supervisor's Restart button in headless Chrome (CDP on 127.0.0.1): load Workhub through
# the public port, click Restart, wait for the host generation to change and the page to reload.
#   python verify/restart.py <public-url-with-?t=token> <out-dir>
import base64, json, os, subprocess, sys, tempfile, time, urllib.parse, urllib.request
import websocket

url, out_dir = sys.argv[1], sys.argv[2]
base = "{0.scheme}://{0.netloc}".format(urllib.parse.urlparse(url))
chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
prof = tempfile.mkdtemp(prefix="workhub-restart-")
port = 9354
p = subprocess.Popen([chrome, "--headless=new", "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                      "--user-data-dir=" + prof, "--no-first-run", "--window-size=1600,1000", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def kill_tree():
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{prof}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def health():
    return json.load(urllib.request.urlopen(base + "/health", timeout=5))["child"]


try:
    for _ in range(40):
        try:
            tabs = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=2))
            break
        except Exception:
            time.sleep(0.5)
    tab = [t for t in tabs if t.get("type") == "page"][0]
    ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=30)
    n = [0]

    def call(method, **params):
        n[0] += 1
        ws.send(json.dumps({"id": n[0], "method": method, "params": params}))
        while True:
            m = json.loads(ws.recv())
            if m.get("id") == n[0]:
                return m

    def ev(expr):
        r = call("Runtime.evaluate", expression=expr, returnByValue=True)
        return r["result"]["result"].get("value")

    def shot(name):
        r = call("Page.captureScreenshot", format="png")
        path = os.path.join(out_dir, name)
        open(path, "wb").write(base64.b64decode(r["result"]["data"]))
        print("saved", path, flush=True)

    call("Page.enable")
    call("Runtime.enable")
    call("Page.navigate", url=url)
    time.sleep(6)
    before = health()
    print("before:", before)
    print("button:", ev("(b => b && b.textContent)(document.getElementById('workhub-restart-btn'))"))
    print("conn:", ev("document.getElementById('conn-text').textContent"))
    ev("window.__marker = 'old-page'")
    shot("p2-restart-button.png")

    ev("window.confirm = () => true; document.getElementById('workhub-restart-btn').click()")
    time.sleep(1)
    print("button after click:", ev("document.getElementById('workhub-restart-btn').textContent"))
    deadline = time.time() + 120
    reloaded = False
    while time.time() < deadline:
        time.sleep(2)
        try:
            if ev("window.__marker") is None and ev("document.readyState") == "complete":
                reloaded = True
                break
        except Exception:
            pass
    time.sleep(4)
    after = health()
    print("after:", after, "reloaded:", reloaded)
    print("conn:", ev("document.getElementById('conn-text').textContent"))
    shot("p2-after-restart.png")
finally:
    kill_tree()
