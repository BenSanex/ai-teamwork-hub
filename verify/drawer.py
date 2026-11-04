# Drive the Workhub chat drawer in headless Chrome (CDP on 127.0.0.1): usage meters, then
# send / steer / follow-up / abort through the drawer's own composer and buttons.
#   python verify/drawer.py <canvas-url-with-?t=token> <out-dir>
import base64, json, os, subprocess, sys, tempfile, time, urllib.request
import websocket

url, out_dir = sys.argv[1], sys.argv[2]
chrome = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
prof = tempfile.mkdtemp(prefix="workhub-drawer-")
port = 9353
p = subprocess.Popen([chrome, "--headless=new", "--remote-debugging-address=127.0.0.1", f"--remote-debugging-port={port}",
                      "--user-data-dir=" + prof, "--no-first-run", "--window-size=1600,1000", "about:blank"],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def kill_tree():
    ps = ("Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | "
          f"Where-Object {{ $_.CommandLine -like '*{prof}*' }} | "
          "ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }")
    subprocess.run(["powershell.exe", "-NoProfile", "-Command", ps], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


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

    def js(expr):
        r = call("Runtime.evaluate", expression=expr, awaitPromise=True, returnByValue=True)
        return r.get("result", {}).get("result", {}).get("value")

    def shot(name):
        r = call("Page.captureScreenshot", format="png")
        open(os.path.join(out_dir, name), "wb").write(base64.b64decode(r["result"]["data"]))
        print("saved", name, flush=True)

    def wait_for(expr, timeout=120, label=""):
        end = time.time() + timeout
        while time.time() < end:
            if js(expr):
                return True
            time.sleep(0.5)
        print("TIMEOUT", label or expr, flush=True)
        return False

    running = "!document.querySelector('#chat-mount .chat-btn-stop').hidden"
    idle = "document.querySelector('#chat-mount .chat-btn-stop').hidden"

    def submit(text, want_button=None):
        # Clicking Send while running toggles Follow-up/Steer; Enter submits.
        if want_button:
            for _ in range(3):
                if js("document.querySelector('#chat-mount .chat-btn-send').textContent") == want_button:
                    break
                js("document.querySelector('#chat-mount .chat-btn-send').click()")
        js(f"""(() => {{ const i = document.querySelector('#chat-mount textarea'); i.value = {json.dumps(text)};
            i.closest('form').requestSubmit(); }})()""")
        print("submitted", repr(text[:50]), "button was", want_button, flush=True)

    call("Emulation.setDeviceMetricsOverride", width=1600, height=1000, deviceScaleFactor=1, mobile=False)
    call("Page.enable")
    call("Page.navigate", url=url)
    time.sleep(4)
    print("usage meters:", js("[...document.querySelectorAll('#usage-meters .usage-meter')].map(e => e.textContent.trim())"))
    shot("p1-header-usage.png")
    print("host meta:", js("document.querySelector('meta[name=pi-canvas-host-port]').content"))
    js("document.getElementById('chat-toggle-btn').click()")
    wait_for("!!document.querySelector('#chat-mount textarea')", 20, "drawer mounted")
    print("drawer model:", js("(document.querySelector('#chat-mount .chat-options-summary')||{}).textContent"))

    submit("Use the bash tool to run `sleep 25; echo first-done`, then reply with one short line.")
    wait_for(running, 30, "running")
    time.sleep(3)
    submit("Steer: in your final line also include the word STEERED.", "Steer")
    time.sleep(1)
    submit("Follow-up: reply with just the word FOLLOWUP.", "Follow-up")
    time.sleep(2)
    shot("p1-drawer-queued.png")
    wait_for(idle, 180, "settled after steer/follow-up")
    time.sleep(2)
    shot("p1-drawer-after.png")

    submit("Use the bash tool to run `sleep 60; echo should-not-finish`.")
    wait_for(running, 30, "running (abort case)")
    time.sleep(6)
    t0 = time.time()
    js("document.querySelector('#chat-mount .chat-btn-stop').click()")
    wait_for(idle, 60, "idle after Stop")
    print(f"stop -> idle in {time.time() - t0:.1f}s", flush=True)
    print("toasts:", js("[...document.querySelectorAll('.chat-toast')].map(e => e.textContent)"))
    shot("p1-drawer-aborted.png")
finally:
    kill_tree()
