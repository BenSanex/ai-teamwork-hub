# Host-down check: kill the supervised host, hold its canvas port so it crash-loops, load Workhub
# through the public port (expect the supervisor's status page), then free the port and expect the
# page to come back as Workhub on its own. Headless Chrome, CDP on 127.0.0.1.
#   python verify/hostdown.py <public-url-with-?t=token> <canvas-port> <out-dir>
import base64, json, os, socket, subprocess, sys, tempfile, time, urllib.parse, urllib.request
import websocket

url, canvas_port, out_dir = sys.argv[1], int(sys.argv[2]), sys.argv[3]
base = "{0.scheme}://{0.netloc}".format(urllib.parse.urlparse(url))
chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
prof = tempfile.mkdtemp(prefix="workhub-hostdown-")
port = 9355


def kill_tree():
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{prof}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def health():
    return json.load(urllib.request.urlopen(base + "/health", timeout=5))["child"]


host_pid = health()["pid"]
subprocess.run(["taskkill", "/PID", str(host_pid), "/F"], stdout=subprocess.DEVNULL)
blocker = socket.socket()
deadline = time.time() + 20
while True:
    try:
        blocker.bind(("127.0.0.1", canvas_port))
        blocker.listen(1)
        break
    except OSError:
        if time.time() > deadline:
            raise
        time.sleep(0.05)
print("holding canvas port", canvas_port, flush=True)
time.sleep(8)
print("health while blocked:", health(), flush=True)

p = subprocess.Popen([chrome, "--headless=new", "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                      "--user-data-dir=" + prof, "--no-first-run", "--window-size=1600,1000", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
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
    time.sleep(4)
    print("page title:", ev("document.title"), "| fields:", (ev("document.getElementById('fields') && document.getElementById('fields').innerText") or "")[:160].replace("\n", " "))
    shot("p2-host-down.png")

    blocker.close()
    print("released canvas port", flush=True)
    deadline = time.time() + 90
    while time.time() < deadline:
        time.sleep(2)
        try:
            if ev("!!document.getElementById('topbar')") and ev("document.getElementById('conn-text').textContent") == "live":
                break
        except Exception:
            pass
    print("health after:", health(), "| page has Workhub topbar:", ev("!!document.getElementById('topbar')"),
          "| restart button:", ev("!!document.getElementById('workhub-restart-btn')"))
    shot("p2-host-back.png")
finally:
    kill_tree()
