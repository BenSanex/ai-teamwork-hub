import base64, json, subprocess, sys, tempfile, time, urllib.request
import websocket


def kill_chrome_tree(profile_dir):
    # taskkill /T by the launcher pid is unreliable here: Chrome's sandboxed network-service
    # process can survive it and keep sockets alive indefinitely. Matching every chrome.exe
    # whose command line names this run's own temp profile dir actually reaps the whole tree.
    ps = (
        "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
        f"Where-Object {{ $_.CommandLine -like '*{profile_dir}*' }} | "
        "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    )
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

url, out = sys.argv[1], sys.argv[2]
width = int(sys.argv[3]) if len(sys.argv) > 3 else 1600
height = int(sys.argv[4]) if len(sys.argv) > 4 else 1000
# Optional: keep the page open this many seconds and capture again, to show live (SSE) updates.
later = float(sys.argv[5]) if len(sys.argv) > 5 else 0
chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
prof = tempfile.mkdtemp(prefix="chathost-probe-")
p = subprocess.Popen([chrome, "--headless=new", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=9352",
                      "--user-data-dir=" + prof, "--no-first-run", f"--window-size={width},{height}", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
try:
    for _ in range(40):
        try:
            tabs = json.load(urllib.request.urlopen("http://127.0.0.1:9352/json", timeout=2))
            break
        except Exception:
            time.sleep(0.5)
    tab = [t for t in tabs if t.get("type") == "page"][0]
    ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=15)
    n = [0]
    def call(method, **params):
        n[0] += 1
        ws.send(json.dumps({"id": n[0], "method": method, "params": params}))
        while True:
            m = json.loads(ws.recv())
            if m.get("id") == n[0]:
                return m
    call("Emulation.setDeviceMetricsOverride", width=width, height=height, deviceScaleFactor=1, mobile=False)
    call("Page.enable")
    call("Page.navigate", url=url)
    time.sleep(5)
    r = call("Page.captureScreenshot", format="png")
    open(out, "wb").write(base64.b64decode(r["result"]["data"]))
    print("saved", out, flush=True)
    if later:
        time.sleep(later)
        r = call("Page.captureScreenshot", format="png")
        out2 = out.replace(".png", "-later.png")
        open(out2, "wb").write(base64.b64decode(r["result"]["data"]))
        print("saved", out2)
finally:
    kill_chrome_tree(prof)
